import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { IntentState, ModelInput, ScreenFrame } from '../src/engine/types';
import {
  DeepSeekModelAdapter,
  deepSeekUsageFromResponse,
  type DeepSeekAdapterOptions,
  type DeepSeekRequestTiming,
} from './DeepSeekModelAdapter';
import { accumulateProviderUsage, type ProviderUsage } from './ProviderTelemetry';

const encoder = new TextEncoder();
const sse = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const DONE = 'data: [DONE]\n\n';
const contentEvent = (content: string, extra: Record<string, unknown> = {}) => ({
  choices: [{ index: 0, delta: { content } }],
  ...extra,
});
const reasoningEvent = (reasoning: string, content?: string) => ({
  choices: [{ index: 0, delta: { reasoning_content: reasoning, ...(content === undefined ? {} : { content }) } }],
});

function frame(): ScreenFrame {
  return {
    frameId: 1,
    capturedAt: 1,
    uiVersion: 1,
    semanticHash: 'hash',
    scene: {
      name: 'windows-live',
      title: 'Harmless test',
      accessibility: 'ui-automation',
      accessibilityTruncated: false,
      elements: [
        { id: 'executor-one', uiaId: 'identity-one', compactId: 7, label: 'One', kind: 'button', controlType: 'Button', controlPatterns: ['Invoke'], enabled: true, rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 } },
        { id: 'executor-two', uiaId: 'identity-two', compactId: 9, label: 'Two', kind: 'button', controlType: 'Button', controlPatterns: ['Invoke'], enabled: true, rect: { x: 0.4, y: 0.1, width: 0.2, height: 0.1 } },
      ],
    },
    media: { width: 1, height: 1, encoding: 'jpeg', data: new Uint8Array([1, 2, 3]) },
  };
}

function input(overrides: Partial<ModelInput> = {}): ModelInput {
  const intent: IntentState = { text: 'Press one', final: true, revision: 1, updatedAt: 1 };
  return { frame: frame(), intent, signal: new AbortController().signal, ...overrides };
}

function options(fetchImpl: typeof fetch, overrides: Partial<DeepSeekAdapterOptions> = {}): DeepSeekAdapterOptions {
  return {
    apiKey: 'test-key',
    model: 'user-selected-model',
    thinking: 'disabled',
    mediaMode: 'never',
    allowedTargets: ['identity-one', 'identity-two'],
    fetchImpl,
    ...overrides,
  };
}

async function drain(adapter: DeepSeekModelAdapter, modelInput = input()) {
  const events = [];
  for await (const event of adapter.stream(modelInput)) events.push(event);
  return events;
}

test('DeepSeek request uses explicit model/thinking settings and reports native usage', async () => {
  let requestUrl = '';
  let requestInit: RequestInit | undefined;
  let requestBody: any;
  const timings: DeepSeekRequestTiming[] = [];
  const usage: ProviderUsage[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    requestUrl = String(url);
    requestInit = init;
    requestBody = JSON.parse(String(init?.body));
    return new Response(
      sse(contentEvent('{"op":"wait"}', {
        usage: {
          prompt_tokens: 11,
          completion_tokens: 5,
          total_tokens: 16,
          prompt_cache_hit_tokens: 4,
          prompt_cache_miss_tokens: 7,
          prompt_tokens_details: { cached_tokens: 4 },
          completion_tokens_details: { reasoning_tokens: 0 },
        },
      })) + DONE,
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  };
  const adapter = new DeepSeekModelAdapter(options(fetchImpl, {
    thinking: 'enabled',
    reasoningEffort: 'high',
    maxOutputTokens: 123,
    onTiming: (timing) => timings.push(timing),
    onUsage: (value) => usage.push(value),
  }));
  try {
    const events = await drain(adapter);
    assert.equal(requestUrl, 'https://api.deepseek.com/chat/completions');
    assert.equal(requestInit?.method, 'POST');
    assert.equal((requestInit?.headers as Record<string, string>).authorization, 'Bearer test-key');
    assert.equal(requestBody.model, 'user-selected-model');
    assert.deepEqual(requestBody.thinking, { type: 'enabled' });
    assert.equal(requestBody.reasoning_effort, 'high');
    assert.equal(requestBody.stream, true);
    assert.deepEqual(requestBody.stream_options, { include_usage: true });
    assert.deepEqual(requestBody.response_format, { type: 'json_object' });
    assert.equal(requestBody.max_tokens, 123);
    assert.equal(requestBody.temperature, undefined);
    assert.match(requestBody.messages[0].content, /exact prompted id|exact id/);
    assert.match(requestBody.messages[1].content, /instruction="Press one"/);
    assert.equal(events.filter((event) => event.type === 'command').length, 1);
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(usage.length, 1);
    assert.equal(usage[0].promptCacheHitTokens, 4);
    assert.equal(usage[0].promptCacheMissTokens, 7);
    assert.equal(usage[0].reasoningTokens, 0);
    const final = timings.at(-1)!;
    assert.equal(final.provider, 'deepseek');
    assert.equal(final.thinking, 'enabled');
    assert.equal(final.reasoningEffort, 'high');
    assert.equal(final.finalStatus, 'completed');
    assert.equal(final.primaryAttempts, 1);
    assert.equal(final.retryCount, 0);
    assert.equal(final.fallbackUsed, false);
    assert.equal(final.usage?.totalTokens, 16);
  } finally {
    adapter.close();
  }
});

test('DeepSeek disabled thinking omits reasoning_effort from Chat Completions', async () => {
  let requestBody: any;
  const timings: DeepSeekRequestTiming[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    requestBody = JSON.parse(String(init?.body));
    return new Response(sse(contentEvent('{"op":"wait"}')) + DONE, { status: 200 });
  };
  assert.throws(
    () => new DeepSeekModelAdapter(options(fetchImpl, { reasoningEffort: 'none' })),
    /disabled thinking requires reasoningEffort to be omitted/,
  );
  const adapter = new DeepSeekModelAdapter(options(fetchImpl, {
    thinking: 'disabled',
    onTiming: (timing) => timings.push(timing),
  }));
  try {
    await drain(adapter);
    assert.deepEqual(requestBody.thinking, { type: 'disabled' });
    assert.equal(Object.hasOwn(requestBody, 'reasoning_effort'), false);
    assert.equal(timings.at(-1)?.reasoningEffort, undefined);
  } finally {
    adapter.close();
  }
});

test('reasoning_content is never executable or emitted as final content, including shared deltas', async () => {
  const timings: DeepSeekRequestTiming[] = [];
  const fetchImpl: typeof fetch = async () => {
    const source =
      sse(reasoningEvent('{"op":"click","id":"7"}', '{"op":"wait"}')) +
      sse(contentEvent('')) +
      DONE;
    const bytes = encoder.encode(source);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 13));
        controller.enqueue(bytes.slice(13, 47));
        controller.enqueue(bytes.slice(47));
        controller.close();
      },
    });
    return new Response(body, { status: 200 });
  };
  const adapter = new DeepSeekModelAdapter(options(fetchImpl, {
    thinking: 'enabled', reasoningEffort: 'low',
    onTiming: (timing) => timings.push(timing),
  }));
  try {
    const events = await drain(adapter);
    const commands = events.filter((event) => event.type === 'command');
    assert.equal(commands.length, 1);
    assert.ok(commands[0].type === 'command');
    if (commands[0].type === 'command') assert.equal(commands[0].command.type, 'wait');
    assert.equal(events.some((event) => event.type === 'delta' && event.delta.includes('click')), false);
    const final = timings.at(-1)!;
    assert.ok((final.reasoningChars ?? 0) > 0);
    assert.ok(final.firstReasoningAt !== undefined);
    assert.ok(final.firstTokenAt !== undefined, 'final content TTFT is independent of reasoning');
    assert.equal(final.finalStatus, 'completed');
  } finally {
    adapter.close();
  }
});

test('DeepSeek exact prompted-ID mapping accepts only the current unique target', async () => {
  let body: any;
  const fetchImpl: typeof fetch = async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return new Response(sse(contentEvent('{"op":"click","id":"7"}')) + DONE, { status: 200 });
  };
  const adapter = new DeepSeekModelAdapter(options(fetchImpl));
  try {
    const events = await drain(adapter);
    const command = events.find((event) => event.type === 'command');
    assert.ok(command?.type === 'command');
    if (command?.type === 'command') {
      assert.equal(command.command.type, 'click');
      assert.equal(command.command.target, 'executor-one');
      assert.equal(command.command.origin, 'model');
    }
    assert.match(body.messages[1].content, /7\|btn\|One/);
  } finally {
    adapter.close();
  }

  const invalidTimings: DeepSeekRequestTiming[] = [];
  const invalidFetch: typeof fetch = async () => new Response(sse(contentEvent('{"op":"click","id":"1"}')) + DONE, { status: 200 });
  const invalid = new DeepSeekModelAdapter(options(invalidFetch, { onTiming: (timing) => invalidTimings.push(timing) }));
  try {
    await assert.rejects(drain(invalid), /not present in this prompt/);
    assert.equal(invalidTimings.at(-1)?.finalStatus, 'error');
    assert.equal(invalidTimings.at(-1)?.primaryAttempts, 1);
  } finally {
    invalid.close();
  }
});

test('DeepSeek vision sends an inline data URL and retains media evidence', async () => {
  let body: any;
  const timings: DeepSeekRequestTiming[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return new Response(sse(contentEvent('{"op":"wait"}')) + DONE, { status: 200 });
  };
  const adapter = new DeepSeekModelAdapter(options(fetchImpl, {
    mediaMode: 'always', imageDetail: 'low', onTiming: (timing) => timings.push(timing),
  }));
  try {
    await drain(adapter);
    assert.equal(body.messages[1].content[0].type, 'text');
    assert.equal(body.messages[1].content[1].type, 'image_url');
    assert.equal(body.messages[1].content[1].image_url.url, 'data:image/jpeg;base64,AQID');
    assert.equal(body.messages[1].content[1].image_url.detail, 'low');
    const final = timings.at(-1)!;
    assert.equal(final.route, 'vision');
    assert.equal(final.mediaIncluded, true);
    assert.equal(final.mediaBytes, 3);
    assert.equal(final.mediaSha256, createHash('sha256').update(Buffer.from([1, 2, 3])).digest('hex'));
  } finally {
    adapter.close();
  }
});

test('DeepSeek need_vision escalates once to an image pass without executing the signal', async () => {
  const bodies: any[] = [];
  const timings: DeepSeekRequestTiming[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const text = bodies.length === 1 ? '{"op":"need_vision"}' : '{"op":"wait"}';
    return new Response(sse(contentEvent(text)) + DONE, { status: 200 });
  };
  const adapter = new DeepSeekModelAdapter(options(fetchImpl, {
    mediaMode: 'auto', onTiming: (timing) => timings.push(timing),
  }));
  try {
    const events = await drain(adapter);
    assert.equal(bodies.length, 2);
    assert.equal(typeof bodies[0].messages[1].content, 'string');
    assert.equal(Array.isArray(bodies[1].messages[1].content), true);
    assert.equal(events.some((event) => event.type === 'command' && event.command.type === 'need_vision'), false);
    assert.equal(events.filter((event) => event.type === 'command').length, 1);
    assert.equal(timings.at(-1)?.route, 'vision');
  } finally {
    adapter.close();
  }
});

test('DeepSeek multi-step mode omits JSON-object mode and parses flat NDJSON in order', async () => {
  let body: any;
  const fetchImpl: typeof fetch = async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return new Response(sse(contentEvent('{"op":"click","id":"7"}\n{"op":"click","id":"9"}')) + DONE, { status: 200 });
  };
  const adapter = new DeepSeekModelAdapter(options(fetchImpl, { multiStep: true }));
  try {
    const events = await drain(adapter, input({ multiStep: true, streamId: 'stream-deepseek' }));
    const commands = events.filter((event) => event.type === 'command');
    assert.equal(body.response_format, undefined);
    assert.match(body.messages[0].content, /NDJSON/);
    assert.deepEqual(commands.map((event) => event.type === 'command' ? event.command.target : null), ['executor-one', 'executor-two']);
    assert.deepEqual(commands.map((event) => event.type === 'command' ? event.command.id : null), ['deepseek-1-command-1', 'deepseek-1-command-2']);
    assert.ok(commands.every((event) => event.type === 'command' && event.command.timing?.multiStep === true));
  } finally {
    adapter.close();
  }
});

test('DeepSeek HTTP errors are visible and never retried', async () => {
  let requests = 0;
  const timings: DeepSeekRequestTiming[] = [];
  const fetchImpl: typeof fetch = async () => {
    requests += 1;
    return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 });
  };
  const adapter = new DeepSeekModelAdapter(options(fetchImpl, { onTiming: (timing) => timings.push(timing) }));
  try {
    await assert.rejects(drain(adapter), /DeepSeek HTTP 429: .*rate limited/);
    assert.equal(requests, 1);
    const final = timings.at(-1)!;
    assert.equal(final.finalStatus, 'error');
    assert.equal(final.primaryAttempts, 1);
    assert.equal(final.retryCount, 0);
    assert.match(final.error ?? '', /429/);
    assert.equal(final.streamCompletedAt, undefined);
  } finally {
    adapter.close();
  }
});

test('DeepSeek rejects an unterminated stream and malformed executable JSON', async () => {
  for (const testCase of [
    { source: sse(contentEvent('{"op":"wait"}')), error: /before \[DONE\]/ },
    { source: sse(contentEvent('{not-json}')) + DONE, error: /malformed JSON/ },
  ]) {
    const timings: DeepSeekRequestTiming[] = [];
    const fetchImpl: typeof fetch = async () => new Response(testCase.source, { status: 200 });
    const adapter = new DeepSeekModelAdapter(options(fetchImpl, { onTiming: (timing) => timings.push(timing) }));
    try {
      await assert.rejects(drain(adapter), testCase.error);
      assert.equal(timings.at(-1)?.finalStatus, 'error');
      assert.equal(timings.at(-1)?.streamCompletedAt, undefined);
    } finally {
      adapter.close();
    }
  }
});

test('DeepSeek requires explicit valid model and thinking choices', () => {
  const fetchImpl: typeof fetch = async () => new Response(DONE, { status: 200 });
  assert.throws(() => new DeepSeekModelAdapter(options(fetchImpl, { model: '' })), /DEEPSEEK_MODEL/);
  assert.throws(() => new DeepSeekModelAdapter(options(fetchImpl, { thinking: undefined })), /explicitly enabled or disabled/);
  assert.throws(() => new DeepSeekModelAdapter(options(fetchImpl, { thinking: 'enabled', reasoningEffort: undefined })), /requires an explicit/);
  assert.throws(() => new DeepSeekModelAdapter(options(fetchImpl, { thinking: 'enabled', reasoningEffort: 'none' })), /requires an explicit/);
  assert.throws(() => new DeepSeekModelAdapter(options(fetchImpl, { thinking: 'disabled', reasoningEffort: 'high' })), /disabled thinking/);
});

test('DeepSeek omitted reasoning usage remains unknown while numeric cache usage accumulates', () => {
  const first = deepSeekUsageFromResponse({ prompt_tokens: 4, completion_tokens: 2, total_tokens: 6, prompt_cache_hit_tokens: 1 });
  const second = deepSeekUsageFromResponse({ prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, prompt_cache_hit_tokens: 2 });
  assert.ok(first && second);
  const total: ProviderUsage = {};
  accumulateProviderUsage(total, first);
  accumulateProviderUsage(total, second);
  assert.equal(total.promptTokens, 7);
  assert.equal(total.promptCacheHitTokens, 3);
  assert.equal(total.reasoningTokens, undefined);
  assert.equal(total.reasoningTokensDerived, null);
});
