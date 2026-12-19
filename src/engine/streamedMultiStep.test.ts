import test from 'node:test';
import assert from 'node:assert/strict';
import { abortableDelay, delay } from './async';
import { CueboltEngine, commandStaleReason } from './CueboltEngine';
import type { Command, Executor, IntentState, ModelAdapter, ModelInput, ScreenFrame } from './types';

const targets = [
  { id: '1', label: 'One' },
  { id: 'plus', label: 'Plus' },
  { id: '2', label: 'Two' },
  { id: 'equals', label: 'Equals' },
];

function frame(version = 1): ScreenFrame {
  return {
    frameId: version,
    capturedAt: Date.now(),
    uiVersion: version,
    semanticHash: `calculator-${version}`,
    scene: {
      name: 'calculator', title: 'Calculator', accessibility: 'ui-automation', accessibilityTruncated: false,
      elements: targets.map((target) => ({
        ...target, kind: 'button', controlType: 'Button', controlPatterns: ['Invoke'], enabled: true,
        rect: { x: 0, y: 0, width: 0.1, height: 0.1 },
      })),
      status: 'idle',
    },
  };
}

const finalIntent = (): IntentState => ({
  text: 'Click 1, then plus, then 2, then equals', final: true, revision: 1, updatedAt: Date.now(),
});

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for streamed engine state');
    await delay(2);
  }
}

function draft(target: string, index: number) {
  return { id: `command-${index}`, type: 'click' as const, target, label: target, frameSensitive: true };
}

test('fragmented NDJSON commands are validated and dispatched before stream completion without inventing acknowledgement', async () => {
  const model: ModelAdapter = {
    async *stream(input: ModelInput) {
      assert.equal(input.multiStep, true);
      // Each object is a separate model event, as the incremental NDJSON parser
      // produces when chunks close at different times.
      for (const [index, target] of targets.entries()) {
        await delay(3);
        yield { type: 'command', command: draft(target.id, index) };
      }
      // Keep EOF deliberately later than all four parser/queue handoffs.
      await delay(35);
      yield { type: 'done' };
    },
  };
  const executed: Command[] = [];
  const executor: Executor = {
    validate: (command, current) => current.scene.elements.filter((element) => element.id === command.target).length === 1,
    execute: async (command) => { await delay(1); executed.push(command); },
  };
  const engine = new CueboltEngine({ model, executor, streamedMultiStep: true, minInferenceIntervalMs: 0, now: () => Date.now() });
  try {
    engine.start();
    engine.pushFrame(frame());
    engine.pushAudio({ ...finalIntent(), at: Date.now() });
    await waitFor(() => executed.length === 4 && engine.getSnapshot().activeInference === null);
    assert.deepEqual(executed.map((command) => command.target), targets.map((target) => target.id));
    for (const [index, command] of executed.entries()) {
      const timing = command.timing;
      assert.ok(timing, `missing timing for command ${index}`);
      assert.equal(timing.commandIndex, index);
      assert.equal(timing.multiStep, true);
      assert.ok(Number.isFinite(timing.parsedAt));
      assert.ok(Number.isFinite(timing.dispatchedAt));
      assert.ok(Number.isFinite(timing.executorStartedAt));
      assert.equal(timing.executorAckAt, undefined, 'a bare executor return is not an explicit input acknowledgement');
      assert.equal(timing.executorDurationMs, undefined);
      assert.ok(Number.isFinite(timing.streamCompletedAt));
      assert.ok(timing.parsedAt! <= timing.dispatchedAt!);
      assert.ok(timing.dispatchedAt! <= timing.executorStartedAt!);
      assert.ok(timing.dispatchedAt! <= timing.streamCompletedAt!, 'dispatch must not wait for EOF');
      assert.equal(timing.deltaBeforeStreamEndMs, timing.streamCompletedAt! - timing.dispatchedAt!);
      assert.ok(timing.deltaBeforeStreamEndMs! >= 0);
    }
  } finally {
    await engine.stop();
  }
});

test('a mid-stream UI change removes every queued successor and preserves the active native fence', async () => {
  let currentFrame = frame();
  let streamCount = 0;
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => { firstStarted = resolve; });
  let releaseFirst!: () => void;
  const released = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const model: ModelAdapter = {
    async *stream(input: ModelInput) {
      streamCount += 1;
      if (streamCount === 1) {
        for (const [index, target] of targets.entries()) yield { type: 'command', command: draft(target.id, index) };
      }
      // Do not emit EOF: this test is about invalidation while the provider is
      // still streaming, not about a naturally completed plan.
      await abortableDelay(1000, input.signal);
    },
  };
  const attempts: string[] = [];
  let droppedTimings = 0;
  const executor: Executor = {
    validate: (command, current) => current.scene.elements.some((element) => element.id === command.target),
    execute: async (command) => {
      attempts.push(command.target!);
      if (attempts.length === 1) {
        firstStarted();
        await released;
        // Model the required executor re-fence after its await.
        if (command.uiVersion !== currentFrame.uiVersion || command.semanticHash !== currentFrame.semanticHash) {
          const error = new Error('fresh UI fence rejected the active click');
          error.name = 'StaleCommandError';
          throw error;
        }
      }
    },
  };
  const engine = new CueboltEngine({
    model, executor, streamedMultiStep: true, minInferenceIntervalMs: 0, now: () => Date.now(),
    onCommandTiming: (_command, phase) => { if (phase === 'dropped') droppedTimings += 1; },
  });
  try {
    engine.start();
    engine.pushFrame(currentFrame);
    engine.pushAudio({ ...finalIntent(), at: Date.now() });
    await started;
    await waitFor(() => engine.getSnapshot().actionQueueSize! >= 3);
    currentFrame = frame(2);
    engine.pushFrame(currentFrame);
    await waitFor(() => engine.getSnapshot().actionQueueSize === 0);
    releaseFirst();
    await delay(30);
    assert.deepEqual(attempts, ['1'], 'no queued successor may reach the executor after UI invalidation');
    assert.equal(engine.getSnapshot().stats.commandsStale, 4, 'three queued successors plus the active fenced command, counted once each');
    assert.equal(droppedTimings, 4, 'each invalidated command emits exactly one dropped timing callback');
  } finally {
    releaseFirst();
    await engine.stop();
  }
});

test('done is a hard consumption boundary even when a broken adapter has another command ready', async () => {
  const executed: string[] = [];
  const model: ModelAdapter = {
    async *stream() {
      yield { type: 'command', command: draft('1', 0) };
      yield { type: 'done' };
      yield { type: 'command', command: draft('plus', 1) };
    },
  };
  const engine = new CueboltEngine({
    model,
    executor: { execute: async (command) => { executed.push(command.target!); } },
    streamedMultiStep: true,
    minInferenceIntervalMs: 0,
  });
  try {
    engine.start();
    engine.pushFrame(frame());
    engine.pushAudio({ ...finalIntent(), at: Date.now() });
    await waitFor(() => executed.length === 1 && engine.getSnapshot().activeInference === null);
    await delay(20);
    assert.deepEqual(executed, ['1']);
    assert.equal(engine.getSnapshot().stats.commandsStreamed, 1);
  } finally {
    await engine.stop();
  }
});

test('one invalid streamed command invalidates every unexecuted successor', async () => {
  let releaseFirst!: () => void;
  const released = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
  let parsed = 0;
  const model: ModelAdapter = {
    async *stream() {
      yield { type: 'command', command: draft('1', 0) };
      await firstStarted;
      for (const [index, target] of targets.slice(1).entries()) {
        yield { type: 'command', command: draft(target.id, index + 1) };
      }
      yield { type: 'done' };
    },
  };
  const attempts: string[] = [];
  const engine = new CueboltEngine({
    model,
    executor: {
      validate: (command) => command.target !== 'plus',
      execute: async (command) => {
        attempts.push(command.target!);
        if (attempts.length === 1) {
          markFirstStarted();
          await released;
        }
      },
    },
    streamedMultiStep: true,
    minInferenceIntervalMs: 0,
    onCommandTiming: (_command, phase) => { if (phase === 'parsed') parsed += 1; },
  });
  try {
    engine.start();
    engine.pushFrame(frame());
    engine.pushAudio({ ...finalIntent(), at: Date.now() });
    await waitFor(() => parsed === 4 && engine.getSnapshot().activeInference === null);
    releaseFirst();
    await waitFor(() => engine.getSnapshot().actionQueueSize === 0);
    await delay(20);
    assert.deepEqual(attempts, ['1'], 'invalid plus and all later objects must not reach the executor');
    assert.equal(engine.getSnapshot().stats.commandsInvalid, 1);
    assert.equal(engine.getSnapshot().stats.commandsStale, 2);
  } finally {
    releaseFirst();
    await engine.stop();
  }
});

test('multi-step frame-insensitive commands still fail the shared UI and intent fences', () => {
  const current = frame();
  const intentState = finalIntent();
  const command: Command = {
    ...draft('1', 0), frameId: current.frameId, uiVersion: current.uiVersion,
    semanticHash: current.semanticHash, intentRevision: intentState.revision,
    intentAt: intentState.updatedAt, frameAt: current.capturedAt, completedAt: Date.now(),
    frameSensitive: false,
    timing: { streamId: 'stream-test', commandIndex: 0, multiStep: true, parsedAt: Date.now() },
  };
  assert.match(commandStaleReason(command, frame(2), intentState) ?? '', /multi-step UI epoch/);
  assert.match(commandStaleReason(command, current, { ...intentState, revision: 2 }) ?? '', /intent epoch/);
});
