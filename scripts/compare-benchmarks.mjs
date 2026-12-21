import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const START = '<!-- REAL-BENCHMARK-COMPARISON:START -->';
const END = '<!-- REAL-BENCHMARK-COMPARISON:END -->';
const EXPECTED_MODEL = 'gemini-3.5-flash-lite';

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

export function summarize(runs) {
  const values = runs.map((run) => finite(run.firstActionMs)).filter((value) => value !== null).sort((a, b) => a - b);
  const totalTokens = runs.reduce((sum, run) => sum + (tokens(run) ?? 0), 0);
  const p95Ms = percentile(values, 95);
  const latencyGatePassed = runs.length === 0 ? null :
    values.length !== runs.length ? false : p95Ms !== null && p95Ms < 1000;
  return {
    trials: runs.length,
    validLatencySamples: values.length,
    meanMs: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
    medianMs: percentile(values, 50),
    p95Ms,
    latencyGatePassed,
    under1sPassRate: runs.length ? values.filter((value) => value < 1000).length / runs.length : null,
    totalTokens,
    usageComplete: runs.length > 0 && runs.every((run) => tokens(run) !== null),
    successfulClicks: runs.reduce((sum, run) => sum + (Number(run.successfulClicks) || 0), 0),
    acknowledgedStepsCompleteTrials: runs.filter((run) => run.acknowledgedStepsComplete === true).length,
    taskCompleteTrials: runs.filter((run) => run.taskComplete === true).length,
    outcomeUnverifiedTrials: runs.filter((run) => run.taskComplete === null || run.taskComplete === undefined).length,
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

function latencyGateText(summary) {
  if (summary.latencyGatePassed === null) return 'UNKNOWN (no trials)';
  if (summary.latencyGatePassed) return 'PASS';
  return `FAIL (${summary.validLatencySamples}/${summary.trials} samples; p95 ${ms(summary.p95Ms)})`;
}

function savingText(value) {
  if (value.ms === null) return '—';
  return `${number(value.ms)} ms / ${value.percent === null ? '—' : `${number(value.percent)}%`}`;
}

function validatePair(sequential, concurrent) {
  if (sequential?.kind !== 'cuebolt-real-benchmark-v1' || concurrent?.kind !== 'cuebolt-real-benchmark-v1') {
    throw new Error('Both inputs must be cuebolt-real-benchmark-v1 JSON files from scripts/real-benchmark.ts');
  }
  if (sequential.mode !== 'sequential' || concurrent.mode !== 'concurrent') {
    throw new Error('Input order must be sequential JSON followed by concurrent JSON');
  }
  const fields = ['model', 'instruction', 'targetTitle', 'multiStep', 'mediaIncluded', 'captureMedia', 'fullUiaTree', 'require34', 'expectedSteps', 'iterations'];
  for (const field of fields) {
    if (JSON.stringify(sequential[field]) !== JSON.stringify(concurrent[field])) {
      throw new Error(`Benchmark configuration mismatch for ${field}; rerun both modes with identical settings`);
    }
  }
  if (sequential.model !== EXPECTED_MODEL || concurrent.model !== EXPECTED_MODEL) {
    throw new Error(`The real comparison requires exactly ${EXPECTED_MODEL}`);
  }
  if (sequential.multiStep !== true || concurrent.multiStep !== true) {
    throw new Error('The real comparison requires the same opt-in NDJSON multi-step prompt in both modes');
  }
  if (!sequential.contract || !concurrent.contract) {
    throw new Error('Both real benchmark files require a credential-free allowlist/adapter contract');
  }
  for (const field of ['allowlistSha256', 'allowlistCount', 'adapterSha256', 'native']) {
    if (JSON.stringify(sequential.contract[field]) !== JSON.stringify(concurrent.contract[field])) {
      throw new Error(`Benchmark contract mismatch for ${field}; rerun both modes with the identical allowlist and adapters`);
    }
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
    for (const run of payload.runs) {
      if (payload.taskSuccessVerified === false && run.taskComplete !== null && run.taskComplete !== undefined) {
        throw new Error(`${name} run ${run.trial} claims an outcome while the artifact declares taskSuccessVerified=false`);
      }
      if (run.taskComplete !== null && run.taskComplete !== undefined && typeof run.taskComplete !== 'boolean') {
        throw new Error(`${name} run ${run.trial} has an invalid taskComplete value`);
      }
    }
  }
}

export function compareBenchmarkPayloads(sequential, concurrent) {
  validatePair(sequential, concurrent);
  const sequentialSummary = summarize(sequential.runs);
  const concurrentSummary = summarize(concurrent.runs);
  const concurrentByTrial = new Map(concurrent.runs.map((run) => [run.trial, run]));
  const paired = sequential.runs.flatMap((run) => {
    const other = concurrentByTrial.get(run.trial);
    const left = finite(run.firstActionMs);
    const right = finite(other?.firstActionMs);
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
  const rows = [
    `| Mean first-action latency | ${ms(sequentialSummary.meanMs)} | ${ms(concurrentSummary.meanMs)} | ${savingText(savings.mean)} |`,
    `| Median (p50) first-action latency | ${ms(sequentialSummary.medianMs)} | ${ms(concurrentSummary.medianMs)} | ${savingText(savings.median)} |`,
    `| p95 first-action latency | ${ms(sequentialSummary.p95Ms)} | ${ms(concurrentSummary.p95Ms)} | ${savingText(savings.p95)} |`,
    `| p95 <1,000 ms gate (complete coverage) | ${latencyGateText(sequentialSummary)} | ${latencyGateText(concurrentSummary)} | task success separate |`,
    `| <1 s pass rate | ${percent(sequentialSummary.under1sPassRate)} | ${percent(concurrentSummary.under1sPassRate)} | ${passRateDelta === null ? '—' : `${number(passRateDelta)} percentage points`} |`,
    `| Planned acknowledgement gate | ${sequentialSummary.acknowledgedStepsCompleteTrials}/${sequentialSummary.trials} | ${concurrentSummary.acknowledgedStepsCompleteTrials}/${concurrentSummary.trials} | acknowledgements only |`,
    `| Task outcome | ${sequentialSummary.taskCompleteTrials} verified / ${sequentialSummary.outcomeUnverifiedTrials} unverified | ${concurrentSummary.taskCompleteTrials} verified / ${concurrentSummary.outcomeUnverifiedTrials} unverified | not inferred from clicks |`,
    `| Total reported tokens | ${number(sequentialSummary.totalTokens)}${sequentialSummary.usageComplete ? '' : '+'} | ${number(concurrentSummary.totalTokens)}${concurrentSummary.usageComplete ? '' : '+'} | ${number(tokenDelta)}${usageDeltaExact ? '' : ' (not exact)'} tokens |`,
  ];
  const markdown = [
    '| Metric | Sequential | Concurrent | Saved / delta |',
    '| --- | ---: | ---: | ---: |',
    ...rows,
  ].join('\n');
  const warnings = [];
  if (paired.length !== sequential.runs.length || paired.length !== concurrent.runs.length) {
    warnings.push('Only trials with a finite first-action acknowledgement in both modes are included in paired savings; failed/no-action trials remain in the pass-rate denominator.');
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
  const comparison = {
    kind: 'cuebolt-real-benchmark-comparison-v1',
    generatedAt: new Date().toISOString(),
    model: sequential.model,
    instruction: sequential.instruction,
    targetTitle: sequential.targetTitle,
    contract: sequential.contract,
    taskSuccessVerified: false,
    outcomeDefinition: 'taskComplete is null without an independent application-outcome label; acknowledgedStepsComplete counts native acknowledgements only',
    sequential: sequentialSummary,
    concurrent: concurrentSummary,
    latencySaved: savings,
    pairedTrials: paired,
    pairedTrialCount: paired.length,
    passRateDeltaPercentagePoints: passRateDelta,
    usageDelta: { sequentialMinusConcurrentTokens: tokenDelta, exact: usageDeltaExact },
    percentileMethod: 'nearest-rank: sorted[ceil(p/100*N)-1]',
    latencyDefinition: 'final intent timestamp to first successful native executor acknowledgement; not verified task success',
    latencyGateDefinition: 'null only for zero trials; false when any trial lacks a finite nonnegative first-action sample or nearest-rank p95 >= 1,000 ms; true only with complete coverage and p95 < 1,000 ms; independent of task success',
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
    '### Real paired Calculator benchmark',
    '',
    `Generated ${comparison.generatedAt} from the raw sequential/concurrent JSON runs.`,
    '',
    markdown,
    '',
    `Paired mean latency saved: **${ms(comparison.latencySaved.pairedMean.ms)} / ${comparison.latencySaved.pairedMean.percent === null ? '—' : `${number(comparison.latencySaved.pairedMean.percent)}%`}** across ${comparison.pairedTrialCount} paired trial(s).`,
    '',
    ...comparison.warnings.map((warning) => `> **Evidence note:** ${warning}`),
    '',
    'Latency is final intent to first native acknowledgement, not verified Calculator task success. Both modes must use the same model, prompt policy, target, media setting, and allowlist.',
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
