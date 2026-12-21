import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const script = resolve('scripts/summarize-diagnostics.mjs');

function action(commandId, actionAt, finalIntentToActionMs, phases = {}) {
  return {
    commandId, intentAt: 100, actionAt, ok: true, type: 'click', route: 'text',
    finalIntentToActionMs, latestStimulusToActionMs: finalIntentToActionMs,
    ...phases,
  };
}

function payload(actionTimings) {
  return {
    kind: 'cuebolt-diagnostics-v1', mode: 'live', exportedAt: new Date().toISOString(),
    snapshot: { metrics: { actionTimings } },
  };
}

test('diagnostics summary never coerces invalid latency evidence to zero', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cuebolt-invalid-summary-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const valid = action('valid', 1000, 100);
  const invalidFinal = [null, '0', false, -1].map((value, index) =>
    action(`invalid-${index}`, 2000 + index, value));
  const invalidLatest = { ...action('invalid-latest', 3000, 200), latestStimulusToActionMs: null };
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(payload([valid, ...invalidFinal, invalidLatest])));
  const result = JSON.parse(execFileSync(process.execPath, [script, directory], { encoding: 'utf8' }));
  assert.equal(result.concurrentSuccessfulClicksAllRoutesSecondary.finalIntentToAction.count, 2);
  assert.equal(result.concurrentSuccessfulClicksAllRoutesSecondary.finalIntentToAction.minMs, 100);
  assert.equal(result.concurrentSuccessfulClicksAllRoutesSecondary.latestStimulusToAction.count, 1);
  assert.equal(result.invalidTimingCount, 5, 'four invalid final values and one invalid latest value are reported');
});

test('diagnostics summary preserves native phase coverage, percentiles, and export deduplication', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cuebolt-native-summary-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const first = action('request-A-command-1', 1000, 100, {
    queueDurationMs: 2, approvalMs: 3, hostPreNativeMs: 4,
    nativeSnapshotMs: 5, nativeValidationMs: 6, nativeSendInputMs: 0.5,
    nativeTotalMs: 12, nativeRoundTripMs: 20, nativeRoundTripResidualMs: 8,
    hostResponseToAckMs: 1, executorDurationMs: 25,
    nativeHostWriteMs: 1, nativeHelperDispatchMs: 7,
    nativeRequestDeliveryMs: 2, nativeResponseResidualMs: 3,
  });
  const second = action('request-B-command-1', 2000, 200, {
    queueDurationMs: 4, approvalMs: 6, hostPreNativeMs: 8,
    nativeSnapshotMs: 15, nativeValidationMs: 10, nativeSendInputMs: 1,
    nativeTotalMs: 20, nativeRoundTripMs: 40, nativeRoundTripResidualMs: 20,
    hostResponseToAckMs: 2, executorDurationMs: 45,
    nativeHostWriteMs: 2, nativeHelperDispatchMs: 9,
    nativeRequestDeliveryMs: 4, nativeResponseResidualMs: 6,
  });
  const unphased = action('request-C-command-1', 3000, 300, { nativeRoundTripResidualMs: -4 });
  writeFileSync(join(directory, 'a.json'), JSON.stringify(payload([first])));
  writeFileSync(join(directory, 'b.json'), JSON.stringify(payload([
    second,
    unphased,
    // Same deduplication identity as first; later snapshots must not replace it.
    { ...first, finalIntentToActionMs: 999, nativeSnapshotMs: 999 },
  ])));
  const out = join(directory, 'summary.json');
  const stdout = execFileSync(process.execPath, [script, directory, '--out', out], { encoding: 'utf8' });
  const result = JSON.parse(stdout);
  assert.equal(result.concurrentSuccessfulClicksAllRoutesSecondary.finalIntentToAction.count, 3);
  assert.deepEqual(result.nativePhaseAttribution.nativeSnapshotMs, {
    count: 2, minMs: 5, p50Ms: 5, p95Ms: 15, p99Ms: 15, maxMs: 15,
  });
  assert.deepEqual(result.nativePhaseAttribution.nativeRoundTripResidualMs, {
    count: 2, minMs: 8, p50Ms: 8, p95Ms: 20, p99Ms: 20, maxMs: 20,
  });
  assert.equal(result.nativePhaseAttribution.hostPreNativeMs.count, 2);
  assert.equal(result.nativePhaseAttribution.hostPreNativeMs.p95Ms, 8);
  assert.equal(result.nativePhaseAttribution.hostResponseToAckMs.count, 2);
  assert.equal(result.nativePhaseAttribution.approvalMs.p50Ms, 3);
  assert.equal(result.nativePhaseAttribution.executorDurationMs.p95Ms, 45);
  assert.deepEqual(result.nativePhaseAttribution.nativeRequestDeliveryMs, {
    count: 2, minMs: 2, p50Ms: 2, p95Ms: 4, p99Ms: 4, maxMs: 4,
  });
  assert.deepEqual(result.nativePhaseAttribution.nativeResponseResidualMs, {
    count: 2, minMs: 3, p50Ms: 3, p95Ms: 6, p99Ms: 6, maxMs: 6,
  });
  assert.equal(result.nativePhaseAttribution.nativeHostWriteMs.p95Ms, 2);
  assert.equal(result.nativePhaseAttribution.nativeHelperDispatchMs.p95Ms, 9);
  assert.ok(result.notes.some((note) => note.includes('not pure network time')));
  assert.ok(result.notes.some((note) => note.includes('excludes idle time before host submission')));
  assert.ok(result.notes.some((note) => note.includes('not proof of flush or host receipt')));
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), result);
});
