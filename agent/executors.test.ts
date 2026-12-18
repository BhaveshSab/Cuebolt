import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Command, ScreenFrame } from '../src/engine/types';
import { WindowsNativeExecutor } from './Executors';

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
  const directory = mkdtempSync(join(tmpdir(), 'skydive-native-test-'));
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
    assert.equal(click.expectedHash, hash);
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

test('native stale responses retain StaleCommandError semantics', { skip }, async (t) => {
  logFixture(t);
  const executor = new WindowsNativeExecutor(fakePath, ['stale-button'], false, async () => true);
  try {
    await assert.rejects(executor.execute(command('stale-button'), frame('stale-button')), { name: 'StaleCommandError' });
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
  } finally {
    executor.close();
  }
});
