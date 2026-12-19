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
  runRealBenchmark,
  type BenchmarkDriver,
  type BenchmarkScreenFrame,
  type BenchmarkExecutorHooks,
  type BenchmarkModelHooks,
  type RealBenchmarkResult,
} from './realBenchmark';
import type { GeminiRequestTiming } from './GeminiModelAdapter';

const ids = ['1', 'plus', '2', 'equals'];
const labels = ['One', 'Plus', 'Two', 'Equals'];

class FakeCalculatorDriver implements BenchmarkDriver {
  readonly completed: string[] = [];
  private hooks: BenchmarkExecutorHooks | null = null;
  private frameId = 0;
  private uiVersion = 1;
  private semanticHash = 'calculator-static';
  closed = false;

  constructor(private readonly vision = false, private readonly changeAfterFirstAction = false) {}

  async capture({ captureMedia }: { mediaIncluded: boolean; captureMedia: boolean }): Promise<ScreenFrame> {
    return {
      frameId: ++this.frameId,
      capturedAt: Date.now(),
      uiVersion: this.uiVersion,
      semanticHash: this.semanticHash,
      scene: {
        name: 'windows-live', title: 'Calculator', accessibility: 'ui-automation', accessibilityTruncated: false,
        elements: ids.map((id, index) => ({ id, compactId: index + 1, uiaId: `native-${id}`, label: labels[index], kind: 'button', controlType: 'Button', controlPatterns: ['Invoke'], enabled: true, rect: { x: index * 0.1, y: 0, width: 0.08, height: 0.1 } })),
        status: 'idle',
      },
      ...(captureMedia ? { media: { width: 1, height: 1, encoding: 'jpeg' as const, data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) } } : {}),
    };
  }

  createModel({ multiStep, hooks }: { multiStep: boolean; hooks: BenchmarkModelHooks }): ModelAdapter {
    const driver = this;
    return {
      async *stream(input: ModelInput) {
        assert.equal(multiStep, true);
        const requestId = `request-${input.streamId}`;
        const startedAt = Date.now();
        const remaining = ids.filter((id) => !driver.completed.includes(id));
        const timings: CommandTiming[] = [];
        const timing: GeminiRequestTiming = {
          requestId, model: REAL_BENCHMARK_MODEL, route: driver.vision ? 'vision' : 'text', startedAt,
          promptBytes: 100, promptSha256: 'a'.repeat(64), promptTargetCount: remaining.length,
          promptEligibleCount: 4, promptOmittedCount: 0, rankMs: 0,
          mediaIncluded: driver.vision, needVision: driver.vision, intentRequiresVision: false,
          visionReason: driver.vision ? 'media-mode-always' : 'clean', visionRetry: false,
          priorityRequested: false, retryCount: 0, streaming: true, serverSideConversationStorage: false,
        };
        hooks.onTiming?.({ ...timing, commandTimings: timings });
        hooks.onPrompt?.({ requestId, text: 'fake prompt', bytes: 100, sha256: 'a'.repeat(64), targetCount: remaining.length, eligibleCount: 4, omittedCount: 0, rankMs: 0 });
        for (const [index, id] of remaining.entries()) {
          await delay(2);
          const commandTiming: CommandTiming = { streamId: input.streamId ?? requestId, requestId, commandIndex: index, multiStep: true, parsedAt: Date.now() };
          timings.push(commandTiming);
          const draft: CommandDraft = { id: `cmd-${input.streamId}-${id}`, type: 'click', target: id, label: id, frameSensitive: true, requestId, route: driver.vision ? 'vision' : 'text', origin: 'model', timing: commandTiming };
          yield { type: 'command', command: draft };
        }
        const completedAt = Date.now();
        for (const commandTiming of timings) completeCommandStream(commandTiming, completedAt);
        timing.streamCompletedAt = completedAt;
        timing.firstCommandAt = completedAt;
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
        if (command.target && !driver.completed.includes(command.target)) driver.completed.push(command.target);
        hooks.onAction(command, true, 'fake native acknowledgement; application result not yet verified');
        if (driver.changeAfterFirstAction && driver.completed.length === 1) {
          driver.uiVersion += 1;
          driver.semanticHash = 'calculator-changed-after-first-click';
        }
      },
    };
  }

  close(): void { this.closed = true; }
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

test('sequential UI invalidation drops every successor from the old NDJSON epoch', async () => {
  const driver = new FakeCalculatorDriver(false, true);
  const result = await runRealBenchmark(driver, {
    mode: 'sequential', iterations: 1, maxRounds: 1, expectedSteps: 4,
    captureIntervalMs: -1, timeoutMs: 3000,
  });
  const run = result.runs[0];
  assert.deepEqual(run.actions.map((action) => action.target), ['1']);
  assert.equal(run.successfulClicks, 1);
  assert.equal(run.deferredCommands, 3);
  assert.equal(run.drops.filter((drop) => drop.commandId).length, 3);
  assert.equal(run.commandTimings.filter((timing) => timing.invalidationReason).length, 3);
  assert.equal(run.taskComplete, null, 'native acknowledgement is not verified Calculator task success');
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
