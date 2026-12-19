import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnosticJsonReplacer, serializeDiagnosticsJsonl } from './diagnosticsExport';

test('diagnostics JSONL retains every metric category and omits credentials and media bytes', () => {
  const text = serializeDiagnosticsJsonl({
    header: {
      exportedAt: '2026-12-18T00:00:00.000Z',
      mode: 'live',
      retention: '500 events',
      warning: 'secure storage required',
      apiKey: 'header-secret',
    },
    snapshot: {
      status: 'capturing',
      transcript: 'Click One',
      events: [{ id: 1, at: 10, kind: 'frame', message: 'frame accepted', tone: 'neutral' }],
      capture: {
        framesCaptured: 2,
        frameEncodeMs: [4, 5],
        audioDroppedByReason: { 'channel-send-error': 1 },
        media: { data: new Uint8Array([1, 2, 3]) },
      },
      metrics: {
        framesReceived: 2,
        audioPacketsDroppedByReason: { 'stt-backpressure': 1 },
        usage: { totalTokens: 12 },
        routes: [{ route: 'text', durationMs: 4 }],
        engine: { stats: { commandsExecuted: 1 }, frame: { media: { data: 'AQID' }, scene: { title: 'Calculator' } } },
        actionTimings: [{ commandId: 'a', finalIntentToActionMs: 20 }],
        providerRequests: [{ requestId: 'r', mediaIncluded: true, mediaSha256: 'abc', jpegBase64: 'secret-image' }],
        commandTimings: [{ streamId: 's', commandIndex: 0, parsedAt: 10 }],
        nested: { accessToken: 'token-secret', authorization: 'Bearer secret' },
      },
    },
  });
  assert.ok(text.endsWith('\n'));
  assert.equal(text.includes('header-secret'), false);
  assert.equal(text.includes('token-secret'), false);
  assert.equal(text.includes('Bearer secret'), false);
  assert.equal(text.includes('secret-image'), false);
  assert.equal(text.includes('AQID'), false);
  const records = text.trim().split('\n').map((line) => JSON.parse(line));
  const kinds = records.map((record) => record.recordType ?? record.kind);
  for (const expected of [
    'cuebolt-diagnostics-jsonl-header-v1', 'diagnostic-snapshot-metadata',
    'browser-capture-metrics', 'runtime-counters', 'runtime-usage', 'runtime-routes',
    'runtime-engine', 'browser-event', 'action-timing', 'provider-request',
    'command-timing', 'cuebolt-diagnostics-jsonl-footer-v1',
  ]) assert.ok(kinds.includes(expected), `missing ${expected}`);
  const event = records.find((record) => record.recordType === 'browser-event');
  assert.equal(event.kind, 'frame');
  assert.equal(event.message, 'frame accepted');
  const footer = records.at(-1);
  assert.deepEqual(footer.counts, { browserEvents: 1, actionTimings: 1, providerRequests: 1, commandTimings: 1 });
  const engine = records.find((record) => record.kind === 'runtime-engine');
  assert.equal(engine.value.frame.media, undefined);
  assert.equal(engine.value.frame.scene.title, 'Calculator');
});

test('diagnostic replacer omits normalized credentials and binary payloads at any depth', () => {
  const sanitized = JSON.parse(JSON.stringify({
    outer: {
      pairing_code: 'pairing-secret',
      'refresh-token': 'refresh-secret',
      clientSecret: 'client-secret',
      arbitraryBinary: new Uint8Array([1, 2, 3]),
      bufferShape: { type: 'Buffer', data: [4, 5, 6] },
      retainedText: 'Calculator',
    },
  }, diagnosticJsonReplacer));
  assert.deepEqual(sanitized, { outer: { retainedText: 'Calculator' } });
});
