import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeFramePacket, encodeFramePacket, FRAME_HEADER_BYTES } from '../src/shared/realProtocol';
import type { IntentState, ScreenFrame } from '../src/engine/types';
import { DeepgramStt } from './DeepgramStt';
import { CommandStreamParser, GeminiModelAdapter, isGemini3Model, parseCommand, readSse, type GeminiAdapterOptions } from './GeminiModelAdapter';

async function captureGeminiRequest(
  options: Partial<GeminiAdapterOptions> = {},
  sceneElements?: ScreenFrame['scene']['elements'],
): Promise<any> {
  let requestBody: any;
  const fetchImpl: typeof fetch = async (_url, init) => {
    requestBody = JSON.parse(String(init?.body));
    return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = new GeminiModelAdapter({
    apiKey: 'test-key',
    model: 'gemini-3.6-flash',
    ...options,
    fetchImpl,
  });
  const frame: ScreenFrame = {
    frameId: 1,
    capturedAt: Date.now(),
    uiVersion: 1,
    semanticHash: 'hash',
    scene: {
      name: 'test',
      title: 'Test',
      elements: sceneElements ?? [
        { id: 'deploy-button', label: 'Deploy', kind: 'button', enabled: true, rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 } },
        { id: 'alerts-toggle', label: 'Alerts', kind: 'toggle', enabled: true, rect: { x: 0.1, y: 0.3, width: 0.2, height: 0.1 } },
        { id: 'memory-key', label: 'Memory key', kind: 'button', enabled: false, rect: { x: 0.1, y: 0.5, width: 0.2, height: 0.1 } },
        { id: 'memory-input', label: 'Memory', kind: 'input', enabled: true, rect: { x: 0.1, y: 0.6, width: 0.2, height: 0.1 } },
        { id: 'layout-pane', label: '', kind: 'card', enabled: true, rect: { x: 0, y: 0, width: 1, height: 1 } },
        { id: 'unknown-kind', label: 'Unknown', enabled: true, rect: { x: 0.1, y: 0.7, width: 0.2, height: 0.1 } },
        { id: 'empty-button', label: 'Empty', kind: 'button', enabled: true, rect: { x: 0.1, y: 0.8, width: 0, height: 0.1 } },
      ],
    },
    media: { width: 1, height: 1, encoding: 'jpeg', data: new Uint8Array([1, 2, 3]) },
  };
  const intent: IntentState = { text: 'Deploy', final: true, revision: 1, updatedAt: Date.now() };
  for await (const _event of adapter.stream({ frame, intent, signal: new AbortController().signal })) {
    // Drain the empty mocked stream after capturing its request.
  }
  assert.ok(requestBody, 'fetch should receive a request body');
  return requestBody;
}

test('frame packets round-trip binary JPEG and reject inconsistent lengths', () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const encoded = encodeFramePacket({ frameId: 42, capturedAt: 1234.5, width: 1280, height: 720, quality: 0.72, jpeg });
  assert.equal(encoded.byteLength, FRAME_HEADER_BYTES + jpeg.byteLength);
  const decoded = decodeFramePacket(encoded);
  assert.equal(decoded.frameId, 42);
  assert.equal(decoded.capturedAt, 1234.5);
  assert.equal(decoded.width, 1280);
  assert.deepEqual([...decoded.jpeg], [...jpeg]);
  const corrupted = encoded.slice();
  new DataView(corrupted.buffer).setUint32(20, 999, true);
  assert.throws(() => decodeFramePacket(corrupted), /payload length/);
});

test('command parser handles fragmented/pretty JSON and spatial commands always remain fenced', () => {
  const parser = new CommandStreamParser();
  const first = '{"type":"click","target":"deploy-button","label":"Deploy","frameSensitive":false}';
  const split = Math.floor(first.length / 2);
  assert.deepEqual(parser.push(first.slice(0, split)), []);
  const commands = parser.push(`${first.slice(split)}\n{\n"type":"wait","text":"20"\n}`);
  assert.equal(commands.length, 2);
  assert.equal(commands[0].target, 'deploy-button');
  assert.equal(commands[0].frameSensitive, true, 'model cannot bypass spatial fencing');
  assert.equal(commands[1].frameSensitive, false);
  assert.equal(parseCommand({ type: 'click', target: 'x', frameSensitive: false }, 1).frameSensitive, true);
});

test('command parser rejects malformed and incomplete executable output', () => {
  const malformed = new CommandStreamParser();
  assert.throws(() => malformed.push('{not-json}'), /malformed JSON/);
  const incomplete = new CommandStreamParser();
  incomplete.push('{"type":"click","target":"x"');
  assert.throws(() => incomplete.flush(), /incomplete/);
  assert.throws(() => parseCommand({ type: 'click' }, 1), /requires a target/);
  assert.throws(() => parseCommand({ type: 'shell', target: 'x' }, 1), /allowlisted/);
});

test('SSE reader handles arbitrary chunk boundaries', async () => {
  const source = 'data: {"candidates":[{"content":{"parts":[{"text":"{\\"type\\":\\"wait\\"}"}]}}]}\n\ndata: [DONE]\n\n';
  const bytes = new TextEncoder().encode(source);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, 7));
      controller.enqueue(bytes.slice(7, 31));
      controller.enqueue(bytes.slice(31));
      controller.close();
    },
  });
  const events = [];
  for await (const event of readSse(stream)) events.push(event);
  assert.equal(events.length, 1);
  assert.equal(events[0].candidates[0].content.parts[0].text, '{"type":"wait"}');
});

test('Gemini adapter converts inline media and emits only complete parsed commands', async () => {
  const command = '{"type":"click","target":"deploy-button","label":"Deploy"}';
  const payload = {
    candidates: [{ content: { parts: [{ text: command.slice(0, 12) }] } }],
    usageMetadata: { totalTokenCount: 123, promptTokenCount: 100 },
  };
  const second = { candidates: [{ content: { parts: [{ text: command.slice(12) }] } }] };
  const sse = `data: ${JSON.stringify(payload)}\n\ndata: ${JSON.stringify(second)}\n\n`;
  let requestBody: any;
  let usage: number | undefined;
  const fetchImpl: typeof fetch = async (_url, init) => {
    requestBody = JSON.parse(String(init?.body));
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = new GeminiModelAdapter({
    apiKey: 'test-key',
    model: 'models/test-model',
    cachedContent: 'cachedContents/test',
    fetchImpl,
    onUsage: (value) => { usage = value.totalTokens; },
  });
  const frame: ScreenFrame = {
    frameId: 1,
    capturedAt: Date.now(),
    uiVersion: 1,
    semanticHash: 'hash',
    scene: { name: 'test', title: 'Test', elements: [{ id: 'deploy-button', label: 'Deploy', kind: 'button', rect: { x: 0, y: 0, width: 1, height: 1 } }] },
    media: { width: 1, height: 1, encoding: 'jpeg', data: new Uint8Array([1, 2, 3]) },
  };
  const intent: IntentState = { text: 'Deploy', final: true, revision: 1, updatedAt: Date.now() };
  const events = [];
  for await (const event of adapter.stream({ frame, intent, signal: new AbortController().signal })) events.push(event);
  const commands = events.filter((event) => event.type === 'command');
  assert.equal(commands.length, 1);
  assert.equal(commands[0].command.target, 'deploy-button');
  assert.equal(usage, 123);
  assert.equal(requestBody.cachedContent, 'cachedContents/test');
  assert.equal(requestBody.contents[0].parts[1].inlineData.mimeType, 'image/jpeg');
  assert.equal(requestBody.contents[0].parts[1].inlineData.data, 'AQID');
});

test('Gemini 3 defaults to low media and capability-aware thinking without a legacy budget', async () => {
  assert.equal(isGemini3Model('models/gemini-3.6-flash'), true);
  assert.equal(isGemini3Model('gemini-3-pro-preview'), true);
  assert.equal(isGemini3Model('gemini-30-flash'), false);
  assert.equal(isGemini3Model('gemini-2.5-flash'), false);

  const minimal = await captureGeminiRequest({ model: 'models/gemini-3.6-flash', thinkingBudget: 0 });
  assert.equal(minimal.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW');
  assert.deepEqual(minimal.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' });
  assert.equal('thinkingBudget' in minimal.generationConfig.thinkingConfig, false);

  const noMinimal = await captureGeminiRequest({ model: 'gemini-3.8-flash', thinkingBudget: 0 });
  assert.equal(noMinimal.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW');
  assert.deepEqual(noMinimal.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });

  const pro = await captureGeminiRequest({ model: 'gemini-3-pro-preview', thinkingBudget: 0 });
  assert.deepEqual(pro.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });

  const unknown = await captureGeminiRequest({ model: 'gemini-3-unlisted-alias', thinkingBudget: 0 });
  assert.equal(unknown.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW');
  assert.equal('thinkingConfig' in unknown.generationConfig, false, 'unknown aliases get no undocumented thinking default or legacy budget');
});

test('Gemini overrides never combine thinkingLevel with thinkingBudget', async () => {
  const overridden = await captureGeminiRequest({
    model: 'gemini-3.6-flash',
    thinkingBudget: 0,
    thinkingLevel: 'HIGH',
    mediaResolution: 'MEDIA_RESOLUTION_HIGH',
  });
  assert.equal(overridden.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_HIGH');
  assert.deepEqual(overridden.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH' });

  const legacy = await captureGeminiRequest({ model: 'gemini-2.5-flash', thinkingBudget: 0 });
  assert.equal('mediaResolution' in legacy.generationConfig, false);
  assert.deepEqual(legacy.generationConfig.thinkingConfig, { thinkingBudget: 0 });
  assert.throws(
    () => new GeminiModelAdapter({ apiKey: 'test-key', model: 'gemini-2.5-flash', thinkingLevel: 'LOW' }),
    /requires a Gemini 3\.x model/,
    'the API rejects thinkingLevel on earlier models, so the adapter must not send it',
  );
});

test('Gemini prompt filters by capability and the live executor allowlist', async () => {
  const body = await captureGeminiRequest();
  const promptText = body.contents[0].parts[0].text as string;
  const prompt = JSON.parse(promptText);
  assert.deepEqual(prompt.targets, [
    { id: 'deploy-button', label: 'Deploy', kind: 'button' },
    { id: 'alerts-toggle', label: 'Alerts', kind: 'toggle' },
  ]);
  assert.equal(promptText.includes('normalizedBounds'), false);
  assert.equal(promptText.includes('memory-key'), false);
  assert.equal(promptText.includes('memory-input'), false);
  assert.equal(promptText.includes('layout-pane'), false);
  assert.equal(promptText.includes('unknown-kind'), false);
  assert.equal(promptText.includes('empty-button'), false);

  // Regression: some UIA providers map every control to card. Kind-only
  // filtering then removes every target; the generic live allowlist must not.
  const genericCardElements: ScreenFrame['scene']['elements'] = [
    { id: 'primary-action', label: 'Primary action', kind: 'card', enabled: true, rect: { x: 0.2, y: 0.6, width: 0.07, height: 0.06 } },
    { id: 'disabled-action', label: 'Disabled action', kind: 'card', enabled: false, rect: { x: 0.2, y: 0.3, width: 0.07, height: 0.04 } },
    { id: 'secondary-action', label: 'Secondary action', kind: 'card', enabled: true, rect: { x: 0.3, y: 0.3, width: 0.07, height: 0.04 } },
    { id: 'zero-area-action', label: 'Zero area', kind: 'card', enabled: true, rect: { x: 0.3, y: 0.7, width: 0, height: 0.06 } },
    { id: 'layout-pane', label: 'Layout pane', kind: 'card', enabled: true, rect: { x: 0.2, y: 0.5, width: 0.2, height: 0.3 } },
    { id: 'name:', label: '', kind: 'card', enabled: true, rect: { x: 0.2, y: 0.2, width: 0.3, height: 0.5 } },
  ];
  const generic = await captureGeminiRequest(
    { allowedTargets: ['primary-action', 'disabled-action', 'secondary-action', 'zero-area-action'] },
    genericCardElements,
  );
  const genericPrompt = JSON.parse(generic.contents[0].parts[0].text);
  assert.deepEqual(genericPrompt.targets, [
    { id: 'primary-action', label: 'Primary action', kind: 'card' },
    { id: 'secondary-action', label: 'Secondary action', kind: 'card' },
  ]);

  const none = await captureGeminiRequest({ allowedTargets: [] });
  assert.deepEqual(JSON.parse(none.contents[0].parts[0].text).targets, [], 'an empty live allowlist must fail closed');
});

test('Deepgram keeps interim text non-executable and deduplicates utterance finals', () => {
  const stt = new DeepgramStt({ apiKey: 'test' });
  const updates: Array<{ text: string; final: boolean }> = [];
  stt.onTranscript = (update) => updates.push(update);
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'Open deploy' }] } }));
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'Open settings' }] } }));
  assert.deepEqual(updates.at(-1), { text: 'Open settings', final: false });
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: true, speech_final: false, channel: { alternatives: [{ transcript: 'Open settings' }] } }));
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'now' }] } }));
  assert.deepEqual(updates.at(-1), { text: 'Open settings now', final: true });
  const count = updates.length;
  stt.acceptMessage(JSON.stringify({ type: 'UtteranceEnd' }));
  assert.equal(updates.length, count, 'duplicate UtteranceEnd is suppressed');
  assert.ok(updates.slice(0, -1).every((update) => !update.final));

  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'Deploy' }] } }));
  assert.deepEqual(updates.at(-1), { text: 'Deploy', final: false }, 'a new utterance must not inherit the previous command');
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'Deploy' }] } }));
  assert.deepEqual(updates.at(-1), { text: 'Deploy', final: true });

  const beforeInterimOnlyEnd = updates.length;
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'unfinished hypothesis' }] } }));
  stt.acceptMessage(JSON.stringify({ type: 'UtteranceEnd' }));
  assert.equal(updates.length, beforeInterimOnlyEnd + 1, 'UtteranceEnd adds no executable update for interim-only speech');
  assert.equal(updates.at(-1)?.final, false);
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'Safe command' }] } }));
  assert.deepEqual(updates.at(-1), { text: 'Safe command', final: true }, 'discarded interim text must not leak into the next utterance');
});
