import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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

function providerPayload(provider, actionTimings) {
  const base = payload(actionTimings.map((timing) => ({ ...timing, provider })));
  return {
    ...base,
    host: { provider },
    snapshot: {
      ...base.snapshot,
      provider,
      metrics: { ...base.snapshot.metrics, provider },
    },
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

test('diagnostics summary keeps explicit DeepSeek routes and gates separate from Gemini', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cuebolt-deepseek-summary-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const timings = [
    { ...action('deepseek-text', 1000, 900), route: 'text' },
    { ...action('deepseek-vision', 2000, 1200), route: 'vision' },
    { ...action('deepseek-fast', 3000, 50), route: 'fast-path' },
  ];
  writeFileSync(join(directory, 'deepseek.json'), JSON.stringify(providerPayload('deepseek', timings)));
  const result = JSON.parse(execFileSync(process.execPath, [script, directory], { encoding: 'utf8' }));
  const routes = result.concurrentSuccessfulClicksByRoute;
  assert.equal(result.provider, 'deepseek');
  assert.deepEqual(result.providerCohorts, ['deepseek']);
  assert.equal(result.perFile[0].provider, 'deepseek');
  assert.equal(routes.deepseekText.finalIntentToAction.count, 1);
  assert.equal(routes.deepseekVision.finalIntentToAction.count, 1);
  assert.equal(routes.geminiText.finalIntentToAction.count, 0);
  assert.equal(routes.geminiVision.finalIntentToAction.count, 0);
  assert.equal(result.acceptanceGate.provider, 'deepseek');
  assert.equal(result.acceptanceGate.deepseekText, true);
  assert.equal(result.acceptanceGate.deepseekVision, false);
  assert.equal(result.acceptanceGate.geminiText, null);
  assert.equal(result.acceptanceGate.geminiVision, null);
  assert.match(result.acceptanceGate.target, /^DeepSeek /);
});

test('diagnostics summary refuses to pool explicit DeepSeek with legacy Gemini evidence', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cuebolt-mixed-provider-summary-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'a-legacy-gemini.json'), JSON.stringify(payload([action('gemini', 1000, 100)])));
  writeFileSync(join(directory, 'b-deepseek.json'), JSON.stringify(providerPayload('deepseek', [action('deepseek', 2000, 200)])));
  const result = spawnSync(process.execPath, [script, directory], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Mixed provider evidence \(gemini and deepseek\)/);
  assert.match(result.stderr, /summarize each provider separately/);
});

test('diagnostics summary passes DeepSeek text, vision, and fast-path gates without any Gemini samples', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cuebolt-deepseek-gates-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const timings = [
    { ...action('deepseek-text-1', 1000, 820), route: 'text' },
    { ...action('deepseek-text-2', 1100, 880), route: 'text' },
    { ...action('deepseek-vision-1', 2000, 910), route: 'vision' },
    { ...action('deepseek-vision-2', 2100, 960), route: 'vision' },
    { ...action('deepseek-fast-1', 3000, 55), route: 'fast-path' },
    { ...action('deepseek-fast-2', 3100, 60), route: 'fast-path' },
  ];
  writeFileSync(join(directory, 'deepseek-live.json'), JSON.stringify(providerPayload('deepseek', timings)));
  const result = JSON.parse(execFileSync(process.execPath, [script, directory], { encoding: 'utf8' }));
  assert.equal(result.provider, 'deepseek');
  assert.deepEqual(result.providerCohorts, ['deepseek']);
  assert.equal(result.acceptanceGate.deepseekText, true);
  assert.equal(result.acceptanceGate.deepseekVision, true);
  assert.equal(result.acceptanceGate.fastPathUnder1000Ms, true);
  assert.equal(result.acceptanceGate.geminiText, null, 'Gemini gates are not required for a DeepSeek cohort');
  assert.equal(result.acceptanceGate.geminiVision, null, 'Gemini gates are not required for a DeepSeek cohort');
  assert.equal(result.unclassifiedClickCount, 0);
  assert.equal(result.concurrentSuccessfulClicksByRoute.fastPath.finalIntentToAction.p95Ms, 60);
  assert.equal(result.concurrentSuccessfulClicksByRoute.deepseekText.finalIntentToAction.p95Ms, 880);
  assert.equal(result.concurrentSuccessfulClicksByRoute.deepseekVision.finalIntentToAction.p95Ms, 960);
});
