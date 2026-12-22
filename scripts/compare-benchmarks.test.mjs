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

function modelTextRun(trial, firstActionMs, overrides = {}) {
  return run(trial, firstActionMs, {
    observedOrigins: ['model'],
    observedRoutes: ['text'],
    providerRequests: [{ route: 'text', mediaIncluded: false }],
    actions: [{ ok: true, type: 'click', origin: 'model', route: 'text' }],
    ...overrides,
  });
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
  assert.equal(comparison.sequential.latencyGatePassed, false);
  assert.equal(comparison.concurrent.latencyGatePassed, false, 'exactly 1,000 ms does not pass');
  assert.match(markdown, /p95 <1,000 ms gate \(complete coverage\)/);
  const empty = compareBenchmarkPayloads(payload('sequential', []), payload('concurrent', []));
  assert.equal(empty.comparison.sequential.latencyGatePassed, null);
  assert.equal(empty.comparison.concurrent.latencyGatePassed, null);
  assert.match(empty.markdown, /UNKNOWN \(no trials\)/);
  assert.match(markdown, /\| Task outcome \|/);
  assert.match(markdown, /0 verified \/ 2 unverified/);
  assert.ok(comparison.warnings.some((warning) => warning.includes('not task success')));
  const explicitMetric = compareBenchmarkPayloads(
    payload('sequential', [run(0, 999, { finalIntentToActionMs: 100 })]),
    payload('concurrent', [run(0, 888, { finalIntentToActionMs: 50 })]),
  );
  assert.deepEqual(explicitMetric.comparison.pairedTrials, [
    { trial: 0, sequentialMs: 100, concurrentMs: 50, savedMs: 50 },
  ], 'paired savings use the explicit metric, not a conflicting legacy alias');
  const invalidExplicitMetric = compareBenchmarkPayloads(
    payload('sequential', [run(0, 100, { finalIntentToActionMs: null })]),
    payload('concurrent', [run(0, 50)]),
  );
  assert.equal(invalidExplicitMetric.comparison.pairedTrialCount, 0,
    'a present null explicit metric never falls back to the legacy alias for pairing');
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
  assert.throws(() => compareBenchmarkPayloads(
    { ...sequential, endpoint: { host: 'asia-south1-aiplatform.googleapis.com', region: 'asia-south1' } },
    { ...concurrent, endpoint: { host: 'us-central1-aiplatform.googleapis.com', region: 'us-central1' } },
  ), /configuration mismatch for endpoint/);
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
  assert.equal(comparison.sequential.latencyGatePassed, false, 'missing trials fail coverage');
  assert.equal(comparison.concurrent.latencyGatePassed, false, 'missing trials fail coverage');
  assert.equal(comparison.pairedTrialCount, 0);
  const allMissing = compareBenchmarkPayloads(
    payload('sequential', [run(0, null)]),
    payload('concurrent', [run(0, null)]),
  );
  assert.equal(allMissing.comparison.sequential.latencyGatePassed, false, 'nonempty all-missing coverage fails, rather than becoming unknown');
  assert.equal(allMissing.comparison.concurrent.latencyGatePassed, false);
  assert.match(allMissing.markdown, /FAIL \(0\/1 planned samples; p95 —\)/);
  assert.doesNotMatch(allMissing.markdown, /UNKNOWN/);
  assert.ok(comparison.warnings.some((warning) => warning.includes('Vision was requested')));
  assert.ok(comparison.warnings.some((warning) => warning.includes('failed/no-action')));
});

test('comparator fails truncated artifacts against their planned trial count', () => {
  const sequential = payload('sequential', [run(0, 100)], { iterations: 30 });
  const concurrent = payload('concurrent', [run(0, 100)], { iterations: 30 });
  const { comparison, markdown } = compareBenchmarkPayloads(sequential, concurrent);
  for (const summary of [comparison.sequential, comparison.concurrent]) {
    assert.equal(summary.trials, 1);
    assert.equal(summary.plannedTrials, 30);
    assert.equal(summary.latencyGatePassed, false);
    assert.equal(summary.under1sPassRate, 1 / 30);
    assert.equal(summary.usageComplete, false);
    assert.equal(summary.outcomeUnverifiedTrials, 30);
  }
  assert.match(markdown, /1\/30 planned samples/);
  assert.match(markdown, /Planned acknowledgement gate \| 1\/30 \| 1\/30/);
  assert.match(markdown, /0 verified \/ 30 unverified/);
  assert.equal(comparison.sequential.finalIntentToAction.percentileCoverage, 'partial');
  assert.match(markdown, /p95 finalIntentToActionMs \(partial coverage\)/);
  assert.match(markdown, /100 ms \(partial 1\/30 valid\/planned\)/);
  assert.ok(comparison.warnings.some((warning) => warning.includes('1/30 planned measured runs')));
  const emptyPlan = compareBenchmarkPayloads(
    payload('sequential', [], { iterations: 30 }),
    payload('concurrent', [], { iterations: 30 }),
  );
  assert.equal(emptyPlan.comparison.sequential.latencyGatePassed, false);
  assert.equal(emptyPlan.comparison.concurrent.latencyGatePassed, false);
  const fastUnbucketed = compareBenchmarkPayloads(
    payload('sequential', [
      run(0, 100, { timeToFirstCommandMs: 50 }),
      run(1, 200, { timeToFirstCommandMs: 75 }),
    ]),
    payload('concurrent', [
      run(0, 100, { timeToFirstCommandMs: 50 }),
      run(1, 200, { timeToFirstCommandMs: 75 }),
    ]),
  );
  assert.equal(fastUnbucketed.comparison.sequential.timeToFirstCommand.gatePassed, true);
  assert.equal(fastUnbucketed.comparison.sequential.finalIntentToAction.gatePassed, true);
  assert.equal(fastUnbucketed.comparison.sequential.cohortGatePassed, false);
  assert.equal(fastUnbucketed.comparison.sequential.subSecondGatePassed, false);
  const fastDeclared = compareBenchmarkPayloads(
    payload('sequential', [
      modelTextRun(0, 100, { timeToFirstCommandMs: 50 }),
      modelTextRun(1, 200, { timeToFirstCommandMs: 75 }),
    ], { latencyBucket: 'model-text' }),
    payload('concurrent', [
      modelTextRun(0, 100, { timeToFirstCommandMs: 50 }),
      modelTextRun(1, 200, { timeToFirstCommandMs: 75 }),
    ], { latencyBucket: 'model-text' }),
  );
  assert.equal(fastDeclared.comparison.sequential.cohortGatePassed, true);
  assert.equal(fastDeclared.comparison.sequential.subSecondGatePassed, true);
  const noActionDeclared = compareBenchmarkPayloads(
    payload('sequential', [modelTextRun(0, 100, { timeToFirstCommandMs: 50, actions: [] })], { latencyBucket: 'model-text' }),
    payload('concurrent', [modelTextRun(0, 100, { timeToFirstCommandMs: 50, actions: [] })], { latencyBucket: 'model-text' }),
  );
  assert.equal(noActionDeclared.comparison.sequential.finalIntentToAction.gatePassed, true);
  assert.equal(noActionDeclared.comparison.sequential.cohortGatePassed, false);
  assert.equal(noActionDeclared.comparison.sequential.subSecondGatePassed, false,
    'finite latency fields without a successful click cannot pass the combined gate');
  assert.throws(() => compareBenchmarkPayloads(
    payload('sequential', [run(0, 100)], { iterations: 0 }),
    payload('concurrent', [run(0, 100)], { iterations: 0 }),
  ), /zero planned trials but contains measured runs/);
  assert.throws(() => compareBenchmarkPayloads(
    payload('sequential', [run(0, 100), run(0, 200)]),
    payload('concurrent', [run(0, 100), run(1, 200)]),
  ), /duplicate trial ID 0/);
  assert.throws(() => compareBenchmarkPayloads(
    payload('sequential', [run(0, 100), run(2, 200)], { iterations: 2 }),
    payload('concurrent', [run(0, 100), run(1, 200)]),
  ), /invalid trial ID 2/);
  assert.throws(() => compareBenchmarkPayloads(
    payload('sequential', [run(0, 100), run(1, 200), run(2, 300)], { iterations: 2 }),
    payload('concurrent', [run(0, 100), run(1, 200)]),
  ), /extra runs are not allowed/);
});

test('comparator reports TTFC and final-intent metrics independently', () => {
  const sequential = payload('sequential', [
    modelTextRun(0, 500, { timeToFirstCommandMs: 100, finalIntentToActionMs: 500 }),
    modelTextRun(1, 1500, { timeToFirstCommandMs: 300, finalIntentToActionMs: 1500 }),
  ], { latencyBucket: 'model-text' });
  const concurrent = payload('concurrent', [
    modelTextRun(0, 400, { timeToFirstCommandMs: 80, finalIntentToActionMs: 400 }),
    modelTextRun(1, 600, { timeToFirstCommandMs: 200, finalIntentToActionMs: 600 }),
  ], { latencyBucket: 'model-text' });
  const { comparison, markdown } = compareBenchmarkPayloads(sequential, concurrent);
  assert.equal(comparison.sequential.timeToFirstCommand.p50Ms, 100);
  assert.equal(comparison.sequential.timeToFirstCommand.p95Ms, 300);
  assert.equal(comparison.sequential.timeToFirstCommand.under1sPercentage, 100);
  assert.equal(comparison.sequential.finalIntentToAction.p50Ms, 500);
  assert.equal(comparison.sequential.finalIntentToAction.p95Ms, 1500);
  assert.equal(comparison.sequential.finalIntentToAction.under1sPercentage, 50);
  assert.equal(comparison.sequential.subSecondGatePassed, false);
  assert.equal(comparison.concurrent.subSecondGatePassed, true);
  assert.match(markdown, /p50 timeToFirstCommandMs/);
  assert.match(markdown, /p95 finalIntentToActionMs/);
  assert.match(markdown, /<1 s timeToFirstCommandMs pass rate/);
});

test('comparator refuses mismatched warm-up declarations and mixed declared cohorts', () => {
  const sequential = payload('sequential', [run(0, 100)]);
  const concurrent = payload('concurrent', [run(0, 100)]);
  assert.throws(() => compareBenchmarkPayloads(sequential, { ...concurrent, warmupIterations: 2 }), /configuration mismatch for warmupIterations/i);
  const textSequential = payload('sequential', [run(0, 100, {
    phase: 'measured', observedOrigins: ['model'], observedRoutes: ['vision'],
    providerRequests: [{ route: 'vision', mediaIncluded: true }],
  })], { latencyBucket: 'model-text' });
  const textConcurrent = payload('concurrent', [run(0, 100, {
    phase: 'measured', observedOrigins: ['model'], observedRoutes: ['vision'],
    providerRequests: [{ route: 'vision', mediaIncluded: true }],
  })], { latencyBucket: 'model-text' });
  assert.throws(() => compareBenchmarkPayloads(textSequential, textConcurrent), /mixes provider route\/media evidence/);
  assert.throws(() => compareBenchmarkPayloads(
    payload('sequential', [run(0, 100, { observedOrigins: ['local'] })]),
    payload('concurrent', [run(0, 100)]),
  ), /unsupported origin=local/);
  assert.throws(() => compareBenchmarkPayloads(
    payload('sequential', [run(0, 100, { actions: [{ origin: 'unknown', route: 'text' }] })]),
    payload('concurrent', [run(0, 100)]),
  ), /unsupported command origin=unknown/);
  assert.throws(() => compareBenchmarkPayloads(
    payload('sequential', [modelTextRun(0, 100, { actions: [{ origin: 'model', route: 'vision' }] })], { latencyBucket: 'model-text' }),
    payload('concurrent', [modelTextRun(0, 100)], { latencyBucket: 'model-text' }),
  ), /mixes command origin\/route/);
  const warmupInMeasured = payload('sequential', [run(0, 100, { phase: 'warmup' })]);
  assert.throws(() => compareBenchmarkPayloads(warmupInMeasured, payload('concurrent', [run(0, 100)])), /warm-ups must remain in warmupRuns/);
  assert.throws(() => compareBenchmarkPayloads(
    payload('sequential', [], { iterations: 0, warmupIterations: 0, warmupRuns: [run(0, 100, { phase: 'warmup' })] }),
    payload('concurrent', [], { iterations: 0, warmupIterations: 0, warmupRuns: [] }),
  ), /zero warm-ups but contains warm-up runs/);
  assert.throws(() => compareBenchmarkPayloads(
    payload('sequential', [], { iterations: 0, warmupIterations: 2, warmupRuns: [
      run(0, 100, { phase: 'warmup' }), run(0, 100, { phase: 'warmup' }),
    ] }),
    payload('concurrent', [], { iterations: 0, warmupIterations: 2, warmupRuns: [
      run(0, 100, { phase: 'warmup' }), run(1, 100, { phase: 'warmup' }),
    ] }),
  ), /warm-up runs contain duplicate trial ID 0/);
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
  assert.equal(comparison.sequential.latencyGatePassed, false);
  assert.equal(comparison.concurrent.latencyGatePassed, true);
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

const deepseekAdapter = {
  provider: 'deepseek',
  model: 'deepseek-flash',
  baseUrlSha256: 'd'.repeat(64),
  endpointHost: 'api.deepseek.com',
  endpointLocation: null,
  authMode: 'apiKey',
  thinking: 'disabled',
  reasoningEffort: null,
  imageDetail: 'low',
  mediaMode: 'never',
  latencyBucket: null,
  maxOutputTokens: null,
  elementLimit: 50,
  transport: 'openai-compatible-sse',
  multiStep: true,
};
const deepseekContract = {
  provider: 'deepseek',
  allowlistSha256: 'a'.repeat(64),
  allowlistCount: 34,
  adapterSha256: 'e'.repeat(64),
  adapter: deepseekAdapter,
  native: { protocol: 1, requireApproval: false, fullUiaTree: true },
};

function deepseekRun(trial, finalIntentToActionMs, overrides = {}) {
  return {
    trial,
    finalIntentToActionMs,
    successfulClicks: finalIntentToActionMs === null ? 0 : 4,
    acknowledgedStepsComplete: finalIntentToActionMs !== null,
    taskComplete: null,
    outcomeVerification: 'unverified',
    observedOrigins: ['model'],
    observedRoutes: ['text'],
    providerRequests: [{ route: 'text', mediaIncluded: false }],
    actions: [{ ok: true, type: 'click', origin: 'model', route: 'text' }],
    usage: { totalTokens: 900, totalTokenCount: 900, provider: 'deepseek', reasoningTokens: 0 },
    ...overrides,
  };
}

function deepseekPayload(mode, runs, overrides = {}) {
  return {
    kind: 'cuebolt-real-benchmark-v1',
    mode,
    provider: 'deepseek',
    model: 'deepseek-flash',
    instruction: 'Click 1, then plus, then 2, then equals',
    targetTitle: 'Calculator',
    multiStep: true,
    mediaIncluded: true,
    captureMedia: true,
    fullUiaTree: true,
    require34: true,
    expectedSteps: 4,
    iterations: runs.length,
    warmupIterations: 0,
    latencyBucket: null,
    taskSuccessVerified: false,
    endpoint: { host: 'api.deepseek.com', region: null },
    contract: deepseekContract,
    runs,
    ...overrides,
  };
}

test('comparator accepts a matched DeepSeek pair and labels the active model and thinking mode', async () => {
  const sequential = deepseekPayload('sequential', [deepseekRun(0, 2200), deepseekRun(1, 2000)]);
  const concurrent = deepseekPayload('concurrent', [deepseekRun(0, 1200), deepseekRun(1, 1100)]);
  const { markdown, comparison } = compareBenchmarkPayloads(sequential, concurrent);
  assert.equal(comparison.provider, 'deepseek');
  assert.equal(comparison.model, 'deepseek-flash');
  assert.equal(comparison.thinking, 'disabled');
  assert.equal(comparison.imageDetail, 'low');
  assert.equal(comparison.endpointHost, 'api.deepseek.com');
  assert.equal(comparison.latencySaved.mean.ms, 950);
  assert.match(markdown, /p95 finalIntentToActionMs/);
  const directory = await mkdtemp(join(tmpdir(), 'cuebolt-compare-deepseek-'));
  try {
    const readme = join(directory, 'README.md');
    await writeFile(readme, '# Test\n');
    await updateReadme(readme, markdown, comparison);
    const text = await readFile(readme, 'utf8');
    assert.match(text, /Real paired Calculator benchmark — DeepSeek deepseek-flash \(thinking=disabled\)/);
    assert.match(text, /provider=deepseek, model=deepseek-flash, thinking=disabled, imageDetail=low/);
    assert.doesNotMatch(text, /Gemini/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('comparator rejects DeepSeek thinking, model, provider, endpoint, and cohort mismatches', () => {
  const sequential = deepseekPayload('sequential', [deepseekRun(0, 2200)]);
  const concurrent = deepseekPayload('concurrent', [deepseekRun(0, 1200)]);

  const thinkingChanged = copy(concurrent);
  thinkingChanged.contract.adapter.thinking = 'enabled';
  thinkingChanged.contract.adapter.reasoningEffort = 'high';
  assert.throws(() => compareBenchmarkPayloads(sequential, thinkingChanged), /thinking mismatch/i);

  const endpointChanged = copy(concurrent);
  endpointChanged.contract.adapter.endpointHost = 'proxy.example.invalid';
  assert.throws(() => compareBenchmarkPayloads(sequential, endpointChanged), /endpointHost mismatch/i);

  const providerChanged = copy(concurrent);
  providerChanged.provider = 'gemini';
  providerChanged.contract.provider = 'gemini';
  assert.throws(() => compareBenchmarkPayloads(sequential, providerChanged), /provider mismatch/i);

  const modelChanged = copy(concurrent);
  modelChanged.model = 'deepseek-other';
  assert.throws(() => compareBenchmarkPayloads(sequential, modelChanged), /configuration mismatch for model/i);

  const implicitThinking = copy(sequential);
  implicitThinking.contract = copy(deepseekContract);
  implicitThinking.contract.adapter.thinking = null;
  const implicitThinkingConcurrent = copy(concurrent);
  implicitThinkingConcurrent.contract = copy(deepseekContract);
  implicitThinkingConcurrent.contract.adapter.thinking = null;
  assert.throws(() => compareBenchmarkPayloads(implicitThinking, implicitThinkingConcurrent), /explicit thinking mode/i);

  const disabledWithEffort = copy(sequential);
  disabledWithEffort.contract = copy(deepseekContract);
  disabledWithEffort.contract.adapter.reasoningEffort = 'high';
  const disabledWithEffortConcurrent = copy(concurrent);
  disabledWithEffortConcurrent.contract = copy(deepseekContract);
  disabledWithEffortConcurrent.contract.adapter.reasoningEffort = 'high';
  assert.throws(() => compareBenchmarkPayloads(disabledWithEffort, disabledWithEffortConcurrent), /must not record a reasoningEffort/i);

  const routeChanged = copy(concurrent);
  routeChanged.runs[0].observedRoutes = ['vision'];
  assert.throws(() => compareBenchmarkPayloads(sequential, routeChanged), /observed command routes differ/i);
});
