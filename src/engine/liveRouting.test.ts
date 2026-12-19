import test from 'node:test';
import assert from 'node:assert/strict';
import { abortableDelay, delay } from './async';
import { SkyDiveEngine } from './SkyDiveEngine';
import type { Command, Executor, ModelAdapter, ModelInput, ScreenFrame } from './types';

const waitFor = async (predicate: () => boolean, timeoutMs = 1500): Promise<void> => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for live routing state');
    await delay(2);
  }
};

const frame = (version: number): ScreenFrame => ({
  frameId: version,
  capturedAt: Date.now(),
  uiVersion: version,
  semanticHash: `hash-${version}`,
  scene: {
    name: 'generic',
    title: 'Generic window',
    accessibility: 'ui-automation',
    elements: [{ id: 'alpha', label: 'Alpha', kind: 'button', controlType: 'Button', enabled: true, rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 } }],
  },
});

test('default live policy suppresses UI-only inference after completion and revised intent rearms it', async () => {
  const starts: ModelInput[] = [];
  const model: ModelAdapter = {
    async *stream(input) {
      starts.push(input);
      yield { type: 'command', command: { id: `model-${starts.length}`, type: 'click', target: 'alpha', label: 'Alpha', route: 'uia-text' } };
      yield { type: 'done' };
    },
  };
  const executed: Command[] = [];
  const executor: Executor = {
    validate: () => true,
    execute: async (command) => { executed.push(command); },
  };
  const engine = new SkyDiveEngine({ model, executor, minInferenceIntervalMs: 0 });
  try {
    engine.start();
    engine.pushFrame(frame(1));
    engine.pushAudio({ text: 'Click Alpha', final: true, at: Date.now() });
    await waitFor(() => executed.length === 1);
    await waitFor(() => engine.getSnapshot().activeInference === null);

    engine.pushFrame(frame(2));
    await delay(40);
    assert.equal(starts.length, 1, 'a post-action frame must not open another provider stream');
    assert.equal(engine.getSnapshot().stats.inferencesStarted, 1);
    assert.equal(engine.getSnapshot().stats.commandsDuplicate, 0);
    assert.ok(engine.getSnapshot().stats.inferencesSuppressed >= 1);

    engine.pushAudio({ text: 'Click Alpha revised', final: true, at: Date.now() });
    await waitFor(() => executed.length === 2);
    assert.equal(starts.length, 2, 'a revised final intent is a new epoch');
    assert.equal(executed[1].intentRevision > executed[0].intentRevision, true);
    assert.equal(engine.getSnapshot().stats.commandsDuplicate, 0);
  } finally {
    await engine.stop();
  }
});

test('local fast-path dispatches through fences without counting a provider inference', async () => {
  let providerCalls = 0;
  const model: ModelAdapter = {
    async *stream() {
      providerCalls += 1;
      yield { type: 'done' };
    },
  };
  const executed: Command[] = [];
  const executor: Executor = { validate: () => true, execute: async (command) => { executed.push(command); } };
  const engine = new SkyDiveEngine({
    model,
    executor,
    minInferenceIntervalMs: 500,
    localRouter: {
      resolve: (input) => ({
        id: `local-${input.intent.revision}`,
        type: 'click',
        target: 'alpha',
        label: 'Alpha',
        frameSensitive: true,
      }),
    },
  });
  try {
    engine.start();
    engine.pushFrame(frame(1));
    engine.pushAudio({ text: 'Click Alpha', final: true, at: Date.now() });
    await waitFor(() => executed.length === 1);
    assert.equal(providerCalls, 0);
    assert.equal(engine.getSnapshot().stats.inferencesStarted, 0);
    assert.equal(engine.getSnapshot().stats.commandsLocal, 1);
    assert.equal(executed[0].route, 'fast-path');
    assert.equal(executed[0].origin, 'local');
    assert.equal(executed[0].frameSensitive, true);
  } finally {
    await engine.stop();
  }
});

test('a failed local attempt wakes one provider fallback without a local retry loop', async () => {
  let providerCalls = 0;
  let localCalls = 0;
  let executions = 0;
  const model: ModelAdapter = {
    async *stream() {
      providerCalls += 1;
      yield { type: 'done' };
    },
  };
  const engine = new SkyDiveEngine({
    model,
    executor: { execute: async () => { executions += 1; throw new Error('simulated local input failure'); } },
    minInferenceIntervalMs: 0,
    localRouter: {
      resolve: () => {
        localCalls += 1;
        return { id: 'local-failure', type: 'click', target: 'alpha', label: 'Alpha', frameSensitive: true };
      },
    },
  });
  try {
    engine.start();
    engine.pushFrame(frame(1));
    engine.pushAudio({ text: 'Click Alpha', final: true, at: Date.now() });
    await waitFor(() => providerCalls === 1);
    await delay(30);
    assert.equal(localCalls, 1, 'the failed frame must not retry the same local attempt forever');
    assert.equal(executions, 1);
    assert.equal(engine.getSnapshot().stats.executionErrors, 1);
  } finally {
    await engine.stop();
  }
});

test('a synchronous local queue drop still wakes one provider fallback', async () => {
  let providerCalls = 0;
  let localCalls = 0;
  let executions = 0;
  let releaseFirst!: () => void;
  const firstExecutionBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const model: ModelAdapter = {
    async *stream() {
      providerCalls += 1;
      yield { type: 'done' };
    },
  };
  const engine = new SkyDiveEngine({
    model,
    actionQueueLimit: 1,
    executor: {
      validate: () => true,
      execute: async () => {
        executions += 1;
        if (executions === 1) await firstExecutionBlocked;
      },
    },
    minInferenceIntervalMs: 0,
    localRouter: {
      resolve: (input) => {
        localCalls += 1;
        const target = `target-${input.frame.uiVersion}`;
        return { id: `local-${target}`, type: 'click', target, label: target, frameSensitive: true };
      },
    },
  });
  try {
    engine.start();
    engine.pushFrame(frame(1));
    engine.pushAudio({ text: 'Click Alpha', final: true, at: Date.now() });
    await waitFor(() => executions === 1);

    engine.pushFrame(frame(2));
    await waitFor(() => localCalls === 2);
    engine.pushFrame(frame(3));
    await waitFor(() => providerCalls === 1);
    assert.equal(engine.getSnapshot().stats.queueDropped, 1);
    assert.equal(localCalls, 3, 'the failed frame must not enter a local retry loop');
  } finally {
    releaseFirst();
    await engine.stop();
  }
});

test('a fresh semantic frame can dispatch the next local step without provider inference', async () => {
  let providerCalls = 0;
  const executed: Command[] = [];
  const model: ModelAdapter = {
    async *stream() {
      providerCalls += 1;
      yield { type: 'done' };
    },
  };
  const engine = new SkyDiveEngine({
    model,
    executor: { validate: () => true, execute: async (command) => { executed.push(command); } },
    minInferenceIntervalMs: 0,
    localRouter: {
      resolve: (input) => ({
        id: `local-step-${input.frame.uiVersion}`,
        type: 'click',
        target: input.frame.uiVersion === 1 ? 'alpha' : 'beta',
        label: input.frame.uiVersion === 1 ? 'Alpha' : 'Beta',
        frameSensitive: true,
      }),
    },
  });
  try {
    engine.start();
    engine.pushFrame(frame(1));
    engine.pushAudio({ text: 'Click Alpha then Beta', final: true, at: Date.now() });
    await waitFor(() => executed.length === 1);
    engine.pushFrame(frame(2));
    await waitFor(() => executed.length === 2);
    assert.deepEqual(executed.map((command) => command.target), ['alpha', 'beta']);
    assert.equal(providerCalls, 0);
    assert.equal(engine.getSnapshot().stats.commandsLocal, 2);
  } finally {
    await engine.stop();
  }
});

test('a repeated local target is dropped on a fresh frame without provider re-entry', async () => {
  let providerCalls = 0;
  let localCalls = 0;
  const executed: Command[] = [];
  const model: ModelAdapter = {
    async *stream() {
      providerCalls += 1;
      yield { type: 'done' };
    },
  };
  const engine = new SkyDiveEngine({
    model,
    executor: { validate: () => true, execute: async (command) => { executed.push(command); } },
    minInferenceIntervalMs: 0,
    localRouter: {
      resolve: () => {
        localCalls += 1;
        return { id: `local-duplicate-${localCalls}`, type: 'click', target: 'alpha', label: 'Alpha', frameSensitive: true };
      },
    },
  });
  try {
    engine.start();
    engine.pushFrame(frame(1));
    engine.pushAudio({ text: 'Click Alpha', final: true, at: Date.now() });
    await waitFor(() => executed.length === 1);
    engine.pushFrame(frame(2));
    await waitFor(() => engine.getSnapshot().stats.commandsDuplicate === 1);
    await delay(30);
    assert.equal(executed.length, 1);
    assert.equal(localCalls, 2);
    assert.equal(providerCalls, 0);
  } finally {
    await engine.stop();
  }
});

test('distinct final utterance IDs allow identical repeats while duplicate IDs stay suppressed', async () => {
  let providerCalls = 0;
  const model: ModelAdapter = {
    async *stream() {
      providerCalls += 1;
      yield { type: 'done' };
    },
  };
  const engine = new SkyDiveEngine({ model, executor: { execute: async () => undefined }, minInferenceIntervalMs: 0 });
  try {
    engine.start();
    engine.pushFrame(frame(1));
    engine.pushAudio({ text: 'Click Alpha', final: true, utteranceId: 'utterance-a', at: Date.now() });
    await waitFor(() => providerCalls === 1);
    engine.pushAudio({ text: 'Click Alpha', final: true, utteranceId: 'utterance-a', at: Date.now() });
    await delay(30);
    assert.equal(providerCalls, 1);
    assert.equal(engine.getSnapshot().stats.intentRevisions, 1);

    engine.pushAudio({ text: 'Click Alpha', final: true, utteranceId: 'utterance-b', at: Date.now() });
    await waitFor(() => providerCalls === 2);
    assert.equal(engine.getSnapshot().stats.intentRevisions, 2);
    assert.equal(engine.getSnapshot().intent?.utteranceId, 'utterance-b');
  } finally {
    await engine.stop();
  }
});

test('interim transcripts prewarm but never execute or open a provider stream', async () => {
  let providerCalls = 0;
  let modelPrewarms = 0;
  let routerPrewarms = 0;
  const model: ModelAdapter = {
    prewarm: () => { modelPrewarms += 1; },
    async *stream() {
      providerCalls += 1;
      yield { type: 'done' };
    },
  };
  const engine = new SkyDiveEngine({
    model,
    executor: { execute: async () => assert.fail('interim speech executed') },
    localRouter: { resolve: () => null, prewarm: () => { routerPrewarms += 1; } },
  });
  try {
    engine.start();
    engine.pushFrame(frame(1));
    engine.pushAudio({ text: 'Click Al', final: false, at: Date.now() });
    await waitFor(() => modelPrewarms === 1 && routerPrewarms === 1);
    await delay(20);
    assert.equal(providerCalls, 0);
    assert.equal(engine.getSnapshot().stats.commandsExecuted, 0);
    assert.equal(engine.getSnapshot().stats.inferencesStarted, 0);
  } finally {
    await engine.stop();
  }
});

test('stray and filler wait outputs cause zero clicks and no UI-retry loop while indirect commands remain valid', async () => {
  const starts: ModelInput[] = [];
  const executed: Command[] = [];
  const model: ModelAdapter = {
    async *stream(input) {
      starts.push(input);
      if (input.intent.text === 'Press the first digit.') {
        yield { type: 'command', command: { id: `indirect-${starts.length}`, type: 'click', target: 'alpha', label: 'Alpha', frameSensitive: true } };
      } else {
        yield { type: 'command', command: { id: `wait-${starts.length}`, type: 'wait', label: 'wait', frameSensitive: false } };
      }
      yield { type: 'done' };
    },
  };
  const engine = new SkyDiveEngine({
    model,
    executor: { validate: () => true, execute: async (command) => { executed.push(command); } },
    minInferenceIntervalMs: 0,
  });
  try {
    engine.start();
    engine.pushFrame(frame(1));
    const utterances = ['And that is', 'uh... filler', 'Press the first digit.'];
    for (let index = 0; index < utterances.length; index += 1) {
      engine.pushAudio({ text: utterances[index], final: true, utteranceId: `speech-${index}`, at: Date.now() });
      await waitFor(() => starts.length === index + 1 && executed.length === index + 1 && engine.getSnapshot().activeInference === null);
      engine.pushFrame(frame(index + 2));
      await delay(40);
      assert.equal(starts.length, index + 1, 'UI churn must not replay a completed no-op wait or click');
      assert.equal(executed.length, index + 1);
    }
    assert.deepEqual(executed.map((command) => command.type), ['wait', 'wait', 'click']);
    assert.equal(executed.filter((command) => command.type === 'click').length, 1);
  } finally {
    await engine.stop();
  }
});

test('a timed wait retains UI-driven multi-step replanning', async () => {
  const starts: ModelInput[] = [];
  const executed: Command[] = [];
  const model: ModelAdapter = {
    async *stream(input) {
      starts.push(input);
      if (starts.length === 1) {
        yield { type: 'command', command: { id: 'timed-wait', type: 'wait', text: '250', label: 'wait', frameSensitive: false } };
      }
      yield { type: 'done' };
    },
  };
  const engine = new SkyDiveEngine({
    model,
    executor: { validate: () => true, execute: async (command) => { executed.push(command); } },
    minInferenceIntervalMs: 0,
  });
  try {
    engine.start();
    engine.pushFrame(frame(1));
    engine.pushAudio({ text: 'Wait briefly then continue', final: true, utteranceId: 'timed-wait', at: Date.now() });
    await waitFor(() => executed.length === 1 && engine.getSnapshot().activeInference === null);
    engine.pushFrame(frame(2));
    await waitFor(() => starts.length === 2);
    assert.equal(executed[0].type, 'wait');
    assert.equal(executed[0].text, '250');
  } finally {
    await engine.stop();
  }
});

test('a routine pre-execution stale drop does not fence later fresh-UI replanning', async () => {
  const starts: ModelInput[] = [];
  const clicks: string[] = [];
  let releaseWait!: () => void;
  let markWaiting!: () => void;
  const waiting = new Promise<void>((resolve) => { markWaiting = resolve; });
  const blocked = new Promise<void>((resolve) => { releaseWait = resolve; });
  const model: ModelAdapter = {
    async *stream(input) {
      starts.push(input);
      const target = `target-${input.frame.uiVersion}`;
      if (starts.length === 1) {
        yield { type: 'command', command: { id: 'queue-blocker', type: 'wait', text: 'hold', label: 'hold', frameSensitive: false } };
        yield { type: 'command', command: { id: 'stale-before-execute', type: 'click', target, label: target, frameSensitive: true } };
        await abortableDelay(1000, input.signal);
      }
      yield { type: 'command', command: { id: `fresh-${starts.length}`, type: 'click', target, label: target, frameSensitive: true } };
      yield { type: 'done' };
    },
  };
  const executor: Executor = {
    execute: async (command) => {
      if (command.id === 'queue-blocker') {
        markWaiting();
        await blocked;
      } else if (command.type === 'click') {
        clicks.push(command.target!);
      }
    },
  };
  const engine = new SkyDiveEngine({ model, executor, minInferenceIntervalMs: 0, allowPostActionUiInference: true });
  try {
    engine.start();
    engine.pushFrame(frame(1));
    engine.pushAudio({ text: 'Continue through these steps', final: true, utteranceId: 'routine-stale', at: Date.now() });
    await waiting;
    await waitFor(() => engine.getSnapshot().stats.commandsStreamed === 2);

    engine.pushFrame(frame(2));
    await waitFor(() => starts.length === 2 && engine.getSnapshot().stats.commandsStreamed === 3);
    releaseWait();
    await waitFor(() => engine.getSnapshot().stats.commandsStale === 1 && clicks.length === 1);
    assert.deepEqual(clicks, ['target-2']);

    engine.pushFrame(frame(3));
    await waitFor(() => starts.length === 3 && clicks.length === 2);
    assert.deepEqual(clicks, ['target-2', 'target-3']);
  } finally {
    releaseWait();
    await engine.stop();
  }
});

test('an execution fence blocks same-intent UI recovery until a new final transcript revision', async () => {
  const starts: ModelInput[] = [];
  const executed: Command[] = [];
  const model: ModelAdapter = {
    async *stream(input) {
      starts.push(input);
      yield { type: 'command', command: { id: `fenced-${starts.length}`, type: 'click', target: 'alpha', label: 'Alpha', frameSensitive: true } };
      if (starts.length === 1) await abortableDelay(1000, input.signal);
      yield { type: 'done' };
    },
  };
  let attempts = 0;
  const executor: Executor = {
    validate: () => true,
    execute: async (command) => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error('Native UI snapshot is incomplete; input is disabled');
        error.name = 'StaleCommandError';
        throw error;
      }
      executed.push(command);
    },
  };
  const engine = new SkyDiveEngine({ model, executor, minInferenceIntervalMs: 0 });
  try {
    engine.start();
    engine.pushFrame(frame(1));
    engine.pushAudio({ text: 'And that is', final: true, utteranceId: 'fence-a', at: Date.now() });
    await waitFor(() => engine.getSnapshot().stats.commandsStale === 1 && starts[0]?.signal.aborted === true);

    engine.pushFrame(frame(2));
    await delay(20);
    engine.pushFrame(frame(3));
    await delay(60);
    assert.equal(starts.length, 1, 'UI v2/v3 must not replay the fenced final intent');
    assert.equal(executed.length, 0);
    assert.ok(engine.getSnapshot().stats.inferencesSuppressed >= 1);

    engine.pushAudio({ text: 'Press Alpha now', final: true, utteranceId: 'fence-b', at: Date.now() });
    await waitFor(() => executed.length === 1);
    assert.equal(starts.length, 2, 'a new final transcript revision rearms inference');
    assert.ok(starts[1].intent.revision > starts[0].intent.revision);
    assert.equal(attempts, 2);
  } finally {
    await engine.stop();
  }
});
