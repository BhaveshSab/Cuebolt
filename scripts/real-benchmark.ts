import 'dotenv/config';
import { mkdir, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { benchmarkDryRunRequested, loadBenchmarkConfig } from '../agent/config';
import {
  CALCULATOR_INSTRUCTION,
  CALCULATOR_TARGET_TITLE,
  REAL_BENCHMARK_MODEL,
  RealBenchmarkDriver,
  evaluateBenchmarkEvidence,
  runRealBenchmark,
  type RealBenchmarkOptions,
  type RealBenchmarkResult,
} from '../agent/realBenchmark';

interface Cli {
  options: RealBenchmarkOptions;
  out: string;
  allowUnattendedInput: boolean;
  vision: boolean;
  fullUia: boolean;
  help: boolean;
}

function value(argv: string[], index: number, name: string): string {
  const argument = argv[index];
  if (argument?.startsWith(`${name}=`)) return argument.slice(name.length + 1);
  if (argument === name) {
    const next = argv[index + 1];
    if (!next || next.startsWith('--')) throw new Error(`${name} requires a value`);
    return next;
  }
  return '';
}

function numberValue(raw: string): number | undefined {
  return raw ? Number(raw) : undefined;
}

function parseCli(argv: string[]): Cli {
  let mode: RealBenchmarkOptions['mode'] | undefined;
  let out = '';
  let iterations: number | undefined;
  let maxRounds: number | undefined;
  let expectedSteps: number | undefined;
  let captureIntervalMs: number | undefined;
  let minInferenceIntervalMs: number | undefined;
  let timeoutMs: number | undefined;
  let vision = false;
  let fullUia = false;
  let allowUnattendedInput = false;
  let includePrompts = false;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const modeValue = value(argv, index, '--mode');
    if (modeValue) {
      if (modeValue !== 'sequential' && modeValue !== 'concurrent') throw new Error('--mode must be sequential or concurrent');
      mode = modeValue;
      if (argument === '--mode') index += 1;
      continue;
    }
    const outValue = value(argv, index, '--out');
    if (outValue) {
      out = outValue;
      if (argument === '--out') index += 1;
      continue;
    }
    const definitions: Array<[string, (value: number) => void]> = [
      ['--iterations', (value) => { iterations = value; }],
      ['--max-rounds', (value) => { maxRounds = value; }],
      ['--steps', (value) => { expectedSteps = value; }],
      ['--capture-interval-ms', (value) => { captureIntervalMs = value; }],
      ['--min-inference-interval-ms', (value) => { minInferenceIntervalMs = value; }],
      ['--timeout-ms', (value) => { timeoutMs = value; }],
    ];
    let matched = false;
    for (const [name, assign] of definitions) {
      const raw = value(argv, index, name);
      if (!raw) continue;
      assign(numberValue(raw)!);
      if (argument === name) index += 1;
      matched = true;
      break;
    }
    if (matched) continue;
    if (argument === '--vision' || argument === '--media=always') vision = true;
    else if (argument === '--full-uia' || argument === '--full-uia-tree' || argument === '--full-uia-34') fullUia = true;
    else if (argument === '--allow-unattended-input') allowUnattendedInput = true;
    else if (argument === '--include-prompts') includePrompts = true;
    else if (argument === '--multi-step') {
      // The dedicated real comparison always uses the same NDJSON prompt in
      // both modes. This flag is accepted as an explicit scenario declaration.
    } else if (argument === '--help' || argument === '-h') help = true;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (!mode && !help) throw new Error('--mode=sequential or --mode=concurrent is required');
  return {
    options: {
      mode: mode ?? 'sequential',
      iterations,
      maxRounds,
      expectedSteps,
      captureIntervalMs,
      minInferenceIntervalMs,
      timeoutMs,
      instruction: CALCULATOR_INSTRUCTION,
      model: REAL_BENCHMARK_MODEL,
      targetTitle: CALCULATOR_TARGET_TITLE,
      // Both modes intentionally share the multi-step prompt. Sequential
      // buffers it; concurrent executes it incrementally.
      multiStep: true,
      mediaIncluded: vision,
      captureMedia: true,
      fullUiaTree: fullUia,
      require34: fullUia,
      includePrompts,
    },
    out: out || `benchmarks/real-${mode ?? 'sequential'}.json`,
    allowUnattendedInput,
    vision,
    fullUia,
    help,
  };
}

async function writeFlushed(path: string, text: string): Promise<void> {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true });
  const handle = await open(destination, 'w');
  try {
    await handle.writeFile(text, 'utf8');
    // Do not exit after only buffering data in user space. The sidecar and the
    // JSON document are both synced and closed before the CLI sets exitCode.
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeResult(result: RealBenchmarkResult, out: string): Promise<{ json: string; jsonl: string }> {
  const jsonPath = resolve(out);
  const jsonlPath = jsonPath.replace(/\.json$/i, '') + '.jsonl';
  await writeFlushed(jsonPath, `${JSON.stringify(result, null, 2)}\n`);
  const records = [
    {
      kind: 'cuebolt-real-benchmark-jsonl-header-v1',
      mode: result.mode,
      model: result.model,
      instruction: result.instruction,
      targetTitle: result.targetTitle,
      multiStep: result.multiStep,
      mediaIncluded: result.mediaIncluded,
      fullUiaTree: result.fullUiaTree,
      require34: result.require34,
      contract: result.contract,
      taskSuccessVerified: result.taskSuccessVerified,
    },
    ...result.runs.map((run) => ({ kind: 'cuebolt-real-benchmark-run-v1', run })),
    { kind: 'cuebolt-real-benchmark-jsonl-footer-v1', aggregate: result.aggregate, ok: result.ok },
  ];
  await writeFlushed(jsonlPath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  return { json: jsonPath, jsonl: jsonlPath };
}

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2));
  if (cli.help) {
    console.log('Usage: npm run benchmark:real -- --mode=sequential|concurrent [--vision] [--full-uia] [--allow-unattended-input] [--out=path.json]');
    console.log('Both modes use gemini-3.5-flash-lite, the same Calculator NDJSON prompt, and the real native driver.');
    return;
  }
  if (benchmarkDryRunRequested()) {
    throw new Error('Real benchmark configuration must explicitly set AGENT_DRY_RUN=false; refusing a dry-run measurement');
  }
  if (process.platform !== 'win32') throw new Error('The real benchmark requires Windows and the published Cuebolt.WindowsAgent.exe; no virtual fallback is available');
  const config = loadBenchmarkConfig();
  if (config.dryRun) throw new Error('Real benchmark configuration must be live; refusing a dry-run measurement');
  const configuredModel = config.gemini.model.replace(/^models\//i, '');
  if (configuredModel !== REAL_BENCHMARK_MODEL) throw new Error(`GEMINI_MODEL must be exactly ${REAL_BENCHMARK_MODEL} for this comparison`);
  if (!config.gemini.apiKey && !config.gemini.accessToken) throw new Error('GEMINI_API_KEY or GEMINI_VERTEX_ACCESS_TOKEN is required');
  if (!config.windowsAgentPath) throw new Error('WINDOWS_AGENT_PATH is required');
  if (!config.allowedTargets.length) throw new Error('AGENT_ALLOWED_TARGETS is required; the benchmark never expands the allowlist');
  if (config.requireApproval || !cli.allowUnattendedInput) {
    throw new Error('Automated input requires both AGENT_REQUIRE_APPROVAL=false and the explicit --allow-unattended-input flag on a dedicated Calculator desktop');
  }
  const driver = new RealBenchmarkDriver({
    gemini: {
      ...config.gemini,
      model: REAL_BENCHMARK_MODEL,
      mediaMode: cli.vision ? 'always' : config.gemini.mediaMode,
      multiStep: true,
    },
    windowsAgentPath: config.windowsAgentPath,
    allowedTargets: config.allowedTargets,
    requireApproval: false,
    fullUiaTree: cli.fullUia,
    require34: cli.fullUia,
    targetTitle: CALCULATOR_TARGET_TITLE,
  });
  const result = await runRealBenchmark(driver, cli.options);
  const paths = await writeResult(result, cli.out);
  const gates = evaluateBenchmarkEvidence(result, { vision: cli.vision, fullUia: cli.fullUia });
  console.log(JSON.stringify({
    ok: result.ok,
    ...gates,
    taskSuccessVerified: false,
    ...paths,
    aggregate: result.aggregate,
  }, null, 2));
  // This status covers only the explicit technical/evidence gates. It never
  // claims Calculator task success, which requires independent outcome labels.
  process.exitCode = gates.technicalGatePassed ? 0 : 2;
}

main().catch((error) => {
  console.error(`Real benchmark failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
