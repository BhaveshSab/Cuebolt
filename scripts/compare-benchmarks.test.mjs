import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareBenchmarkPayloads, updateReadme } from './compare-benchmarks.mjs';

const contract = {
  allowlistSha256: 'a'.repeat(64),
  allowlistCount: 4,
  adapterSha256: 'b'.repeat(64),
  adapter: { model: 'gemini-3.5-flash-lite', multiStep: true },
  native: { protocol: 1, requireApproval: false, fullUiaTree: false },
};

function run(trial, firstActionMs, overrides = {}) {
  return {
    trial,
    firstActionMs,
    successfulClicks: firstActionMs === null ? 0 : 4,
    acknowledgedStepsComplete: firstActionMs !== null,
    taskComplete: null,
    outcomeVerification: 'unverified',
    usage: { totalTokens: 12, totalTokenCount: 12 },
    providerRequests: [],
    ...overrides,
  };
}

function payload(mode, runs, overrides = {}) {
  return {
    kind: 'cuebolt-real-benchmark-v1',
    mode,
    model: 'gemini-3.5-flash-lite',
    instruction: 'Click 1, then plus, then 2, then equals',
    targetTitle: 'Calculator',
    multiStep: true,
    mediaIncluded: false,
    captureMedia: true,
    fullUiaTree: false,
    require34: false,
    expectedSteps: 4,
    iterations: runs.length,
    taskSuccessVerified: false,
    contract,
    runs,
    ...overrides,
  };
}

const copy = (value) => JSON.parse(JSON.stringify(value));

test('comparator computes paired nearest-rank statistics without inferring task success', () => {
  const sequential = payload('sequential', [run(0, 2000), run(1, 1000)]);
  const concurrent = payload('concurrent', [run(0, 1000), run(1, 500)]);
  const { markdown, comparison } = compareBenchmarkPayloads(sequential, concurrent);
  assert.equal(comparison.latencySaved.mean.ms, 750);
  assert.equal(comparison.latencySaved.mean.percent, 50);
  assert.equal(comparison.pairedTrialCount, 2);
  assert.equal(comparison.sequential.outcomeUnverifiedTrials, 2);
  assert.equal(comparison.concurrent.outcomeUnverifiedTrials, 2);
  assert.equal(comparison.taskSuccessVerified, false);
  assert.match(markdown, /\| Task outcome \|/);
  assert.match(markdown, /0 verified \/ 2 unverified/);
  assert.ok(comparison.warnings.some((warning) => warning.includes('not task success')));
});

test('comparator rejects mismatched allowlist/adapter contracts and non-NDJSON pairs', () => {
  const sequential = payload('sequential', [run(0, 1000)]);
  const concurrent = payload('concurrent', [run(0, 500)]);
  const changed = copy(concurrent);
  changed.contract = { ...changed.contract, adapterSha256: 'c'.repeat(64) };
  assert.throws(() => compareBenchmarkPayloads(sequential, changed), /contract mismatch/i);
  assert.throws(() => compareBenchmarkPayloads(sequential, { ...concurrent, multiStep: false }), /configuration mismatch|NDJSON/);
  assert.throws(() => compareBenchmarkPayloads(sequential, { ...concurrent, mediaIncluded: true }), /mediaIncluded/);
  assert.throws(() => compareBenchmarkPayloads(sequential, { ...concurrent, captureMedia: false }), /captureMedia/);
  assert.throws(() => compareBenchmarkPayloads(sequential, { ...concurrent, contract: null }), /contract/);
  const missingOutcomeFlag = copy(concurrent);
  delete missingOutcomeFlag.taskSuccessVerified;
  missingOutcomeFlag.runs[0].taskComplete = true;
  assert.throws(() => compareBenchmarkPayloads(sequential, missingOutcomeFlag), /taskSuccessVerified=false/);
  const claimedOutcome = copy(concurrent);
  claimedOutcome.runs[0].taskComplete = true;
  assert.throws(() => compareBenchmarkPayloads(sequential, claimedOutcome), /claims an outcome/);
});

test('comparator retains failed trials in the pass-rate denominator and warns about missing vision evidence', () => {
  const sequential = payload('sequential', [run(0, null), run(1, 1200)], { mediaIncluded: true });
  const concurrent = payload('concurrent', [run(0, 500), run(1, null)], { mediaIncluded: true });
  const { comparison } = compareBenchmarkPayloads(sequential, concurrent);
  assert.equal(comparison.sequential.under1sPassRate, 0);
  assert.equal(comparison.concurrent.under1sPassRate, 0.5);
  assert.equal(comparison.pairedTrialCount, 0);
  assert.ok(comparison.warnings.some((warning) => warning.includes('Vision was requested')));
  assert.ok(comparison.warnings.some((warning) => warning.includes('failed/no-action')));
});

test('usage delta is signed and marked non-exact when either artifact omits usage', () => {
  const sequential = payload('sequential', [
    run(0, 1000, { usage: { totalTokens: 12 } }),
    run(1, 1100, { usage: {} }),
  ]);
  const concurrent = payload('concurrent', [
    run(0, 500, { usage: { totalTokens: 5 } }),
    run(1, 600, { usage: { totalTokenCount: 6 } }),
  ]);
  const { markdown, comparison } = compareBenchmarkPayloads(sequential, concurrent);
  assert.equal(comparison.sequential.totalTokens, 12);
  assert.equal(comparison.sequential.usageComplete, false);
  assert.equal(comparison.concurrent.totalTokens, 11);
  assert.equal(comparison.concurrent.usageComplete, true);
  assert.deepEqual(comparison.usageDelta, { sequentialMinusConcurrentTokens: 1, exact: false });
  assert.match(markdown, /1 \(not exact\) tokens/);
  assert.ok(comparison.warnings.some((warning) => warning.includes('lower bound')));
});

test('README comparison markers are replaced once and malformed markers fail closed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cuebolt-comparator-'));
  const path = join(directory, 'README.md');
  const { markdown, comparison } = compareBenchmarkPayloads(
    payload('sequential', [run(0, 1000)]),
    payload('concurrent', [run(0, 500)]),
  );
  try {
    await writeFile(path, '# Title\n\n<!-- REAL-BENCHMARK-COMPARISON:START -->old<!-- REAL-BENCHMARK-COMPARISON:END -->\n');
    await updateReadme(path, markdown, comparison);
    await updateReadme(path, markdown, comparison);
    const text = await readFile(path, 'utf8');
    assert.equal(text.includes('old'), false);
    assert.equal(text.split('<!-- REAL-BENCHMARK-COMPARISON:START -->').length - 1, 1);
    assert.equal(text.split('<!-- REAL-BENCHMARK-COMPARISON:END -->').length - 1, 1);
    assert.match(text, /Real paired Calculator benchmark/);
    await writeFile(path, '<!-- REAL-BENCHMARK-COMPARISON:START -->broken');
    await assert.rejects(updateReadme(path, markdown, comparison), /both exist or both be absent/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
