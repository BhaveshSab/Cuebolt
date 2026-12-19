#!/usr/bin/env node
/* Test double for the JSON-lines native contract. Never sends OS input. */
const fs = require('node:fs');
const readline = require('node:readline');
const hash = 'a'.repeat(64);
const log = process.env.FAKE_NATIVE_LOG;
const record = (value) => { if (log) fs.appendFileSync(log, `${JSON.stringify(value)}\n`); };
const argIndex = process.argv.indexOf('--allowed-targets');
const allowed = argIndex >= 0 ? JSON.parse(process.argv[argIndex + 1]) : [];
record({ type: 'startup', allowed });

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  record(request);
  if (request.type === 'snapshot') {
    send({
      id: request.id,
      ok: true,
      semanticHash: hash,
      foregroundWindow: 'Fake native window',
      foregroundHwnd: '42',
      foregroundProcessId: 123,
      capturedAt: Date.now(),
      ...(process.env.FAKE_NATIVE_OMIT_TRUNCATED ? {} : { truncated: false }),
      elements: [{
        id: 'deploy-button', automationId: 'deploy-button', name: 'Deploy', label: 'Deploy',
        controlType: process.env.FAKE_NATIVE_CONTROL_TYPE || 'Button',
        kind: process.env.FAKE_NATIVE_KIND || 'button', enabled: true,
        rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
        bounds: { left: 10, top: 10, right: 110, bottom: 60, width: 100, height: 50 },
        runtimeId: [1, 2, 3],
        compactId: process.env.FAKE_NATIVE_COMPACT_ID ? Number(process.env.FAKE_NATIVE_COMPACT_ID) : undefined,
      }],
    });
  } else if (request.type === 'click') {
    if (request.targetId === 'stale-button' || request.expectedHash !== hash) {
      send({ id: request.id, ok: false, stale: true, error: 'Fake stale fence' });
    } else {
      send({ id: request.id, ok: true, acknowledged: true, targetId: request.targetId, semanticHash: hash, x: 60, y: 35 });
    }
  } else if (request.type === 'ping') {
    send({ id: request.id, ok: true, protocol: Number(process.env.FAKE_NATIVE_PROTOCOL ?? 1) });
  } else {
    send({ id: request.id, ok: false, error: 'Unknown fake request' });
  }
});
