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

const entries = (await readdir(resolve(directory), { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
  .map((entry) => entry.name)
  .sort();
const perFile = [];
const timings = new Map();
let dryRunFilesSkipped = 0;
let invalidTimingCount = 0;
const invalidJsonFiles = [];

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
  if (payload.kind !== 'skydive-diagnostics-v1') continue;
  if (payload.mode !== 'live') {
    if (payload.mode === 'dry-run') dryRunFilesSkipped += 1;
    continue;
  }
  const metrics = payload.snapshot?.metrics ?? {};
  const actionTimings = Array.isArray(metrics.actionTimings) ? metrics.actionTimings : [];
  const transport = Array.isArray(metrics.frameTransportMs)
    ? metrics.frameTransportMs.filter((value) => Number.isFinite(value) && value >= 0)
    : [];
  let fileClicks = 0;
  for (const timing of actionTimings) {
    if (!timing || timing.ok !== true || timing.type !== 'click') continue;
    const value = Number(timing.finalIntentToActionMs);
    if (!Number.isFinite(value) || value < 0) {
      invalidTimingCount += 1;
      continue;
    }
    fileClicks += 1;
    const key = `${timing.commandId ?? ''}:${timing.intentAt ?? ''}:${timing.actionAt ?? ''}`;
    if (!timings.has(key)) timings.set(key, { final: value, latest: Number(timing.latestStimulusToActionMs) });
  }
  perFile.push({
    file: name,
    exportedAt: payload.exportedAt,
    mode: payload.mode,
    successfulClicks: fileClicks,
    frameTransport: { ...summarize(transport), note: 'Per-file only; cumulative samples are not pooled across exports' },
    engineStats: metrics.engine?.stats ?? null,
    capture: payload.snapshot?.capture ?? null,
  });
}

if (!perFile.length) {
  throw new Error(`No live skydive-diagnostics-v1 files found in ${directory}. Dry-run and unknown-mode evidence is always excluded.`);
}

const finalValues = [...timings.values()].map((timing) => timing.final);
const latestValues = [...timings.values()]
  .map((timing) => timing.latest)
  .filter((value) => Number.isFinite(value) && value >= 0);
const finalSummary = summarize(finalValues);
const result = {
  kind: 'skydive-diagnostics-summary-v1',
  generatedAt: new Date().toISOString(),
  sourceDirectory: directory,
  filesAnalyzed: perFile.length,
  dryRunFilesSkipped,
  invalidTimingCount,
  invalidJsonFiles,
  percentileMethod: 'nearest-rank: sorted[ceil(p/100*N)-1]',
  concurrentSuccessfulClicks: {
    finalIntentToAction: { ...finalSummary, targetUnder1000Ms: finalSummary.p95Ms !== null && finalSummary.p95Ms < 1000 },
    latestStimulusToAction: summarize(latestValues),
  },
  perFile,
  notes: [
    'Only ok=true click executor acknowledgements are aggregated; rejected/failed actions are not latent successes.',
    'Action timings are deduplicated by commandId + intentAt + actionAt across repeated exports.',
    'Frame transport samples are reported per file because cumulative exports cannot be pooled without double-counting.',
    'Input acknowledgement is not task success. Merge manual task-outcome and wrong-click labels before acceptance.',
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
