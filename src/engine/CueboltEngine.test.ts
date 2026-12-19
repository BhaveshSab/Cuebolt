import test from 'node:test';
import assert from 'node:assert/strict';
import { abortableDelay, delay } from './async';
import { DEFAULT_INSTRUCTION, DemoExecutor, DemoWorld, ScriptedModel, type DemoModelConfig } from './demo';
import { CueboltEngine, commandStaleReason } from './CueboltEngine';
import type { Command, Executor, IntentState, ModelAdapter, ModelInput, ScreenFrame } from './types';

const fastConfig: DemoModelConfig = {
  thinkMs: 5,
  chunkMs: 2,
  fragmentsPerCommand: 2,
  executeMs: 5,
  frameIntervalMs: 2,
  minInferenceIntervalMs: 10,
};

const intent = (text = 'Open the deployment panel', revision = 1): IntentState => ({
  text,
  final: true,
  revision,
  updatedAt: 10,
});

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for engine state');
    await delay(2);
  }
}

function commandFor(frame: ScreenFrame, intentState: IntentState): Command {
  return {
    id: 'cmd-test',
    type: 'click',
    target: 'deploy-button',
    label: 'New deployment',
    frameSensitive: true,
    frameId: frame.frameId,
    uiVersion: frame.uiVersion,
    semanticHash: frame.semanticHash,
    intentRevision: intentState.revision,
    intentAt: intentState.updatedAt,
    frameAt: frame.capturedAt,
    completedAt: 20,
  };
}

test('command fencing rejects old UI and intent epochs, but not frame-insensitive waits', () => {
  const world = new DemoWorld();
  const frame = world.currentFrame();
  const currentIntent = intent();
  const command = commandFor(frame, currentIntent);
  assert.equal(commandStaleReason(command, frame, currentIntent), null);
  assert.match(commandStaleReason(command, { ...frame, uiVersion: 2 }, currentIntent) ?? '', /UI v1/);
  assert.match(commandStaleReason(command, { ...frame, semanticHash: 'new-layout' }, currentIntent) ?? '', /layout hash/);
  assert.match(commandStaleReason(command, frame, intent('Different', 2)) ?? '', /intent epoch/);
  assert.equal(commandStaleReason({ ...command, frameSensitive: false }, { ...frame, uiVersion: 2 }, currentIntent), null);
  assert.match(commandStaleReason({ ...command, frameSensitive: false }, frame, intent('Different', 2)) ?? '', /intent epoch/);
});

test('static frames are coalesced and model completion does not cause idle inference', async () => {
  const world = new DemoWorld();
  let calls = 0;
  const model: ModelAdapter = {
    async *stream() {
      calls += 1;
      await delay(5);
      yield { type: 'done' };
    },
  };
  const executor: Executor = { execute: async () => assert.fail('no command should execute') };
  const engine = new CueboltEngine({ model, executor, minInferenceIntervalMs: 10 });
  const producer = setInterval(() => engine.pushFrame(world.tick()), 2);
  try {
    engine.start();
    engine.pushFrame(world.tick());
    engine.pushAudio({ text: 'Observe only', final: true });
    await waitFor(() => {
      const stats = engine.getSnapshot().stats;
      return stats.framesSeen >= 25 && stats.framesCoalesced >= 24;
    });
    await delay(90);
    const snapshot = engine.getSnapshot();
    assert.equal(calls, 1);
    assert.equal(snapshot.stats.inferencesStarted, 1);
    assert.equal(snapshot.stats.framesAccepted, 1);
    assert.ok(snapshot.stats.framesSeen >= 25, `expected a 30 FPS-style producer, saw ${snapshot.stats.framesSeen}`);
    assert.ok(snapshot.stats.framesCoalesced >= 24);
    assert.equal(snapshot.stats.commandsExecuted, 0);
  } finally {
    clearInterval(producer);
    await engine.stop();
  }
});

test('a semantic UI change aborts the old stream and retries against the latest UI', async () => {
  const world = new DemoWorld();
  const starts: ModelInput[] = [];
  const model: ModelAdapter = {
    async *stream(input) {
      starts.push(input);
      await abortableDelay(1000, input.signal);
    },
  };
  const engine = new CueboltEngine({
    model,
    executor: new DemoExecutor(world, fastConfig),
    minInferenceIntervalMs: 0,
  });
  try {
    engine.start();
    engine.pushFrame(world.tick());
    engine.pushAudio({ text: 'Deploy', final: true });
    await waitFor(() => starts.length === 1);
    world.mutateUi();
    engine.pushFrame(world.tick());
    await waitFor(() => starts.length === 2);
    assert.equal(starts[0].signal.aborted, true);
    assert.equal(starts[1].frame.uiVersion, 2);
    assert.equal(starts[1].frame.scene.name, 'changed');
    assert.equal(engine.getSnapshot().stats.inferencesCancelled, 1);
  } finally {
    await engine.stop();
  }
});

test('an interim edit cancels old inference and the final replacement gets a new epoch', async () => {
  const world = new DemoWorld();
  const starts: ModelInput[] = [];
  const model: ModelAdapter = {
    async *stream(input) {
      starts.push(input);
      await abortableDelay(1000, input.signal);
    },
  };
  const engine = new CueboltEngine({
    model,
    executor: new DemoExecutor(world, fastConfig),
    minInferenceIntervalMs: 0,
  });
  try {
    engine.start();
    engine.pushFrame(world.tick());
    engine.pushAudio({ text: 'Open the deployment panel', final: true });
    await waitFor(() => starts.length === 1);
    engine.pushAudio({ text: 'Open settings instead', final: false });
    await waitFor(() => starts[0].signal.aborted);
    engine.pushAudio({ text: 'Open settings and enable alerts', final: true });
    await waitFor(() => starts.length === 2);
    assert.equal(starts[1].intent.text, 'Open settings and enable alerts');
    assert.equal(starts[1].intent.final, true);
    assert.ok(starts[1].intent.revision > starts[0].intent.revision);
    assert.equal(engine.getSnapshot().stats.inferencesCancelled, 1);
  } finally {
    await engine.stop();
  }
});

test('duplicate clicks are suppressed per intent without blocking multi-step or revised commands', async () => {
  let frame: ScreenFrame = {
    frameId: 1,
    capturedAt: Date.now(),
    uiVersion: 1,
    semanticHash: 'hash-1',
    scene: {
      name: 'test',
      title: 'Test',
      elements: [
        { id: 'deploy-button', label: 'Deploy', kind: 'button', enabled: true, rect: { x: 0, y: 0, width: 0.2, height: 0.1 } },
        { id: 'preflight-button', label: 'Preflight', kind: 'button', enabled: true, rect: { x: 0.3, y: 0, width: 0.2, height: 0.1 } },
      ],
    },
  };
  const starts: ModelInput[] = [];
  const model: ModelAdapter = {
    async *stream(input) {
      starts.push(input);
      const target = input.intent.text === 'Revised command'
        ? 'deploy-button'
        : input.frame.uiVersion >= 3 ? 'preflight-button' : 'deploy-button';
      yield {
        type: 'command',
        command: { id: `click-${starts.length}`, type: 'click', target, label: target, frameSensitive: true },
      };
      yield { type: 'done' };
    },
  };
  const executed: Command[] = [];
  const executor: Executor = {
    validate: (command, current) => current.scene.elements.some((element) => element.id === command.target && element.enabled !== false),
    execute: async (command) => {
      await delay(10);
      executed.push(command);
    },
  };
  const engine = new CueboltEngine({
    model,
    executor,
    minInferenceIntervalMs: 0,
    // This legacy case explicitly exercises the virtual replanning mode. The
    // default live policy is covered by the strict post-action regression below.
    allowPostActionUiInference: true,
  });
  const pushUi = (version: number) => {
    frame = { ...frame, frameId: version, capturedAt: Date.now(), uiVersion: version, semanticHash: `hash-${version}` };
    engine.pushFrame(frame);
  };
  const waitForIdle = () => waitFor(() => engine.getSnapshot().activeInference === null);

  try {
    engine.start();
    pushUi(1);
    engine.pushAudio({ text: 'Deploy', final: true });
    await waitFor(() => engine.getSnapshot().stats.commandsExecuted === 1);
    await waitForIdle();
    assert.equal(executed[0].target, 'deploy-button');

    pushUi(2);
    await waitFor(() => engine.getSnapshot().stats.commandsDuplicate >= 1);
    await waitForIdle();
    assert.equal(executed.length, 1, 'UI v2 must not repeat the successful UI v1 click');
    assert.ok(starts.some((input) => input.frame.uiVersion === 2), 'the regression must exercise a fresh UI v2 inference');

    pushUi(3);
    await waitFor(() => engine.getSnapshot().stats.commandsExecuted === 2);
    await waitForIdle();
    assert.equal(executed[1].target, 'preflight-button', 'a different next-step target remains allowed');

    const previousRevision = executed[1].intentRevision;
    engine.pushAudio({ text: 'Revised command', final: false });
    engine.pushAudio({ text: 'Revised command', final: true });
    await waitFor(() => engine.getSnapshot().stats.commandsExecuted === 3);
    assert.equal(executed[2].target, 'deploy-button');
    assert.ok(executed[2].intentRevision > previousRevision, 'a revised intent rearms the target');
    assert.equal(engine.getSnapshot().stats.commandsDuplicate, 1);
  } finally {
    await engine.stop();
  }
});

test('a failed click is not remembered and a fresh-UI retry remains allowed', async () => {
  let frame: ScreenFrame = {
    frameId: 1,
    capturedAt: Date.now(),
    uiVersion: 1,
    semanticHash: 'hash-1',
    scene: {
      name: 'test',
      title: 'Test',
      elements: [{ id: 'deploy-button', label: 'Deploy', kind: 'button', enabled: true, rect: { x: 0, y: 0, width: 0.2, height: 0.1 } }],
    },
  };
  const model: ModelAdapter = {
    async *stream() {
      yield {
        type: 'command',
        command: { id: `retry-${frame.uiVersion}`, type: 'click', target: 'deploy-button', label: 'Deploy', frameSensitive: true },
      };
      yield { type: 'done' };
    },
  };
  let attempts = 0;
  const executor: Executor = {
    execute: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('simulated input failure');
    },
  };
  const engine = new CueboltEngine({ model, executor, minInferenceIntervalMs: 0 });
  try {
    engine.start();
    engine.pushFrame(frame);
    engine.pushAudio({ text: 'Deploy', final: true });
    await waitFor(() => engine.getSnapshot().stats.executionErrors === 1);
    await waitFor(() => engine.getSnapshot().activeInference === null);

    frame = { ...frame, frameId: 2, capturedAt: Date.now(), uiVersion: 2, semanticHash: 'hash-2' };
    engine.pushFrame(frame);
    await waitFor(() => engine.getSnapshot().stats.commandsExecuted === 1);
    assert.equal(attempts, 2);
    assert.equal(engine.getSnapshot().stats.commandsDuplicate, 0);
  } finally {
    await engine.stop();
  }
});

test('the scripted multi-step demo still reaches verified success', async () => {
  const world = new DemoWorld();
  const model = new ScriptedModel(fastConfig);
  const clicks: string[] = [];
  let engine: CueboltEngine;
  const base = new DemoExecutor(world, fastConfig, () => engine.pushFrame(world.tick()));
  const executor: Executor = {
    validate: (command, frame) => base.validate(command, frame),
    execute: async (command) => {
      await base.execute(command);
      if (command.type === 'click') clicks.push(command.target!);
    },
  };
  engine = new CueboltEngine({
    model,
    executor,
    minInferenceIntervalMs: fastConfig.minInferenceIntervalMs,
    allowPostActionUiInference: true,
  });
  try {
    engine.start();
    engine.pushFrame(world.tick());
    engine.pushAudio({ text: DEFAULT_INSTRUCTION, final: true });
    await waitFor(() => world.view.frame.scene.name === 'success', 3000);
    await delay(30);
    assert.deepEqual(clicks, ['deploy-button', 'preflight-button', 'confirm-deploy']);
    assert.equal(engine.getSnapshot().stats.commandsDuplicate, 0);
  } finally {
    await engine.stop();
  }
});

test('the executor re-fence drops a click when the UI changes after validation', async () => {
  const world = new DemoWorld();
  let engine: CueboltEngine;
  let mutated = false;
  const model: ModelAdapter = {
    async *stream(input) {
      yield {
        type: 'command',
        command: { id: 'old-click', type: 'click', target: 'deploy-button', label: 'New deployment' },
      };
      await abortableDelay(1000, input.signal);
    },
  };
  const base = new DemoExecutor(world, fastConfig);
  const executor: Executor = {
    validate: (command, frame) => {
      const valid = base.validate(command, frame);
      if (!mutated) {
        mutated = true;
        world.mutateUi();
        engine.pushFrame(world.tick());
      }
      return valid;
    },
    execute: async (command) => {
      await waitFor(() => engine.getSnapshot().frame?.uiVersion === 2);
      await base.execute(command);
    },
  };
  engine = new CueboltEngine({ model, executor, minInferenceIntervalMs: 0 });
  try {
    engine.start();
    engine.pushFrame(world.tick());
    engine.pushAudio({ text: 'Deploy', final: true });
    await waitFor(() => engine.getSnapshot().stats.commandsStale === 1);
    const snapshot = engine.getSnapshot();
    assert.equal(snapshot.stats.commandsExecuted, 0);
    assert.equal(world.view.lastAction, null);
    assert.equal(world.view.frame.scene.name, 'changed');
  } finally {
    await engine.stop();
  }
});
