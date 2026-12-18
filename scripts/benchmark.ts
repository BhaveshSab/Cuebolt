import { mkdir, writeFile } from 'node:fs/promises';
import { runBenchmark } from '../src/engine/benchmark';

const equalsArgument = process.argv.find((value) => value.startsWith('--iterations='));
const flagIndex = process.argv.indexOf('--iterations');
const rawIterations = equalsArgument?.split('=')[1] ?? (flagIndex >= 0 ? process.argv[flagIndex + 1] : undefined);
const iterations = Math.max(1, Math.min(20, Number(rawIterations ?? 5) || 5));

console.log(`Running ${iterations} paired trials · same model + virtual executor`);
const result = await runBenchmark(iterations);
await mkdir('benchmarks', { recursive: true });
await mkdir('public', { recursive: true });
const json = `${JSON.stringify(result, null, 2)}\n`;
await writeFile('benchmarks/latest.json', json);
await writeFile('public/benchmark-results.json', json);

const row = (label: string, value: number | null) => `${label}: ${value === null ? '—' : `${value.toFixed(1)} ms`}`;
console.log('\nConcurrent ', row('first action p50', result.concurrent.firstActionP50), '·', row('p95', result.concurrent.firstActionP95));
console.log('Sequential ', row('first action p50', result.sequential.firstActionP50), '·', row('p95', result.sequential.firstActionP95));
console.log(`Latency removed: ${result.improvementPct.toFixed(1)}% · p95 < 1s: ${result.targetMet ? 'yes' : 'no'}`);
console.log('Wrote benchmarks/latest.json and public/benchmark-results.json');
