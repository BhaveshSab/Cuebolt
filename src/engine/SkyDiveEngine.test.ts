import test from 'node:test';
import assert from 'node:assert/strict';
import { abortableDelay, delay } from './async';
import { DemoExecutor, DemoWorld, type DemoModelConfig } from './demo';
import { SkyDiveEngine, commandStaleReason } from './SkyDiveEngine';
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
  const engine = new SkyDiveEngine({ model, executor, minInferenceIntervalMs: 10 });
  const producer = setInterval(() => engine.pushFrame(world.tick()), 2);
  try {
    engine.start();
    engine.pushFrame(world.tick());
    engine.pushAudio({ text: 'Observe only', final: true });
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
  const engine = new SkyDiveEngine({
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
  const engine = new SkyDiveEngine({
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

test('the executor re-fence drops a click when the UI changes after validation', async () => {
  const world = new DemoWorld();
  let engine: SkyDiveEngine;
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
  engine = new SkyDiveEngine({ model, executor, minInferenceIntervalMs: 0 });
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
