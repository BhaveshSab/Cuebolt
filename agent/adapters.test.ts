import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CONTROL_CHUNK_CHARS, ControlChunkAssembler, decodeFramePacket, encodeFramePacket, FRAME_HEADER_BYTES, MAX_CONTROL_MESSAGE_CHARS, splitControlMessage } from '../src/shared/realProtocol';
import type { IntentState, ScreenFrame } from '../src/engine/types';
import { DeepgramStt, deepgramConnectionUrl } from './DeepgramStt';
import { CommandStreamParser, GeminiModelAdapter, isGemini3Model, isOfficialVertexHostname, parseCommand, readSse, type GeminiAdapterOptions } from './GeminiModelAdapter';
import { RealAgentClient } from '../src/real/RealAgentClient';

async function captureGeminiRequest(
  options: Partial<GeminiAdapterOptions> = {},
  sceneElements?: ScreenFrame['scene']['elements'],
  accessibility?: 'ui-automation',
  intentText = 'Deploy',
  onRequest?: (url: string, init?: RequestInit) => void,
  sceneOverrides: Partial<ScreenFrame['scene']> = {},
): Promise<any> {
  let requestBody: any;
  const fetchImpl: typeof fetch = async (url, init) => {
    onRequest?.(String(url), init);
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
      accessibility,
      ...(accessibility === 'ui-automation' ? { accessibilityTruncated: false } : {}),
      ...sceneOverrides,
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
  const intent: IntentState = { text: intentText, final: true, revision: 1, updatedAt: Date.now() };
  for await (const _event of adapter.stream({ frame, intent, signal: new AbortController().signal })) {
    // Drain the empty mocked stream after capturing its request.
  }
  assert.ok(requestBody, 'fetch should receive a request body');
  return requestBody;
}

test('Gemini instructions require wait for stray speech but preserve clear indirect commands', async () => {
  for (const model of ['gemini-3.5-flash-lite', 'legacy-model']) {
    const body = await captureGeminiRequest({ model }, undefined, 'ui-automation', 'And that is');
    const system = body.systemInstruction.parts[0].text as string;
    for (const phrase of [
      'conversational',
      'incomplete',
      'filler',
      'stray or background speech',
      'noise',
      'few targets',
      'Press the first digit.',
      'unambiguously identifies one listed target',
      '{"op":"wait"}',
    ]) assert.ok(system.includes(phrase), `${model} prompt is missing ${phrase}`);
    assert.match(body.contents[0].parts[0].text, /instruction="And that is"/);
  }
});

test('strict wait parses as non-spatial output and rejects unsupported fields', () => {
  const wait = parseCommand({ op: 'wait' }, 1, { strict: true });
  assert.equal(wait.type, 'wait');
  assert.equal(wait.target, undefined);
  assert.equal(wait.frameSensitive, false);
  assert.throws(() => parseCommand({ op: 'wait', id: 1 }, 2, { strict: true }), /Unsupported command field/);
});

test('a mocked valid indirect command retains exact prompted-ID mapping', async () => {
  const elements: ScreenFrame['scene']['elements'] = [
    { id: 'executor-first', uiaId: 'identity-first', compactId: 7, label: 'One', kind: 'button', controlType: 'Button', enabled: true, rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 } },
    { id: 'executor-second', uiaId: 'identity-second', compactId: 9, label: 'Two', kind: 'button', controlType: 'Button', enabled: true, rect: { x: 0.4, y: 0.1, width: 0.2, height: 0.1 } },
  ];
  let requests = 0;
  let body: any;
  const fetchImpl: typeof fetch = async (_url, init) => {
    requests += 1;
    body = JSON.parse(String(init?.body));
    const payload = { candidates: [{ content: { parts: [{ text: '{"op":"click","id":"7"}' }] } }] };
    return new Response(`data: ${JSON.stringify(payload)}\n\n`, { status: 200 });
  };
  const adapter = new GeminiModelAdapter({
    apiKey: 'test',
    model: 'gemini-3.5-flash-lite',
    allowedTargets: ['identity-first', 'identity-second'],
    fetchImpl,
  });
  const frame: ScreenFrame = {
    frameId: 1,
    capturedAt: 1,
    uiVersion: 1,
    semanticHash: 'hash',
    scene: { name: 'generic', title: 'Generic', accessibility: 'ui-automation', accessibilityTruncated: false, elements },
  };
  const intent: IntentState = { text: 'Press the first digit.', final: true, revision: 1, updatedAt: 1 };
  const events = [];
  for await (const event of adapter.stream({ frame, intent, signal: new AbortController().signal })) events.push(event);
  const commands = events.filter((event) => event.type === 'command');
  assert.equal(requests, 1);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].type, 'command');
  if (commands[0].type === 'command') {
    assert.equal(commands[0].command.type, 'click');
    assert.equal(commands[0].command.target, 'executor-first');
  }
  assert.match(body.contents[0].parts[0].text, /Press the first digit\./);
  assert.match(body.systemInstruction.parts[0].text, /clear indirect command/);
  adapter.close();
});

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

test('compact coordinate clicks remain diagnostic drafts, never executable native input', () => {
  const coordinateOnly = parseCommand({ op: 'click', xy: [10, 20] }, 1);
  const idAndCoordinates = parseCommand({ op: 'click', id: 1, xy: [10, 20] }, 2);
  assert.equal(coordinateOnly.target, undefined);
  assert.equal(idAndCoordinates.target, '1');
  assert.deepEqual(idAndCoordinates.xy, [10, 20]);
});

test('command parser rejects malformed and incomplete executable output', () => {
  const malformed = new CommandStreamParser();
  assert.throws(() => malformed.push('{not-json}'), /malformed JSON/);
  const incomplete = new CommandStreamParser();
  incomplete.push('{"type":"click","target":"x"');
  assert.throws(() => incomplete.flush(), /incomplete/);
  assert.throws(() => parseCommand({ type: 'click' }, 1), /requires a compact target id/);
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
  const timings: any[] = [];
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
    onTiming: (timing) => timings.push(timing),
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
  assert.equal(timings.at(-1).mediaIncluded, true);
  assert.equal(timings.at(-1).mediaBytes, 3);
  assert.equal(timings.at(-1).mediaMimeType, 'image/jpeg');
  assert.equal(timings.at(-1).mediaSha256, createHash('sha256').update(Buffer.from([1, 2, 3])).digest('hex'));
});

test('early Gemini stream termination cancels the body and is not recorded as successful completion', async () => {
  let bodyCancelled = false;
  const timings: any[] = [];
  const fetchImpl: typeof fetch = async () => {
    const payload = { candidates: [{ content: { parts: [{ text: '{"type":"wait"}' }] } }] };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
        // Deliberately keep the response open until the consumer cancels it.
      },
      cancel() { bodyCancelled = true; },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = new GeminiModelAdapter({
    apiKey: 'test-key', model: 'test-model', fetchImpl,
    onTiming: (timing) => timings.push(timing),
  });
  const frame: ScreenFrame = {
    frameId: 1, capturedAt: 1, uiVersion: 1, semanticHash: 'hash',
    scene: {
      name: 'test', title: 'Test',
      elements: [{ id: 'one', label: 'One', kind: 'button', rect: { x: 0, y: 0, width: 1, height: 1 } }],
    },
  };
  const iterator = adapter.stream({
    frame,
    intent: { text: 'One', final: true, revision: 1, updatedAt: 1 },
    signal: new AbortController().signal,
  });
  const first = await iterator.next();
  assert.equal(first.done, false);
  assert.equal(first.value.type, 'delta');
  await iterator.return(undefined);
  assert.equal(bodyCancelled, true);
  assert.equal(timings.at(-1).firstTokenAt !== undefined, true);
  assert.equal(timings.at(-1).streamCompletedAt, undefined);
  assert.equal(timings.at(-1).streamDurationMs, undefined);
  assert.equal(timings.at(-1).error, undefined);
  assert.equal(timings.at(-1).finalStatus, 'aborted');
  adapter.close();
});

test('Gemini 3 defaults to low media and capability-aware thinking without a legacy budget', async () => {
  assert.equal(isGemini3Model('models/gemini-3.6-flash'), true);
  assert.equal(isGemini3Model('gemini-3-pro-preview'), true);
  assert.equal(isGemini3Model('gemini-30-flash'), false);
  assert.equal(isGemini3Model('gemini-2.5-flash'), false);

  const minimal = await captureGeminiRequest({ model: 'models/gemini-3.6-flash', thinkingBudget: 0 });
  assert.equal(minimal.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW');
  assert.deepEqual(minimal.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL', includeThoughts: false });
  assert.equal(minimal.generationConfig.maxOutputTokens, 512, 'non-Flash-Lite models retain their prior output budget');
  assert.equal('thinkingBudget' in minimal.generationConfig.thinkingConfig, false);

  const noMinimal = await captureGeminiRequest({ model: 'gemini-3.8-flash', thinkingBudget: 0 });
  assert.equal(noMinimal.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW');
  assert.deepEqual(noMinimal.generationConfig.thinkingConfig, { thinkingLevel: 'LOW', includeThoughts: false });

  const pro = await captureGeminiRequest({ model: 'gemini-3-pro-preview', thinkingBudget: 0 });
  assert.deepEqual(pro.generationConfig.thinkingConfig, { thinkingLevel: 'LOW', includeThoughts: false });

  const unknown = await captureGeminiRequest({ model: 'gemini-3-unlisted-alias', thinkingBudget: 0 });
  assert.equal(unknown.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW');
  assert.equal('thinkingConfig' in unknown.generationConfig, false, 'unknown aliases get no undocumented thinking default or legacy budget');
});

test('Flash Lite alone receives the compact 48-token default and 64-token ceiling', async () => {
  const flashLite = await captureGeminiRequest({ model: 'gemini-3.5-flash-lite' });
  assert.equal(flashLite.generationConfig.maxOutputTokens, 48);
  const explicit = await captureGeminiRequest({ model: 'gemini-3.5-flash-lite', maxOutputTokens: 64 });
  assert.equal(explicit.generationConfig.maxOutputTokens, 64);
  assert.throws(() => new GeminiModelAdapter({ apiKey: 'test', model: 'gemini-3.5-flash-lite', maxOutputTokens: 65 }), /1 to 64/);
  const other = await captureGeminiRequest({ model: 'gemini-3.6-flash', maxOutputTokens: 512 });
  assert.equal(other.generationConfig.maxOutputTokens, 512);
  const prefixed = await captureGeminiRequest({ model: 'MODELS/GEMINI-3.5-FLASH-LITE' });
  assert.equal(prefixed.generationConfig.maxOutputTokens, 48, 'the optional models/ prefix and model case are normalized');
  const similarlyNamed = await captureGeminiRequest({ model: 'gemini-3.5-flash-lite-preview' });
  assert.equal(similarlyNamed.generationConfig.maxOutputTokens, 512, 'only the exact Flash Lite id receives the compact cap');
  assert.throws(() => new GeminiModelAdapter({ apiKey: 'test', model: 'gemini-3.6-flash', maxOutputTokens: 0 }), /1 to 512/);
  assert.throws(() => new GeminiModelAdapter({ apiKey: 'test', model: 'gemini-3.6-flash', maxOutputTokens: 513 }), /1 to 512/);
  assert.throws(() => new GeminiModelAdapter({ apiKey: 'test', model: 'gemini-3.6-flash', maxOutputTokens: 1.5 }), /1 to 512/);
});

test('Vertex regional URL, publisher path, auth, and Priority headers stay on official origins', async () => {
  assert.equal(isOfficialVertexHostname('us-central1-aiplatform.googleapis.com'), true);
  assert.equal(isOfficialVertexHostname('aiplatform.us.rep.googleapis.com'), true);
  assert.equal(isOfficialVertexHostname('us-aiplatform.googleapis.com'), false);
  assert.equal(isOfficialVertexHostname('eu-aiplatform.googleapis.com'), false);
  assert.equal(isOfficialVertexHostname('aiplatform.example.com'), false);
  let requestUrl: URL | undefined;
  let requestHeaders: Headers | undefined;
  const vertexBody = await captureGeminiRequest({
    apiKey: '',
    accessToken: 'oauth-token',
    baseUrl: 'https://us-central1-aiplatform.googleapis.com',
    vertexProject: 'example-project',
    priorityPayGo: true,
    priorityOnly: true,
  }, undefined, undefined, 'Deploy', (url, init) => {
    requestUrl = new URL(url);
    requestHeaders = new Headers(init?.headers);
  });
  assert.ok(requestUrl);
  assert.equal(requestUrl.hostname, 'us-central1-aiplatform.googleapis.com');
  assert.equal(requestUrl.pathname, '/v1/projects/example-project/locations/us-central1/publishers/google/models/gemini-3.6-flash:streamGenerateContent');
  assert.equal(requestUrl.searchParams.get('alt'), 'sse');
  assert.equal(requestHeaders?.get('authorization'), 'Bearer oauth-token');
  assert.equal(requestHeaders?.get('x-goog-api-key'), null);
  assert.equal(requestHeaders?.get('x-vertex-ai-llm-shared-request-type'), 'priority');
  assert.equal(requestHeaders?.get('x-vertex-ai-llm-request-type'), 'shared');
  assert.equal(vertexBody.generationConfig.responseMimeType, 'application/json');
  assert.ok(Array.isArray(vertexBody.generationConfig.responseSchema.anyOf));
  assert.equal(vertexBody.generationConfig.responseFormat, undefined);
  await assert.rejects(
    captureGeminiRequest({ baseUrl: 'https://example.invalid', priorityPayGo: true }),
    /supported only by the official Vertex endpoint/,
  );
  await assert.rejects(
    captureGeminiRequest({
      apiKey: '', accessToken: 'oauth-token',
      baseUrl: 'https://asia-south1-aiplatform.googleapis.com',
      vertexProject: 'example-project', vertexLocation: 'us-central1',
    }),
    /conflicts with GEMINI_BASE_URL region asia-south1/,
    'a regional hostname and conflicting explicit location must never be combined',
  );
});

test('Gemini overrides never combine thinkingLevel with thinkingBudget', async () => {
  const overridden = await captureGeminiRequest({
    model: 'gemini-3.6-flash',
    thinkingBudget: 0,
    thinkingLevel: 'HIGH',
    mediaResolution: 'MEDIA_RESOLUTION_HIGH',
  });
  assert.equal(overridden.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_HIGH');
  assert.deepEqual(overridden.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH', includeThoughts: false });

  const legacy = await captureGeminiRequest({ model: 'gemini-2.5-flash', thinkingBudget: 0 });
  assert.equal('mediaResolution' in legacy.generationConfig, false);
  assert.deepEqual(legacy.generationConfig.thinkingConfig, { thinkingBudget: 0, includeThoughts: false });
  assert.equal(legacy.generationConfig.responseMimeType, undefined);
  assert.equal(legacy.generationConfig.responseSchema, undefined);
  assert.equal(legacy.generationConfig.responseFormat, undefined);
  assert.throws(
    () => new GeminiModelAdapter({ apiKey: 'test-key', model: 'gemini-2.5-flash', thinkingLevel: 'LOW' }),
    /requires a Gemini 3\.x model/,
    'the API rejects thinkingLevel on earlier models, so the adapter must not send it',
  );
});

test('Gemini prompt filters by capability and the live executor allowlist', async () => {
  const body = await captureGeminiRequest();
  const promptText = body.contents[0].parts[0].text as string;
  assert.match(promptText, /deploy-button\|btn\|Deploy/);
  assert.match(promptText, /alerts-toggle\|toggle\|Alerts/);
  assert.equal(promptText.includes('normalizedBounds'), false);
  assert.equal(promptText.includes('rect'), false);
  assert.equal(promptText.includes('memory-key'), false);
  assert.equal(promptText.includes('memory-input'), false);
  assert.equal(promptText.includes('layout-pane'), false);
  assert.equal(promptText.includes('unknown-kind'), false);
  assert.equal(promptText.includes('empty-button'), false);

  // Regression: some legacy UIA providers map every control to card and expose
  // no real metadata. The exact live allowlist still retains those controls.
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
  const genericPrompt = generic.contents[0].parts[0].text as string;
  assert.match(genericPrompt, /primary-action\|ctrl\|Primary action/);
  assert.match(genericPrompt, /secondary-action\|ctrl\|Secondary action/);
  assert.equal(genericPrompt.includes('disabled-action'), false);
  assert.equal(genericPrompt.includes('zero-area-action'), false);
  assert.equal(genericPrompt.includes('layout-pane'), false);

  const none = await captureGeminiRequest({ allowedTargets: [] });
  assert.match(none.contents[0].parts[0].text, /targets=0;omitted=0/, 'an empty live allowlist must fail closed');
});

test('clean labeled UIA routes to text for small dialogs and large target sets', async () => {
  const elements: ScreenFrame['scene']['elements'] = Array.from({ length: 6 }, (_, index) => ({
    id: String(index + 1),
    compactId: index + 1,
    uiaId: `native-${index}`,
    label: index === 0 ? 'Deploy' : `Control ${index}`,
    kind: 'button' as const,
    controlType: 'Button',
    controlPatterns: ['InvokePattern'],
    enabled: true,
    rect: { x: (index % 3) * 0.2, y: Math.floor(index / 3) * 0.2, width: 0.1, height: 0.1 },
  }));
  const allowedTargets = elements.map((element) => element.uiaId!);
  let lastBody: any;
  for (const count of [1, 2, 5, 6]) {
    const timings: any[] = [];
    const body = await captureGeminiRequest(
      { model: 'gemini-3.5-flash-lite', allowedTargets, onTiming: (timing) => { timings.push(timing); } },
      elements.slice(0, count),
      'ui-automation',
    );
    const timing = timings.at(-1);
    assert.ok(timing);
    assert.equal(body.contents[0].parts.length, 1, `${count} clean targets must not force JPEG`);
    assert.equal(body.generationConfig.mediaResolution, undefined);
    assert.equal(timing.route, 'text');
    assert.equal(timing.mediaIncluded, false);
    assert.equal(timing.needVision, false);
    assert.equal(timing.intentRequiresVision, false);
    assert.equal(timing.visionReason, 'clean');
    assert.equal(timing.visionRetry, false);
    assert.equal(timing.promptTargetCount, count);
    assert.equal(timing.promptEligibleCount, count);
    assert.equal(timing.promptOmittedCount, 0);
    lastBody = body;
  }
  assert.equal(lastBody.generationConfig.maxOutputTokens, 48);
  assert.deepEqual(lastBody.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL', includeThoughts: false });
  const prompt = lastBody.contents[0].parts[0].text as string;
  assert.match(prompt, /1\|btn\|Deploy/);
  assert.equal(prompt.includes('native-'), false);
  assert.equal(prompt.includes('rect'), false);
  assert.equal(prompt.includes('centerX'), false);
});

test('visual intent and missing, truncated, unverified, unlabeled, empty, or ambiguous UIA retain vision', async () => {
  const elements: ScreenFrame['scene']['elements'] = Array.from({ length: 3 }, (_, index) => ({
    id: String(index + 1), compactId: index + 1, uiaId: `native-${index}`,
    label: index === 0 ? 'Deploy' : `Control ${index}`, kind: 'button' as const,
    controlType: 'Button', controlPatterns: ['InvokePattern'], enabled: true,
    rect: { x: index * 0.25, y: 0.1, width: 0.1, height: 0.1 },
  }));
  const allowedTargets = elements.map((element) => element.uiaId!);
  const assertVision = async (
    name: string,
    sceneElements: ScreenFrame['scene']['elements'],
    accessibility: 'ui-automation' | undefined,
    intent: string,
    reason: string,
    intentRequiresVision: boolean,
    sceneOverrides: Partial<ScreenFrame['scene']> = {},
  ) => {
    const timings: any[] = [];
    const body = await captureGeminiRequest(
      { model: 'gemini-3.5-flash-lite', allowedTargets, onTiming: (timing) => { timings.push(timing); } },
      sceneElements,
      accessibility,
      intent,
      undefined,
      sceneOverrides,
    );
    const timing = timings.at(-1);
    assert.ok(timing, name);
    assert.equal(body.contents[0].parts.length, 2, name);
    assert.equal(body.contents[0].parts[1].inlineData.mimeType, 'image/jpeg', name);
    assert.equal(body.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW', name);
    assert.equal(timing.route, 'vision', name);
    assert.equal(timing.mediaIncluded, true, name);
    assert.equal(timing.needVision, true, name);
    assert.equal(timing.intentRequiresVision, intentRequiresVision, name);
    assert.equal(timing.visionReason, reason, name);
    assert.equal(timing.visionRetry, false, name);
  };

  await assertVision('color/position cue', elements.slice(0, 2), 'ui-automation', 'Click the red icon at the top right', 'intent-visual-cue', true);
  await assertVision('chart cue', elements.slice(0, 2), 'ui-automation', 'Read the chart', 'intent-visual-cue', true);
  await assertVision('screenshot cue', elements.slice(0, 2), 'ui-automation', 'Take a screenshot', 'intent-visual-cue', true);
  await assertVision('missing UIA', elements.slice(0, 2), undefined, 'Deploy', 'missing', false);
  await assertVision('truncated UIA', elements.slice(0, 2), 'ui-automation', 'Deploy', 'truncated', false, { accessibilityTruncated: true });
  await assertVision('unverified UIA', elements.slice(0, 2), 'ui-automation', 'Deploy', 'unverified', false, { accessibilityTruncated: undefined });
  await assertVision('unlabeled UIA', [elements[0], { ...elements[1], label: '!!!' }], 'ui-automation', 'Deploy', 'unlabeled', false);
  await assertVision('empty UIA', [], 'ui-automation', 'Deploy', 'no-eligible-targets', false);
  await assertVision('ambiguous UIA', [elements[0], { ...elements[1], label: ' deploy ' }], 'ui-automation', 'Deploy', 'ambiguous', false);

  const neverTimings: any[] = [];
  const never = await captureGeminiRequest(
    { model: 'gemini-3.5-flash-lite', allowedTargets, mediaMode: 'never', onTiming: (timing) => { neverTimings.push(timing); } },
    elements.slice(0, 1),
    'ui-automation',
    'Click the red icon',
  );
  assert.equal(never.contents[0].parts.length, 1, 'explicit mediaMode=never remains an override');
  assert.equal(neverTimings.at(-1).route, 'text');
  assert.equal(neverTimings.at(-1).needVision, true);
  assert.equal(neverTimings.at(-1).intentRequiresVision, true);
  assert.equal(neverTimings.at(-1).visionReason, 'media-mode-never');

  const poorNeverTimings: any[] = [];
  const poorNever = await captureGeminiRequest(
    { model: 'gemini-3.5-flash-lite', allowedTargets, mediaMode: 'never', onTiming: (timing) => { poorNeverTimings.push(timing); } },
    [{ ...elements[0], label: '!!!' }],
    'ui-automation',
    'Deploy',
  );
  assert.equal(poorNever.contents[0].parts.length, 1);
  assert.equal(poorNeverTimings.at(-1).needVision, true, 'overridden vision demand remains visible');
  assert.equal(poorNeverTimings.at(-1).intentRequiresVision, false);
  assert.equal(poorNeverTimings.at(-1).visionReason, 'media-mode-never');
});

test('compact universal schema parses diagnostic operations without trusting model routing metadata', () => {
  const command = parseCommand({ op: 'click', id: 12, xy: [500, 320], route: 'vision', requestId: 'spoof', origin: 'local' }, 1);
  assert.equal(command.target, '12');
  assert.deepEqual(command.xy, [500, 320]);
  assert.equal(command.route, undefined);
  assert.equal(command.requestId, undefined);
  assert.equal(command.origin, 'model');
  assert.equal(command.frameSensitive, true);
  assert.equal(parseCommand({ op: 'hotkey', keys: ['Ctrl', 'L'] }, 2).type, 'hotkey');
  assert.equal(parseCommand({ op: 'need_vision' }, 3).type, 'need_vision');
  assert.throws(() => parseCommand({ op: 'shell', id: 1 }, 4), /allowlisted/);
});

test('Gemini 3 strict compact mapping rejects invented ordinals and unsupported fields', async (t) => {
  const elements: ScreenFrame['scene']['elements'] = [
    {
      id: '12', compactId: 12, uiaId: 'native-alpha', label: 'Alpha', kind: 'button',
      controlType: 'Button', controlPatterns: ['InvokePattern'], enabled: true,
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
    },
    {
      id: '37', compactId: 37, uiaId: 'native-beta', label: 'Beta', kind: 'button',
      controlType: 'Button', controlPatterns: ['InvokePattern'], enabled: true,
      rect: { x: 0.5, y: 0.1, width: 0.2, height: 0.1 },
    },
  ];
  const frame: ScreenFrame = {
    frameId: 1, capturedAt: 1, uiVersion: 1, semanticHash: 'hash',
    scene: {
      name: 'generic', title: 'Generic', accessibility: 'ui-automation',
      accessibilityTruncated: false, elements,
    },
    media: { width: 10, height: 10, encoding: 'jpeg', data: new Uint8Array([1, 2, 3]) },
  };
  const intent: IntentState = { text: 'Alpha', final: true, revision: 1, updatedAt: 1 };
  const responses = ['{"op":"click","id":12}', '{"op":"click","id":"37"}'];
  const bodies: any[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const text = responses.shift();
    assert.ok(text, 'unexpected Gemini request');
    const payload = { candidates: [{ content: { parts: [{ text }] } }] };
    return new Response(`data: ${JSON.stringify(payload)}\n\n`, { status: 200 });
  };
  const adapter = new GeminiModelAdapter({
    apiKey: 'test', model: 'gemini-3.5-flash-lite',
    allowedTargets: ['native-alpha', 'native-beta'], fetchImpl,
  });
  t.after(() => adapter.close());
  const drain = async () => {
    const events: any[] = [];
    for await (const event of adapter.stream({ frame, intent, signal: new AbortController().signal })) {
      events.push(event);
    }
    return events;
  };

  // Numeric and string JSON representations normalize only when the exact ID
  // was emitted in this prompt. Native compact IDs need not be 1..N.
  const numericEvents = await drain();
  assert.equal(numericEvents.find((event) => event.type === 'command')?.command.target, '12');
  const stringEvents = await drain();
  assert.equal(stringEvents.find((event) => event.type === 'command')?.command.target, '37');

  const invalidResponses: Array<[string, RegExp]> = [
    ['{"op":"click","id":1}', /not present in this prompt/i],
    ['{"op":"click","id":"2"}', /not present in this prompt/i],
    ['{"op":"click","id":"native-alpha"}', /not present in this prompt/i],
    ['{"op":"click","id":"12","xy":[10,20]}', /unsupported command field/i],
    ['{"op":"click","id":"12","label":"Alpha"}', /unsupported command field/i],
    ['{"type":"click","target":"12"}', /strict.*op/i],
    ['{"op":"__proto__"}', /not allowlisted/i],
  ];
  for (const [text, error] of invalidResponses) {
    responses.push(text);
    const events: any[] = [];
    let rejection: unknown;
    try {
      for await (const event of adapter.stream({ frame, intent, signal: new AbortController().signal })) {
        events.push(event);
      }
    } catch (caught) {
      rejection = caught;
    }
    assert.ok(rejection instanceof Error, text);
    assert.match(rejection.message, error, text);
    assert.equal(events.some((event) => event.type === 'command'), false, `${text} must not reach the engine`);
  }

  const body = bodies[0];
  const prompt = body.contents[0].parts[0].text as string;
  assert.match(prompt, /12\|btn\|Alpha/);
  assert.match(prompt, /37\|btn\|Beta/);
  assert.equal(prompt.includes('native-alpha'), false);
  assert.equal(JSON.stringify(body.systemInstruction).includes('xy'), false);
  assert.equal(body.generationConfig.responseSchema, undefined);
  const format = body.generationConfig.responseFormat;
  assert.equal(format.text.mimeType, 'APPLICATION_JSON');
  const schema = format.text.schema;
  assert.deepEqual(schema.anyOf.map((branch: any) => branch.properties.op.enum[0]), [
    'click', 'wait', 'screenshot', 'need_vision',
  ]);
  const click = schema.anyOf[0];
  assert.deepEqual([...click.properties.id.enum].sort(), ['12', '37']);
  assert.deepEqual(click.required, ['op', 'id']);
  for (const branch of schema.anyOf) assert.equal(branch.additionalProperties, false);

  const mappedElements = elements.map((element, index) => ({
    ...element,
    id: index === 0 ? 'frame-alpha' : 'frame-beta',
  }));
  const mappedFrame: ScreenFrame = {
    ...frame,
    scene: { ...frame.scene, elements: mappedElements },
  };
  const mappedAdapter = new GeminiModelAdapter({
    apiKey: 'test', model: 'gemini-3.5-flash-lite',
    allowedTargets: ['native-alpha', 'native-beta'], fetchImpl,
  });
  t.after(() => mappedAdapter.close());
  const drainMapped = async (currentFrame: ScreenFrame) => {
    const mappedEvents: any[] = [];
    for await (const event of mappedAdapter.stream({ frame: currentFrame, intent, signal: new AbortController().signal })) {
      mappedEvents.push(event);
    }
    return mappedEvents;
  };
  responses.push('{"op":"click","id":"12"}');
  const mappedEvents = await drainMapped(mappedFrame);
  assert.equal(
    mappedEvents.find((event) => event.type === 'command')?.command.target,
    'frame-alpha',
    'a separate compactId maps only to the unique executor frame identity',
  );

  const duplicateFrame: ScreenFrame = {
    ...mappedFrame,
    scene: {
      ...mappedFrame.scene,
      elements: [mappedElements[0], { ...mappedElements[1], compactId: 12 }],
    },
  };
  responses.push('{"op":"click","id":"12"}');
  await assert.rejects(drainMapped(duplicateFrame), /ambiguous/i);

  const duplicateIdentityFrame: ScreenFrame = {
    ...mappedFrame,
    scene: {
      ...mappedFrame.scene,
      elements: [mappedElements[0], { ...mappedElements[1], uiaId: 'native-alpha' }],
    },
  };
  responses.push('{"op":"click","id":"37"}');
  await assert.rejects(drainMapped(duplicateIdentityFrame), /unique allowlisted UIA identity/i);
});

test('Gemini 3 strict mapping retains only exact legacy original-ID fallbacks', async (t) => {
  const elements: ScreenFrame['scene']['elements'] = ['legacy-alpha', 'legacy-beta'].map((id, index) => ({
    id, uiaId: id, label: index === 0 ? 'Alpha' : 'Beta', kind: 'button' as const,
    controlType: 'Button', controlPatterns: ['InvokePattern'], enabled: true,
    rect: { x: index * 0.4 + 0.1, y: 0.1, width: 0.2, height: 0.1 },
  }));
  const frame: ScreenFrame = {
    frameId: 1, capturedAt: 1, uiVersion: 1, semanticHash: 'hash',
    scene: {
      name: 'generic', title: 'Generic', accessibility: 'ui-automation',
      accessibilityTruncated: false, elements,
    },
    media: { width: 10, height: 10, encoding: 'jpeg', data: new Uint8Array([1, 2, 3]) },
  };
  const responses = ['{"op":"click","id":"legacy-beta"}', '{"op":"click","id":1}'];
  const bodies: any[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const text = responses.shift();
    assert.ok(text, 'unexpected Gemini request');
    const payload = { candidates: [{ content: { parts: [{ text }] } }] };
    return new Response(`data: ${JSON.stringify(payload)}\n\n`, { status: 200 });
  };
  const adapter = new GeminiModelAdapter({
    apiKey: 'test', model: 'gemini-3.5-flash-lite',
    allowedTargets: ['legacy-alpha', 'legacy-beta'], fetchImpl,
  });
  t.after(() => adapter.close());
  const input = {
    frame,
    intent: { text: 'Beta', final: true, revision: 1, updatedAt: 1 },
    signal: new AbortController().signal,
  };
  const events: any[] = [];
  for await (const event of adapter.stream(input)) events.push(event);
  assert.equal(events.find((event) => event.type === 'command')?.command.target, 'legacy-beta');
  const click = bodies[0].generationConfig.responseFormat.text.schema.anyOf[0];
  assert.deepEqual([...click.properties.id.enum].sort(), ['legacy-alpha', 'legacy-beta']);

  const invalid = async () => {
    for await (const _event of adapter.stream({ ...input, signal: new AbortController().signal })) {
      // The invented ordinal must fail before becoming an executor command.
    }
  };
  await assert.rejects(invalid(), /not present in this prompt/i);
});

test('need_vision retries once with media and exports route, TTFT, and provider token usage', async () => {
  const elements: ScreenFrame['scene']['elements'] = Array.from({ length: 6 }, (_, index) => ({
    id: String(index + 1), compactId: index + 1, uiaId: `native-${index}`,
    label: index === 0 ? 'Deploy' : `Control ${index}`, kind: 'button' as const,
    controlType: 'Button', controlPatterns: ['InvokePattern'], enabled: true,
    rect: { x: (index % 3) * 0.2, y: Math.floor(index / 3) * 0.2, width: 0.1, height: 0.1 },
  }));
  const frame: ScreenFrame = {
    frameId: 1, capturedAt: Date.now(), uiVersion: 1, semanticHash: 'hash',
    scene: { name: 'generic', title: 'Generic', accessibility: 'ui-automation', accessibilityTruncated: false, elements },
    media: { width: 10, height: 10, encoding: 'jpeg', data: new Uint8Array([1, 2, 3]) },
  };
  const intent: IntentState = { text: 'Deploy', final: true, revision: 1, updatedAt: Date.now() };
  const bodies: any[] = [];
  const timings: any[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const text = bodies.length === 1 ? '{"op":"need_vision"}' : '{"op":"click","id":1}';
    const payload = {
      candidates: [{ content: { parts: [{ text }] } }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 0, totalTokenCount: 120 },
    };
    return new Response(`data: ${JSON.stringify(payload)}\n\n`, { status: 200 });
  };
  const adapter = new GeminiModelAdapter({
    apiKey: 'test', model: 'gemini-3.5-flash-lite', allowedTargets: elements.map((element) => element.uiaId!),
    fetchImpl, onTiming: (timing) => timings.push(timing),
  });
  const events = [];
  for await (const event of adapter.stream({ frame, intent, signal: new AbortController().signal })) events.push(event);
  const commands = events.filter((event) => event.type === 'command');
  assert.equal(commands.length, 1);
  assert.equal(commands[0].command.target, '1');
  assert.equal(commands[0].command.route, 'vision');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].contents[0].parts.length, 1);
  assert.equal(bodies[1].contents[0].parts.length, 2);
  const finalTimings = new Map(timings.map((timing) => [timing.requestId, timing]));
  assert.equal(finalTimings.size, 2);
  const orderedTimings = [...finalTimings.values()];
  for (const timing of orderedTimings) {
    assert.equal(typeof timing.ttftMs, 'number');
    assert.equal(timing.usage.thoughtsTokenCount, 0);
    assert.equal(Object.hasOwn(timing.usage, 'thoughtsTokenCount'), true, 'provider zero must remain present');
    assert.equal(timing.usage.thoughtsTokenCountDerived, false);
    assert.equal(timing.usage.candidatesTokenCount, 20);
  }
  assert.equal(orderedTimings[0].route, 'text');
  assert.equal(orderedTimings[0].mediaIncluded, false);
  assert.equal(orderedTimings[0].needVision, true);
  assert.equal(orderedTimings[0].intentRequiresVision, false);
  assert.equal(orderedTimings[0].visionReason, 'clean');
  assert.equal(orderedTimings[0].visionRetry, false);
  assert.equal(orderedTimings[0].streamCompletedAt, undefined, 'escalation cancels the text body before EOF');
  assert.equal(orderedTimings[1].route, 'vision');
  assert.equal(orderedTimings[1].mediaIncluded, true);
  assert.equal(orderedTimings[1].needVision, true);
  assert.equal(orderedTimings[1].intentRequiresVision, false);
  assert.equal(orderedTimings[1].visionReason, 'model-requested');
  assert.equal(orderedTimings[1].visionRetry, true);
  assert.equal(typeof orderedTimings[1].streamCompletedAt, 'number');
  assert.deepEqual(orderedTimings.map((timing) => timing.route).sort(), ['text', 'vision']);

  adapter.prewarm({ frame, intent: { ...intent, final: false }, signal: new AbortController().signal });
  const changedFrame: ScreenFrame = {
    ...frame,
    frameId: 2,
    uiVersion: 2,
    // Deliberately retain the hash: uiVersion is also part of cache identity.
    semanticHash: frame.semanticHash,
    scene: {
      ...frame.scene,
      elements: elements.map((element, index) => ({ ...element, label: `Fresh ${index}` })),
    },
  };
  for await (const _event of adapter.stream({
    frame: changedFrame,
    intent: { ...intent, text: 'Fresh 5', revision: 2 },
    signal: new AbortController().signal,
  })) {
    // Drain the third mocked request.
  }
  assert.equal(bodies.length, 3);
  const changedPrompt = bodies[2].contents[0].parts[0].text as string;
  assert.match(changedPrompt, /Fresh 5/, 'a new UI version must rebuild candidates even when the hash is unchanged');
  assert.equal(changedPrompt.includes('Deploy'), false);
  adapter.close();
});

test('vision escalation is capped per intent/UI epoch and omitted thoughts stay absent', async () => {
  const elements: ScreenFrame['scene']['elements'] = Array.from({ length: 2 }, (_, index) => ({
    id: String(index + 1), compactId: index + 1, uiaId: `native-${index}`,
    label: index === 0 ? 'Deploy' : 'Cancel', kind: 'button' as const,
    controlType: 'Button', controlPatterns: ['InvokePattern'], enabled: true,
    rect: { x: index * 0.3, y: 0.1, width: 0.1, height: 0.1 },
  }));
  const frame: ScreenFrame = {
    frameId: 1, capturedAt: 1, uiVersion: 1, semanticHash: 'hash',
    scene: { name: 'generic', title: 'Generic', accessibility: 'ui-automation', accessibilityTruncated: false, elements },
    media: { width: 10, height: 10, encoding: 'jpeg', data: new Uint8Array([1, 2, 3]) },
  };
  const intent: IntentState = { text: 'Deploy', final: true, revision: 7, updatedAt: 1 };
  const bodies: any[] = [];
  const timings: any[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const payload = {
      candidates: [{ content: { parts: [{ text: '{"op":"need_vision"}' }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1, totalTokenCount: 11 },
    };
    return new Response(`data: ${JSON.stringify(payload)}\n\n`, { status: 200 });
  };
  const adapter = new GeminiModelAdapter({
    apiKey: 'test', model: 'gemini-3.5-flash-lite', allowedTargets: elements.map((element) => element.uiaId!),
    fetchImpl, onTiming: (timing) => { timings.push(timing); },
  });
  const drain = async (currentFrame = frame) => {
    for await (const _event of adapter.stream({ frame: currentFrame, intent, signal: new AbortController().signal })) {
      // Drain each bounded stream.
    }
  };
  await drain();
  assert.equal(bodies.length, 2, 'one text call and one vision retry');
  await drain();
  assert.equal(bodies.length, 3, 'the same intent/UI/hash cannot escalate a second time');
  await drain({ ...frame, frameId: 2, uiVersion: 2, semanticHash: 'hash-2' });
  assert.equal(bodies.length, 5, 'a new UI epoch receives its own single bounded retry');
  assert.deepEqual(bodies.map((body) => body.contents[0].parts.length), [1, 2, 1, 1, 2]);

  const finalTimings = [...new Map(timings.map((timing) => [timing.requestId, timing])).values()];
  assert.deepEqual(finalTimings.map((timing) => timing.route), ['text', 'vision', 'text', 'text', 'vision']);
  assert.deepEqual(finalTimings.map((timing) => timing.visionRetry), [false, true, false, false, true]);
  assert.deepEqual(finalTimings.map((timing) => timing.visionReason), ['clean', 'model-requested', 'clean', 'clean', 'model-requested']);
  assert.equal(finalTimings[0].streamCompletedAt, undefined);
  assert.equal(typeof finalTimings[1].streamCompletedAt, 'number');
  assert.equal(typeof finalTimings[2].streamCompletedAt, 'number');
  assert.equal(finalTimings[3].streamCompletedAt, undefined);
  assert.equal(typeof finalTimings[4].streamCompletedAt, 'number');
  for (const timing of finalTimings) {
    assert.ok(timing.usage);
    assert.equal(timing.usage.thoughtsTokenCount, undefined);
    assert.equal(Object.hasOwn(timing.usage, 'thoughtsTokenCount'), false, 'omitted provider data must not become zero');
    assert.equal(JSON.stringify(timing.usage).includes('"thoughtsTokenCount":'), false);
    assert.equal(timing.usage.thoughtsTokenCountDerived, null);
    assert.equal(timing.intentRequiresVision, false);
    assert.equal(timing.needVision, true, 'the explicit model signal remains visible');
  }
  adapter.close();
});

test('abort cancels an in-flight vision retry and a new intent epoch remains bounded', async () => {
  const elements: ScreenFrame['scene']['elements'] = [{
    id: '1', compactId: 1, uiaId: 'native-1', label: 'Save', kind: 'button',
    controlType: 'Button', controlPatterns: ['InvokePattern'], enabled: true,
    rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
  }];
  const frame: ScreenFrame = {
    frameId: 1, capturedAt: 1, uiVersion: 1, semanticHash: 'hash',
    scene: { name: 'generic', title: 'Generic', accessibility: 'ui-automation', accessibilityTruncated: false, elements },
    media: { width: 10, height: 10, encoding: 'jpeg', data: new Uint8Array([1, 2, 3]) },
  };
  const bodies: any[] = [];
  const timings: any[] = [];
  let requests = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    requests += 1;
    const requestNumber = requests;
    bodies.push(JSON.parse(String(init?.body)));
    const signal = init?.signal ?? undefined;
    if (requestNumber === 2) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const payload = { candidates: [{ content: { parts: [{ text: '{"op":"w"' }] } }] };
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
          signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
      });
      return new Response(body, { status: 200 });
    }
    const text = requestNumber % 2 === 1 ? '{"op":"need_vision"}' : undefined;
    const payload = {
      candidates: text ? [{ content: { parts: [{ text }] } }] : [],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1, totalTokenCount: 11 },
    };
    return new Response(`data: ${JSON.stringify(payload)}\n\n`, { status: 200 });
  };
  const adapter = new GeminiModelAdapter({
    apiKey: 'test', model: 'gemini-3.5-flash-lite', allowedTargets: ['native-1'], fetchImpl,
    onTiming: (timing) => { timings.push(timing); },
  });
  const abort = new AbortController();
  const intent: IntentState = { text: 'Save', final: true, revision: 1, updatedAt: 1 };
  const events: string[] = [];
  let abortError: unknown;
  try {
    for await (const event of adapter.stream({ frame, intent, signal: abort.signal })) {
      events.push(event.type);
      if (requests === 2 && event.type === 'delta') abort.abort();
    }
  } catch (error) {
    abortError = error;
  }
  assert.ok(abortError instanceof Error);
  assert.equal((abortError as Error).name, 'AbortError');
  assert.equal(requests, 2, 'abort prevents any further retry');
  assert.equal(events.includes('done'), false);
  assert.deepEqual(bodies.map((body) => body.contents[0].parts.length), [1, 2]);
  const abortedTiming = [...new Map(timings.map((timing) => [timing.requestId, timing])).values()].at(-1);
  assert.equal(abortedTiming.route, 'vision');
  assert.equal(abortedTiming.visionRetry, true);
  assert.equal(abortedTiming.streamCompletedAt, undefined);
  assert.match(abortedTiming.error, /abort/i);

  const nextEvents: string[] = [];
  for await (const event of adapter.stream({
    frame,
    intent: { ...intent, revision: 2 },
    signal: new AbortController().signal,
  })) nextEvents.push(event.type);
  assert.equal(requests, 4, 'a new intent revision gets one text call and one vision retry');
  assert.equal(nextEvents.at(-1), 'done');
  assert.deepEqual(bodies.map((body) => body.contents[0].parts.length), [1, 2, 1, 2]);
  const finalTimings = [...new Map(timings.map((timing) => [timing.requestId, timing])).values()];
  assert.deepEqual(finalTimings.map((timing) => timing.visionRetry), [false, true, false, true]);
  assert.equal(typeof finalTimings[3].streamCompletedAt, 'number');
  adapter.close();
});

test('Deepgram segment identities reject provider retries but allow intentional same-text utterances', () => {
  const stt = new DeepgramStt({ apiKey: 'test' });
  const finals: string[] = [];
  stt.onTranscript = (update) => { if (update.final) finals.push(update.text); };
  const finalSegment = (start: number, speechFinal = true, channelIndex: number | number[] = 0) => JSON.stringify({
    type: 'Results', is_final: true, speech_final: speechFinal, start, channel_index: channelIndex,
    channel: { alternatives: [{ transcript: 'Deploy' }] },
  });
  stt.acceptMessage(finalSegment(1, true, [0]));
  stt.acceptMessage(finalSegment(1, true, [0]));
  stt.acceptMessage(finalSegment(2, true, [0]));
  assert.deepEqual(finals, ['Deploy', 'Deploy'], 'same text at a new stream position is a new utterance');

  const flagged = new DeepgramStt({ apiKey: 'test' });
  const flaggedFinals: string[] = [];
  flagged.onTranscript = (update) => { if (update.final) flaggedFinals.push(update.text); };
  flagged.acceptMessage(finalSegment(5, false));
  flagged.acceptMessage(finalSegment(5, true));
  flagged.acceptMessage(JSON.stringify({ type: 'UtteranceEnd' }));
  assert.deepEqual(flaggedFinals, ['Deploy'], 'a repeated segment can flush once but cannot append or emit twice');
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
  assert.equal(updates.length, beforeInterimOnlyEnd + 2, 'interim speech and its non-executable clear are visible');
  assert.deepEqual(updates.at(-1), { text: '', final: false }, 'UtteranceEnd clears but never executes an interim-only hypothesis');
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'Safe command' }] } }));
  assert.deepEqual(updates.at(-1), { text: 'Safe command', final: true }, 'discarded interim text must not leak into the next utterance');
});

test('Deepgram connection enables independent configurable utterance-end detection', () => {
  const url = new URL(deepgramConnectionUrl({ model: 'nova-3', endpointingMs: 300, utteranceEndMs: 1000 }));
  assert.equal(url.searchParams.get('interim_results'), 'true');
  assert.equal(url.searchParams.get('endpointing'), '300');
  assert.equal(url.searchParams.get('utterance_end_ms'), '1000');
  assert.equal(url.searchParams.get('vad_events'), 'true');
  assert.equal(url.searchParams.has('apiKey'), false);
  assert.equal(new URL(deepgramConnectionUrl({ utteranceEndMs: 1500 })).searchParams.get('utterance_end_ms'), '1500');
  assert.throws(() => deepgramConnectionUrl({ utteranceEndMs: 999 }), /1000 to 5000/);
});

test('Deepgram flushes a final segment that never sends speech_final exactly once', () => {
  const stt = new DeepgramStt({ apiKey: 'test' });
  const finals: string[] = [];
  stt.onTranscript = (update) => { if (update.final) finals.push(update.text); };
  stt.acceptMessage(JSON.stringify({
    type: 'Results', is_final: true, speech_final: false, start: 4,
    channel: { alternatives: [{ transcript: 'Click two.' }] },
  }));
  assert.deepEqual(finals, []);
  stt.acceptMessage(JSON.stringify({ type: 'UtteranceEnd', last_word_end: -1 }));
  assert.deepEqual(finals, [], 'stale endpoint notifications neither flush nor discard the final segment');
  stt.acceptMessage(JSON.stringify({ type: 'UtteranceEnd', last_word_end: 4.5 }));
  stt.acceptMessage(JSON.stringify({ type: 'UtteranceEnd', last_word_end: 4.5 }));
  assert.deepEqual(finals, ['Click two.']);
});

test('Deepgram keeps silence-separated utterances in distinct final epochs', () => {
  const stt = new DeepgramStt({ apiKey: 'test' });
  const finals: string[] = [];
  stt.onTranscript = (update) => { if (update.final) finals.push(update.text); };
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: true, speech_final: false, start: 1, channel: { alternatives: [{ transcript: 'Click one.' }] } }));
  stt.acceptMessage(JSON.stringify({ type: 'UtteranceEnd', last_word_end: 1.4 }));
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: false, start: 5, channel: { alternatives: [{ transcript: 'Click two' }] } }));
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: true, speech_final: true, start: 5, channel: { alternatives: [{ transcript: 'Click two.' }] } }));
  assert.deepEqual(finals, ['Click one.', 'Click two.']);
});

test('Deepgram mid-sentence correction before an endpoint stays one final epoch', () => {
  const stt = new DeepgramStt({ apiKey: 'test' });
  const finals: string[] = [];
  stt.onTranscript = (update) => { if (update.final) finals.push(update.text); };
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'Click One...' }] } }));
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'Click One... actually click' }] } }));
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: true, speech_final: false, start: 1, channel: { alternatives: [{ transcript: 'Click One... actually click' }] } }));
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'Click One... actually click Two' }] } }));
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: true, speech_final: false, start: 2, channel: { alternatives: [{ transcript: 'Two' }] } }));
  assert.deepEqual(finals, [], 'interim barge-in and unendpointed final segments are not executable');
  stt.acceptMessage(JSON.stringify({ type: 'UtteranceEnd', last_word_end: 3.2 }));
  stt.acceptMessage(JSON.stringify({ type: 'UtteranceEnd', last_word_end: 3.2 }));
  assert.deepEqual(finals, ['Click One... actually click Two']);
});

test('Deepgram never executes an older prefix when an endpoint arrives with an interim correction', () => {
  const stt = new DeepgramStt({ apiKey: 'test' });
  const updates: Array<{ text: string; final: boolean }> = [];
  stt.onTranscript = (update) => updates.push(update);
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: true, speech_final: false, start: 1, channel: { alternatives: [{ transcript: 'Click one' }] } }));
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: false, speech_final: true, start: 2, channel: { alternatives: [{ transcript: 'unfinished correction' }] } }));
  assert.deepEqual(updates.at(-1), { text: '', final: false });
  assert.equal(updates.some((update) => update.final), false, 'neither the old prefix nor the interim correction executes');
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: true, speech_final: true, start: 3, channel: { alternatives: [{ transcript: 'Click two' }] } }));
  assert.deepEqual(updates.filter((update) => update.final).map((update) => update.text), ['Click two']);

  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: true, speech_final: false, start: 4, channel: { alternatives: [{ transcript: 'Click three' }] } }));
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: false, start: 5, channel: { alternatives: [{ transcript: 'Click three... actually click four' }] } }));
  stt.acceptMessage(JSON.stringify({ type: 'UtteranceEnd', last_word_end: 5.5 }));
  assert.deepEqual(updates.filter((update) => update.final).map((update) => update.text), ['Click two'], 'UtteranceEnd is equally fail-closed with an unresolved correction');
});

test('Deepgram send results distinguish closed, oversized, and backpressured audio', () => {
  const stt = new DeepgramStt({ apiKey: 'test' });
  const internal = stt as any;
  assert.equal(stt.send(new ArrayBuffer(2)), 'closed');
  internal.socket = { readyState: 1, bufferedAmount: 1_000_001, send: () => undefined };
  assert.equal(stt.send(new ArrayBuffer(2)), 'backpressure');
  internal.socket.bufferedAmount = 0;
  assert.equal(stt.send(new ArrayBuffer(64 * 1024 + 1)), 'packet-too-large');
  assert.equal(stt.send(new ArrayBuffer(2)), 'sent');
  assert.equal(stt.droppedPackets, 2);
});

test('browser capture diagnostics separate encoder-busy, backpressure, channel, and encode failures', async () => {
  const client = new RealAgentClient();
  const internal = client as any;
  const sent: unknown[] = [];
  const channel = { readyState: 'open', bufferedAmount: 0, send: (packet: unknown) => sent.push(packet) };
  internal.video = {};
  internal.canvas = {
    width: 2,
    height: 1,
    getContext: () => ({ drawImage: () => undefined }),
    toBlob: (callback: (blob: Blob | null) => void) => callback(new Blob([new Uint8Array([1, 2, 3])])),
  };
  internal.frameChannel = channel;

  internal.encodingFrame = true;
  await internal.captureFrame();
  internal.encodingFrame = false;
  await internal.captureFrame();
  channel.bufferedAmount = 2 * 1024 * 1024;
  await internal.captureFrame();
  channel.readyState = 'closed';
  await internal.captureFrame();
  channel.readyState = 'open';
  channel.bufferedAmount = 0;
  internal.canvas.toBlob = (callback: (blob: Blob | null) => void) => callback(null);
  await internal.captureFrame();

  const capture = client.getSnapshot().capture;
  assert.equal(capture.framesCaptured, 3);
  assert.equal(capture.framesEncoded, 1);
  assert.equal(capture.framesDropped, 4);
  assert.equal(capture.framesDroppedByReason['encoder-busy'], 1);
  assert.equal(capture.framesDroppedByReason['channel-backpressure'], 1);
  assert.equal(capture.framesDroppedByReason['channel-not-open'], 1);
  assert.equal(capture.framesDroppedByReason['capture-error'], 1);
  assert.equal(capture.frameEncodeMs.length, 2);
  assert.equal(sent.length, 1);
});

test('browser audio diagnostics count previously silent send failures by reason', () => {
  const client = new RealAgentClient();
  const internal = client as any;
  internal.sendAudio(new ArrayBuffer(2));
  const channel = { readyState: 'open', bufferedAmount: 512 * 1024 + 1, send: () => undefined };
  internal.audioChannel = channel;
  internal.sendAudio(new ArrayBuffer(2));
  channel.bufferedAmount = 0;
  internal.sendAudio(new ArrayBuffer(2));
  channel.send = () => { throw new Error('synthetic send failure'); };
  internal.sendAudio(new ArrayBuffer(2));
  const capture = client.getSnapshot().capture;
  assert.equal(capture.audioPackets, 1);
  assert.equal(capture.audioDropped, 3);
  assert.equal(capture.audioDroppedByReason['channel-unavailable'], 1);
  assert.equal(capture.audioDroppedByReason['channel-backpressure'], 1);
  assert.equal(capture.audioDroppedByReason['channel-send-error'], 1);
});

test('large host control messages are split into bounded ordered chunks and reassembled', () => {
  const payload = JSON.stringify({ type: 'metrics', metrics: { actionTimings: Array.from({ length: 256 }, (_, i) => ({ i, detail: 'é'.repeat(1500) })) } });
  assert.ok(payload.length > 250_000, 'fixture must exceed one SCTP-safe chunk');
  const chunks = splitControlMessage(payload, 7);
  assert.equal(chunks.length, Math.ceil(payload.length / CONTROL_CHUNK_CHARS));
  for (const chunk of chunks) {
    assert.equal(chunk.type, 'control-chunk');
    assert.equal(chunk.id, 7);
    assert.equal(chunk.total, chunks.length);
    assert.ok(chunk.data.length <= CONTROL_CHUNK_CHARS);
    assert.ok(Buffer.byteLength(JSON.stringify(chunk)) < 200 * 1024, 'serialized chunk stays well below 256 KiB');
  }
  const assembler = new ControlChunkAssembler();
  let complete: string | null = null;
  for (const chunk of chunks) complete = assembler.push(chunk);
  assert.equal(complete, payload);
  assert.equal(assembler.push(chunks[0]!), chunks.length === 1 ? payload : null);
});

test('control chunk reassembly rejects incomplete, out-of-order, and oversized sequences', () => {
  const assembler = new ControlChunkAssembler();
  const text = 'x'.repeat(CONTROL_CHUNK_CHARS * 2 + 5);
  const chunks = splitControlMessage(text, 1);
  assert.equal(assembler.push(chunks[0]!), null);
  assert.throws(() => assembler.push(chunks[2]!), /incomplete or out of order/);
  // A fresh index 0 starts a new message after the dropped sequence.
  assert.equal(assembler.push(chunks[0]!), null);
  assert.equal(assembler.push(chunks[1]!), null);
  assert.equal(assembler.push(chunks[2]!), text);
  assert.throws(() => splitControlMessage('x'.repeat(MAX_CONTROL_MESSAGE_CHARS + 1), 1), /8M-character/);
  assert.throws(() => splitControlMessage('abc', 0), /positive integer/);
  assert.throws(() => splitControlMessage('abc', 1, CONTROL_CHUNK_CHARS + 1), /out of range/);
});
