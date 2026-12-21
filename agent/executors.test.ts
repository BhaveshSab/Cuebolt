import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Command, ScreenFrame } from '../src/engine/types';
import { DryRunExecutor, WindowsNativeExecutor } from './Executors';

const hash = 'a'.repeat(64);
const fakePath = resolve('agent/fixtures/fake-native-agent.cjs');
const skip = process.platform === 'win32' ? 'POSIX shebang fixture; run native validation on Windows instead' : false;

function frame(target = 'deploy-button'): ScreenFrame {
  return {
    frameId: 9,
    capturedAt: Date.now(),
    uiVersion: 7,
    semanticHash: hash,
    scene: {
      name: 'windows-live',
      title: 'Fake native window',
      elements: [{ id: target, label: 'Deploy', rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 }, kind: 'button', enabled: true }],
      status: 'idle',
    },
  };
}

function command(target = 'deploy-button'): Command {
  return {
    id: 'command-1', type: 'click', target, label: 'Deploy', frameSensitive: true,
    frameId: 9, uiVersion: 7, semanticHash: hash, intentRevision: 3,
    intentAt: Date.now(), frameAt: Date.now(), completedAt: Date.now(),
  };
}

function logFixture(t: any): string {
  chmodSync(fakePath, 0o755);
  const directory = mkdtempSync(join(tmpdir(), 'cuebolt-native-test-'));
  const log = join(directory, 'requests.jsonl');
  process.env.FAKE_NATIVE_LOG = log;
  t.after(() => {
    delete process.env.FAKE_NATIVE_LOG;
    rmSync(directory, { recursive: true, force: true });
  });
  return log;
}

function requests(log: string): any[] {
  try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)); }
  catch { return []; }
}

test('dry-run execution enforces the same click-only schema and unique-target boundary', async () => {
  const actions: string[] = [];
  const executor = new DryRunExecutor((_command, _ok, detail) => actions.push(detail));
  const currentFrame = frame();
  const validClick = command();
  assert.equal(executor.validate(validClick, currentFrame), true);
  await executor.execute(validClick, currentFrame);
  assert.equal(actions.length, 1);
  assert.match(actions[0], /DRY RUN/);

  const invalidCommands: Command[] = [
    { ...validClick, type: 'type', text: 'not allowed' },
    { ...validClick, type: 'scroll' },
    { ...validClick, xy: [0.1, 0.1] },
    { ...validClick, frameSensitive: false },
    { ...validClick, target: 'missing-button' },
  ];
  for (const invalid of invalidCommands) {
    assert.equal(executor.validate(invalid, currentFrame), false);
    await assert.rejects(executor.execute(invalid, currentFrame), /Dry-run executor/);
  }
  const ambiguousFrame: ScreenFrame = {
    ...currentFrame,
    scene: {
      ...currentFrame.scene,
      elements: [...currentFrame.scene.elements, ...currentFrame.scene.elements],
    },
  };
  assert.equal(executor.validate(validClick, ambiguousFrame), false);
  await assert.rejects(executor.execute(validClick, ambiguousFrame), /Dry-run executor/);
  assert.equal(actions.length, 1, 'rejected drafts never produce a successful action receipt');
});

test('native executor never clamps an invalid monotonic round trip to zero', { skip }, async (t) => {
  for (const returnedAt of [90, Number.NaN, Number.POSITIVE_INFINITY]) {
    logFixture(t);
    // Approval start/end, native start, request write start/callback, native return.
    const clocks = [0, 0, 100, 110, 110, returnedAt];
    const executor = new WindowsNativeExecutor(
      fakePath, ['deploy-button'], false, async () => true, () => undefined, () => undefined,
      { monotonicNow: () => clocks.shift() ?? returnedAt },
    );
    const currentCommand = command();
    currentCommand.timing = { streamId: 'clock-test', commandIndex: 0, multiStep: false, parsedAt: Date.now() };
    try {
      await executor.execute(currentCommand, frame());
      assert.equal(currentCommand.timing.nativeRoundTripMs, undefined,
        `invalid monotonic delta ${returnedAt} must remain unknown`);
    } finally {
      executor.close();
    }
  }
});

test('native helper timing evidence rejects null strings and negative durations', { skip }, async (t) => {
  for (const invalid of ['null', 'string', 'negative']) {
    logFixture(t);
    process.env.FAKE_NATIVE_INVALID_TIMING = invalid;
    t.after(() => { delete process.env.FAKE_NATIVE_INVALID_TIMING; });
    const executor = new WindowsNativeExecutor(fakePath, ['deploy-button'], false, async () => true);
    const currentCommand = command();
    currentCommand.timing = { streamId: 'timing-test', commandIndex: 0, multiStep: false, parsedAt: Date.now() };
    try {
      await executor.execute(currentCommand, frame());
      assert.equal(currentCommand.timing.nativeSnapshotMs, undefined, invalid);
      assert.equal(currentCommand.timing.nativeValidationMs, undefined, invalid);
      assert.equal(currentCommand.timing.nativeSendInputMs, undefined, invalid);
      assert.equal(currentCommand.timing.nativeTotalMs, undefined, invalid);
      assert.equal(currentCommand.timing.ackSentAt, undefined, `${invalid}: invalid current ackSentAt must not use legacy fallback`);
      assert.equal(currentCommand.timing.nativeHelperReceivedAt, undefined, invalid);
      assert.equal(currentCommand.timing.nativeHelperDispatchMs, undefined, invalid);
      assert.equal(currentCommand.timing.nativeResponseSentAt, undefined, invalid);
      assert.equal(currentCommand.timing.nativeRequestDeliveryMs, undefined, invalid);
      assert.equal(currentCommand.timing.nativeResponseResidualMs, undefined, invalid);
    } finally {
      executor.close();
      delete process.env.FAKE_NATIVE_INVALID_TIMING;
    }
  }
});

test('native IPC diagnostics separate submit, helper dispatch, and response residual', { skip }, async (t) => {
  const log = logFixture(t);
  process.env.FAKE_NATIVE_DIAGNOSTICS = '1';
  t.after(() => { delete process.env.FAKE_NATIVE_DIAGNOSTICS; });
  const executor = new WindowsNativeExecutor(fakePath, ['deploy-button'], false, async () => true);
  const currentCommand = command();
  currentCommand.timing = { streamId: 'ipc-test', commandIndex: 0, multiStep: false, parsedAt: Date.now() };
  try {
    await executor.execute(currentCommand, frame());
    const timing = currentCommand.timing;
    assert.ok(Number.isFinite(timing.nativeRequestSubmittedAt));
    assert.ok(Number.isFinite(timing.nativeHostReceivedAt));
    assert.ok(Number.isFinite(timing.nativeHelperReceivedAt));
    assert.ok(Number.isFinite(timing.nativeResponseSentAt));
    assert.equal(timing.nativeHelperDispatchMs, 1.25);
    assert.equal(timing.nativeRequestDeliveryMs,
      timing.nativeHelperReceivedAt! - timing.nativeRequestSubmittedAt!);
    assert.equal(timing.nativeResponseResidualMs,
      timing.nativeHostReceivedAt! - timing.nativeResponseSentAt!);
    assert.ok((timing.nativeHostWriteMs ?? -1) >= 0, 'host write uses its monotonic clock');
    assert.equal(timing.ackSentAt, timing.nativeResponseSentAt);
    const click = requests(log).find((entry) => entry.type === 'click');
    assert.equal(click.submittedAt, timing.nativeRequestSubmittedAt);
  } finally {
    executor.close();
    delete process.env.FAKE_NATIVE_DIAGNOSTICS;
  }
});

test('native executor passes its allowlist and hash, and re-fences after approval', { skip }, async (t) => {
  const log = logFixture(t);
  let fences = 0;
  let approvalFinished = false;
  const actions: string[] = [];
  const executor = new WindowsNativeExecutor(
    fakePath,
    ['deploy-button'],
    true,
    async () => { await new Promise((resolvePromise) => setTimeout(resolvePromise, 10)); approvalFinished = true; return true; },
    (_command, ok, detail) => actions.push(`${ok}:${detail}`),
    () => { fences += 1; if (fences === 2) assert.equal(approvalFinished, true); },
  );
  try {
    const currentFrame = frame();
    const currentCommand = command();
    assert.equal(executor.validate(currentCommand, currentFrame), true);
    await executor.execute(currentCommand, currentFrame);
    assert.equal(fences, 2, 'one fence before approval and one after it');
    const recorded = requests(log);
    assert.deepEqual(recorded[0].allowed, ['deploy-button']);
    const click = recorded.find((entry) => entry.type === 'click');
    assert.equal(click.targetId, 'deploy-button');
    assert.equal(click.compactId, undefined, 'legacy original-ID fallback sends no fabricated compact ID');
    assert.equal(click.expectedHash, hash);
    assert.equal(executor.validate(command('1'), currentFrame), false, 'an invented ordinal is not a legacy ID alias');
    assert.match(actions[0], /application result not yet verified/);
  } finally {
    executor.close();
  }
});

test('a stale intent/UI after approval prevents any native click request', { skip }, async (t) => {
  const log = logFixture(t);
  let fences = 0;
  const executor = new WindowsNativeExecutor(
    fakePath,
    ['deploy-button'],
    true,
    async () => true,
    () => undefined,
    () => {
      fences += 1;
      if (fences === 2) {
        const error = new Error('Intent changed while approval was open');
        error.name = 'StaleCommandError';
        throw error;
      }
    },
  );
  try {
    await assert.rejects(executor.execute(command(), frame()), { name: 'StaleCommandError' });
    assert.equal(requests(log).some((entry) => entry.type === 'click'), false);
  } finally {
    executor.close();
  }
});

test('native ok response without explicit acknowledgement is not a successful action', { skip }, async (t) => {
  logFixture(t);
  process.env.FAKE_NATIVE_OMIT_ACK = '1';
  t.after(() => { delete process.env.FAKE_NATIVE_OMIT_ACK; });
  const actions: unknown[] = [];
  const executor = new WindowsNativeExecutor(fakePath, ['deploy-button'], false, async () => true,
    (...args) => actions.push(args));
  try {
    await assert.rejects(executor.execute(command(), frame()), /omitted explicit input acknowledgement/);
    assert.equal(actions.length, 0, 'no success receipt may be emitted for an unacknowledged response');
  } finally {
    executor.close();
  }
});

test('native stale responses retain StaleCommandError semantics', { skip }, async (t) => {
  logFixture(t);
  const executor = new WindowsNativeExecutor(fakePath, ['stale-button'], false, async () => true);
  try {
    await assert.rejects(executor.execute(command('stale-button'), frame('stale-button')), { name: 'StaleCommandError' });
  } finally {
    executor.close();
  }
});

test('native input settlement fires after success and failure with no in-flight input left', { skip }, async (t) => {
  logFixture(t);
  const settlements: boolean[] = [];
  const executor = new WindowsNativeExecutor(
    fakePath, ['deploy-button', 'stale-button'], false, async () => true, () => undefined, () => undefined,
    { onNativeInputSettled: () => settlements.push(executor.nativeInputInFlight) },
  );
  try {
    await executor.execute(command(), frame());
    await assert.rejects(executor.execute(command('stale-button'), frame('stale-button')), { name: 'StaleCommandError' });
    assert.deepEqual(settlements, [false, false]);
  } finally {
    executor.close();
  }
});

test('native snapshot rejects malformed bounds instead of coercing them', { skip }, async (t) => {
  logFixture(t);
  process.env.FAKE_NATIVE_INVALID_RECT = '1';
  t.after(() => { delete process.env.FAKE_NATIVE_INVALID_RECT; });
  const executor = new WindowsNativeExecutor(fakePath, ['deploy-button'], false, async () => true);
  try {
    const snapshot = await executor.snapshot();
    assert.equal(snapshot.scene.elements.length, 0);
    const currentFrame = { ...frame(), scene: snapshot.scene, semanticHash: snapshot.semanticHash };
    assert.equal(executor.validate(command(), currentFrame), false);
    await assert.rejects(executor.execute(command(), currentFrame), /Only allowlisted/);
  } finally {
    executor.close();
    delete process.env.FAKE_NATIVE_INVALID_RECT;
  }
});

test('native snapshot maps compact ids to exact original UIA identities and rejects coordinate clicks', { skip }, async (t) => {
  const log = logFixture(t);
  process.env.FAKE_NATIVE_COMPACT_ID = '12';
  t.after(() => { delete process.env.FAKE_NATIVE_COMPACT_ID; });
  const executor = new WindowsNativeExecutor(fakePath, ['deploy-button'], false, async () => true);
  try {
    const snapshot = await executor.snapshot();
    const element = snapshot.scene.elements[0];
    assert.equal(element.id, '12');
    assert.equal(element.compactId, 12);
    const currentFrame = { ...frame('12'), semanticHash: snapshot.semanticHash, scene: snapshot.scene };
    const click = { ...command('12'), semanticHash: snapshot.semanticHash };
    assert.equal(executor.validate(click, currentFrame), true);
    assert.equal(executor.validate({ ...click, target: '1' }, currentFrame), false, 'ordinal position is not a compact-ID alias');
    assert.equal(executor.validate({ ...click, target: 'deploy-button' }, currentFrame), false, 'raw UIA identity is not accepted beside the active compact ID');
    await executor.execute(click, currentFrame);
    const request = requests(log).find((entry) => entry.type === 'click');
    assert.equal(request.targetId, 'deploy-button');
    assert.equal(request.compactId, '12');
    assert.equal(request.expectedHash, hash);
    assert.equal(executor.validate({ ...click, xy: [10, 20] }, currentFrame), false);
    await assert.rejects(executor.execute({ ...click, xy: [10, 20] }, currentFrame), /Only allowlisted/);
    const clickRequests = requests(log).filter((entry) => entry.type === 'click').length;
    await assert.rejects(
      executor.execute({ ...click, frameSensitive: false }, currentFrame),
      /Only allowlisted/,
      'execute() must not rely on the engine having called validate() first',
    );
    assert.equal(requests(log).filter((entry) => entry.type === 'click').length, clickRequests);
  } finally {
    executor.close();
  }
});

test('native snapshot normalizes qualified UIA control metadata without trusting kind', { skip }, async (t) => {
  logFixture(t);
  process.env.FAKE_NATIVE_CONTROL_TYPE = 'System.Windows.Automation.ControlType.Button';
  process.env.FAKE_NATIVE_KIND = 'card';
  t.after(() => {
    delete process.env.FAKE_NATIVE_CONTROL_TYPE;
    delete process.env.FAKE_NATIVE_KIND;
  });
  const executor = new WindowsNativeExecutor(fakePath, ['deploy-button'], false, async () => true);
  try {
    const snapshot = await executor.snapshot();
    assert.equal(snapshot.scene.elements[0].kind, 'button');
    assert.equal(snapshot.scene.elements[0].controlType, 'System.Windows.Automation.ControlType.Button');
  } finally {
    executor.close();
  }
});

test('native full-UIA capture and click phase timings remain explicit and validated', { skip }, async (t) => {
  const log = logFixture(t);
  const executor = new WindowsNativeExecutor(
    fakePath, ['deploy-button'], false, async () => true, () => undefined, () => undefined,
    { fullUiaTree: true },
  );
  try {
    const snapshot = await executor.snapshot();
    assert.equal(snapshot.fullUiaTree, true);
    assert.equal(snapshot.visitedCount, 1);
    const capture = await executor.capture!();
    assert.equal(capture.width, 1);
    assert.equal(capture.height, 1);
    assert.ok(capture.jpeg.length > 0);
    assert.equal(capture.jpeg[0], 0xff);
    const currentFrame = { ...frame(), scene: snapshot.scene, semanticHash: snapshot.semanticHash };
    const currentCommand: Command = {
      ...command(), semanticHash: snapshot.semanticHash,
      timing: { streamId: 'native-stream', commandIndex: 0, multiStep: false, parsedAt: Date.now() },
    };
    await executor.execute(currentCommand, currentFrame);
    assert.equal(currentCommand.timing?.nativeSnapshotMs, 1.25);
    assert.equal(currentCommand.timing?.nativeValidationMs, 0.5);
    assert.equal(currentCommand.timing?.nativeSendInputMs, 0.25);
    assert.equal(currentCommand.timing?.nativeTotalMs, 2);
    assert.ok(Number.isFinite(currentCommand.timing?.executorReceivedAt));
    assert.ok(Number.isFinite(currentCommand.timing?.nativeCallStartAt));
    assert.ok(Number.isFinite(currentCommand.timing?.nativeCallReturnAt));
    assert.ok(Number.isFinite(currentCommand.timing?.ackSentAt));
    assert.ok((currentCommand.timing?.nativeRoundTripMs ?? -1) >= 0);
    assert.equal(currentCommand.timing?.nativeHelperDispatchMs, undefined, 'legacy helpers leave new phases unknown');
    assert.equal(currentCommand.timing?.nativeRequestDeliveryMs, undefined);
    assert.equal(currentCommand.timing?.nativeResponseResidualMs, undefined);
    const click = requests(log).find((entry) => entry.type === 'click');
    assert.equal(click.fullUia, true);
    assert.equal(requests(log)[0].fullUia, true);
  } finally {
    executor.close();
  }
});

test('native ping rejects an unsupported protocol version', { skip }, async (t) => {
  logFixture(t);
  process.env.FAKE_NATIVE_PROTOCOL = '2';
  t.after(() => { delete process.env.FAKE_NATIVE_PROTOCOL; });
  const executor = new WindowsNativeExecutor(fakePath, ['deploy-button'], false, async () => true);
  try {
    await assert.rejects(executor.ping(), /unsupported protocol version/);
  } finally {
    executor.close();
  }
});

test('native snapshot never fabricates completeness when truncation metadata is omitted', { skip }, async (t) => {
  logFixture(t);
  process.env.FAKE_NATIVE_OMIT_TRUNCATED = '1';
  t.after(() => { delete process.env.FAKE_NATIVE_OMIT_TRUNCATED; });
  const executor = new WindowsNativeExecutor(fakePath, ['deploy-button'], false, async () => true);
  try {
    const snapshot = await executor.snapshot();
    assert.equal(snapshot.truncated, undefined);
    assert.equal(Object.hasOwn(snapshot.scene, 'accessibilityTruncated'), false);
    assert.equal(snapshot.scene.accessibilityTruncated, undefined);
    assert.equal(snapshot.scene.status, 'warning');
    assert.match(snapshot.scene.subtitle ?? '', /UNVERIFIED/);
  } finally {
    executor.close();
  }
});

test('native snapshot validates and maps the accessibility scene', { skip }, async (t) => {
  const log = logFixture(t);
  const executor = new WindowsNativeExecutor(fakePath, ['deploy-button'], true, async () => false);
  try {
    await executor.ping();
    assert.equal(requests(log).some((entry) => entry.type === 'ping'), true);
    const snapshot = await executor.snapshot();
    assert.equal(snapshot.semanticHash, hash);
    assert.equal(snapshot.foregroundHwnd, '42');
    assert.equal(snapshot.scene.title, 'Fake native window');
    assert.equal(snapshot.scene.elements[0].id, 'deploy-button');
    assert.equal(snapshot.truncated, false);
    assert.equal(snapshot.scene.accessibility, 'ui-automation');
    assert.equal(snapshot.scene.accessibilityTruncated, false);
  } finally {
    executor.close();
  }
});
