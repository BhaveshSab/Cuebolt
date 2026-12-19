import test from 'node:test';
import assert from 'node:assert/strict';
import { constants, createServer, type ServerHttp2Stream } from 'node:http2';
import { PersistentHttp2Transport } from './PersistentHttp2Transport';
import { GeminiModelAdapter } from './GeminiModelAdapter';
import type { ScreenFrame } from '../src/engine/types';

test('persistent HTTP/2 transport isolates concurrent responses on one session', { timeout: 10_000 }, async (t) => {
  let sessions = 0;
  const server = createServer();
  server.on('session', () => { sessions += 1; });
  server.on('stream', (stream: ServerHttp2Stream, headers) => {
    stream.on('error', () => undefined);
    const requestId = String(headers['x-request'] ?? 'unknown');
    const wait = requestId === 'slow' ? 30 : 0;
    setTimeout(() => {
      if (stream.destroyed) return;
      stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
      stream.end(`data: ${JSON.stringify({ request: requestId })}\n\n`);
    }, wait);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = new URL(`http://127.0.0.1:${address.port}/stream`);
  const transport = new PersistentHttp2Transport();
  t.after(async () => {
    transport.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const request = (id: string) => transport.request(url, {
    method: 'POST', headers: { 'x-request': id }, body: '{}', signal: new AbortController().signal,
  });
  const [slow, fast] = await Promise.all([request('slow'), request('fast')]);
  assert.equal(slow.status, 200);
  assert.equal(fast.status, 200);
  assert.match(await fast.text(), /"request":"fast"/);
  assert.match(await slow.text(), /"request":"slow"/);
  assert.equal(sessions, 1);
});

test('aborting one HTTP/2 response does not poison the shared session', { timeout: 10_000 }, async (t) => {
  let sessions = 0;
  let heldStream: ServerHttp2Stream | undefined;
  const server = createServer();
  server.on('session', () => { sessions += 1; });
  server.on('stream', (stream: ServerHttp2Stream, headers) => {
    stream.on('error', () => undefined);
    if (headers['x-request'] === 'hold') {
      heldStream = stream;
      stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
      stream.write('data: {"held":true}\n\n');
      return;
    }
    stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
    stream.end('data: {"held":false}\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = new URL(`http://127.0.0.1:${address.port}/stream`);
  const transport = new PersistentHttp2Transport();
  t.after(async () => {
    transport.close();
    heldStream?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const request = (id: string, signal: AbortSignal) => transport.request(url, {
    method: 'POST', headers: { 'x-request': id }, body: '{}', signal,
  });
  const controller = new AbortController();
  const held = await request('hold', controller.signal);
  const reader = held.body!.getReader();
  await reader.read();
  controller.abort();
  await assert.rejects(reader.read(), (error: unknown) => error instanceof Error && error.name === 'AbortError');
  const next = await request('next', new AbortController().signal);
  assert.equal(next.status, 200);
  assert.match(await next.text(), /"held":false/);
  assert.equal(sessions, 1, 'aborting a stream must not replace the origin session');
});

test('pre-response abort and stream reset reject cleanly without poisoning later requests', { timeout: 10_000 }, async (t) => {
  let heldStream: ServerHttp2Stream | undefined;
  const server = createServer();
  server.on('stream', (stream: ServerHttp2Stream, headers) => {
    stream.on('error', () => undefined);
    const requestId = String(headers['x-request'] ?? '');
    if (requestId === 'hold') {
      heldStream = stream;
      return;
    }
    if (requestId === 'reset') {
      stream.close(constants.NGHTTP2_CANCEL);
      return;
    }
    stream.respond({ ':status': 200 });
    stream.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = new URL(`http://127.0.0.1:${address.port}/stream`);
  const transport = new PersistentHttp2Transport();
  t.after(async () => {
    transport.close();
    heldStream?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const request = (id: string, signal = new AbortController().signal) => transport.request(url, {
    method: 'POST', headers: { 'x-request': id }, body: '{}', signal,
  });
  const controller = new AbortController();
  const pending = request('hold', controller.signal);
  controller.abort();
  await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === 'AbortError');
  await assert.rejects(request('reset'));
  const next = await request('next');
  assert.equal(next.status, 200);
  assert.equal(await next.text(), 'ok');
});

test('persistent HTTP/2 transport reuses one session and reads SSE responses', { timeout: 10_000 }, async (t) => {
  let sessions = 0;
  let requests = 0;
  const server = createServer();
  server.on('session', () => { sessions += 1; });
  server.on('stream', (stream: ServerHttp2Stream, headers) => {
    requests += 1;
    assert.equal(headers['x-test'], 'generic', 'HTTP/2 header names are normalized to lowercase');
    stream.on('error', () => undefined);
    stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
    stream.end(`data: ${JSON.stringify({ candidates: [], request: requests })}\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = new URL(`http://127.0.0.1:${address.port}/v1beta/models/test:streamGenerateContent?alt=sse`);
  const transport = new PersistentHttp2Transport();
  t.after(async () => {
    transport.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  transport.warm(url);

  const request = () => transport.request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Test': 'generic' },
    body: '{}',
    signal: new AbortController().signal,
  });
  const first = await request();
  assert.equal(first.status, 200);
  assert.match(await first.text(), /"request":1/);
  const second = await request();
  assert.equal(second.status, 200);
  assert.match(await second.text(), /"request":2/);
  assert.equal(requests, 2);
  assert.equal(sessions, 1, 'requests must share the persistent origin session');
});

test('Gemini adapter reuses one HTTP/2 session across EOF and early cancellation', { timeout: 10_000 }, async (t) => {
  let sessions = 0;
  let requests = 0;
  let heldStream: ServerHttp2Stream | undefined;
  const server = createServer();
  server.on('session', () => { sessions += 1; });
  server.on('stream', (stream: ServerHttp2Stream) => {
    requests += 1;
    const requestNumber = requests;
    stream.on('error', () => undefined);
    stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
    if (requestNumber === 2) {
      heldStream = stream;
      const payload = {
        candidates: [{ content: { parts: [{ text: '{"type":"wait"}' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1, thoughtsTokenCount: 0, totalTokenCount: 11 },
      };
      stream.write(`data: ${JSON.stringify(payload)}\n\n`);
      return; // Keep this response open until the adapter cancels its body.
    }
    const payload = {
      candidates: [],
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 1,
        ...(requestNumber === 1 ? { thoughtsTokenCount: 7 } : {}),
        totalTokenCount: requestNumber === 1 ? 18 : 11,
      },
    };
    stream.end(`data: ${JSON.stringify(payload)}\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const timings: any[] = [];
  const adapter = new GeminiModelAdapter({
    apiKey: 'test',
    model: 'gemini-3.5-flash-lite',
    baseUrl: `http://127.0.0.1:${address.port}`,
    allowedTargets: ['native-1'],
    onTiming: (timing) => { timings.push(timing); },
  });
  t.after(async () => {
    adapter.close();
    heldStream?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const frame: ScreenFrame = {
    frameId: 1,
    capturedAt: 1,
    uiVersion: 1,
    semanticHash: 'hash',
    scene: {
      name: 'generic',
      title: 'Generic window',
      accessibility: 'ui-automation',
      accessibilityTruncated: false,
      elements: [{
        id: '1', compactId: 1, uiaId: 'native-1', label: 'Save', kind: 'button',
        controlType: 'Button', controlPatterns: ['InvokePattern'], enabled: true,
        rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
      }],
    },
    media: { width: 10, height: 10, encoding: 'jpeg', data: new Uint8Array([1, 2, 3]) },
  };
  const input = () => ({
    frame,
    intent: { text: 'Save', final: true, revision: 1, updatedAt: 1 },
    signal: new AbortController().signal,
  });
  const drain = async () => {
    for await (const _event of adapter.stream(input())) {
      // Drain normal responses completely.
    }
  };

  await drain();
  const cancelled = adapter.stream(input());
  const first = await cancelled.next();
  assert.equal(first.done, false);
  assert.equal(first.value.type, 'delta');
  await cancelled.return(undefined);
  await drain();

  assert.equal(requests, 3);
  assert.equal(sessions, 1, 'normal EOF and early body cancellation must reuse the origin session');
  const finalTimings = [...new Map(timings.map((timing) => [timing.requestId, timing])).values()];
  assert.equal(finalTimings.length, 3);
  assert.deepEqual(finalTimings.map((timing) => timing.route), ['text', 'text', 'text']);
  assert.deepEqual(finalTimings.map((timing) => timing.mediaIncluded), [false, false, false]);
  assert.deepEqual(finalTimings.map((timing) => timing.needVision), [false, false, false]);
  assert.deepEqual(finalTimings.map((timing) => timing.intentRequiresVision), [false, false, false]);
  assert.deepEqual(finalTimings.map((timing) => timing.visionReason), ['clean', 'clean', 'clean']);
  assert.equal(typeof finalTimings[0].streamCompletedAt, 'number');
  assert.equal(finalTimings[1].streamCompletedAt, undefined);
  assert.equal(typeof finalTimings[2].streamCompletedAt, 'number');
  assert.equal(finalTimings[0].usage.thoughtsTokenCount, 7, 'positive provider value remains raw');
  assert.equal(finalTimings[0].usage.thoughtsTokens, 7);
  assert.equal(finalTimings[0].usage.thoughtsTokenCountDerived, false);
  assert.equal(finalTimings[1].usage.thoughtsTokenCount, 0, 'provider zero remains present');
  assert.equal(finalTimings[1].usage.thoughtsTokens, 0);
  assert.equal(Object.hasOwn(finalTimings[1].usage, 'thoughtsTokenCount'), true);
  assert.equal(finalTimings[1].usage.thoughtsTokenCountDerived, false);
  assert.equal(finalTimings[2].usage.thoughtsTokenCount, undefined, 'omission is not fabricated as zero');
  assert.equal(finalTimings[2].usage.thoughtsTokens, undefined);
  assert.equal(Object.hasOwn(finalTimings[2].usage, 'thoughtsTokenCount'), false);
  assert.equal(Object.hasOwn(finalTimings[2].usage, 'thoughtsTokens'), false);
  assert.equal(finalTimings[2].usage.thoughtsTokenCountDerived, null, 'omission has an honest unknown derivation state');
});
