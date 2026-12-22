import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const START = '<!-- REAL-BENCHMARK-COMPARISON:START -->';
const END = '<!-- REAL-BENCHMARK-COMPARISON:END -->';
const EXPECTED_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const PROVIDERS = new Set(['gemini', 'deepseek']);

function providerOf(payload) {
  return payload?.provider ?? payload?.contract?.provider ?? 'gemini';
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

function tokens(run) {
  return finite(run?.usage?.totalTokens ?? run?.usage?.totalTokenCount);
}

function metricValue(run, metric) {
  if (metric === 'timeToFirstCommandMs') return finite(run.timeToFirstCommandMs);
  // Read legacy artifacts, but never replace a present invalid/new null field
  // with the old alias and thereby manufacture coverage.
  return finite(Object.prototype.hasOwnProperty.call(run, 'finalIntentToActionMs') ? run.finalIntentToActionMs : run.firstActionMs);
}

function completePlannedTrials(runs, plannedTrials) {
  if (runs.length !== plannedTrials) return false;
  const ids = new Set(runs.map((run) => run.trial));
  return ids.size === plannedTrials && runs.every((run) => Number.isInteger(run.trial) && run.trial >= 0 && run.trial < plannedTrials);
}

function unverifiedPlannedOutcomes(runs, plannedTrials) {
  const byTrial = new Map();
  for (const run of runs) {
    if (Number.isInteger(run.trial) && run.trial >= 0 && run.trial < plannedTrials && !byTrial.has(run.trial)) {
      byTrial.set(run.trial, run);
    }
  }
  let count = 0;
  for (let trial = 0; trial < plannedTrials; trial += 1) {
    const run = byTrial.get(trial);
    if (!run || run.taskComplete === null || run.taskComplete === undefined) count += 1;
  }
  return count;
}

export function summarizeMetric(runs, plannedTrials, metric) {
  if (!Number.isInteger(plannedTrials) || plannedTrials < 0) throw new Error('iterations must be a nonnegative integer');
  const values = runs.map((run) => metricValue(run, metric)).filter((value) => value !== null).sort((a, b) => a - b);
  const completeCoverage = completePlannedTrials(runs, plannedTrials) && values.length === plannedTrials;
  const emptyPlan = plannedTrials === 0 && runs.length === 0;
  const percentileCoverage = emptyPlan ? 'empty' : values.length === 0 ? 'unavailable' : completeCoverage ? 'complete' : 'partial';
  const p95Ms = percentile(values, 95);
  const under1sPassRate = plannedTrials ? values.filter((value) => value < 1000).length / plannedTrials : null;
  return {
    plannedTrials,
    validSamples: values.length,
    meanMs: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
    p50Ms: percentile(values, 50),
    p95Ms,
    under1sPassRate,
    under1sPercentage: under1sPassRate === null ? null : under1sPassRate * 100,
    completeCoverage,
    /** Descriptive percentiles never substitute for planned-trial coverage. */
    percentileCoverage,
    gatePassed: emptyPlan ? null : !completeCoverage ? false : p95Ms !== null && p95Ms < 1000,
  };
}

export function summarize(runs, plannedTrials = runs.length, cohort = { declaredBucket: null, homogeneous: false }) {
  if (!Number.isInteger(plannedTrials) || plannedTrials < 0) throw new Error('iterations must be a nonnegative integer');
  const timeToFirstCommand = summarizeMetric(runs, plannedTrials, 'timeToFirstCommandMs');
  const finalIntentToAction = summarizeMetric(runs, plannedTrials, 'finalIntentToActionMs');
  const totalTokens = runs.reduce((sum, run) => sum + (tokens(run) ?? 0), 0);
  const coverage = completePlannedTrials(runs, plannedTrials);
  const emptyPlan = plannedTrials === 0 && runs.length === 0;
  const cohortGatePassed = emptyPlan ? null : coverage && cohort.declaredBucket != null && cohort.homogeneous === true;
  return {
    timeToFirstCommand,
    finalIntentToAction,
    cohortGatePassed,
    subSecondGatePassed: emptyPlan ? null : cohortGatePassed === true && timeToFirstCommand.gatePassed === true && finalIntentToAction.gatePassed === true,
    trials: runs.length,
    plannedTrials,
    validLatencySamples: finalIntentToAction.validSamples,
    meanMs: finalIntentToAction.meanMs,
    medianMs: finalIntentToAction.p50Ms,
    p95Ms: finalIntentToAction.p95Ms,
    latencyGatePassed: finalIntentToAction.gatePassed,
    under1sPassRate: finalIntentToAction.under1sPassRate,
    totalTokens,
    usageComplete: plannedTrials > 0 && coverage && runs.every((run) => tokens(run) !== null),
    successfulClicks: runs.reduce((sum, run) => sum + (Number(run.successfulClicks) || 0), 0),
    acknowledgedStepsCompleteTrials: runs.filter((run) => run.acknowledgedStepsComplete === true).length,
    taskCompleteTrials: runs.filter((run) => run.taskComplete === true).length,
    outcomeUnverifiedTrials: unverifiedPlannedOutcomes(runs, plannedTrials),
  };
}

function saving(sequential, concurrent) {
  if (sequential === null || concurrent === null || !Number.isFinite(sequential) || !Number.isFinite(concurrent)) {
    return { ms: null, percent: null };
  }
  const ms = sequential - concurrent;
  return { ms, percent: sequential === 0 ? null : (ms / sequential) * 100 };
}

function number(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return String(Math.round(value * 1_000_000) / 1_000_000);
}

function ms(value) {
  return value === null || value === undefined ? '—' : `${number(value)} ms`;
}

function percent(value) {
  return value === null || value === undefined ? '—' : `${number(value * 100)}%`;
}

function sampleLabel(label, ...summaries) {
  return summaries.some((summary) => summary.percentileCoverage === 'partial') ? `${label} (partial coverage)` : label;
}

function sampleMs(value, summary) {
  const text = ms(value);
  return summary.percentileCoverage === 'partial'
    ? `${text} (partial ${summary.validSamples}/${summary.plannedTrials} valid/planned)`
    : text;
}

function latencyGateText(summary) {
  if (summary.latencyGatePassed === null) return 'UNKNOWN (no trials)';
  if (summary.latencyGatePassed) return 'PASS';
  return `FAIL (${summary.validLatencySamples}/${summary.plannedTrials} planned samples; p95 ${ms(summary.p95Ms)})`;
}

function savingText(value) {
  if (value.ms === null) return '—';
  return `${number(value.ms)} ms / ${value.percent === null ? '—' : `${number(value.percent)}%`}`;
}

function validateTrialIds(runs, plannedTrials, name, label) {
  if (runs.length > plannedTrials) {
    throw new Error(`${name} contains ${runs.length} ${label} runs for ${plannedTrials} planned trials; extra runs are not allowed`);
  }
  const seen = new Set();
  for (const run of runs) {
    if (!Number.isInteger(run.trial) || run.trial < 0 || run.trial >= plannedTrials) {
      throw new Error(`${name} ${label} run has invalid trial ID ${run.trial}; expected an integer in 0..${plannedTrials - 1}`);
    }
    if (seen.has(run.trial)) throw new Error(`${name} ${label} runs contain duplicate trial ID ${run.trial}`);
    seen.add(run.trial);
  }
}

function validatePair(sequential, concurrent) {
  if (sequential?.kind !== 'cuebolt-real-benchmark-v1' || concurrent?.kind !== 'cuebolt-real-benchmark-v1') {
    throw new Error('Both inputs must be cuebolt-real-benchmark-v1 JSON files from scripts/real-benchmark.ts');
  }
  if (sequential.mode !== 'sequential' || concurrent.mode !== 'concurrent') {
    throw new Error('Input order must be sequential JSON followed by concurrent JSON');
  }
  const sequentialProvider = providerOf(sequential);
  const concurrentProvider = providerOf(concurrent);
  if (!PROVIDERS.has(sequentialProvider)) throw new Error(`Unsupported benchmark provider: ${sequentialProvider}`);
  if (sequentialProvider !== concurrentProvider) {
    throw new Error(`Benchmark provider mismatch: sequential=${sequentialProvider}, concurrent=${concurrentProvider}; both modes must use the same provider`);
  }
  const fields = ['provider', 'model', 'instruction', 'targetTitle', 'multiStep', 'mediaIncluded', 'captureMedia', 'fullUiaTree', 'require34', 'expectedSteps', 'iterations', 'warmupIterations', 'latencyBucket', 'metricDefinitions'];
  for (const field of fields) {
    if (JSON.stringify(sequential[field]) !== JSON.stringify(concurrent[field])) {
      throw new Error(`Benchmark configuration mismatch for ${field}; rerun both modes with identical settings`);
    }
  }
  // Null/undefined are equivalent only for legacy artifacts that predate the
  // endpoint report. Two different reported endpoints must never be paired.
  if (JSON.stringify(sequential.endpoint ?? null) !== JSON.stringify(concurrent.endpoint ?? null)) {
    throw new Error('Benchmark configuration mismatch for endpoint; rerun both modes against the identical host and region');
  }
  if (sequentialProvider === 'gemini' && (sequential.model !== EXPECTED_GEMINI_MODEL || concurrent.model !== EXPECTED_GEMINI_MODEL)) {
    throw new Error(`The Gemini real comparison requires exactly ${EXPECTED_GEMINI_MODEL}`);
  }
  if (sequential.multiStep !== true || concurrent.multiStep !== true) {
    throw new Error('The real comparison requires the same opt-in NDJSON multi-step prompt in both modes');
  }
  if (!sequential.contract || !concurrent.contract) {
    throw new Error('Both real benchmark files require a credential-free allowlist/adapter contract');
  }
  for (const field of ['provider', 'allowlistSha256', 'allowlistCount', 'adapterSha256', 'native']) {
    if (JSON.stringify(sequential.contract[field]) !== JSON.stringify(concurrent.contract[field])) {
      throw new Error(`Benchmark contract mismatch for ${field}; rerun both modes with the identical allowlist and adapters`);
    }
  }
  if (sequentialProvider === 'deepseek') {
    if (typeof sequential.model !== 'string' || !sequential.model.trim() || sequential.model !== concurrent.model) {
      throw new Error('DeepSeek comparison requires the same explicit model ID in both modes');
    }
    const left = sequential.contract.adapter ?? {};
    const right = concurrent.contract.adapter ?? {};
    if (left.provider !== 'deepseek' || right.provider !== 'deepseek') {
      throw new Error('DeepSeek comparison requires contract.adapter.provider=deepseek in both artifacts');
    }
    for (const field of ['thinking', 'reasoningEffort', 'imageDetail', 'mediaMode', 'endpointHost', 'endpointLocation', 'baseUrlSha256', 'transport']) {
      if (JSON.stringify(left[field] ?? null) !== JSON.stringify(right[field] ?? null)) {
        throw new Error(`Benchmark DeepSeek ${field} mismatch; rerun both modes with the same provider settings and endpoint`);
      }
    }
    if (left.thinking !== 'enabled' && left.thinking !== 'disabled') {
      throw new Error('DeepSeek comparison requires an explicit thinking mode (enabled or disabled) in the contract');
    }
    if (left.thinking === 'enabled' && !left.reasoningEffort) {
      throw new Error('DeepSeek comparison with thinking=enabled requires a recorded reasoningEffort');
    }
    if (left.thinking === 'disabled' && left.reasoningEffort != null) {
      throw new Error('DeepSeek comparison with thinking=disabled must not record a reasoningEffort');
    }
  }
  const declaredCohort = (payload) => payload.cohort?.declaredBucket ?? payload.latencyBucket ?? null;
  if (declaredCohort(sequential) !== declaredCohort(concurrent)) {
    throw new Error('Benchmark cohort mismatch: sequential and concurrent must declare the same latency bucket');
  }
  const observedRoutes = (payload) => JSON.stringify([...new Set((payload.runs ?? []).flatMap((run) => run.observedRoutes ?? []))].sort());
  if (observedRoutes(sequential) !== observedRoutes(concurrent)) {
    throw new Error('Benchmark cohort mismatch: observed command routes differ between sequential and concurrent');
  }
  for (const [name, payload] of [['sequential', sequential], ['concurrent', concurrent]]) {
    if (!/^[a-f0-9]{64}$/.test(payload.contract.allowlistSha256) || !/^[a-f0-9]{64}$/.test(payload.contract.adapterSha256)) {
      throw new Error(`${name} contract hashes are malformed`);
    }
    if (payload.taskSuccessVerified !== false) {
      throw new Error('This comparator accepts only raw runner artifacts that explicitly declare taskSuccessVerified=false; independent outcome labels must be analyzed separately');
    }
  }
  if (!Array.isArray(sequential.runs) || !Array.isArray(concurrent.runs)) throw new Error('Both files require raw runs arrays');
  for (const [name, payload] of [['sequential', sequential], ['concurrent', concurrent]]) {
    if (!Number.isInteger(payload.iterations) || payload.iterations < 0) {
      throw new Error(`${name} iterations must be a nonnegative integer`);
    }
    if (payload.iterations === 0 && payload.runs.length > 0) {
      throw new Error(`${name} declares zero planned trials but contains measured runs`);
    }
    validateTrialIds(payload.runs, payload.iterations, name, 'measured');
    if (payload.warmupIterations !== undefined && (!Number.isInteger(payload.warmupIterations) || payload.warmupIterations < 0)) {
      throw new Error(`${name} warmupIterations must be a nonnegative integer`);
    }
    if (payload.warmupRuns !== undefined && !Array.isArray(payload.warmupRuns)) {
      throw new Error(`${name} warmupRuns must be an array when present`);
    }
    if ((payload.warmupIterations ?? 0) === 0 && (payload.warmupRuns?.length ?? 0) > 0) {
      throw new Error(`${name} declares zero warm-ups but contains warm-up runs`);
    }
    validateTrialIds(payload.warmupRuns ?? [], payload.warmupIterations ?? 0, name, 'warm-up');
    for (const run of payload.warmupRuns ?? []) {
      if (run.phase !== 'warmup') throw new Error(`${name} warmupRuns contains a run without phase=warmup`);
      if (payload.taskSuccessVerified === false && run.taskComplete !== null && run.taskComplete !== undefined) {
        throw new Error(`${name} warm-up run ${run.trial} claims an outcome while taskSuccessVerified=false`);
      }
    }
    if (payload.latencyBucket != null && !['model-text', 'model-vision'].includes(payload.latencyBucket)) {
      throw new Error(`${name} has an invalid latencyBucket`);
    }
    for (const run of payload.runs) {
      if (run.phase !== undefined && run.phase !== 'measured') {
        throw new Error(`${name} measured runs contain a ${run.phase} phase; warm-ups must remain in warmupRuns`);
      }
      for (const origin of run.observedOrigins ?? []) {
        if (origin !== 'model') throw new Error(`${name} run ${run.trial} mixes unsupported origin=${origin} into the real model benchmark`);
      }
      for (const action of run.actions ?? []) {
        if (action.origin != null && action.origin !== 'model') {
          throw new Error(`${name} run ${run.trial} mixes unsupported command origin=${action.origin} into the real model benchmark`);
        }
      }
      if (payload.latencyBucket != null) {
        const expectedRoute = payload.latencyBucket === 'model-text' ? 'text' : 'vision';
        const expectedMedia = payload.latencyBucket === 'model-vision';
        for (const request of run.providerRequests ?? []) {
          if (request.route !== expectedRoute || request.mediaIncluded !== expectedMedia) {
            throw new Error(`${name} run ${run.trial} mixes provider route/media evidence into ${payload.latencyBucket}`);
          }
        }
        for (const action of run.actions ?? []) {
          if (action.origin !== 'model' || action.route !== expectedRoute) {
            throw new Error(`${name} run ${run.trial} mixes command origin/route into ${payload.latencyBucket}`);
          }
        }
        for (const route of run.observedRoutes ?? []) {
          if (route !== expectedRoute) throw new Error(`${name} run ${run.trial} mixes route=${route} into ${payload.latencyBucket}`);
        }
      }
      if (payload.taskSuccessVerified === false && run.taskComplete !== null && run.taskComplete !== undefined) {
        throw new Error(`${name} run ${run.trial} claims an outcome while the artifact declares taskSuccessVerified=false`);
      }
      if (run.taskComplete !== null && run.taskComplete !== undefined && typeof run.taskComplete !== 'boolean') {
        throw new Error(`${name} run ${run.trial} has an invalid taskComplete value`);
      }
    }
  }
}

function cohortInput(payload) {
  const declaredBucket = payload.latencyBucket ?? null;
  if (declaredBucket === null) return { declaredBucket, homogeneous: false };
  const expectedRoute = declaredBucket === 'model-text' ? 'text' : 'vision';
  const expectedMedia = declaredBucket === 'model-vision';
  const homogeneous = payload.runs.length > 0 && payload.runs.every((run) => {
    const origins = run.observedOrigins ?? [];
    const routes = run.observedRoutes ?? [];
    const requests = run.providerRequests ?? [];
    const actions = run.actions ?? [];
    return origins.length > 0 && origins.every((origin) => origin === 'model') &&
      routes.length > 0 && routes.every((route) => route === expectedRoute) &&
      requests.length > 0 && requests.every((request) => request.route === expectedRoute && request.mediaIncluded === expectedMedia) &&
      actions.some((action) => action.ok === true && action.type === 'click' && action.origin === 'model' && action.route === expectedRoute) &&
      actions.every((action) => action.origin === 'model' && action.route === expectedRoute);
  });
  return { declaredBucket, homogeneous };
}

export function compareBenchmarkPayloads(sequential, concurrent) {
  validatePair(sequential, concurrent);
  const sequentialSummary = summarize(sequential.runs, sequential.iterations, cohortInput(sequential));
  const concurrentSummary = summarize(concurrent.runs, concurrent.iterations, cohortInput(concurrent));
  const concurrentByTrial = new Map(concurrent.runs.map((run) => [run.trial, run]));
  const paired = sequential.runs.flatMap((run) => {
    const other = concurrentByTrial.get(run.trial);
    const left = metricValue(run, 'finalIntentToActionMs');
    const right = other ? metricValue(other, 'finalIntentToActionMs') : null;
    return left !== null && right !== null ? [{ trial: run.trial, sequentialMs: left, concurrentMs: right, savedMs: left - right }] : [];
  });
  const pairedMeanSavedMs = paired.length ? paired.reduce((sum, pair) => sum + pair.savedMs, 0) / paired.length : null;
  const pairedMeanPercent = paired.length && paired.reduce((sum, pair) => sum + pair.sequentialMs, 0) !== 0
    ? (pairedMeanSavedMs / (paired.reduce((sum, pair) => sum + pair.sequentialMs, 0) / paired.length)) * 100
    : null;
  const savings = {
    mean: saving(sequentialSummary.meanMs, concurrentSummary.meanMs),
    median: saving(sequentialSummary.medianMs, concurrentSummary.medianMs),
    p95: saving(sequentialSummary.p95Ms, concurrentSummary.p95Ms),
    pairedMean: { ms: pairedMeanSavedMs, percent: pairedMeanPercent },
  };
  const passRateDelta = sequentialSummary.under1sPassRate !== null && concurrentSummary.under1sPassRate !== null
    ? (concurrentSummary.under1sPassRate - sequentialSummary.under1sPassRate) * 100
    : null;
  const tokenDelta = sequentialSummary.totalTokens - concurrentSummary.totalTokens;
  const usageDeltaExact = sequentialSummary.usageComplete && concurrentSummary.usageComplete;
  const ttfcPassRateDelta = sequentialSummary.timeToFirstCommand.under1sPassRate !== null && concurrentSummary.timeToFirstCommand.under1sPassRate !== null
    ? (concurrentSummary.timeToFirstCommand.under1sPassRate - sequentialSummary.timeToFirstCommand.under1sPassRate) * 100
    : null;
  const rows = [
    `| ${sampleLabel('p50 timeToFirstCommandMs', sequentialSummary.timeToFirstCommand, concurrentSummary.timeToFirstCommand)} | ${sampleMs(sequentialSummary.timeToFirstCommand.p50Ms, sequentialSummary.timeToFirstCommand)} | ${sampleMs(concurrentSummary.timeToFirstCommand.p50Ms, concurrentSummary.timeToFirstCommand)} | ${savingText(saving(sequentialSummary.timeToFirstCommand.p50Ms, concurrentSummary.timeToFirstCommand.p50Ms))} |`,
    `| ${sampleLabel('p95 timeToFirstCommandMs', sequentialSummary.timeToFirstCommand, concurrentSummary.timeToFirstCommand)} | ${sampleMs(sequentialSummary.timeToFirstCommand.p95Ms, sequentialSummary.timeToFirstCommand)} | ${sampleMs(concurrentSummary.timeToFirstCommand.p95Ms, concurrentSummary.timeToFirstCommand)} | ${savingText(saving(sequentialSummary.timeToFirstCommand.p95Ms, concurrentSummary.timeToFirstCommand.p95Ms))} |`,
    `| <1 s timeToFirstCommandMs pass rate | ${percent(sequentialSummary.timeToFirstCommand.under1sPassRate)} | ${percent(concurrentSummary.timeToFirstCommand.under1sPassRate)} | ${ttfcPassRateDelta === null ? '—' : `${number(ttfcPassRateDelta)} percentage points`} |`,
    `| ${sampleLabel('Mean finalIntentToActionMs', sequentialSummary.finalIntentToAction, concurrentSummary.finalIntentToAction)} | ${sampleMs(sequentialSummary.meanMs, sequentialSummary.finalIntentToAction)} | ${sampleMs(concurrentSummary.meanMs, concurrentSummary.finalIntentToAction)} | ${savingText(savings.mean)} |`,
    `| ${sampleLabel('p50 finalIntentToActionMs', sequentialSummary.finalIntentToAction, concurrentSummary.finalIntentToAction)} | ${sampleMs(sequentialSummary.medianMs, sequentialSummary.finalIntentToAction)} | ${sampleMs(concurrentSummary.medianMs, concurrentSummary.finalIntentToAction)} | ${savingText(savings.median)} |`,
    `| ${sampleLabel('p95 finalIntentToActionMs', sequentialSummary.finalIntentToAction, concurrentSummary.finalIntentToAction)} | ${sampleMs(sequentialSummary.p95Ms, sequentialSummary.finalIntentToAction)} | ${sampleMs(concurrentSummary.p95Ms, concurrentSummary.finalIntentToAction)} | ${savingText(savings.p95)} |`,
    `| p95 <1,000 ms gate (complete coverage) | ${latencyGateText(sequentialSummary)} | ${latencyGateText(concurrentSummary)} | task success separate |`,
    `| <1 s finalIntentToActionMs pass rate | ${percent(sequentialSummary.under1sPassRate)} | ${percent(concurrentSummary.under1sPassRate)} | ${passRateDelta === null ? '—' : `${number(passRateDelta)} percentage points`} |`,
    `| Planned acknowledgement gate | ${sequentialSummary.acknowledgedStepsCompleteTrials}/${sequentialSummary.plannedTrials} | ${concurrentSummary.acknowledgedStepsCompleteTrials}/${concurrentSummary.plannedTrials} | acknowledgements only; unrun trials remain in the denominator |`,
    `| Task outcome | ${sequentialSummary.taskCompleteTrials} verified / ${sequentialSummary.outcomeUnverifiedTrials} unverified | ${concurrentSummary.taskCompleteTrials} verified / ${concurrentSummary.outcomeUnverifiedTrials} unverified | not inferred from clicks |`,
    `| Total reported tokens | ${number(sequentialSummary.totalTokens)}${sequentialSummary.usageComplete ? '' : '+'} | ${number(concurrentSummary.totalTokens)}${concurrentSummary.usageComplete ? '' : '+'} | ${number(tokenDelta)}${usageDeltaExact ? '' : ' (not exact)'} tokens |`,
  ];
  const markdown = [
    '| Metric | Sequential | Concurrent | Saved / delta |',
    '| --- | ---: | ---: | ---: |',
    ...rows,
  ].join('\n');
  const warnings = [];
  for (const [name, payload, summary] of [
    ['sequential', sequential, sequentialSummary],
    ['concurrent', concurrent, concurrentSummary],
  ]) {
    if (payload.runs.length !== payload.iterations) {
      warnings.push(`${name} artifact contains ${payload.runs.length}/${payload.iterations} planned measured runs; missing runs fail latency coverage and remain in the <1 s denominator.`);
    }
    const plannedWarmups = payload.warmupIterations ?? 0;
    const completedWarmups = payload.warmupRuns?.length ?? 0;
    if (completedWarmups !== plannedWarmups) {
      warnings.push(`${name} artifact contains ${completedWarmups}/${plannedWarmups} declared warm-up runs; warm-ups are reported separately and never silently discarded.`);
    }
    if (summary.validLatencySamples !== payload.iterations) {
      warnings.push(`${name} has ${summary.validLatencySamples}/${payload.iterations} valid planned final-intent/action samples; fast completed trials cannot hide failed or missing trials.`);
    }
    if (summary.timeToFirstCommand.validSamples !== payload.iterations) {
      warnings.push(`${name} has ${summary.timeToFirstCommand.validSamples}/${payload.iterations} valid planned time-to-first-command samples; provider TTFT is not substituted and missing samples fail the combined gate.`);
    }
    if (payload.iterations > 0 && summary.cohortGatePassed !== true) {
      warnings.push(`${name} has no declared homogeneous complete cohort; its arithmetic metric summaries remain visible but subSecondGatePassed cannot pass or mix routes/origins.`);
    }
  }
  if (sequential.coldStartup?.includedInMeasuredAggregate !== concurrent.coldStartup?.includedInMeasuredAggregate) {
    warnings.push('Cold-start inclusion differs between modes; compare the marked cold run separately and do not claim a like-for-like warm distribution.');
  }
  if (paired.length !== sequential.runs.length || paired.length !== concurrent.runs.length) {
    warnings.push('Only trials with a finite final-intent-to-action acknowledgement in both modes are included in paired savings; failed/no-action trials remain in the pass-rate denominator.');
  }
  if (!sequentialSummary.usageComplete || !concurrentSummary.usageComplete) {
    warnings.push('One or more runs omitted provider usage. Token totals marked + are lower bounds, not exact totals.');
  }
  if (sequentialSummary.outcomeUnverifiedTrials > 0 || concurrentSummary.outcomeUnverifiedTrials > 0) {
    warnings.push('Calculator task outcomes are unverified unless independently labeled; planned native acknowledgements are not task success or wrong-click evidence.');
  }
  if (sequential.mediaIncluded || concurrent.mediaIncluded) {
    const visionObserved = [...sequential.runs, ...concurrent.runs].some((run) =>
      (run.providerRequests ?? []).some((request) => request.mediaIncluded === true && request.route === 'vision'));
    if (!visionObserved) warnings.push('Vision was requested but no provider request recorded mediaIncluded=true with route=vision; do not claim a vision run passed.');
  }
  const adapter = sequential.contract?.adapter ?? {};
  const comparison = {
    kind: 'cuebolt-real-benchmark-comparison-v1',
    generatedAt: new Date().toISOString(),
    provider: providerOf(sequential),
    model: sequential.model,
    thinking: adapter.thinking ?? null,
    reasoningEffort: adapter.reasoningEffort ?? null,
    imageDetail: adapter.imageDetail ?? null,
    endpointHost: adapter.endpointHost ?? null,
    instruction: sequential.instruction,
    targetTitle: sequential.targetTitle,
    warmupIterations: sequential.warmupIterations ?? 0,
    latencyBucket: sequential.latencyBucket ?? null,
    endpoint: sequential.endpoint ?? null,
    cohort: sequential.cohort ?? null,
    contract: sequential.contract,
    taskSuccessVerified: false,
    outcomeDefinition: 'taskComplete is null without an independent application-outcome label; acknowledgedStepsComplete counts native acknowledgements only',
    sequential: sequentialSummary,
    concurrent: concurrentSummary,
    latencySaved: savings,
    pairedTrials: paired,
    pairedTrialCount: paired.length,
    passRateDeltaPercentagePoints: passRateDelta,
    timeToFirstCommandPassRateDeltaPercentagePoints: ttfcPassRateDelta,
    usageDelta: { sequentialMinusConcurrentTokens: tokenDelta, exact: usageDeltaExact },
    percentileMethod: 'nearest-rank: sorted[ceil(p/100*N)-1]; percentileCoverage=partial labels descriptive statistics over valid samples only and never satisfies planned coverage',
    metricDefinitions: {
      timeToFirstCommandMs: 'final intent timestamp after initial capture to first executable parsed command; provider request-scoped TTFC/TTFT is separate',
      finalIntentToActionMs: 'final intent timestamp after initial capture to first successful native click acknowledgement; legacy firstActionMs is an alias in new artifacts',
    },
    latencyDefinition: 'finalIntentToActionMs: final intent timestamp to first successful native executor acknowledgement; not verified task success',
    latencyGateDefinition: 'finalIntentToActionMs gate: null only for a genuinely empty plan with no runs; false for malformed artifacts, incomplete/invalid coverage below the planned count, or nearest-rank p95 >= 1,000 ms; true only with complete planned coverage and p95 < 1,000 ms; independent of task success',
    subSecondGateDefinition: 'true only for a declared homogeneous complete cohort with raw provider/command and successful-model-click evidence when both timeToFirstCommandMs and finalIntentToActionMs have complete planned coverage and nearest-rank p95 strictly < 1,000 ms; unbucketed/mixed-route/no-action artifacts fail; null only for a genuinely empty plan with no runs',
    warnings,
  };
  return { markdown, comparison };
}

async function writeFlushed(path, text) {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true });
  const handle = await open(destination, 'w');
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function updateReadme(path, markdown, comparison) {
  const destination = resolve(path);
  const current = await readFile(destination, 'utf8');
  const section = [
    START,
    `### Real paired Calculator benchmark — ${comparison.provider === 'deepseek' ? `DeepSeek ${comparison.model}${comparison.thinking ? ` (thinking=${comparison.thinking})` : ''}` : `Gemini ${comparison.model}`}`,
    '',
    `Generated ${comparison.generatedAt} from the raw sequential/concurrent JSON runs.`,
    '',
    markdown,
    '',
    `Paired mean latency saved: **${ms(comparison.latencySaved.pairedMean.ms)} / ${comparison.latencySaved.pairedMean.percent === null ? '—' : `${number(comparison.latencySaved.pairedMean.percent)}%`}** across ${comparison.pairedTrialCount} paired trial(s).`,
    '',
    ...comparison.warnings.map((warning) => `> **Evidence note:** ${warning}`),
    '',
    `Latency is final intent to first native acknowledgement, not verified Calculator task success. Both modes used provider=${comparison.provider}, model=${comparison.model}${comparison.provider === 'deepseek' ? `, thinking=${comparison.thinking}, imageDetail=${comparison.imageDetail ?? 'default'}` : ''} with the same prompt policy, target, media setting, and allowlist.`,
    END,
  ].join('\n');
  const hasStart = current.includes(START);
  const hasEnd = current.includes(END);
  if (hasStart !== hasEnd) throw new Error('README comparison markers must either both exist or both be absent');
  let next;
  if (hasStart) {
    const start = current.indexOf(START);
    const end = current.indexOf(END, start + START.length);
    if (end < 0 || current.indexOf(START, start + START.length) >= 0 || current.indexOf(END, end + END.length) >= 0) {
      throw new Error('README contains duplicate or misordered comparison markers');
    }
    // Slice rather than using a replacement string so metric text containing
    // `$&` or similar sequences cannot be interpreted by String.replace.
    next = `${current.slice(0, start)}${section}${current.slice(end + END.length)}`;
  } else {
    next = `${current.trimEnd()}\n\n${section}\n`;
  }
  await writeFlushed(destination, next);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node scripts/compare-benchmarks.mjs sequential.json concurrent.json --readme=README.md [--out=comparison.json]');
    console.log('Both inputs must be raw real-benchmark JSON artifacts with identical contracts and settings.');
    return;
  }
  const positional = [];
  let readme = '';
  let out = '';
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--readme' || argument.startsWith('--readme=')) {
      readme = argument.includes('=') ? argument.slice(argument.indexOf('=') + 1) : args[++index];
    } else if (argument === '--out' || argument.startsWith('--out=')) {
      out = argument.includes('=') ? argument.slice(argument.indexOf('=') + 1) : args[++index];
    } else if (argument.startsWith('--')) throw new Error(`Unknown argument: ${argument}`);
    else positional.push(argument);
  }
  if (positional.length !== 2 || !readme && !out) throw new Error('Usage: node scripts/compare-benchmarks.mjs sequential.json concurrent.json --readme=README.md [--out=comparison.json]');
  const sequential = JSON.parse(await readFile(resolve(positional[0]), 'utf8'));
  const concurrent = JSON.parse(await readFile(resolve(positional[1]), 'utf8'));
  const { markdown, comparison } = compareBenchmarkPayloads(sequential, concurrent);
  if (out) await writeFlushed(out, `${JSON.stringify(comparison, null, 2)}\n`);
  if (readme) await updateReadme(readme, markdown, comparison);
  console.log(markdown);
  console.log(`\nPaired mean latency saved: ${savingText(comparison.latencySaved.pairedMean)} across ${comparison.pairedTrialCount} trial(s).`);
  for (const warning of comparison.warnings) console.error(`Evidence note: ${warning}`);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
