#!/usr/bin/env node
/* Test double for the JSON-lines native contract. Never sends OS input. */
const fs = require('node:fs');
const readline = require('node:readline');
const hash = 'a'.repeat(64);
const log = process.env.FAKE_NATIVE_LOG;
const record = (value) => { if (log) fs.appendFileSync(log, `${JSON.stringify(value)}\n`); };
const argIndex = process.argv.indexOf('--allowed-targets');
const allowed = argIndex >= 0 ? JSON.parse(process.argv[argIndex + 1]) : [];
const calculator = process.env.FAKE_NATIVE_CALCULATOR === '1';
const calculatorElementCount = Math.max(1, Math.min(64, Number(process.env.FAKE_NATIVE_ELEMENT_COUNT ?? 34)));
const foregroundWindow = calculator ? 'Calculator' : 'Fake native window';
const elements = calculator ? Array.from({ length: calculatorElementCount }, (_, index) => ({
  id: `calc-${index + 1}`, automationId: `calc-${index + 1}`, name: `Control ${index + 1}`, label: `Control ${index + 1}`,
  controlType: 'Button', kind: 'button', enabled: true,
  rect: { x: (index % 8) * 0.1, y: Math.floor(index / 8) * 0.1, width: 0.08, height: 0.08 },
  bounds: { left: index * 20, top: 10, right: index * 20 + 10, bottom: 30, width: 10, height: 20 },
  runtimeId: [1, 2, index + 3], compactId: index + 1,
})) : [{
  id: 'deploy-button', automationId: 'deploy-button', name: 'Deploy', label: 'Deploy',
  controlType: process.env.FAKE_NATIVE_CONTROL_TYPE || 'Button',
  kind: process.env.FAKE_NATIVE_KIND || 'button', enabled: true,
  rect: process.env.FAKE_NATIVE_INVALID_RECT === '1'
    ? { x: null, y: 0.1, width: 0.2, height: 0.1 }
    : { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
  bounds: { left: 10, top: 10, right: 110, bottom: 60, width: 100, height: 50 },
  runtimeId: [1, 2, 3],
  compactId: process.env.FAKE_NATIVE_COMPACT_ID ? Number(process.env.FAKE_NATIVE_COMPACT_ID) : undefined,
}];
record({ type: 'startup', allowed, fullUia: process.argv.includes('--full-uia') });

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const timingValue = (value) => {
  if (process.env.FAKE_NATIVE_INVALID_TIMING === 'null') return null;
  if (process.env.FAKE_NATIVE_INVALID_TIMING === 'string') return String(value);
  if (process.env.FAKE_NATIVE_INVALID_TIMING === 'negative') return -Math.abs(value);
  return value;
};
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  record(request);
  const requestReceivedAt = Date.now();
  const respond = (value) => {
    if (process.env.FAKE_NATIVE_DIAGNOSTICS === '1' || process.env.FAKE_NATIVE_INVALID_TIMING) {
      value.requestReceivedAt = timingValue(requestReceivedAt);
      value.dispatchMs = timingValue(1.25);
      value.responseSentAt = timingValue(Date.now());
      if (process.env.FAKE_NATIVE_DIAGNOSTICS === '1' && value.ackSentAt !== undefined) {
        value.ackSentAt = value.responseSentAt;
      }
    }
    send(value);
  };
  if (request.type === 'snapshot') {
    respond({
      id: request.id,
      ok: true,
      semanticHash: hash,
      foregroundWindow,
      foregroundHwnd: '42',
      foregroundProcessId: 123,
      capturedAt: Date.now(),
      fullUiaTree: request.fullUia === true || process.argv.includes('--full-uia'),
      visitedCount: 1,
      ...(process.env.FAKE_NATIVE_OMIT_TRUNCATED ? {} : { truncated: false }),
      elements,
    });
  } else if (request.type === 'click') {
    if (request.targetId === 'stale-button' || request.expectedHash !== hash) {
      respond({ id: request.id, ok: false, stale: true, error: 'Fake stale fence' });
    } else {
      respond({ id: request.id, ok: true, ...(process.env.FAKE_NATIVE_OMIT_ACK ? {} : { acknowledged: true }), targetId: request.targetId, semanticHash: hash, x: 60, y: 35,
        snapshotMs: timingValue(1.25), validationMs: timingValue(0.5), sendInputMs: timingValue(0.25), totalMs: timingValue(2), acknowledgedAt: Date.now(), ackSentAt: timingValue(Date.now()) });
    }
  } else if (request.type === 'capture') {
    // Valid 1×1 JPEG test double; no screen pixels or OS input are involved.
    respond({ id: request.id, ok: true, mimeType: 'image/jpeg',
      jpegBase64: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPxB//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=',
      width: 1, height: 1, capturedAt: Date.now(), foregroundHwnd: '42', foregroundWindow });
  } else if (request.type === 'ping') {
    respond({ id: request.id, ok: true, protocol: Number(process.env.FAKE_NATIVE_PROTOCOL ?? 1) });
  } else {
    respond({ id: request.id, ok: false, error: 'Unknown fake request' });
  }
});
