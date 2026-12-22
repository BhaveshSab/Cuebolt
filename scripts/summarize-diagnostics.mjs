import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

let directory = '';
let output = '';
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--out') {
    if (!args[index + 1]) throw new Error('--out requires a path');
    output = args[++index];
  }
  else if (!arg.startsWith('--') && !directory) directory = arg;
  else throw new Error(`Unknown argument: ${arg}`);
}
if (!directory) directory = './benchmarks/diagnostics';

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

function summarize(values) {
  return {
    count: values.length,
    minMs: values.length ? Math.min(...values) : null,
    p50Ms: percentile(values, 50),
    p95Ms: percentile(values, 95),
    p99Ms: percentile(values, 99),
    maxMs: values.length ? Math.max(...values) : null,
  };
}

function targetBelow(summary, targetMs) {
  if (summary.count === 0) return null;
  return summary.p95Ms < targetMs;
}

function targetUnder1000Ms(summary) {
  return targetBelow(summary, 1000);
}

const nativeTimingFields = [
  'queueDurationMs', 'approvalMs', 'hostPreNativeMs',
  'nativeSnapshotMs', 'nativeValidationMs', 'nativeSendInputMs', 'nativeTotalMs',
  'nativeRoundTripMs', 'nativeRoundTripResidualMs', 'hostResponseToAckMs', 'executorDurationMs',
  'nativeHostWriteMs', 'nativeHelperDispatchMs', 'nativeRequestDeliveryMs', 'nativeResponseResidualMs',
];

function diagnosticProvider(timing) {
  // Provider-less artifacts predate selectable providers and are legacy Gemini.
  return timing.provider === undefined ? 'gemini' : timing.provider;
}

function diagnosticRoute(timing) {
  const route = typeof timing.route === 'string' ? timing.route.toLowerCase() : '';
  if (route === 'fast-path') return 'fastPath';
  const provider = diagnosticProvider(timing);
  if (route === 'text' || route === 'uia-text') {
    if (provider === 'gemini') return 'geminiText';
    if (provider === 'deepseek') return 'deepseekText';
  }
  if (route === 'vision') {
    if (provider === 'gemini') return 'geminiVision';
    if (provider === 'deepseek') return 'deepseekVision';
  }
  return 'unknown';
}

function summarizeNativePhases(timings) {
  const result = {};
  for (const field of nativeTimingFields) {
    const values = timings.map((timing) => timing[field])
      .filter((value) => Number.isFinite(value) && value >= 0);
    result[field] = summarize(values);
  }
  return result;
}

function summarizeActionRoutes(timings) {
  const emptyGroups = () => ({ fastPath: [], geminiText: [], geminiVision: [], deepseekText: [], deepseekVision: [], unknown: [] });
  const groups = emptyGroups();
  for (const timing of timings) groups[diagnosticRoute(timing)].push(timing.final);
  const latestGroups = emptyGroups();
  for (const timing of timings) {
    if (Number.isFinite(timing.latest) && timing.latest >= 0) {
      latestGroups[diagnosticRoute(timing)].push(timing.latest);
    }
  }
  const byRoute = {};
  for (const route of Object.keys(groups)) {
    const finalIntentToAction = summarize(groups[route]);
    byRoute[route] = {
      finalIntentToAction: { ...finalIntentToAction, targetUnder1000Ms: targetUnder1000Ms(finalIntentToAction) },
      latestStimulusToAction: summarize(latestGroups[route]),
    };
  }
  return byRoute;
}

const entries = (await readdir(resolve(directory), { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
  .map((entry) => entry.name)
  .sort();
const perFile = [];
const timings = new Map();
let dryRunFilesSkipped = 0;
let invalidTimingCount = 0;
const invalidJsonFiles = [];
const providerCohorts = new Set();
let providerCohort;

function assertProvider(provider, name) {
  if (provider !== 'gemini' && provider !== 'deepseek') {
    throw new Error(`${name} has unsupported/missing live provider metadata: ${String(provider)}. Refusing to mislabel or pool the cohort.`);
  }
  return provider;
}

for (const name of entries) {
  const text = await readFile(resolve(directory, name), 'utf8');
  if (!text.trim()) {
    invalidJsonFiles.push(name);
    continue;
  }
  let payload;
  try { payload = JSON.parse(text); }
  catch {
    invalidJsonFiles.push(name);
    continue;
  }
  if (payload.kind !== 'cuebolt-diagnostics-v1') continue;
  if (payload.mode !== 'live') {
    if (payload.mode === 'dry-run') dryRunFilesSkipped += 1;
    continue;
  }
  const metrics = payload.snapshot?.metrics ?? {};
  const actionTimings = Array.isArray(metrics.actionTimings) ? metrics.actionTimings : [];
  let fileProvider;
  for (const candidate of [payload.host?.provider, payload.snapshot?.provider, metrics.provider]) {
    if (candidate === undefined) continue;
    const provider = assertProvider(candidate, name);
    if (fileProvider && fileProvider !== provider) {
      throw new Error(`${name} contains conflicting provider metadata (${fileProvider} versus ${provider}); refusing to pool it.`);
    }
    fileProvider = provider;
  }
  const transport = Array.isArray(metrics.frameTransportMs)
    ? metrics.frameTransportMs.filter((value) => Number.isFinite(value) && value >= 0)
    : [];
  let fileClicks = 0;
  for (const timing of actionTimings) {
    if (!timing || timing.ok !== true || timing.type !== 'click') continue;
    const value = timing.finalIntentToActionMs;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      invalidTimingCount += 1;
      continue;
    }
    const rawLatest = timing.latestStimulusToActionMs;
    const latest = typeof rawLatest === 'number' && Number.isFinite(rawLatest) && rawLatest >= 0
      ? rawLatest
      : null;
    if (rawLatest !== undefined && latest === null) invalidTimingCount += 1;
    const actionProvider = timing.provider === undefined ? fileProvider : assertProvider(timing.provider, name);
    if (actionProvider !== undefined) {
      assertProvider(actionProvider, name);
      if (fileProvider && fileProvider !== actionProvider) {
        throw new Error(`${name} mixes ${fileProvider} metadata with ${actionProvider} action evidence; refusing to pool it.`);
      }
      fileProvider = actionProvider;
    }
    fileClicks += 1;
    const key = `${timing.commandId ?? ''}:${timing.intentAt ?? ''}:${timing.actionAt ?? ''}`;
    if (!timings.has(key)) {
      const sampled = {
        final: value,
        latest,
        route: typeof timing.route === 'string' ? timing.route : '',
        provider: actionProvider,
      };
      for (const field of nativeTimingFields) {
        if (Number.isFinite(timing[field]) && timing[field] >= 0) sampled[field] = timing[field];
      }
      timings.set(key, sampled);
    }
  }
  // No provider anywhere in an old artifact means its historical Gemini cohort.
  fileProvider ??= 'gemini';
  if (providerCohort && providerCohort !== fileProvider) {
    throw new Error(`Mixed provider evidence (${providerCohort} and ${fileProvider}) in ${directory}; summarize each provider separately.`);
  }
  providerCohort = fileProvider;
  providerCohorts.add(fileProvider);
  perFile.push({
    file: name,
    exportedAt: payload.exportedAt,
    mode: payload.mode,
    provider: fileProvider,
    successfulClicks: fileClicks,
    frameTransport: { ...summarize(transport), note: 'Per-file only; cumulative samples are not pooled across exports' },
    engineStats: metrics.engine?.stats ?? null,
    capture: payload.snapshot?.capture ?? null,
  });
}

if (!perFile.length) {
  throw new Error(`No live cuebolt-diagnostics-v1 files found in ${directory}. Dry-run and unknown-mode evidence is always excluded.`);
}

const uniqueTimings = [...timings.values()];
const finalValues = uniqueTimings.map((timing) => timing.final);
const latestValues = uniqueTimings
  .map((timing) => timing.latest)
  .filter((value) => Number.isFinite(value) && value >= 0);
const finalSummary = summarize(finalValues);
const routeSummary = summarizeActionRoutes(uniqueTimings);
const result = {
  kind: 'cuebolt-diagnostics-summary-v1',
  generatedAt: new Date().toISOString(),
  sourceDirectory: directory,
  provider: providerCohort,
  providerCohorts: [...providerCohorts],
  filesAnalyzed: perFile.length,
  dryRunFilesSkipped,
  invalidTimingCount,
  invalidJsonFiles,
  percentileMethod: 'nearest-rank: sorted[ceil(p/100*N)-1]',
  acceptanceGate: {
    provider: providerCohort,
    target: `${providerCohort === 'deepseek' ? 'DeepSeek' : 'Gemini'} text and vision each require finalIntentToAction p95 < 1000 ms; fast path has a separate p95 < 80 ms gate. Null means no samples/unknown, never a pass.`,
    fastPathUnder80Ms: targetBelow(routeSummary.fastPath.finalIntentToAction, 80),
    geminiText: targetUnder1000Ms(routeSummary.geminiText.finalIntentToAction),
    geminiVision: targetUnder1000Ms(routeSummary.geminiVision.finalIntentToAction),
    deepseekText: targetUnder1000Ms(routeSummary.deepseekText.finalIntentToAction),
    deepseekVision: targetUnder1000Ms(routeSummary.deepseekVision.finalIntentToAction),
  },
  unclassifiedClickCount: routeSummary.unknown.finalIntentToAction.count,
  concurrentSuccessfulClicksByRoute: routeSummary,
  concurrentSuccessfulClicksAllRoutesSecondary: {
    finalIntentToAction: { ...finalSummary, targetUnder1000Ms: targetUnder1000Ms(finalSummary) },
    latestStimulusToAction: summarize(latestValues),
    note: `Secondary context only. Fast-path samples can mask ${providerCohort === 'deepseek' ? 'DeepSeek' : 'Gemini'} p95; use concurrentSuccessfulClicksByRoute for the gate.`,
  },
  nativePhaseAttribution: summarizeNativePhases(uniqueTimings),
  perFile,
  notes: [
    'Only ok=true click executor acknowledgements are aggregated; rejected/failed actions are not latent successes.',
    'Routes are reported independently: fastPath, geminiText/geminiVision, deepseekText/deepseekVision, and unknown. Text includes legacy uia-text. Missing route is unknown, never assumed fast or text.',
    `${providerCohort === 'deepseek' ? 'DeepSeek' : 'Gemini'} text and vision have independent p95 < 1000 ms gates; fast path has a separate p95 < 80 ms gate. Null means no samples/unknown, never a pass. The pooled total is secondary context only.`,
    'Provider metadata is mandatory for new exports. Provider-less legacy artifacts are treated as Gemini; explicit mixed/unknown provider cohorts are refused rather than pooled or relabeled.',
    'Resolve unclassifiedClickCount before acceptance; missing or unrecognized route metadata is never reassigned to a faster route.',
    'Action timings are deduplicated by commandId + intentAt + actionAt across repeated exports.',
    'Frame transport samples are reported per file because cumulative exports cannot be pooled without double-counting.',
    'Input acknowledgement is not task success. Merge manual task-outcome and wrong-click labels before acceptance.',
    'nativePhaseAttribution counts show phase coverage. Missing/negative intervals are unknown, not zero; helper snapshot/validation/SendInput/total are Stopwatch measurements, while host phases use host timestamps or a monotonic round trip.',
    'nativeRoundTripResidualMs = monotonic host round trip − helper totalMs. It is a broad residual, not pure network time. hostPreNativeMs includes validation/approval/target resolution, and approvalMs is a subset rather than an additional term.',
    'nativeRequestDeliveryMs = helper requestReceivedAt − host submittedAt; it includes host JSON serialization/write, pipe delivery, helper scheduling, and any wait behind an earlier helper request, but excludes idle time before host submission. nativeHelperDispatchMs is helper Stopwatch parse/dispatch time. nativeResponseResidualMs = host complete-line receipt − helper responseSentAt and includes response JSON serialization, WriteAsync, pipe delivery, and host scheduling. These same-machine wall-clock phases are diagnostic and are not flush proof or pure network measurements; invalid/reversed clocks remain unknown.',
    'ackSentAt is helper-reported immediately before WriteAsync in the current source (older helpers may report SendInput completion); it is not proof of flush or host receipt. Use nativeHostReceivedAt, nativeCallReturnAt, and executorAckAt for distinct host boundaries.',
    'Phase attribution localizes fresh measurements only; it does not prove the cause of historical latency or justify removing safety fences.',
    'This summarizes concurrent evidence only; it does not supply the required same-model sequential baseline.',
    'Dry-run and unknown-mode files are always excluded and must never be used to claim real latency.',
    'Review invalidJsonFiles; empty or malformed JSON files are excluded and must be resolved before acceptance.',
  ],
};
const serialized = `${JSON.stringify(result, null, 2)}\n`;
if (output) {
  const path = resolve(output);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, serialized);
}
console.log(serialized);
if (!finalSummary.count) process.exitCode = 2;
