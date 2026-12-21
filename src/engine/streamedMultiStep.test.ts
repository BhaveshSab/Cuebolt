import test from 'node:test';
import assert from 'node:assert/strict';
import { abortableDelay, delay } from './async';
import { CueboltEngine, commandStaleReason } from './CueboltEngine';
import { markCommandExecutorAck, type CommandTiming } from './telemetry';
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
    assert.deepEqual(engine.getSnapshot().stats.latencySamples, [], 'bare executor returns never create latency evidence');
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

test('trusted revalidation rejects an unacknowledged click and every successor', async () => {
  const executed: string[] = [];
  const settled: string[] = [];
  const invalidated: string[] = [];
  let captures = 0;
  const model: ModelAdapter = {
    async *stream() {
      yield { type: 'command', command: draft('1', 0) };
      yield { type: 'command', command: draft('plus', 1) };
      yield { type: 'done' };
    },
  };
  const engine = new CueboltEngine({
    model,
    executor: { execute: async (command) => { executed.push(command.target!); } },
    streamedMultiStep: true,
    minInferenceIntervalMs: 0,
    captureAfterAction: async () => { captures += 1; return frame(2); },
    onCommandTiming: (command, phase) => {
      if (phase === 'dropped') invalidated.push(command.id);
    },
    onExecutionSettled: (command) => settled.push(command.id),
  });
  try {
    engine.start();
    engine.pushFrame(frame());
    engine.pushAudio({ ...finalIntent(), at: Date.now() });
    await waitFor(() => settled.length === 1 && engine.getSnapshot().activeInference === null);
    await delay(15);
    assert.deepEqual(executed, ['1']);
    assert.deepEqual(settled, ['command-0'], 'the failed active command still settles once');
    assert.equal(captures, 0, 'an unacknowledged click cannot authorize a trusted capture');
    assert.deepEqual(invalidated.sort(), ['command-0', 'command-1']);
    assert.equal(engine.getSnapshot().stats.executionErrors, 1);
  } finally {
    await engine.stop();
  }
});

test('execution settlement runs once for a validation early-continue', async () => {
  const settled: string[] = [];
  const executed: string[] = [];
  let valid = true;
  const model: ModelAdapter = {
    async *stream() {
      yield { type: 'command', command: draft('1', 0) };
      yield { type: 'done' };
    },
  };
  const engine = new CueboltEngine({
    model,
    executor: {
      validate: () => valid,
      execute: async (command) => { executed.push(command.target!); },
    },
    streamedMultiStep: true,
    minInferenceIntervalMs: 0,
    onCommandTiming: (_command, phase) => {
      // Accept the queue handoff, then reject the executor's repeated fence.
      if (phase === 'dispatched') valid = false;
    },
    onExecutionSettled: (command) => settled.push(command.id),
  });
  try {
    engine.start();
    engine.pushFrame(frame());
    engine.pushAudio({ ...finalIntent(), at: Date.now() });
    await waitFor(() => settled.length === 1 && engine.getSnapshot().activeInference === null);
    await delay(10);
    assert.deepEqual(executed, [], 'the rejected command never reaches the executor');
    assert.deepEqual(settled, ['command-0'], 'the early-continue path settles exactly once');
    assert.equal(engine.getSnapshot().stats.commandsInvalid, 1);
  } finally {
    await engine.stop();
  }
});

test('execution settlement covers a command dequeued as the loop stops', async () => {
  const settled: string[] = [];
  const executed: string[] = [];
  let engine: CueboltEngine;
  let delivered = false;
  const command = draft('1', 0) as Command;
  const stoppedQueue = {
    size: 0,
    close: () => undefined,
    [Symbol.asyncIterator]: () => ({
      next: () => {
        if (delivered) return Promise.resolve({ done: true, value: undefined });
        delivered = true;
        // Stop synchronously after dequeue but before the execute body starts.
        void engine.stop();
        return Promise.resolve({ done: false, value: command });
      },
    }),
  };
  engine = new CueboltEngine({
    model: { async *stream() { yield { type: 'done' }; } },
    executor: { execute: async (current) => { executed.push(current.target!); } },
    onExecutionSettled: (current) => settled.push(current.id),
  });
  (engine as any).actionQueue = stoppedQueue;
  try {
    engine.start();
    await waitFor(() => settled.length === 1);
    assert.deepEqual(settled, ['command-0']);
    assert.deepEqual(executed, []);
  } finally {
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

const identityTargets = [
  { id: '1', uiaId: 'num1Button', label: 'One' },
  { id: 'plus', uiaId: 'plusButton', label: 'Plus' },
  { id: '2', uiaId: 'num2Button', label: 'Two' },
  { id: 'equals', uiaId: 'equalButton', label: 'Equals' },
];

function revalidationFrame(version: number, remap: boolean): ScreenFrame {
  const base = frame(version);
  return {
    ...base,
    foregroundHwnd: '42',
    semanticHash: `calculator-revalidation-${version}`,
    scene: {
      ...base.scene,
      elements: [
        ...identityTargets.map((target, index) => ({
          ...target,
          id: remap ? `fresh-${version}-${index}` : target.id,
          compactId: remap ? 100 + version * 10 + index : index + 1,
          kind: 'button' as const,
          controlType: 'Button',
          controlPatterns: ['Invoke'],
          enabled: true,
          focused: version % 2 === 0,
          rect: { x: index * 0.12, y: 0.1, width: 0.1, height: 0.1 },
        })),
        {
          id: remap ? `display-${version}` : 'display',
          uiaId: 'display',
          label: version === 1 ? '0' : '5',
          kind: 'input' as const,
          controlType: 'Edit',
          enabled: true,
          rect: { x: 0.1, y: 0.01, width: 0.5, height: 0.06 },
        },
      ],
    },
  };
}

test('acknowledged clicks re-resolve queued and late NDJSON successors by original UIA identity', async () => {
  let releaseRest!: () => void;
  const rest = new Promise<void>((resolve) => { releaseRest = resolve; });
  const model: ModelAdapter = {
    async *stream(input: ModelInput) {
      assert.equal(input.multiStep, true);
      yield { type: 'command', command: draft('1', 0) };
      await rest;
      for (const [index, target] of identityTargets.slice(1).entries()) {
        yield { type: 'command', command: draft(target.id, index + 1) };
      }
      yield { type: 'done' };
    },
  };
  const executed: Array<{ target: string; uiaId: string; uiVersion: number }> = [];
  const executor: Executor = {
    validate: (command, current) => current.scene.elements.filter((element) =>
      element.id === command.target && element.uiaId === command.targetUiaId).length === 1,
    execute: async (command) => {
      executed.push({ target: command.target!, uiaId: command.targetUiaId!, uiVersion: command.uiVersion });
      markCommandExecutorAck(command, Date.now());
    },
  };
  let captures = 0;
  const engine = new CueboltEngine({
    model,
    executor,
    streamedMultiStep: true,
    minInferenceIntervalMs: 0,
    captureAfterAction: async () => {
      captures += 1;
      if (captures === 1) releaseRest();
      return revalidationFrame(captures + 1, true);
    },
  });
  try {
    engine.start();
    engine.pushFrame(revalidationFrame(1, false));
    engine.pushAudio({ ...finalIntent(), at: Date.now() });
    await waitFor(() => executed.length === 4 && engine.getSnapshot().activeInference === null);
    assert.deepEqual(executed.map((command) => command.uiaId), identityTargets.map((target) => target.uiaId));
    assert.equal(captures, 3, 'EOF with no queued successor does not add a fourth capture');
    assert.equal(executed[0].target, '1');
    assert.ok(executed.slice(1).every((command) => command.target.startsWith('fresh-')));
    assert.ok(executed.every((command) => command.uiVersion >= 1));
  } finally {
    releaseRest();
    await engine.stop();
  }
});

test('engine latency samples and events share the explicit final-intent acknowledgement boundary', async () => {
  let clock = 130;
  const events: Array<{ type: string; latencyMs?: number; message: string }> = [];
  const model: ModelAdapter = {
    async *stream() {
      yield { type: 'command', command: draft('1', 0) };
      yield { type: 'done' };
    },
  };
  const engine = new CueboltEngine({
    model,
    executor: {
      execute: async (command) => {
        markCommandExecutorAck(command, 150.6);
        clock = 999;
      },
    },
    now: () => clock,
    streamedMultiStep: true,
    minInferenceIntervalMs: 0,
    onEvent: (event) => events.push({ type: event.type, latencyMs: event.latencyMs, message: event.message }),
  });
  try {
    engine.start();
    engine.pushFrame({ ...frame(), capturedAt: 120.1 });
    engine.pushAudio({ text: 'Click 1', final: true, at: 100.2 });
    await waitFor(() => engine.getSnapshot().stats.latencySamples.length === 1);
    assert.deepEqual(engine.getSnapshot().stats.latencySamples, [50]);
    const action = events.find((event) => event.type === 'action');
    assert.equal(action?.latencyMs, 50);
    assert.match(action?.message ?? '', /50 ms final intent → ack · 31 ms latest stimulus/);
  } finally {
    await engine.stop();
  }
});

test('execution settlement follows post-action capture and successor revalidation', async () => {
  const order: string[] = [];
  let releaseCapture!: () => void;
  const captureReleased = new Promise<void>((resolve) => { releaseCapture = resolve; });
  let captureStarted!: () => void;
  const captureStart = new Promise<void>((resolve) => { captureStarted = resolve; });
  const executed: string[] = [];
  const model: ModelAdapter = {
    async *stream(input: ModelInput) {
      yield { type: 'command', command: draft('1', 0) };
      yield { type: 'command', command: draft('plus', 1) };
      // Keep the stream open so the first acknowledged click requires capture.
      await abortableDelay(1000, input.signal);
    },
  };
  const engine = new CueboltEngine({
    model,
    executor: {
      execute: async (command) => {
        executed.push(command.target!);
        order.push(`execute:${command.target}`);
        markCommandExecutorAck(command, Date.now());
      },
    },
    streamedMultiStep: true,
    minInferenceIntervalMs: 0,
    captureAfterAction: async () => {
      order.push('capture:start');
      captureStarted();
      await captureReleased;
      order.push('capture:end');
      return frame(2);
    },
    onExecutionSettled: (command) => order.push(`settled:${command.target}`),
  });
  try {
    engine.start();
    engine.pushFrame(frame());
    engine.pushAudio({ ...finalIntent(), at: Date.now() });
    await captureStart;
    assert.deepEqual(order, ['execute:1', 'capture:start']);
    releaseCapture();
    await waitFor(() => executed.length === 2);
    assert.ok(order.indexOf('capture:end') < order.indexOf('settled:1'));
    assert.ok(order.indexOf('settled:1') < order.indexOf('execute:plus'));
  } finally {
    releaseCapture();
    await engine.stop();
  }
});

test('pending audio transcription before trusted capture rejects every successor without capturing', async () => {
  const executed: string[] = [];
  const settled: string[] = [];
  const drops: string[] = [];
  let captures = 0;
  let transcriptionStarted!: () => void;
  const transcriptionStart = new Promise<void>((resolve) => { transcriptionStarted = resolve; });
  let releaseTranscription!: () => void;
  const transcriptionReleased = new Promise<void>((resolve) => { releaseTranscription = resolve; });
  let engine: CueboltEngine;
  const model: ModelAdapter = {
    async *stream() {
      yield { type: 'command', command: draft('1', 0) };
      yield { type: 'command', command: draft('plus', 1) };
      yield { type: 'done' };
    },
  };
  engine = new CueboltEngine({
    model,
    executor: {
      execute: async (command) => {
        executed.push(command.target!);
        markCommandExecutorAck(command, Date.now());
        if (executed.length === 1) {
          engine.pushAudio({ text: 'Click plus instead', final: true, at: Date.now() });
          await transcriptionStart;
        }
      },
    },
    transcribe: async (chunk) => {
      if (chunk.text === 'Click plus instead') {
        transcriptionStarted();
        await transcriptionReleased;
      }
      return { text: chunk.text ?? '', final: chunk.final };
    },
    streamedMultiStep: true,
    minInferenceIntervalMs: 0,
    captureAfterAction: async () => { captures += 1; return frame(2); },
    onExecutionSettled: (command) => settled.push(command.id),
    onEvent: (event) => { if (event.type === 'drop') drops.push(event.message); },
  });
  try {
    engine.start();
    engine.pushFrame(frame());
    engine.pushAudio({ ...finalIntent(), at: Date.now() });
    await waitFor(() => settled.length === 1 && engine.getSnapshot().actionQueueSize === 0);
    await delay(10);
    assert.deepEqual(executed, ['1']);
    assert.deepEqual(settled, ['command-0']);
    assert.equal(captures, 0, 'pending input must be rejected before trusted capture starts');
    assert.ok(drops.some((message) => message.includes('intent input pending before post-action capture')));
  } finally {
    releaseTranscription();
    await engine.stop();
  }
});

test('any external frame or intent replacement during post-action capture rejects all successors with telemetry', async () => {
  for (const change of ['frame', 'intent'] as const) {
    const executed: string[] = [];
    const timings = new Map<string, CommandTiming>();
    let captureStarted!: () => void;
    const captureStart = new Promise<void>((resolve) => { captureStarted = resolve; });
    let releaseCapture!: () => void;
    const captureReleased = new Promise<void>((resolve) => { releaseCapture = resolve; });
    const model: ModelAdapter = {
      async *stream() {
        for (const [index, target] of targets.entries()) {
          if (index < 3) yield { type: 'command', command: draft(target.id, index) };
        }
        yield { type: 'done' };
      },
    };
    const engine = new CueboltEngine({
      model,
      executor: {
        execute: async (command) => {
          executed.push(command.target!);
          markCommandExecutorAck(command, Date.now());
        },
      },
      streamedMultiStep: true,
      minInferenceIntervalMs: 0,
      captureAfterAction: async () => {
        captureStarted();
        await captureReleased;
        return frame(2);
      },
      onCommandTiming: (command) => {
        if (command.timing) timings.set(command.id, { ...command.timing });
      },
    });
    try {
      engine.start();
      engine.pushFrame(frame());
      engine.pushAudio({ ...finalIntent(), at: Date.now() });
      await captureStart;
      // Resolve capture first, then submit input in the same synchronous turn.
      // The capture continuation is queued before observe()/listen(), so slot
      // versions alone would miss this replacement; producer sequence checks
      // must reject it synchronously.
      releaseCapture();
      if (change === 'frame') {
        // Deliberately reuse UI version and semantic hash. A producer bug must
        // not make an external replacement look like the trusted callback.
        engine.pushFrame({ ...frame(), frameId: 99, capturedAt: Date.now() });
      } else {
        // Interim audio may asynchronously replace intent; it must invalidate
        // the old epoch without authorizing a new stream with reused simple IDs.
        engine.pushAudio({ text: 'Click 2 instead', final: false, at: Date.now() });
      }
      await waitFor(() => ['command-1', 'command-2'].every((id) => timings.get(id)?.invalidatedAt !== undefined));
      await delay(10);
      assert.deepEqual(executed, ['1'], `${change} replacement must fail closed`);
      assert.equal(timings.get('command-0')?.invalidatedAt, undefined, 'the acknowledged click itself remains acknowledged');
      for (const [index, id] of ['command-1', 'command-2'].entries()) {
        const timing = timings.get(id);
        assert.ok(timing, `missing ${id} timing`);
        assert.equal(timing.commandIndex, index + 1);
        assert.ok(Number.isFinite(timing.invalidatedAt));
        assert.match(timing.invalidationReason ?? '', new RegExp(`${change}(?: epoch)? changed|stream invalidated`));
        assert.ok(Number.isFinite(timing.streamCompletedAt), 'rejected successors retain EOF telemetry');
        assert.ok(Number.isFinite(timing.dispatchedAt));
        assert.equal(timing.executorStartedAt, undefined, 'a rejected successor never reaches the executor');
      }
    } finally {
      releaseCapture();
      await engine.stop();
    }
  }
});

test('post-action target metadata or foreground mismatch drops every remaining successor', async () => {
  for (const mismatch of ['metadata', 'foreground'] as const) {
    const executed: string[] = [];
    const model: ModelAdapter = {
      async *stream() {
        for (const [index, target] of identityTargets.entries()) {
          yield { type: 'command', command: draft(target.id, index) };
        }
        yield { type: 'done' };
      },
    };
    const executor: Executor = {
      validate: (command, current) => current.scene.elements.some((element) => element.id === command.target),
      execute: async (command) => {
        executed.push(command.target!);
        markCommandExecutorAck(command, Date.now());
      },
    };
    const engine = new CueboltEngine({
      model,
      executor,
      streamedMultiStep: true,
      minInferenceIntervalMs: 0,
      captureAfterAction: async () => {
        const next = revalidationFrame(2, true);
        if (mismatch === 'foreground') next.foregroundHwnd = '999';
        else next.scene.elements.find((element) => element.uiaId === 'plusButton')!.label = 'Changed';
        return next;
      },
    });
    try {
      engine.start();
      engine.pushFrame(revalidationFrame(1, false));
      engine.pushAudio({ ...finalIntent(), at: Date.now() });
      await waitFor(() => executed.length === 1 && engine.getSnapshot().actionQueueSize === 0);
      await delay(20);
      assert.deepEqual(executed, ['1'], `${mismatch} must fail closed`);
    } finally {
      await engine.stop();
    }
  }
});
