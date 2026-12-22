import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { delay } from '../src/engine/async';
import { completeCommandStream, type CommandTiming } from '../src/engine/telemetry';
import type { Command, CommandDraft, Executor, ModelAdapter, ModelInput, ScreenFrame } from '../src/engine/types';
import {
  CALCULATOR_INSTRUCTION,
  REAL_BENCHMARK_MODEL,
  RealBenchmarkDriver,
  evaluateBenchmarkEvidence,
  measureBenchmarkFirstAction,
  runRealBenchmark,
  summarizeRealRuns,
  type BenchmarkDriver,
  type BenchmarkScreenFrame,
  type BenchmarkExecutorHooks,
  type BenchmarkModelHooks,
  type RealBenchmarkResult,
  type RealBenchmarkRun,
  type RealBenchmarkLatencyBucket,
} from './realBenchmark';
import type { GeminiRequestTiming } from './GeminiModelAdapter';

const ids = ['1', 'plus', '2', 'equals'];
const labels = ['One', 'Plus', 'Two', 'Equals'];

type FakeUiChange = 'none' | 'after-first-action' | 'before-first-handoff';

class FakeCalculatorDriver implements BenchmarkDriver {
  readonly completed: string[] = [];
  private hooks: BenchmarkExecutorHooks | null = null;
  private frameId = 0;
  private uiVersion = 1;
  private semanticHash = 'calculator-static';
  private changed = false;
  closed = false;
  readonly modelCalls: Array<{ multiStep: boolean; latencyBucket: RealBenchmarkLatencyBucket | null }> = [];

  constructor(
    private readonly vision = false,
    private readonly uiChange: FakeUiChange = 'none',
    private readonly singleStepCommandCount = 1,
    private readonly commandOrigin: 'model' | 'local' = 'model',
  ) {}

  protected beforeFirstCommand(): Promise<void> { return Promise.resolve(); }

  private changeUi(): void {
    if (this.changed) return;
    this.changed = true;
    this.uiVersion += 1;
    this.semanticHash = 'calculator-changed-after-first-click';
  }

  async capture({ captureMedia }: { mediaIncluded: boolean; captureMedia: boolean }): Promise<ScreenFrame> {
    return {
      frameId: ++this.frameId,
      capturedAt: Date.now(),
      foregroundHwnd: '42',
      uiVersion: this.uiVersion,
      semanticHash: this.semanticHash,
      scene: {
        name: 'windows-live', title: 'Calculator', accessibility: 'ui-automation', accessibilityTruncated: false,
        elements: ids.map((id, index) => ({
          id: this.changed ? `fresh-${id}` : id,
          compactId: this.changed ? 101 + index : index + 1,
          uiaId: `native-${id}`, label: labels[index], kind: 'button', controlType: 'Button',
          controlPatterns: ['Invoke'], enabled: true,
          rect: { x: index * 0.1, y: 0, width: 0.08, height: 0.1 },
        })),
        status: 'idle',
      },
      ...(captureMedia ? { media: { width: 1, height: 1, encoding: 'jpeg' as const, data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) } } : {}),
    };
  }

  createModel({ multiStep, hooks, latencyBucket = null }: { multiStep: boolean; hooks: BenchmarkModelHooks; latencyBucket?: RealBenchmarkLatencyBucket | null }): ModelAdapter {
    const driver = this;
    this.modelCalls.push({ multiStep, latencyBucket });
    return {
      async *stream(input: ModelInput) {
        assert.equal(input.multiStep, multiStep);
        const requestId = `request-${input.streamId}`;
        const startedAt = Date.now();
        const remaining = multiStep
          ? ids.filter((id) => !driver.completed.includes(`native-${id}`))
          : ids.slice(0, driver.singleStepCommandCount);
        const timings: CommandTiming[] = [];
        const timing: GeminiRequestTiming = {
          requestId, model: REAL_BENCHMARK_MODEL, route: driver.vision ? 'vision' : 'text', startedAt,
          promptBytes: 100, promptSha256: 'a'.repeat(64), promptTargetCount: remaining.length,
          promptEligibleCount: remaining.length, promptOmittedCount: 0, rankMs: 0,
          mediaIncluded: driver.vision, needVision: driver.vision, intentRequiresVision: false,
          visionReason: driver.vision ? 'media-mode-always' : 'clean', visionRetry: false,
          priorityRequested: false, retryCount: 0, primaryAttempts: 1, fallbackUsed: false, fallbackModel: null,
          finalStatus: 'streaming', streaming: true, serverSideConversationStorage: false,
        };
        hooks.onTiming?.({ ...timing, commandTimings: timings });
        hooks.onPrompt?.({ requestId, text: 'fake prompt', bytes: 100, sha256: 'a'.repeat(64), targetCount: remaining.length, eligibleCount: remaining.length, omittedCount: 0, rankMs: 0 });
        await driver.beforeFirstCommand();
        let firstCommandAt: number | undefined;
        for (const [index, id] of remaining.entries()) {
          await delay(2);
          const commandTiming: CommandTiming = { streamId: input.streamId ?? requestId, requestId, commandIndex: index, multiStep, parsedAt: Date.now() };
          timings.push(commandTiming);
          if (firstCommandAt === undefined) firstCommandAt = commandTiming.parsedAt;
          const target = input.frame.scene.elements.find((element) => element.uiaId === `native-${id}`)?.id ?? id;
          const draft: CommandDraft = { id: `cmd-${input.streamId}-${id}`, type: 'click', target, label: id, frameSensitive: true, requestId, route: driver.vision ? 'vision' : 'text', origin: driver.commandOrigin, timing: commandTiming };
          yield { type: 'command', command: draft };
          if (driver.uiChange === 'before-first-handoff' && index === 0) driver.changeUi();
        }
        const completedAt = Date.now();
        for (const commandTiming of timings) completeCommandStream(commandTiming, completedAt);
        timing.streamCompletedAt = completedAt;
        timing.firstCommandAt = firstCommandAt;
        timing.usage = { promptTokenCount: 10, totalTokenCount: 12, totalTokens: 12, thoughtsTokenCountDerived: null };
        hooks.onUsage?.(timing.usage);
        hooks.onTiming?.({ ...timing, commandTimings: timings });
        yield { type: 'done' };
      },
      close: () => undefined,
    };
  }

  createExecutor(hooks: BenchmarkExecutorHooks): Executor {
    this.hooks = hooks;
    const driver = this;
    return {
      validate: (command, frame) => command.type === 'click' && frame.scene.elements.some((element) => element.id === command.target),
      execute: async (command: Command) => {
        hooks.fence(command);
        await delay(1);
        const identity = command.targetUiaId ?? command.target;
        if (identity && !driver.completed.includes(identity)) driver.completed.push(identity);
        hooks.onAction(command, true, 'fake native acknowledgement; application result not yet verified');
        if (driver.uiChange === 'after-first-action' && driver.completed.length === 1) driver.changeUi();
      },
    };
  }

  close(): void { this.closed = true; }
}

function deferredVoid() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

class CaptureRaceDriver extends FakeCalculatorDriver {
  readonly periodicStarted = deferredVoid();
  readonly allowModel = deferredVoid();
  readonly firstExecuteStarted = deferredVoid();
  readonly releaseFirstExecute = deferredVoid();
  readonly releasePeriodic = deferredVoid();
  captureCalls = 0;
  activeCaptures = 0;
  maxActiveCaptures = 0;
  capturesStartedDuringInput = 0;
  private nativeInput = false;
  private firstExecute = true;

  nativeInputInFlight(): boolean { return this.nativeInput; }

  protected beforeFirstCommand(): Promise<void> { return this.allowModel.promise; }

  async capture(options: { mediaIncluded: boolean; captureMedia: boolean }): Promise<ScreenFrame> {
    this.captureCalls += 1;
    const call = this.captureCalls;
    if (this.nativeInput) this.capturesStartedDuringInput += 1;
    this.activeCaptures += 1;
    this.maxActiveCaptures = Math.max(this.maxActiveCaptures, this.activeCaptures);
    try {
      if (call === 2) {
        this.periodicStarted.resolve();
        await this.releasePeriodic.promise;
      }
      return await super.capture(options);
    } finally {
      this.activeCaptures -= 1;
    }
  }

  createExecutor(hooks: BenchmarkExecutorHooks): Executor {
    const executor = super.createExecutor(hooks);
    return {
      validate: (command, frame) => executor.validate?.(command, frame) ?? true,
      execute: async (command, frame) => {
        if (!this.firstExecute) return executor.execute(command, frame);
        this.firstExecute = false;
        this.nativeInput = true;
        this.firstExecuteStarted.resolve();
        try {
          await this.releaseFirstExecute.promise;
          await executor.execute(command, frame);
        } finally {
          this.nativeInput = false;
        }
      },
    };
  }
}

type SequentialRejection = 'metadata' | 'foreground' | 'allowlist' | 'atomic';

class SequentialRejectionDriver extends FakeCalculatorDriver {
  constructor(private readonly rejection: SequentialRejection) {
    super(false, 'after-first-action');
  }

  async capture(options: { mediaIncluded: boolean; captureMedia: boolean }): Promise<ScreenFrame> {
    const frame = await super.capture(options);
    if (!frame.semanticHash.includes('changed')) return frame;
    if (this.rejection === 'foreground') frame.foregroundHwnd = '999';
    if (this.rejection === 'metadata') {
      frame.scene.elements.find((element) => element.uiaId === 'native-plus')!.label = 'Changed plus';
    }
    if (this.rejection === 'atomic') {
      // The first successor is valid; a later bad successor must still prevent
      // every replacement from being committed or executed.
      frame.scene.elements.find((element) => element.uiaId === 'native-2')!.label = 'Changed two';
    }
    return frame;
  }

  createExecutor(hooks: BenchmarkExecutorHooks): Executor {
    const executor = super.createExecutor(hooks);
    if (this.rejection !== 'allowlist') return executor;
    return {
      validate: (command, frame) => {
        if (frame.semanticHash.includes('changed') && command.target === 'fresh-plus') return false;
        return executor.validate?.(command, frame) ?? true;
      },
      execute: (command, frame) => executor.execute(command, frame),
    };
  }
}

test('real benchmark sequential mode waits for EOF before draining the buffered response', async () => {
  const driver = new FakeCalculatorDriver();
  const result = await runRealBenchmark(driver, { mode: 'sequential', iterations: 1, maxRounds: 4, expectedSteps: 4, captureIntervalMs: -1, timeoutMs: 3000 });
  assert.equal(result.model, REAL_BENCHMARK_MODEL);
  assert.equal(result.instruction, CALCULATOR_INSTRUCTION);
  assert.equal(result.runs.length, 1);
  const run = result.runs[0];
  assert.equal(run.successfulClicks, 4);
  assert.equal(run.taskComplete, null);
  assert.equal(run.acknowledgedStepsComplete, true);
  assert.equal(run.providerRequests.length, 1, 'a static UI drains one buffered response without a replan');
  assert.equal(run.captureCount, 5, 'initial capture plus a fresh fence capture before each of four handoffs');
  assert.deepEqual(run.actions.map((action) => action.target), ids);
  assert.ok(run.firstActionMs !== null && run.firstActionMs >= 0);
  assert.ok(run.commandTimings.length >= 4);
  for (const action of run.actions) {
    assert.ok(Number(action.streamCompletedAt) <= Number(action.dispatchedAt), 'sequential handoff must follow full EOF');
    assert.ok(Number(action.deltaBeforeStreamEndMs) <= 0);
  }
  assert.equal(result.aggregate.totalTokens > 0, true);
  assert.equal(driver.closed, true);
});

test('single-step sequential trials keep warm-ups, cold startup, metrics, and model-text cohort separate', async () => {
  const driver = new FakeCalculatorDriver();
  const result = await runRealBenchmark(driver, {
    mode: 'sequential', iterations: 3, warmupIterations: 2, multiStep: false,
    latencyBucket: 'model-text', captureIntervalMs: -1, timeoutMs: 3000,
  });
  assert.equal(result.instruction, 'Click 1');
  assert.equal(result.expectedSteps, 1);
  assert.equal(result.multiStep, false);
  assert.equal(result.warmupIterations, 2);
  assert.equal(result.warmupRuns.length, 2);
  assert.equal(result.runs.length, 3);
  assert.equal(driver.modelCalls.length, 5);
  assert.ok(driver.modelCalls.every((call) => call.multiStep === false && call.latencyBucket === 'model-text'));
  assert.deepEqual(result.warmupRuns.map((run) => run.phase), ['warmup', 'warmup']);
  assert.deepEqual(result.runs.map((run) => run.phase), ['measured', 'measured', 'measured']);
  assert.equal(result.warmupRuns[0].coldStartup, true);
  assert.equal(result.runs[0].coldStartup, false);
  assert.equal(result.coldStartup?.phase, 'warmup');
  assert.equal(result.coldStartup?.includedInMeasuredAggregate, false);
  assert.equal(result.cohort.declaredBucket, 'model-text');
  assert.equal(result.cohort.homogeneous, true);
  assert.equal(result.cohort.localRouterExercised, false);
  assert.equal(result.cohort.localCommandCount, 0);
  assert.equal(result.aggregate.plannedTrials, 3);
  assert.equal(result.warmupAggregate.plannedTrials, 2);
  for (const run of [...result.warmupRuns, ...result.runs]) {
    assert.equal(run.successfulClicks, 1);
    assert.equal(run.finalIntentToActionMs, run.firstActionMs);
    assert.ok(run.timeToFirstCommandMs !== null && run.timeToFirstCommandMs >= 0);
    assert.ok(run.finalIntentToActionMs !== null && run.finalIntentToActionMs >= run.timeToFirstCommandMs!);
    assert.deepEqual(run.observedOrigins, ['model']);
    assert.deepEqual(run.observedRoutes, ['text']);
  }
  assert.equal(result.aggregate.timeToFirstCommand.plannedTrials, 3);
  assert.equal(result.aggregate.finalIntentToAction.plannedTrials, 3);
  assert.equal(result.ok, true);
});

test('without warm-ups the cold run stays in the measured aggregate and is labeled', async () => {
  const result = await runRealBenchmark(new FakeCalculatorDriver(), {
    mode: 'sequential', iterations: 1, multiStep: false, latencyBucket: 'model-text',
    captureIntervalMs: -1, timeoutMs: 3000,
  });
  assert.equal(result.runs[0].coldStartup, true);
  assert.equal(result.coldStartup?.phase, 'measured');
  assert.equal(result.coldStartup?.includedInMeasuredAggregate, true);
  assert.equal(result.warmupRuns.length, 0);
  assert.equal(result.warmupAggregate.plannedTrials, 0);
  assert.equal(result.warmupAggregate.subSecondGatePassed, null);
});

test('single-step vision keeps media evidence and latency in the vision bucket', async () => {
  const result = await runRealBenchmark(new FakeCalculatorDriver(true), {
    mode: 'sequential', iterations: 1, multiStep: false, latencyBucket: 'model-vision',
    mediaIncluded: true, captureMedia: true, captureIntervalMs: -1, timeoutMs: 3000,
  });
  const run = result.runs[0];
  assert.equal(result.cohort.declaredBucket, 'model-vision');
  assert.equal(result.cohort.homogeneous, true);
  assert.deepEqual(run.observedRoutes, ['vision']);
  assert.equal(run.providerRequests[0].mediaIncluded, true);
  assert.ok(run.captures.some((capture) => typeof capture.mediaBytes === 'number' && capture.mediaBytes > 0));
  assert.ok(run.timeToFirstCommandMs !== null);
  assert.ok(run.finalIntentToActionMs !== null);
  assert.equal(run.taskComplete, null, 'media and HTTP fixtures do not establish application accuracy');
  assert.equal(evaluateBenchmarkEvidence(result, {}).visionEvidencePassed, false,
    'the artifact itself requires vision hash parity even when the caller omits options.vision');
});

test('single-step rejects multiple executable commands before any native input', async () => {
  const driver = new FakeCalculatorDriver(false, 'none', 2);
  const result = await runRealBenchmark(driver, {
    mode: 'sequential', iterations: 2, multiStep: false, latencyBucket: 'model-text',
    captureIntervalMs: -1, timeoutMs: 3000,
  });
  assert.equal(result.runs.length, 1, 'the failed trial stops the remaining planned requests');
  assert.equal(result.runs[0].actions.length, 0);
  assert.match(result.runs[0].error ?? '', /more than one executable command/);
  assert.equal(result.aggregate.plannedTrials, 2);
  assert.equal(result.aggregate.subSecondGatePassed, false);
  assert.equal(result.ok, false);
});

test('a failed warm-up is retained and prevents unrun measured trials from passing coverage', async () => {
  class FailFirstWarmupDriver extends FakeCalculatorDriver {
    private attempts = 0;
    protected beforeFirstCommand(): Promise<void> {
      this.attempts += 1;
      return this.attempts === 1 ? Promise.reject(new Error('injected warm-up failure')) : Promise.resolve();
    }
  }
  const driver = new FailFirstWarmupDriver();
  const result = await runRealBenchmark(driver, {
    mode: 'sequential', iterations: 3, warmupIterations: 2, multiStep: false,
    latencyBucket: 'model-text', captureIntervalMs: -1, timeoutMs: 3000,
  });
  assert.equal(result.warmupRuns.length, 1);
  assert.equal(result.runs.length, 0);
  assert.equal(result.coldStartup?.phase, 'warmup');
  assert.equal(result.aggregate.plannedTrials, 3);
  assert.equal(result.aggregate.latencyGatePassed, false);
  assert.equal(result.aggregate.timeToFirstCommand.gatePassed, false);
  assert.equal(result.ok, false);
});

test('a no-click warm-up without a thrown error still stops measured trials', async () => {
  class NoClickDriver extends FakeCalculatorDriver {
    createModel(_options: Parameters<BenchmarkDriver['createModel']>[0]): ModelAdapter {
      return {
        async *stream(): AsyncGenerator<{ type: 'done' }> {
          yield { type: 'done' };
        },
      };
    }
  }
  const result = await runRealBenchmark(new NoClickDriver(), {
    mode: 'sequential', iterations: 3, warmupIterations: 2, multiStep: false,
    latencyBucket: 'model-text', captureIntervalMs: -1, timeoutMs: 3000,
  });
  assert.equal(result.warmupRuns.length, 1);
  assert.equal(result.warmupRuns[0].errors.length, 0, 'the stop is based on unsuccessful outcome, not only exceptions');
  assert.equal(result.warmupRuns[0].ok, false);
  assert.equal(result.runs.length, 0);
  assert.equal(result.aggregate.plannedTrials, 3);
  assert.equal(result.aggregate.subSecondGatePassed, false);
});

test('declared cohorts reject observed route mixing instead of relabeling it', async () => {
  const driver = new FakeCalculatorDriver(true);
  const result = await runRealBenchmark(driver, {
    mode: 'sequential', iterations: 1, multiStep: false, latencyBucket: 'model-text',
    captureMedia: false, captureIntervalMs: -1, timeoutMs: 3000,
  });
  assert.equal(result.runs.length, 1);
  assert.match(result.runs[0].error ?? '', /Declared model-text cohort/);
  assert.equal(result.cohort.homogeneous, false);
  assert.equal(result.ok, false);
});

test('local-origin commands are not pooled into an unbucketed model aggregate', async () => {
  const result = await runRealBenchmark(new FakeCalculatorDriver(false, 'none', 1, 'local'), {
    mode: 'sequential', iterations: 1, multiStep: false,
    captureIntervalMs: -1, timeoutMs: 3000,
  });
  assert.match(result.runs[0].error ?? '', /local and model cohorts are not mixed/);
  assert.equal(result.cohort.localCommandCount, 1);
  assert.equal(result.cohort.localRouterExercised, false);
  assert.equal(result.ok, false);
});

test('external pre-handoff UI invalidation drops every command from the old sequential NDJSON epoch', async () => {
  const driver = new FakeCalculatorDriver(false, 'before-first-handoff');
  const result = await runRealBenchmark(driver, {
    mode: 'sequential', iterations: 1, maxRounds: 1, expectedSteps: 4,
    captureIntervalMs: -1, timeoutMs: 3000,
  });
  const run = result.runs[0];
  assert.deepEqual(run.actions, []);
  assert.equal(run.successfulClicks, 0);
  assert.equal(run.deferredCommands, 4);
  assert.equal(run.drops.filter((drop) => drop.commandId).length, 4);
  assert.equal(run.commandTimings.filter((timing) => timing.invalidationReason).length, 4);
  assert.equal(run.taskComplete, null, 'native acknowledgement is not verified Calculator task success');
});

test('sequential post-action metadata, foreground, allowlist, and atomic-remainder failures drop every successor', async () => {
  const expectations: Array<[SequentialRejection, RegExp]> = [
    ['metadata', /target metadata changed/],
    ['foreground', /foreground window changed/],
    ['allowlist', /not allowlisted\/valid/],
    ['atomic', /target metadata changed/],
  ];
  for (const [rejection, reason] of expectations) {
    const driver = new SequentialRejectionDriver(rejection);
    const result = await runRealBenchmark(driver, {
      mode: 'sequential', iterations: 1, maxRounds: 1, expectedSteps: 4,
      captureIntervalMs: -1, timeoutMs: 3000,
    });
    const run = result.runs[0];
    assert.deepEqual(run.actions.map((action) => action.target), ['1'], rejection);
    assert.equal(run.successfulClicks, 1, rejection);
    assert.equal(run.deferredCommands, 3, rejection);
    const drops = run.drops.filter((drop) => drop.commandId);
    assert.equal(drops.length, 3, rejection);
    assert.deepEqual(drops.map((drop) => drop.target), ids.slice(1), `${rejection} committed a partial rebase`);
    assert.ok(drops.every((drop) => reason.test(String(drop.reason))), rejection);
    const rejected = run.commandTimings.filter((timing) => timing.invalidationReason);
    assert.equal(rejected.length, 3, rejection);
    assert.deepEqual(rejected.map((timing) => timing.commandIndex).sort(), [1, 2, 3], rejection);
    for (const timing of rejected) {
      assert.ok(Number.isFinite(timing.invalidatedAt), rejection);
      assert.match(timing.invalidationReason ?? '', reason, rejection);
      assert.ok(Number.isFinite(timing.streamCompletedAt), 'rejected sequential successors retain EOF telemetry');
      assert.equal(timing.executorStartedAt, undefined, 'rejected successors never reach the executor');
    }
    assert.equal(run.commandTimings.find((timing) => timing.commandIndex === 0)?.invalidatedAt, undefined);
  }
});

test('acknowledged-click UI changes rebase compact IDs in both benchmark modes', async () => {
  for (const mode of ['sequential', 'concurrent'] as const) {
    const driver = new FakeCalculatorDriver(false, 'after-first-action');
    const result = await runRealBenchmark(driver, {
      mode, iterations: 1, maxRounds: 1, expectedSteps: 4,
      captureIntervalMs: -1, timeoutMs: 3000,
    });
    const run = result.runs[0];
    assert.deepEqual(run.actions.map((action) => action.target), ['1', 'fresh-plus', 'fresh-2', 'fresh-equals'], mode);
    assert.equal(run.successfulClicks, 4, mode);
    assert.equal(run.acknowledgedStepsComplete, true, mode);
    assert.equal(run.deferredCommands, 0, mode);
    assert.equal(run.taskComplete, null, 'native acknowledgement is not verified Calculator task success');
  }
});

test('concurrent benchmark serializes periodic and post-action captures across native input', { timeout: 5000 }, async () => {
  const driver = new CaptureRaceDriver();
  const running = runRealBenchmark(driver, {
    mode: 'concurrent', iterations: 1, maxRounds: 1, expectedSteps: 4,
    captureIntervalMs: 1, timeoutMs: 3000, quiesceMs: 20,
  });
  try {
    await driver.periodicStarted.promise;
    driver.allowModel.resolve();
    await driver.firstExecuteStarted.promise;
    assert.equal(driver.captureCalls, 2, 'only the initial and held periodic captures may exist');
    driver.releaseFirstExecute.resolve();
    await delay(30);
    assert.equal(driver.captureCalls, 2, 'post-action capture must wait for the older periodic capture');
    assert.equal(driver.maxActiveCaptures, 1);
    driver.releasePeriodic.resolve();
    const result = await running;
    assert.equal(result.runs[0].successfulClicks, 4);
    assert.equal(driver.maxActiveCaptures, 1, 'helper captures must never overlap');
    assert.equal(driver.capturesStartedDuringInput, 0, 'no new capture may start during native input');
  } finally {
    driver.allowModel.resolve();
    driver.releaseFirstExecute.resolve();
    driver.releasePeriodic.resolve();
    await running;
  }
});

test('real benchmark concurrent mode dispatches all four commands before EOF and can include vision', async () => {
  const driver = new FakeCalculatorDriver(true);
  const result = await runRealBenchmark(driver, { mode: 'concurrent', iterations: 1, multiStep: true, mediaIncluded: true, captureMedia: true, captureIntervalMs: -1, expectedSteps: 4, timeoutMs: 3000 });
  const run = result.runs[0];
  assert.equal(run.successfulClicks, 4);
  assert.equal(run.acknowledgedStepsComplete, true);
  assert.equal(run.taskComplete, null);
  assert.equal(run.completedStreams, 1);
  assert.equal(run.completedProviderRequests, 1);
  assert.deepEqual(run.actions.map((action) => action.target), ids);
  assert.equal(run.providerRequests.some((request) => request.mediaIncluded === true && request.route === 'vision'), true);
  for (const action of run.actions) {
    assert.ok(Number(action.dispatchedAt) <= Number(action.streamCompletedAt), 'concurrent handoff must precede EOF');
    assert.ok(Number(action.deltaBeforeStreamEndMs) >= 0);
    assert.ok(Number(action.parsedAt) <= Number(action.dispatchedAt));
    assert.ok(Number(action.executorAckAt) >= Number(action.executorStartedAt));
  }
  assert.equal(result.aggregate.usageComplete, true);
});

test('real benchmark first-action validation rejects invalid raw clock deltas', () => {
  assert.equal(measureBenchmarkFirstAction(undefined), null);
  assert.equal(measureBenchmarkFirstAction({ actionAt: 1100, command: { intentAt: 1000 } }), 100);
  assert.equal(measureBenchmarkFirstAction({ actionAt: 1999.5, command: { intentAt: 1000 } }), 999.5,
    'benchmark acceptance retains raw precision instead of rounding across the threshold');
  for (const actionAt of [900, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(measureBenchmarkFirstAction({ actionAt, command: { intentAt: 1000 } }), null,
      `raw delta from actionAt=${actionAt} must not be clamped or exported as a sample`);
  }
  assert.equal(measureBenchmarkFirstAction({ actionAt: 1100, command: { intentAt: Number.NaN } }), null);
});

test('real benchmark p95 gate requires complete coverage and a strictly sub-1,000 ms boundary', () => {
  const runs = (values: Array<number | null>) => values.map((firstActionMs, trial) => ({
    trial, firstActionMs, usage: {}, successfulClicks: 0,
    acknowledgedStepsComplete: false, taskComplete: null,
  } as RealBenchmarkRun));
  assert.equal(summarizeRealRuns(runs([])).latencyGatePassed, null);
  assert.equal(summarizeRealRuns(runs([])).finalIntentToAction.percentileCoverage, 'empty');
  assert.equal(summarizeRealRuns(runs([null, null])).latencyGatePassed, false, 'a nonempty run set with no samples fails coverage');
  assert.equal(summarizeRealRuns(runs([null, null])).finalIntentToAction.percentileCoverage, 'unavailable');
  assert.equal(summarizeRealRuns(runs([100, 999])).latencyGatePassed, true);
  assert.equal(summarizeRealRuns(runs([999.5])).latencyGatePassed, true, 'fractional sub-threshold evidence is not rounded up');
  assert.equal(summarizeRealRuns(runs([1000])).latencyGatePassed, false, 'the threshold is strict');
  assert.equal(summarizeRealRuns(runs([100, null])).latencyGatePassed, false, 'missing trials cannot be hidden by a fast p95');
  assert.equal(summarizeRealRuns(runs([100, 200, 300, 1000])).latencyGatePassed, false);
  const truncated = summarizeRealRuns(runs([100]), 30);
  assert.equal(truncated.latencyGatePassed, false, 'one fast completion cannot satisfy a planned 30-trial gate');
  assert.equal(truncated.trials, 1);
  assert.equal(truncated.plannedTrials, 30);
  assert.equal(truncated.finalIntentToAction.percentileCoverage, 'partial');
  assert.equal(truncated.timeToFirstCommand.percentileCoverage, 'unavailable');
  assert.equal(truncated.under1sPassRate, 1 / 30, 'missing planned trials remain in the denominator');
  assert.equal(truncated.usageComplete, false);
  assert.equal(truncated.outcomeUnverifiedTrials, 30, 'unrun planned trials remain unverified in the outcome denominator');
  assert.equal(summarizeRealRuns(runs([]), 30).latencyGatePassed, false, 'a nonempty plan with no completed runs fails, rather than becoming unknown');
  assert.equal(summarizeRealRuns(runs([]), 30).outcomeUnverifiedTrials, 30);
  const inconsistentEmptyPlan = summarizeRealRuns(runs([100]), 0);
  assert.equal(inconsistentEmptyPlan.latencyGatePassed, false, 'zero planned trials with actual runs is malformed, not unknown');
  assert.equal(inconsistentEmptyPlan.subSecondGatePassed, false);
});

test('metric summaries keep TTFC and final-intent action separate with planned denominators', () => {
  const runs = [
    { trial: 0, timeToFirstCommandMs: 100, finalIntentToActionMs: 500, firstActionMs: 500 },
    { trial: 1, timeToFirstCommandMs: 300, finalIntentToActionMs: 1500, firstActionMs: 1500 },
  ].map((run) => ({ ...run, usage: {}, successfulClicks: 1, acknowledgedStepsComplete: true, taskComplete: null }) as RealBenchmarkRun);
  const summary = summarizeRealRuns(runs, 2);
  assert.equal(summary.timeToFirstCommand.p50Ms, 100);
  assert.equal(summary.timeToFirstCommand.p95Ms, 300);
  assert.equal(summary.timeToFirstCommand.under1sPercentage, 100);
  assert.equal(summary.timeToFirstCommand.gatePassed, true);
  assert.equal(summary.timeToFirstCommand.percentileCoverage, 'complete');
  assert.equal(summary.finalIntentToAction.percentileCoverage, 'complete');
  assert.equal(summary.finalIntentToAction.p50Ms, 500);
  assert.equal(summary.finalIntentToAction.p95Ms, 1500);
  assert.equal(summary.finalIntentToAction.under1sPercentage, 50);
  assert.equal(summary.finalIntentToAction.gatePassed, false);
  assert.equal(summary.cohortGatePassed, false, 'the default arithmetic summary is unbucketed');
  assert.equal(summary.subSecondGatePassed, false);
  const fastRuns = runs.map((run, index) => ({
    ...run,
    timeToFirstCommandMs: 100 + index * 100,
    finalIntentToActionMs: 500 + index * 100,
    firstActionMs: 500 + index * 100,
  }));
  const unbucketedFast = summarizeRealRuns(fastRuns, 2);
  assert.equal(unbucketedFast.timeToFirstCommand.gatePassed, true);
  assert.equal(unbucketedFast.finalIntentToAction.gatePassed, true);
  assert.equal(unbucketedFast.cohortGatePassed, false);
  assert.equal(unbucketedFast.subSecondGatePassed, false, 'fast but unbucketed evidence is not acceptance');
  const eligibleFast = summarizeRealRuns(fastRuns, 2, { declaredBucket: 'model-text', homogeneous: true });
  assert.equal(eligibleFast.cohortGatePassed, true);
  assert.equal(eligibleFast.subSecondGatePassed, true);
  const duplicate = summarizeRealRuns([runs[0], runs[0]], 2);
  assert.equal(duplicate.finalIntentToAction.completeCoverage, false);
  assert.equal(duplicate.latencyGatePassed, false);
});

test('synthetic evidence fixtures enforce contract, media hash parity, full-UIA metadata, and failed-run gates', async () => {
  const injected = await runRealBenchmark(new FakeCalculatorDriver(true), {
    mode: 'concurrent', iterations: 1, multiStep: true, mediaIncluded: true,
    captureMedia: true, captureIntervalMs: -1, expectedSteps: 4, timeoutMs: 3000,
  });
  const injectedGates = evaluateBenchmarkEvidence(injected, { vision: true });
  assert.equal(injectedGates.acknowledgementGatePassed, true, 'injected acknowledgements remain separately reportable');
  assert.equal(injectedGates.visionEvidencePassed, false, 'fake provider media flags are not hash-parity evidence');
  assert.equal(injectedGates.jpegEvidencePassed, false, 'fake frame bytes are not native JPEG evidence');
  assert.equal(injectedGates.technicalGatePassed, false);

  // This positive fixture tests gate arithmetic only. It is not a physical
  // Windows, Calculator, provider, or mediaIncluded:true acceptance artifact.
  const complete = JSON.parse(JSON.stringify(injected)) as RealBenchmarkResult;
  const hash = 'a'.repeat(64);
  complete.contract = {
    allowlistSha256: 'b'.repeat(64), allowlistCount: 34,
    adapterSha256: 'c'.repeat(64), adapter: { synthetic: true },
    native: { protocol: 1, requireApproval: false, fullUiaTree: true },
  };
  for (const run of complete.runs) {
    for (const capture of run.captures) {
      capture.mediaBytes = 4;
      capture.native = {
        native: 'windows-ui-automation', fullUiaTree: true, snapshotTruncated: false,
        foregroundHwnd: '42', foregroundWindow: 'Calculator', snapshotElementCount: 34,
        eligibleAllowlistedCount: 34, textEligibleCount: 34,
        jpeg: { sha256: hash, bytes: 4, width: 1, height: 1, captureMs: 1, foregroundHwnd: '42' },
      };
    }
    for (const request of run.providerRequests) {
      request.mediaIncluded = true;
      request.route = 'vision';
      request.mediaSha256 = hash;
    }
    for (const prompt of run.prompts) {
      prompt.targetCount = 34;
      prompt.eligibleCount = 34;
    }
  }
  const completeGates = evaluateBenchmarkEvidence(complete, { vision: true, fullUia: true });
  assert.deepEqual(completeGates, {
    acknowledgementGatePassed: true, visionEvidencePassed: true,
    fullUiaEvidencePassed: true, jpegEvidencePassed: true, technicalGatePassed: true,
  });

  const mismatchedMedia = JSON.parse(JSON.stringify(complete)) as RealBenchmarkResult;
  mismatchedMedia.runs[0].providerRequests[0].mediaSha256 = 'd'.repeat(64);
  assert.equal(evaluateBenchmarkEvidence(mismatchedMedia, { vision: true }).visionEvidencePassed, false);
  assert.equal(evaluateBenchmarkEvidence(mismatchedMedia, { vision: true }).technicalGatePassed, false);

  const partialUia = JSON.parse(JSON.stringify(complete)) as RealBenchmarkResult;
  partialUia.runs[0].captures[0].native!.eligibleAllowlistedCount = 33;
  assert.equal(evaluateBenchmarkEvidence(partialUia, { fullUia: true }).fullUiaEvidencePassed, false);
  const artifactRequestedFullUia = JSON.parse(JSON.stringify(partialUia)) as RealBenchmarkResult;
  artifactRequestedFullUia.fullUiaTree = true;
  artifactRequestedFullUia.require34 = true;
  assert.equal(evaluateBenchmarkEvidence(artifactRequestedFullUia, {}).fullUiaEvidencePassed, false,
    'the artifact declaration requires full-UIA evidence even when the caller omits options.fullUia');
  assert.equal(evaluateBenchmarkEvidence(artifactRequestedFullUia, {}).technicalGatePassed, false);

  const failed = JSON.parse(JSON.stringify(complete)) as RealBenchmarkResult;
  failed.ok = false;
  failed.runs[0].acknowledgedStepsComplete = false;
  const failedGates = evaluateBenchmarkEvidence(failed, { vision: true, fullUia: true });
  assert.equal(failedGates.acknowledgementGatePassed, false);
  assert.equal(failedGates.technicalGatePassed, false);

  const noContract = JSON.parse(JSON.stringify(complete)) as RealBenchmarkResult;
  noContract.contract = null;
  assert.equal(evaluateBenchmarkEvidence(noContract, { vision: true, fullUia: true }).technicalGatePassed, false);
});

test('executor return without explicit click acknowledgement fails and stops all successors in both modes', async () => {
  class MissingAcknowledgementDriver extends FakeCalculatorDriver {
    readonly attempts: string[] = [];
    createExecutor(hooks: BenchmarkExecutorHooks): Executor {
      return {
        validate: () => true,
        execute: async (command) => {
          this.attempts.push(command.target!);
          hooks.fence(command);
          // Deliberately return without hooks.onAction().
        },
      };
    }
  }

  for (const mode of ['sequential', 'concurrent'] as const) {
    const driver = new MissingAcknowledgementDriver();
    const result = await runRealBenchmark(driver, {
      mode, iterations: 1, maxRounds: 1, expectedSteps: 4,
      captureIntervalMs: -1, timeoutMs: 3000, quiesceMs: 0,
    });
    const run = result.runs[0];
    assert.deepEqual(driver.attempts, ['1'], `${mode} executed a successor after an unacknowledged click`);
    assert.equal(run.successfulClicks, 0);
    assert.equal(run.acknowledgedStepsComplete, false);
    assert.equal(run.actions.some((action) => action.ok === true), false);
    assert.match(String(run.error), /explicit successful click acknowledgement/);
    assert.equal(run.deferredCommands, 3, `${mode} must report every unexecuted successor`);
    const rejected = run.commandTimings.filter((timing) => timing.invalidationReason);
    assert.equal(rejected.length, 4, `${mode} must retain current and successor drop telemetry`);
    assert.deepEqual(rejected.map((timing) => timing.commandIndex).sort(), [0, 1, 2, 3]);
    for (const timing of rejected) {
      assert.ok(Number.isFinite(timing.invalidatedAt));
      assert.ok(Number.isFinite(timing.streamCompletedAt));
      if (timing.commandIndex === 0) assert.ok(Number.isFinite(timing.executorStartedAt));
      else assert.equal(timing.executorStartedAt, undefined, 'no successor may reach the executor');
    }
    assert.equal(run.taskComplete, null);
  }
});

test('fake-native Calculator capture exposes 34 UIA targets and hashed JPEG evidence', {
  skip: process.platform === 'win32' ? 'POSIX shebang fixture; run native validation on Windows instead' : false,
}, async () => {
  const fixture = resolve('agent/fixtures/fake-native-agent.cjs');
  chmodSync(fixture, 0o755);
  process.env.FAKE_NATIVE_CALCULATOR = '1';
  process.env.FAKE_NATIVE_ELEMENT_COUNT = '34';
  const allowedTargets = Array.from({ length: 34 }, (_, index) => `calc-${index + 1}`);
  const driver = new RealBenchmarkDriver({
    gemini: { apiKey: 'test', model: REAL_BENCHMARK_MODEL, multiStep: true },
    windowsAgentPath: fixture,
    allowedTargets,
    fullUiaTree: true,
    require34: true,
  });
  try {
    const frame = await driver.capture({ mediaIncluded: true, captureMedia: true }) as BenchmarkScreenFrame;
    assert.equal(frame.scene.title, 'Calculator');
    assert.equal(frame.scene.elements.length, 34);
    assert.equal(frame.benchmarkCapture?.native, 'windows-ui-automation');
    assert.equal(frame.benchmarkCapture?.fullUiaTree, true);
    assert.equal(frame.benchmarkCapture?.snapshotTruncated, false);
    assert.equal(frame.benchmarkCapture?.eligibleAllowlistedCount, 34);
    assert.equal(frame.benchmarkCapture?.textEligibleCount, 34);
    assert.ok(frame.media?.data instanceof Uint8Array);
    const bytes = frame.media!.data as Uint8Array;
    assert.equal(frame.benchmarkCapture?.jpeg?.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(frame.benchmarkCapture?.jpeg?.bytes, bytes.byteLength);
    const contract = driver.contract(true);
    assert.equal(contract.allowlistCount, 34);
    assert.equal(contract.native.fullUiaTree, true);
    assert.equal(JSON.stringify(contract).includes('calc-1'), false, 'raw allowlist values are not exported');
    assert.equal(JSON.stringify(contract).includes('test'), false, 'API keys are not exported');
  } finally {
    await driver.close();
    delete process.env.FAKE_NATIVE_CALCULATOR;
    delete process.env.FAKE_NATIVE_ELEMENT_COUNT;
  }
});

test('full-UIA 34 precondition fails before helper launch when allowlist is not exact', () => {
  assert.throws(() => new RealBenchmarkDriver({
    gemini: { apiKey: 'test', model: REAL_BENCHMARK_MODEL },
    windowsAgentPath: 'not-launched', allowedTargets: Array.from({ length: 33 }, (_, index) => `target-${index}`),
    require34: true, fullUiaTree: true,
  }), /exactly 34/);
});

test('DeepSeek real benchmark contract records provider, model, thinking, imageDetail, and endpoint without secrets', () => {
  const driver = new RealBenchmarkDriver({
    provider: 'deepseek',
    deepseek: {
      apiKey: 'sk-deepseek-secret-value',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com',
      thinking: 'disabled',
      imageDetail: 'low',
      mediaMode: 'auto',
      elementLimit: 50,
    },
    windowsAgentPath: 'not-launched',
    allowedTargets: ['One', 'Two', 'Plus', 'Equals'],
  });
  const contract = driver.contract(true, null);
  assert.equal(contract.provider, 'deepseek');
  assert.equal(contract.adapter.provider, 'deepseek');
  assert.equal(contract.adapter.model, 'deepseek-flash');
  assert.equal(contract.adapter.thinking, 'disabled');
  assert.equal(contract.adapter.reasoningEffort, null);
  assert.equal(contract.adapter.imageDetail, 'low');
  assert.equal(contract.adapter.endpointHost, 'api.deepseek.com');
  assert.equal(contract.adapter.transport, 'openai-compatible-sse');
  assert.equal(contract.adapter.mediaMode, 'auto');
  const serialized = JSON.stringify(contract);
  assert.equal(serialized.includes('sk-deepseek-secret-value'), false, 'API key is never exported');
  assert.equal(serialized.includes('https://api.deepseek.com'), false, 'raw base URL is hashed, only the host is recorded');

  const text = driver.contract(false, 'model-text');
  assert.equal(text.adapter.mediaMode, 'never');
  assert.equal(text.adapter.latencyBucket, 'model-text');
  const vision = driver.contract(false, 'model-vision');
  assert.equal(vision.adapter.mediaMode, 'always');
  assert.equal(vision.adapter.latencyBucket, 'model-vision');
});

test('DeepSeek benchmark runs require an explicit model and record provider/model in the result', async () => {
  await assert.rejects(
    () => runRealBenchmark(new FakeCalculatorDriver(), {
      mode: 'sequential', provider: 'deepseek', model: '', iterations: 1, maxRounds: 1, expectedSteps: 4,
      captureIntervalMs: -1, timeoutMs: 3000, quiesceMs: 0,
    }),
    /DEEPSEEK_MODEL|explicit/i,
  );
  const result = await runRealBenchmark(new FakeCalculatorDriver(), {
    mode: 'sequential', provider: 'deepseek', model: 'deepseek-flash', iterations: 1, maxRounds: 1, expectedSteps: 4,
    captureIntervalMs: -1, timeoutMs: 3000, quiesceMs: 0,
  });
  assert.equal(result.provider, 'deepseek');
  assert.equal(result.model, 'deepseek-flash');
  assert.equal(result.ok, true);
  assert.equal(result.aggregate.successfulClicks, 4);
});
