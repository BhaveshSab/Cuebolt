import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeFramePacket, encodeFramePacket, FRAME_HEADER_BYTES } from '../src/shared/realProtocol';
import type { IntentState, ScreenFrame } from '../src/engine/types';
import { DeepgramStt } from './DeepgramStt';
import { CommandStreamParser, GeminiModelAdapter, isGemini3Model, isOfficialVertexHostname, parseCommand, readSse, type GeminiAdapterOptions } from './GeminiModelAdapter';

async function captureGeminiRequest(
  options: Partial<GeminiAdapterOptions> = {},
  sceneElements?: ScreenFrame['scene']['elements'],
  accessibility?: 'ui-automation',
  intentText = 'Deploy',
  onRequest?: (url: string, init?: RequestInit) => void,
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
  await captureGeminiRequest({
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
  await assert.rejects(
    captureGeminiRequest({ baseUrl: 'https://example.invalid', priorityPayGo: true }),
    /supported only by the official Vertex endpoint/,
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

test('UIA-first requests are text-only unless sparse or visual cues require low-resolution media', async () => {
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
  const textOnly = await captureGeminiRequest(
    { model: 'gemini-3.5-flash-lite', allowedTargets },
    elements,
    'ui-automation',
  );
  assert.equal(textOnly.contents[0].parts.length, 1);
  assert.equal(textOnly.generationConfig.mediaResolution, undefined);
  assert.equal(textOnly.generationConfig.maxOutputTokens, 48);
  assert.deepEqual(textOnly.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL', includeThoughts: false });
  const prompt = textOnly.contents[0].parts[0].text as string;
  assert.match(prompt, /1\|btn\|Deploy/);
  assert.equal(prompt.includes('native-'), false);
  assert.equal(prompt.includes('rect'), false);
  assert.equal(prompt.includes('centerX'), false);

  const sparse = await captureGeminiRequest(
    { model: 'gemini-3.5-flash-lite', allowedTargets },
    elements.slice(0, 2),
    'ui-automation',
  );
  assert.equal(sparse.contents[0].parts.length, 2);
  assert.equal(sparse.contents[0].parts[1].inlineData.mimeType, 'image/jpeg');
  assert.equal(sparse.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW');

  const visual = await captureGeminiRequest(
    { model: 'gemini-3.5-flash-lite', allowedTargets },
    elements,
    'ui-automation',
    'Click the red icon at the top right',
  );
  assert.equal(visual.contents[0].parts.length, 2);
  assert.equal(visual.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW');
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

test('need_vision retries once with media and exports route, TTFT, and provider token usage', async () => {
  const elements: ScreenFrame['scene']['elements'] = Array.from({ length: 6 }, (_, index) => ({
    id: String(index + 1), compactId: index + 1, uiaId: `native-${index}`,
    label: index === 0 ? 'Deploy' : `Control ${index}`, kind: 'button' as const,
    controlType: 'Button', controlPatterns: ['InvokePattern'], enabled: true,
    rect: { x: (index % 3) * 0.2, y: Math.floor(index / 3) * 0.2, width: 0.1, height: 0.1 },
  }));
  const frame: ScreenFrame = {
    frameId: 1, capturedAt: Date.now(), uiVersion: 1, semanticHash: 'hash',
    scene: { name: 'generic', title: 'Generic', accessibility: 'ui-automation', elements },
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
  for (const timing of finalTimings.values()) {
    assert.equal(typeof timing.ttftMs, 'number');
    assert.equal(typeof timing.streamCompletedAt, 'number');
    assert.equal(timing.usage.thoughtsTokenCount, 0);
    assert.equal(timing.usage.candidatesTokenCount, 20);
  }
  assert.deepEqual([...finalTimings.values()].map((timing) => timing.route).sort(), ['uia-text', 'vision']);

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
  assert.equal(updates.length, beforeInterimOnlyEnd + 1, 'UtteranceEnd adds no executable update for interim-only speech');
  assert.equal(updates.at(-1)?.final, false);
  stt.acceptMessage(JSON.stringify({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'Safe command' }] } }));
  assert.deepEqual(updates.at(-1), { text: 'Safe command', final: true }, 'discarded interim text must not leak into the next utterance');
});
