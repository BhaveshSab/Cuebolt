import test from 'node:test';
import assert from 'node:assert/strict';
import type { HostControlMessage } from '../src/shared/realProtocol';
import type { Command } from '../src/engine/types';
import { AgentRuntime } from './AgentRuntime';
import type { AgentConfig } from './config';
import type { NativeSnapshot } from './Executors';

const dryRunConfig = (): AgentConfig => ({
  host: '127.0.0.1',
  port: 0,
  dryRun: true,
  pairingCode: '',
  serveConsole: false,
  iceServers: [],
  gemini: { apiKey: '', model: '', baseUrl: 'https://generativelanguage.googleapis.com' },
  deepgram: { apiKey: '', model: 'nova-3', endpointingMs: 300, utteranceEndMs: 1000 },
  windowsAgentPath: '',
  allowedTargets: [],
  requireApproval: true,
});

test('dry-run runtime constructs, starts, and executes a typed command without OS input', { timeout: 4000 }, async () => {
  const runtime = new AgentRuntime(dryRunConfig());
  const messages: HostControlMessage[] = [];
  let actionArrived: () => void = () => undefined;
  const action = new Promise<void>((resolve) => { actionArrived = resolve; });
  runtime.setControlSender((message) => {
    messages.push(message);
    if (message.type === 'action') actionArrived();
  });

  try {
    await runtime.start();
    assert.equal(runtime.isRunning, true);
    assert.equal(runtime.nativeState, 'disabled');
    assert.equal(messages.some((message) => message.type === 'ready' && message.dryRun), true);
    runtime.instruction('  Test typed transport  ');
    await action;
    const actionMessage = messages.find((message) => message.type === 'action');
    assert.ok(actionMessage && actionMessage.type === 'action');
    assert.equal(actionMessage.ok, true);
    assert.match(actionMessage.detail ?? '', /DRY RUN/);
    const transcript = messages.find((message) => message.type === 'transcript');
    assert.ok(transcript && transcript.type === 'transcript');
    assert.equal(transcript.text, 'Test typed transport');
    assert.equal(runtime.getMetrics().audioPacketsDropped, 0);
    const timings = runtime.getMetrics().actionTimings;
    assert.equal(timings.length, 1);
    assert.equal(timings[0].type, 'wait');
    assert.equal(timings[0].ok, true);
    assert.ok((timings[0].finalIntentToActionMs ?? -1) >= 0);
    assert.ok(timings[0].commandCompletedAt <= timings[0].actionAt);
  } finally {
    await runtime.stop();
  }
  assert.equal(runtime.isRunning, false);
});

test('typed repeated instructions receive distinct final utterance identities', async () => {
  const runtime = new AgentRuntime(dryRunConfig());
  const internal = runtime as any;
  const chunks: Array<{ text?: string; final: boolean; utteranceId?: string }> = [];
  internal.running = true;
  internal.engine = {
    pushAudio: (chunk: { text?: string; final: boolean; utteranceId?: string }) => chunks.push(chunk),
    stop: async () => undefined,
  };
  try {
    runtime.instruction('Repeat this command');
    runtime.instruction('Repeat this command');
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0].text, chunks[1].text);
    assert.notEqual(chunks[0].utteranceId, chunks[1].utteranceId);
    assert.ok(chunks.every((chunk) => chunk.final && chunk.utteranceId));
  } finally {
    await runtime.stop();
  }
});

const hashA = 'a'.repeat(64);
const hashB = 'b'.repeat(64);
const hashC = 'c'.repeat(64);

const liveConfig = (): AgentConfig => ({
  ...dryRunConfig(),
  dryRun: false,
  gemini: { apiKey: 'test', model: 'test', baseUrl: 'https://example.invalid' },
  deepgram: { apiKey: 'test', model: 'test', endpointingMs: 300, utteranceEndMs: 1000 },
  windowsAgentPath: 'unused-in-runtime-unit-test',
  allowedTargets: ['deploy-button'],
});

function snapshot(hash: string, truncated = false, title = 'Harmless target'): NativeSnapshot {
  return {
    semanticHash: hash,
    capturedAt: Date.now(),
    foregroundHwnd: '42',
    truncated,
    scene: {
      name: 'windows-live',
      title,
      elements: [{ id: 'deploy-button', label: 'Deploy', rect: { x: 0, y: 0, width: 0.1, height: 0.1 }, kind: 'button', enabled: true }],
      status: truncated ? 'warning' : 'idle',
    },
  };
}

function click(hash: string, uiVersion = 1): Command {
  return {
    id: 'command-live', type: 'click', target: 'deploy-button', label: 'Deploy', frameSensitive: true,
    frameId: 1, uiVersion, semanticHash: hash, intentRevision: 1,
    intentAt: 1, frameAt: 1, completedAt: 2,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

test('live runtime drops early audio and typed intent until a complete native snapshot is ready', async () => {
  const runtime = new AgentRuntime(liveConfig());
  const internal = runtime as any;
  const intentChunks: unknown[] = [];
  let sttPackets = 0;
  internal.running = true;
  internal.engine = {
    pushAudio: (chunk: unknown) => intentChunks.push(chunk),
    getSnapshot: () => ({ frame: null, intent: null }),
    stop: async () => undefined,
  };
  internal.stt = { send: () => { sttPackets += 1; return 'sent'; }, close: () => undefined };
  internal.executor = { close: () => undefined };

  runtime.instruction('Click Deploy');
  runtime.pushAudio(new Uint8Array([1]));
  assert.equal(intentChunks.length, 0);
  assert.equal(sttPackets, 0);
  assert.equal(runtime.getMetrics().audioPacketsDropped, 1);
  assert.equal(runtime.getMetrics().audioPacketsDroppedByReason['native-unavailable'], 1);

  internal.nativeSnapshot = snapshot(hashC, true);
  runtime.instruction('Click Deploy');
  runtime.pushAudio(new Uint8Array([2]));
  assert.equal(intentChunks.length, 0);
  assert.equal(sttPackets, 0);
  assert.equal(runtime.getMetrics().audioPacketsDropped, 2);
  assert.equal(runtime.getMetrics().audioPacketsDroppedByReason['native-incomplete'], 1);

  internal.nativeSnapshot = snapshot(hashA);
  runtime.instruction('Click Deploy');
  runtime.pushAudio(new Uint8Array([3]));
  assert.equal(intentChunks.length, 1);
  assert.equal(sttPackets, 1);
  assert.equal(runtime.getMetrics().audioPacketsDropped, 2);
  await runtime.stop();
});

test('missing, truncated, and error snapshots fence clicks across a browser-to-target transition', async () => {
  const runtime = new AgentRuntime(liveConfig());
  const internal = runtime as any;
  const frames: any[] = [];
  let currentFrame: any = null;
  internal.running = true;
  internal.engine = {
    pushFrame: (frame: any) => { frames.push(frame); currentFrame = frame; },
    getSnapshot: () => ({
      frame: currentFrame,
      intent: { text: 'Click Deploy', final: true, revision: 1, updatedAt: 1 },
    }),
    stop: async () => undefined,
  };
  internal.executor = {
    snapshot: async () => { throw new Error('missing helper snapshot'); },
    close: () => undefined,
  };

  await internal.refreshNativeSnapshot();
  assert.equal(runtime.nativeState, 'waiting-for-native-snapshot');
  assert.throws(() => internal.assertCommandCurrent(click(hashA)), { name: 'StaleCommandError' });

  internal.executor.snapshot = async () => snapshot(hashC, true);
  await internal.refreshNativeSnapshot();
  assert.equal(runtime.nativeState, 'incomplete-input-disabled');
  assert.throws(() => internal.assertCommandCurrent(click(hashC)), { name: 'StaleCommandError' });

  const packet = { frameId: 1, capturedAt: Date.now(), width: 100, height: 100, quality: 50, jpeg: new Uint8Array([1]) };
  runtime.pushFrame(packet);
  assert.equal(frames.length, 0, 'pixels remain held while the native snapshot is incomplete');

  internal.executor.snapshot = async () => snapshot(hashA, false, 'Browser console');
  await internal.refreshNativeSnapshot();
  assert.equal(runtime.nativeState, 'ready');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].scene.title, 'Browser console');
  assert.doesNotThrow(() => internal.assertCommandCurrent(click(hashA)));

  runtime.pushFrame({ ...packet, frameId: 2, jpeg: new Uint8Array([2]) });
  internal.executor.snapshot = async () => snapshot(hashB, false, 'Harmless target');
  await internal.refreshNativeSnapshot();
  assert.equal(frames.at(-1).scene.title, 'Harmless target');
  assert.throws(() => internal.assertCommandCurrent(click(hashA)), { name: 'StaleCommandError' });
  assert.doesNotThrow(() => internal.assertCommandCurrent(click(hashB, frames.at(-1).uiVersion)));

  internal.executor.snapshot = async () => { throw new Error('helper disconnected'); };
  await internal.refreshNativeSnapshot();
  assert.equal(runtime.nativeState, 'waiting-for-native-snapshot');
  assert.throws(() => internal.assertCommandCurrent(click(hashB, frames.at(-1).uiVersion)), { name: 'StaleCommandError' });
  await runtime.stop();
});

test('a late snapshot from a stopped session cannot unlock its replacement', async () => {
  const runtime = new AgentRuntime(liveConfig());
  const internal = runtime as any;
  const oldResponse = deferred<NativeSnapshot>();
  const newResponse = deferred<NativeSnapshot>();
  internal.running = true;
  internal.engine = { getSnapshot: () => ({ frame: null, intent: null }), stop: async () => undefined };
  internal.executor = { snapshot: () => oldResponse.promise, close: () => undefined };
  const oldGeneration = internal.lifecycleGeneration;
  const oldRefresh = internal.refreshNativeSnapshot(oldGeneration);

  await runtime.stop();
  const newGeneration = internal.lifecycleGeneration;
  internal.running = true;
  internal.engine = { getSnapshot: () => ({ frame: null, intent: null }), stop: async () => undefined };
  internal.executor = { snapshot: () => newResponse.promise, close: () => undefined };
  const newRefresh = internal.refreshNativeSnapshot(newGeneration);

  oldResponse.resolve(snapshot(hashA, false, 'Old session target'));
  await oldRefresh;
  assert.equal(internal.nativeSnapshot, null);
  assert.equal(runtime.nativeState, 'waiting-for-native-snapshot');
  assert.equal(internal.nativeSnapshotBusy, true, 'the old response must not clear the new request busy flag');

  newResponse.resolve(snapshot(hashB, false, 'New session target'));
  await newRefresh;
  assert.equal(internal.nativeSnapshot.semanticHash, hashB);
  assert.equal(runtime.nativeState, 'ready');
  assert.equal(internal.nativeSnapshotBusy, false);
  await runtime.stop();
});

test('a poll completing after acknowledgement is stale and queues behind post-action capture', async () => {
  const runtime = new AgentRuntime(liveConfig());
  const internal = runtime as any;
  const oldResponse = deferred<NativeSnapshot>();
  const freshResponse = deferred<NativeSnapshot>();
  let snapshotCalls = 0;
  let oldStarted!: () => void;
  const oldStart = new Promise<void>((resolve) => { oldStarted = resolve; });
  let freshStarted!: () => void;
  const freshStart = new Promise<void>((resolve) => { freshStarted = resolve; });
  const frames: unknown[] = [];
  internal.running = true;
  internal.nativeSnapshot = snapshot(hashA);
  internal.engine = {
    pushFrame: (frame: unknown) => frames.push(frame),
    getSnapshot: () => ({ frame: null, intent: null, stats: {}, activeInference: null }),
    stop: async () => undefined,
  };
  internal.executor = {
    snapshot: () => {
      snapshotCalls += 1;
      if (snapshotCalls === 1) {
        oldStarted();
        return oldResponse.promise;
      }
      if (snapshotCalls === 2) {
        freshStarted();
        return freshResponse.promise;
      }
      return Promise.resolve(snapshot(hashC, false, 'Later poll'));
    },
    close: () => undefined,
  };
  const command = click(hashA);
  const oldPoll = internal.refreshNativeSnapshot();
  let postAction: Promise<any> = Promise.resolve(null);
  try {
    await oldStart;
    assert.equal(snapshotCalls, 1);
    internal.holdNativeAction(command);
    postAction = internal.capturePostActionFrame();
    oldResponse.resolve(snapshot(hashB, false, 'Stale pre-click poll'));
    await oldPoll;
    assert.equal(internal.nativeSnapshot.semanticHash, hashA, 'the old poll must not publish after acknowledgement');
    assert.equal(frames.length, 0);
    await freshStart;
    assert.equal(snapshotCalls, 2, 'post-action capture waits for the older helper operation');
    assert.equal(internal.nativeSnapshot.semanticHash, hashA);
    freshResponse.resolve(snapshot(hashC, false, 'Fresh post-action target'));
    const freshFrame = await postAction;
    assert.equal(freshFrame.semanticHash, hashC);
    assert.equal(internal.nativeSnapshot.semanticHash, hashC);
    assert.equal(frames.length, 0, 'only the engine may install the returned revalidation frame');
    internal.settleNativeAction(command);
    assert.equal(internal.nativeActionBarrierCount, 0);
    await internal.refreshNativeSnapshot();
    assert.equal(internal.nativeSnapshotBusy, false, 'early stale returns must not strand the busy flag');
    assert.equal(internal.nativeSnapshot.scene.title, 'Later poll');
  } finally {
    internal.settleNativeAction(command);
    oldResponse.resolve(snapshot(hashB));
    freshResponse.resolve(snapshot(hashC));
    await Promise.allSettled([oldPoll, postAction]);
    await runtime.stop();
  }
});

test('completion-chained polling never overlaps a read and resumes after an action barrier', async () => {
  const runtime = new AgentRuntime(liveConfig());
  const internal = runtime as any;
  const first = deferred<NativeSnapshot>();
  const second = deferred<NativeSnapshot>();
  let snapshotCalls = 0;
  internal.running = true;
  internal.nativeSnapshot = snapshot(hashA);
  internal.config.gemini.nativePollIntervalMs = 20;
  internal.engine = {
    pushFrame: () => undefined,
    getSnapshot: () => ({ frame: null, intent: null }),
    stop: async () => undefined,
  };
  internal.executor = {
    snapshot: () => {
      snapshotCalls += 1;
      return snapshotCalls === 1 ? first.promise : second.promise;
    },
    close: () => undefined,
  };
  const waitFor = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 50 && !predicate(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(predicate(), true, 'condition did not arrive before the test timeout');
  };
  const command = click(hashA);
  try {
    const generation = internal.lifecycleGeneration;
    internal.scheduleNativePoll(generation, true);
    await waitFor(() => snapshotCalls === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(snapshotCalls, 1, 'an interval must not start a second read while the first is pending');

    internal.holdNativeAction(command);
    first.resolve(snapshot(hashB, false, 'Stale action-time poll'));
    await waitFor(() => !internal.nativeSnapshotBusy);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(internal.nativeSnapshot.semanticHash, hashA, 'the in-flight pre-action read remains stale');
    assert.equal(snapshotCalls, 1);
    assert.equal(internal.nativePoll, null, 'no new timer is armed while the action barrier is held');

    internal.settleNativeAction(command);
    await waitFor(() => snapshotCalls === 2);
    assert.equal(internal.nativePoll, null, 'the completion-chained read owns the next schedule');
    second.resolve(snapshot(hashC, false, 'Fresh post-action poll'));
    await waitFor(() => internal.nativeSnapshot.semanticHash === hashC);
    await runtime.stop();
    assert.equal(internal.nativePoll, null);
    const stoppedCalls = snapshotCalls;
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(snapshotCalls, stoppedCalls, 'stop cancels the pending timeout and invalidates callbacks');
  } finally {
    internal.settleNativeAction(command);
    first.resolve(snapshot(hashB));
    second.resolve(snapshot(hashC));
    await runtime.stop();
  }
});

test('runtime metrics omit frame media before control-channel JSON serialization', async () => {
  const runtime = new AgentRuntime(dryRunConfig());
  const internal = runtime as any;
  internal.engine = {
    getSnapshot: () => ({
      running: true,
      frame: {
        frameId: 1,
        capturedAt: 1,
        uiVersion: 1,
        semanticHash: hashA,
        scene: { name: 'synthetic', title: 'Synthetic', elements: [] },
        media: { width: 448, height: 509, encoding: 'jpeg', data: new Uint8Array(50_000).fill(7) },
      },
      intent: null,
      stats: {},
      activeInference: null,
    }),
    stop: async () => undefined,
  };
  let published: HostControlMessage | undefined;
  runtime.setControlSender((message) => { published = message; });
  runtime.publishMetrics();
  assert.ok(published && published.type === 'metrics');
  const metrics = published.metrics as any;
  assert.equal(metrics.engine.frame.media, undefined);
  assert.equal(JSON.stringify(published).includes('"media"'), false);
  assert.ok(JSON.stringify(published).length < 10_000, 'metrics must not expand a JPEG into numeric JSON keys');
  await runtime.stop();
});

test('host audio accounting separates native gates, STT backpressure, and stopped-session packets', async () => {
  const runtime = new AgentRuntime(liveConfig());
  const internal = runtime as any;
  internal.running = true;
  internal.nativeSnapshot = snapshot(hashA);
  internal.engine = {
    getSnapshot: () => ({ frame: null, intent: null }),
    stop: async () => undefined,
  };
  const results = ['backpressure', 'packet-too-large', 'closed'];
  internal.stt = { send: () => results.shift() ?? 'sent', close: () => undefined };
  internal.executor = { close: () => undefined };

  runtime.pushAudio(new Uint8Array([1]));
  runtime.pushAudio(new Uint8Array([2]));
  runtime.pushAudio(new Uint8Array([3]));
  let metrics = runtime.getMetrics();
  assert.equal(metrics.audioPacketsReceived, 3);
  assert.equal(metrics.audioPacketsDropped, 3);
  assert.equal(metrics.audioPacketsDroppedByReason['stt-backpressure'], 1);
  assert.equal(metrics.audioPacketsDroppedByReason['stt-packet-too-large'], 1);
  assert.equal(metrics.audioPacketsDroppedByReason['stt-closed'], 1);

  internal.running = false;
  runtime.pushAudio(new Uint8Array([4]));
  metrics = runtime.getMetrics();
  assert.equal(metrics.audioPacketsReceived, 4);
  assert.equal(metrics.audioPacketsDropped, 4);
  assert.equal(metrics.audioPacketsDroppedByReason['not-running'], 1);
  await runtime.stop();
});

test('periodic native polling pauses when an inference stream opens and resumes after action settlement', async () => {
  const runtime = new AgentRuntime(liveConfig());
  const internal = runtime as any;
  let snapshotCalls = 0;
  internal.running = true;
  internal.nativeSnapshot = snapshot(hashA);
  internal.config.gemini.nativePollIntervalMs = 15;
  internal.engine = {
    pushFrame: () => undefined,
    getSnapshot: () => ({ frame: null, intent: null }),
    stop: async () => undefined,
  };
  internal.executor = {
    snapshot: () => {
      snapshotCalls += 1;
      return Promise.resolve(snapshot(hashA, false, `Poll ${snapshotCalls}`));
    },
    close: () => undefined,
  };
  const waitFor = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !predicate(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(predicate(), true, 'condition did not arrive before the test timeout');
  };
  const event = (message: string) => ({ id: 1, at: Date.now(), type: 'infer', message, tone: 'live' });
  const command = click(hashA);
  try {
    internal.scheduleNativePoll(internal.lifecycleGeneration, true);
    await waitFor(() => snapshotCalls >= 1);
    internal.forwardEvent(event('stream opened · UI v1 / intent #1'));
    assert.equal(internal.nativePollPausedForInference, true);
    assert.equal(internal.nativePoll, null, 'the pending periodic timer is cancelled as soon as the stream opens');
    const callsAtPause = snapshotCalls;
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(snapshotCalls, callsAtPause, 'no background snapshot may contend with the imminent click pipe');

    internal.holdNativeAction(command);
    internal.settleNativeAction(command);
    assert.equal(internal.nativePollPausedForInference, false);
    await waitFor(() => snapshotCalls > callsAtPause);

    // A cancelled/errored stream that never settles an action also resumes polling.
    internal.forwardEvent(event('stream opened · UI v1 / intent #2'));
    assert.equal(internal.nativePollPausedForInference, true);
    const callsAtSecondPause = snapshotCalls;
    internal.forwardEvent(event('cancelled · execution fence requires a new final intent for #2'));
    await waitFor(() => snapshotCalls > callsAtSecondPause);
    assert.equal(internal.nativePollPausedForInference, false);
    await runtime.stop();
  } finally {
    internal.settleNativeAction(command);
    await runtime.stop();
  }
});

test('blank native snapshot failures log an error name or code instead of an empty reason', async () => {
  const runtime = new AgentRuntime(liveConfig());
  const internal = runtime as any;
  const messages: HostControlMessage[] = [];
  runtime.setControlSender((message) => { messages.push(message); });
  internal.running = true;
  internal.nativeSnapshot = snapshot(hashA);
  const generation = internal.lifecycleGeneration;
  const coded = Object.assign(new Error(''), { code: 'EPIPE' });
  internal.executor = {
    snapshot: async () => { throw coded; },
    close: () => undefined,
  };
  await internal.refreshNativeSnapshotSerialized(generation, internal.executor);
  const first = messages.find((message) => message.type === 'host-error');
  assert.ok(first && first.type === 'host-error');
  assert.match(first.message, /^Native snapshot: Error \[EPIPE\]$/);

  messages.length = 0;
  internal.lastNativeErrorAt = 0;
  internal.executor = {
    snapshot: async () => { throw ''; },
    close: () => undefined,
  };
  await internal.refreshNativeSnapshotSerialized(generation, internal.executor);
  const second = messages.find((message) => message.type === 'host-error');
  assert.ok(second && second.type === 'host-error');
  assert.match(second.message, /^Native snapshot: Unknown native snapshot error$/);
  await runtime.stop();
});
