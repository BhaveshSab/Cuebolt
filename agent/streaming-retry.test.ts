import test from 'node:test';
import assert from 'node:assert/strict';
import { GeminiModelAdapter, accumulateGeminiUsage, type GeminiRequestTiming, type GeminiUsage } from './GeminiModelAdapter';
import type { IntentState, ModelInput, ScreenFrame } from '../src/engine/types';

const encoder = new TextEncoder();
const sse = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const textEvent = (text: string, usageMetadata?: Record<string, unknown>) => ({
  candidates: [{ content: { parts: [{ text }] } }],
  ...(usageMetadata ? { usageMetadata } : {}),
});

function frame(): ScreenFrame {
  return {
    frameId: 1, capturedAt: Date.now(), uiVersion: 1, semanticHash: 'a'.repeat(64),
    scene: {
      name: 'windows-live', title: 'Calculator', accessibility: 'ui-automation', accessibilityTruncated: false,
      elements: [
        { id: '1', compactId: 1, uiaId: 'native-one', label: 'One', kind: 'button', controlType: 'Button', controlPatterns: ['Invoke'], enabled: true, rect: { x: 0, y: 0, width: 0.1, height: 0.1 } },
        { id: '2', compactId: 2, uiaId: 'native-two', label: 'Two', kind: 'button', controlType: 'Button', controlPatterns: ['Invoke'], enabled: true, rect: { x: 0.2, y: 0, width: 0.1, height: 0.1 } },
      ], status: 'idle',
    },
  };
}

function input(signal = new AbortController().signal): ModelInput {
  const intent: IntentState = { text: 'Click 1, then 2', final: true, revision: 1, updatedAt: Date.now() };
  return { frame: frame(), intent, signal, streamId: 'stream-test', multiStep: true };
}

test('incremental SSE dispatches each closed NDJSON object before EOF and retains trusted parsed timestamps', async () => {
  let bodyController!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { bodyController = controller; } });
  const requests: any[] = [];
  const timings = new Map<string, GeminiRequestTiming>();
  const usage: GeminiUsage[] = [];
  let clock = 1000;
  const fetchImpl: typeof fetch = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return new Response(body, { status: 200 });
  };
  const adapter = new GeminiModelAdapter({
    apiKey: 'test', model: 'gemini-3.5-flash-lite', allowedTargets: ['native-one', 'native-two'],
    mediaMode: 'never', multiStep: true, fetchImpl, now: () => ++clock,
    onTiming: (timing) => { timings.set(timing.requestId, timing); },
    onUsage: (value) => usage.push(value),
  });
  try {
    // The first SSE chunk closes object one and leaves object two fragmented.
    bodyController.enqueue(encoder.encode(sse(textEvent('{"op":"click","id":"1"}\n{"op":"click","id":"'))));
    const iterator = adapter.stream(input())[Symbol.asyncIterator]();
    const firstDelta = await iterator.next();
    assert.equal(firstDelta.value?.type, 'delta');
    const firstCommand = await iterator.next();
    assert.equal(firstCommand.value?.type, 'command');
    if (firstCommand.value?.type !== 'command') assert.fail('expected first command');
    const firstTiming = firstCommand.value.command.timing!;
    assert.equal(firstTiming.commandIndex, 0);
    assert.equal(firstCommand.value.command.id, 'gemini-1-command-1');
    assert.equal(firstTiming.streamId, 'stream-test');
    assert.ok(Number.isFinite(firstTiming.parsedAt));
    assert.equal(firstTiming.streamCompletedAt, undefined, 'EOF has not happened yet');

    bodyController.enqueue(encoder.encode(sse(textEvent('2"}\n', { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 }))));
    bodyController.close();
    const remaining = [];
    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      remaining.push(next.value);
    }
    const secondCommand = remaining.find((event) => event.type === 'command');
    assert.ok(secondCommand?.type === 'command');
    if (secondCommand?.type !== 'command') assert.fail('expected second command');
    assert.equal(secondCommand.command.target, '2');
    assert.equal(secondCommand.command.id, 'gemini-1-command-2');
    assert.equal(secondCommand.command.timing?.commandIndex, 1);
    assert.equal(remaining.at(-1)?.type, 'done');
    assert.ok(Number.isFinite(firstTiming.streamCompletedAt));
    assert.ok(Number.isFinite(secondCommand.command.timing?.streamCompletedAt));
    assert.ok(firstTiming.streamCompletedAt! >= firstTiming.parsedAt);
    assert.equal(usage.length, 1, 'cumulative SSE usage is reported once per HTTP attempt');
    assert.equal(usage[0].totalTokens, 12);
    const finalTiming = [...timings.values()].at(-1)!;
    assert.equal(finalTiming.retryCount, 0);
    assert.equal(finalTiming.primaryAttempts, 1);
    assert.equal(finalTiming.fallbackUsed, false);
    assert.equal(finalTiming.fallbackModel, null);
    assert.equal(finalTiming.finalStatus, 'completed');
    assert.equal(finalTiming.attempts?.length, 1);
    assert.equal(finalTiming.serverSideConversationStorage, false);
    assert.equal(finalTiming.streaming, true);
    assert.equal(finalTiming.commandTimings?.length, 2);
    assert.equal(requests.length, 1);
    assert.match(requests[0].systemInstruction.parts[0].text, /NDJSON/);
    assert.match(requests[0].systemInstruction.parts[0].text, /exactly one independent object per line/);
    assert.match(requests[0].systemInstruction.parts[0].text, /five six/);
    assert.match(requests[0].systemInstruction.parts[0].text, /click one, plus, two, equals/);
    assert.equal(requests[0].generationConfig.responseFormat, undefined);
    assert.equal(requests[0].generationConfig.responseSchema, undefined);
    assert.equal(requests[0].store, undefined, 'GenerateContent does not gain an Interactions store field');
  } finally {
    adapter.close();
  }
});

test('one short-backoff retry is allowed for HTTP 503 UNAVAILABLE and recorded on the logical request', async () => {
  let requests = 0;
  const statuses: number[] = [];
  const timings = new Map<string, GeminiRequestTiming>();
  const usage: GeminiUsage[] = [];
  const fetchImpl: typeof fetch = async () => {
    requests += 1;
    if (requests === 1) {
      return new Response(JSON.stringify({ error: { status: 'UNAVAILABLE', message: 'temporary' } }), { status: 503 });
    }
    return new Response(sse(textEvent('{"op":"wait"}', { promptTokenCount: 4, candidatesTokenCount: 1, totalTokenCount: 5 })), { status: 200 });
  };
  const adapter = new GeminiModelAdapter({
    apiKey: 'test', model: 'gemini-3.5-flash-lite', allowedTargets: ['native-one', 'native-two'],
    mediaMode: 'never', fetchImpl, retryBackoffMs: 0,
    onTiming: (timing) => { timings.set(timing.requestId, timing); statuses.push(timing.attempts?.at(-1)?.httpStatus ?? 0); },
    onUsage: (value) => usage.push(value),
  });
  try {
    const events = [];
    for await (const event of adapter.stream(input())) events.push(event);
    assert.equal(requests, 2);
    assert.equal(events.at(-1)?.type, 'done');
    const timing = [...timings.values()].at(-1)!;
    assert.equal(timing.retryCount, 1);
    assert.equal(timing.primaryAttempts, 2);
    assert.equal(timing.fallbackUsed, false);
    assert.equal(timing.fallbackModel, null);
    assert.equal(timing.finalStatus, 'completed');
    assert.deepEqual(timing.attempts?.map((attempt) => attempt.httpStatus), [503, 200]);
    assert.equal(timing.attempts?.[0].error && /503/.test(timing.attempts[0].error), true);
    assert.equal(timing.usage?.totalTokens, 5);
    assert.equal(usage.length, 1);
    assert.equal(usage[0].totalTokenCount, 5);
  } finally {
    adapter.close();
  }
});

test('abort during retry backoff publishes one primary attempt and an aborted terminal status', async () => {
  const controller = new AbortController();
  let requests = 0;
  let markRetryWaiting!: () => void;
  const retryWaiting = new Promise<void>((resolve) => { markRetryWaiting = resolve; });
  const timings = new Map<string, GeminiRequestTiming>();
  const fetchImpl: typeof fetch = async () => {
    requests += 1;
    return new Response(JSON.stringify({ error: { status: 'UNAVAILABLE', message: 'temporary' } }), { status: 503 });
  };
  const adapter = new GeminiModelAdapter({
    apiKey: 'test', model: 'gemini-3.5-flash-lite', allowedTargets: ['native-one', 'native-two'],
    mediaMode: 'never', fetchImpl, retryBackoffMs: 1000,
    onTiming: (timing) => {
      timings.set(timing.requestId, timing);
      if (timing.attempts?.[0]?.error && /503/.test(timing.attempts[0].error)) markRetryWaiting();
    },
  });
  try {
    const consuming = (async () => {
      for await (const _event of adapter.stream(input(controller.signal))) { /* drain */ }
    })();
    await retryWaiting;
    controller.abort();
    await consuming;
    assert.equal(requests, 1);
    const timing = [...timings.values()].at(-1)!;
    assert.equal(timing.primaryAttempts, 1);
    assert.equal(timing.retryCount, 0);
    assert.equal(timing.finalStatus, 'aborted');
    assert.equal(timing.streamCompletedAt, undefined);
    assert.equal(timing.fallbackUsed, false);
  } finally {
    controller.abort();
    adapter.close();
  }
});

test('per-input multiStep overrides the adapter default in both directions', async () => {
  for (const testCase of [
    { adapterDefault: true, inputValue: false, expectedMultiStep: false },
    { adapterDefault: false, inputValue: true, expectedMultiStep: true },
  ]) {
    let body: any;
    const fetchImpl: typeof fetch = async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(sse(textEvent('{"op":"wait"}')), { status: 200 });
    };
    const adapter = new GeminiModelAdapter({
      apiKey: 'test', model: 'gemini-3.5-flash-lite', allowedTargets: ['native-one', 'native-two'],
      mediaMode: 'never', multiStep: testCase.adapterDefault, fetchImpl,
    });
    try {
      const request = input();
      request.multiStep = testCase.inputValue;
      const events = [];
      for await (const event of adapter.stream(request)) events.push(event);
      const command = events.find((event) => event.type === 'command');
      assert.ok(command?.type === 'command');
      if (command?.type !== 'command') assert.fail('expected wait command');
      assert.equal(command.command.timing?.multiStep, testCase.expectedMultiStep);
      const prompt = body.systemInstruction.parts[0].text as string;
      assert.equal(prompt.includes('MULTI-STEP OUTPUT CONTRACT'), testCase.expectedMultiStep);
      if (testCase.expectedMultiStep) {
        assert.equal(body.generationConfig.responseFormat, undefined);
        assert.equal(body.generationConfig.responseSchema, undefined);
      } else {
        assert.equal(body.generationConfig.responseFormat.text.mimeType, 'APPLICATION_JSON');
        assert.ok(body.generationConfig.responseFormat.text.schema);
        assert.match(prompt, /at most ONE next action/);
      }
    } finally {
      adapter.close();
    }
  }
});

test('command IDs remain unique across logical provider requests', async () => {
  const fetchImpl: typeof fetch = async () => new Response(sse(textEvent('{"op":"wait"}')), { status: 200 });
  const adapter = new GeminiModelAdapter({
    apiKey: 'test', model: 'gemini-3.5-flash-lite', allowedTargets: ['native-one', 'native-two'],
    mediaMode: 'never', multiStep: true, fetchImpl,
  });
  try {
    const ids: string[] = [];
    for (let request = 0; request < 2; request += 1) {
      for await (const event of adapter.stream(input())) {
        if (event.type === 'command') ids.push(event.command.id);
      }
    }
    assert.deepEqual(ids, ['gemini-1-command-1', 'gemini-2-command-1']);
  } finally {
    adapter.close();
  }
});

test('usage accumulation sums attempts without turning omitted thoughts into zero', () => {
  const total: GeminiUsage = {};
  accumulateGeminiUsage(total, { promptTokenCount: 4, totalTokenCount: 5, thoughtsTokenCountDerived: null });
  accumulateGeminiUsage(total, { promptTokenCount: 6, totalTokenCount: 7, thoughtsTokenCount: 2, thoughtsTokens: 2, thoughtsTokenCountDerived: false });
  assert.equal(total.promptTokenCount, 10);
  assert.equal(total.totalTokenCount, 12);
  assert.equal(total.thoughtsTokenCountDerived, null);
  assert.notEqual(total.thoughtsTokenCount, 2, 'an omitted value in any attempt makes the aggregate unknown');
});
