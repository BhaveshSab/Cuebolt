import { delay, monotonicNow } from './async';
import {
  BENCHMARK_MODEL_CONFIG,
  DEFAULT_INSTRUCTION,
  DemoExecutor,
  DemoModelConfig,
  DemoWorld,
  ScriptedModel,
} from './demo';
import { CueboltEngine } from './CueboltEngine';
import {
  Command,
  CommandDraft,
  Executor,
  IntentState,
  ScreenFrame,
  percentile,
} from './types';

export interface BenchmarkRun {
  mode: 'concurrent' | 'sequential';
  firstActionMs: number;
  totalMs: number;
  framesSeen: number;
  framesCoalesced: number;
  inferencesStarted: number;
  inferencesCancelled: number;
  commandsStreamed: number;
  commandsExecuted: number;
  staleDropped: number;
}

export interface BenchmarkSummary {
  measuredAt: string;
  iterations: number;
  config: DemoModelConfig;
  concurrent: Aggregate;
  sequential: Aggregate;
  improvementPct: number;
  targetMet: boolean;
  runs: BenchmarkRun[];
  note: string;
}

export interface Aggregate {
  firstActionP50: number | null;
  firstActionP95: number | null;
  totalP50: number | null;
  framesCoalescedP50: number | null;
  inferencesP50: number | null;
  staleDroppedP50: number | null;
}

const waitFor = async (predicate: () => boolean, timeoutMs = 6000): Promise<void> => {
  const started = monotonicNow();
  while (!predicate()) {
    if (monotonicNow() - started > timeoutMs) throw new Error('Benchmark timed out waiting for action');
    await delay(4);
  }
};

/** Run the real four-loop engine against the virtual 30 FPS producer. */
export async function runConcurrentOnce(
  config: DemoModelConfig = BENCHMARK_MODEL_CONFIG,
  instruction = DEFAULT_INSTRUCTION,
): Promise<BenchmarkRun> {
  const world = new DemoWorld();
  const model = new ScriptedModel(config);
  let engine: CueboltEngine;
  let producing = false;
  let firstActionAt: number | null = null;
  const pushFrame = () => {
    if (producing) engine.pushFrame(world.tick());
  };
  const virtualExecutor = new DemoExecutor(world, config, pushFrame);
  const executor: Executor = {
    validate: (command, frame) => virtualExecutor.validate(command, frame),
    execute: async (command, frame) => {
      await virtualExecutor.execute(command);
      if (firstActionAt === null && command.frameSensitive !== false) {
        firstActionAt = monotonicNow();
      }
    },
  };

  engine = new CueboltEngine({
    model,
    executor,
    minInferenceIntervalMs: config.minInferenceIntervalMs,
    // Keep the scripted historical benchmark's workload unchanged; it is not
    // evidence for the strict live post-action policy or real latency.
    allowPostActionUiInference: true,
  });
  const startedAt = monotonicNow();
  producing = true;
  engine.start();
  pushFrame();
  const producer = setInterval(pushFrame, config.frameIntervalMs);
  const intentAt = monotonicNow();
  engine.pushAudio({ text: instruction, final: true, at: intentAt });

  try {
    await waitFor(() => firstActionAt !== null);
    // Let the execute loop publish its stats/event before taking the snapshot.
    await delay(12);
    const stats = engine.getSnapshot().stats;
    return {
      mode: 'concurrent',
      firstActionMs: Number(firstActionAt) - intentAt,
      totalMs: monotonicNow() - startedAt,
      framesSeen: stats.framesSeen,
      framesCoalesced: stats.framesCoalesced,
      inferencesStarted: stats.inferencesStarted,
      inferencesCancelled: stats.inferencesCancelled,
      commandsStreamed: stats.commandsStreamed,
      commandsExecuted: stats.commandsExecuted,
      staleDropped: stats.commandsStale,
    };
  } finally {
    producing = false;
    clearInterval(producer);
    await engine.stop();
  }
}

/** Traditional capture → full model response → execute → repeat baseline. */
export async function runSequentialOnce(
  config: DemoModelConfig = BENCHMARK_MODEL_CONFIG,
  instruction = DEFAULT_INSTRUCTION,
): Promise<BenchmarkRun> {
  const world = new DemoWorld();
  const model = new ScriptedModel(config);
  const virtualExecutor = new DemoExecutor(world, config);
  let firstActionAt: number | null = null;
  const executor: Executor = {
    validate: (command, frame) => virtualExecutor.validate(command, frame),
    execute: async (command, frame) => {
      await virtualExecutor.execute(command);
      if (firstActionAt === null && command.frameSensitive !== false) firstActionAt = monotonicNow();
    },
  };
  const startedAt = monotonicNow();
  const intentAt = startedAt;
  const intent: IntentState = { text: instruction, final: true, revision: 1, updatedAt: intentAt };

  // The baseline cannot act until capture and the complete model response finish.
  await delay(config.frameIntervalMs);
  const captured = world.tick();
  const drafts: CommandDraft[] = [];
  const controller = new AbortController();
  for await (const event of model.stream({ frame: captured, intent, signal: controller.signal })) {
    if (event.type === 'command') drafts.push(event.command);
  }

  let executed = 0;
  let stale = 0;
  for (const draft of drafts) {
    const command = fence(draft, captured, intent);
    const latest = world.currentFrame();
    if (command.frameSensitive !== false && command.uiVersion !== latest.uiVersion) {
      stale += 1;
      continue;
    }
    if (!executor.validate?.(command, latest)) {
      stale += 1;
      continue;
    }
    await executor.execute(command, latest);
    executed += 1;
  }

  if (firstActionAt === null) throw new Error('Sequential benchmark produced no spatial action');
  return {
    mode: 'sequential',
    firstActionMs: Number(firstActionAt) - intentAt,
    totalMs: monotonicNow() - startedAt,
    framesSeen: 1,
    framesCoalesced: 0,
    inferencesStarted: 1,
    inferencesCancelled: 0,
    commandsStreamed: drafts.length,
    commandsExecuted: executed,
    staleDropped: stale,
  };
}

function fence(draft: CommandDraft, frame: ScreenFrame, intent: IntentState): Command {
  return {
    ...draft,
    frameId: frame.frameId,
    uiVersion: frame.uiVersion,
    semanticHash: frame.semanticHash,
    intentRevision: intent.revision,
    intentAt: intent.updatedAt,
    frameAt: frame.capturedAt,
    completedAt: monotonicNow(),
  };
}

function aggregate(runs: BenchmarkRun[]): Aggregate {
  const first = runs.map((run) => run.firstActionMs);
  return {
    firstActionP50: percentile(first, 50),
    firstActionP95: percentile(first, 95),
    totalP50: percentile(runs.map((run) => run.totalMs), 50),
    framesCoalescedP50: percentile(runs.map((run) => run.framesCoalesced), 50),
    inferencesP50: percentile(runs.map((run) => run.inferencesStarted), 50),
    staleDroppedP50: percentile(runs.map((run) => run.staleDropped), 50),
  };
}

export async function runBenchmark(iterations = 5): Promise<BenchmarkSummary> {
  const runs: BenchmarkRun[] = [];
  // Alternate order to reduce systematic warm-up bias.
  for (let index = 0; index < iterations; index += 1) {
    if (index % 2 === 0) {
      runs.push(await runConcurrentOnce());
      runs.push(await runSequentialOnce());
    } else {
      runs.push(await runSequentialOnce());
      runs.push(await runConcurrentOnce());
    }
  }
  const concurrent = aggregate(runs.filter((run) => run.mode === 'concurrent'));
  const sequential = aggregate(runs.filter((run) => run.mode === 'sequential'));
  const improvementPct =
    concurrent.firstActionP50 !== null && sequential.firstActionP50
      ? ((sequential.firstActionP50 - concurrent.firstActionP50) / sequential.firstActionP50) * 100
      : 0;
  return {
    measuredAt: new Date().toISOString(),
    iterations,
    config: BENCHMARK_MODEL_CONFIG,
    concurrent,
    sequential,
    improvementPct,
    targetMet: concurrent.firstActionP95 !== null && concurrent.firstActionP95 < 1000,
    runs,
    note: 'Same scripted model and virtual executor; timing starts at final intent. Sequential waits for the full two-command stream; concurrent executes the first complete command and may cancel its stale tail. Measures orchestration, not model quality, network jitter, or physical OS input.',
  };
}
