import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { HostControlMessage } from '../src/shared/realProtocol';
import { AgentRuntime } from './AgentRuntime';
import { AgentServer } from './AgentServer';
import type { AgentConfig } from './config';
import { DeepgramStt } from './DeepgramStt';
import { DeepSeekModelAdapter } from './DeepSeekModelAdapter';
import { WindowsNativeExecutor } from './Executors';
import { GeminiModelAdapter } from './GeminiModelAdapter';

function config(provider: 'gemini' | 'deepseek', helperPath: string): AgentConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dryRun: false,
    pairingCode: '0123456789abcdef',
    serveConsole: false,
    iceServers: [],
    provider,
    runtime: { multiStep: false, minInferenceIntervalMs: 500, nativePollIntervalMs: 500, fullUiaTree: false },
    gemini: { apiKey: 'dummy-gemini', model: 'dummy-gemini-model', baseUrl: 'https://example.invalid' },
    deepseek: {
      apiKey: 'dummy-deepseek-secret', model: 'dummy-deepseek-model', baseUrl: 'https://example.invalid',
      thinking: 'disabled', imageDetail: 'low', mediaMode: 'auto',
    },
    deepgram: { apiKey: 'dummy-deepgram', model: 'dummy-stt', endpointingMs: 300, utteranceEndMs: 1000 },
    windowsAgentPath: helperPath,
    allowedTargets: ['deploy-button'],
    requireApproval: true,
  };
}

async function withMockedLiveBoundaries(run: (helperPath: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'cuebolt-provider-selection-'));
  const helperPath = join(directory, 'dummy-native-helper');
  writeFileSync(helperPath, 'not executable; all native boundaries are mocked');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const original = {
    connect: DeepgramStt.prototype.connect,
    sttClose: DeepgramStt.prototype.close,
    ping: WindowsNativeExecutor.prototype.ping,
    executorClose: WindowsNativeExecutor.prototype.close,
  };
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  DeepgramStt.prototype.connect = async () => undefined;
  DeepgramStt.prototype.close = () => undefined;
  WindowsNativeExecutor.prototype.ping = async () => undefined;
  WindowsNativeExecutor.prototype.close = () => undefined;
  try {
    await run(helperPath);
  } finally {
    DeepgramStt.prototype.connect = original.connect;
    DeepgramStt.prototype.close = original.sttClose;
    WindowsNativeExecutor.prototype.ping = original.ping;
    WindowsNativeExecutor.prototype.close = original.executorClose;
    Object.defineProperty(process, 'platform', platform);
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const provider of ['gemini', 'deepseek'] as const) {
  test(`interactive runtime constructs ${provider} and reports the selected model/provider without network or OS input`, async () => {
    await withMockedLiveBoundaries(async (helperPath) => {
      const runtime = new AgentRuntime(config(provider, helperPath));
      const messages: HostControlMessage[] = [];
      runtime.setControlSender((message) => messages.push(message));
      // Prevent the native polling timer; construction/start boundaries above are mocked.
      (runtime as any).scheduleNativePoll = () => undefined;
      try {
        await runtime.start();
        const model = (runtime as any).model;
        assert.equal(model instanceof (provider === 'deepseek' ? DeepSeekModelAdapter : GeminiModelAdapter), true);
        const ready = messages.find((message) => message.type === 'ready');
        assert.ok(ready && ready.type === 'ready');
        assert.equal(ready.provider, provider);
        assert.equal(ready.model, `dummy-${provider}-model`);
        assert.equal(runtime.getMetrics().provider, provider);
      } finally {
        await runtime.stop();
      }
    });
  });
}

test('interactive runtime rejects an unsupported provider before constructing any adapter', () => {
  assert.throws(
    () => new AgentRuntime({ ...config('gemini', 'unused'), provider: 'other' } as unknown as AgentConfig),
    /Unsupported model provider: other/,
  );
});

test('agent health and public config report DeepSeek selection without exposing credentials', async () => {
  await withMockedLiveBoundaries(async (helperPath) => {
    const settings = config('deepseek', helperPath);
    const runtime = {
      isRunning: false,
      mode: 'live',
      nativeState: 'stopped',
      stop: async () => undefined,
    } as unknown as AgentRuntime;
    const server = new AgentServer(settings, runtime);
    await server.listen();
    try {
      const address = (server as any).http.address() as { port: number };
      for (const path of ['/agent/health', '/agent/config']) {
        const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
        assert.equal(response.status, 200);
        const body = await response.json() as Record<string, unknown>;
        assert.equal(body.provider, 'deepseek');
        assert.equal(body.model, 'dummy-deepseek-model');
        assert.equal(body.dryRun, false);
        assert.equal(JSON.stringify(body).includes('dummy-deepseek-secret'), false, 'model is allowed; API key is not');
        assert.equal(Object.hasOwn(body, 'apiKey'), false);
        assert.equal(Object.hasOwn(body, 'deepseek'), false);
      }
    } finally {
      await server.close();
    }
  });
});

function runBenchmarkCli(directory: string, environment: Record<string, string>, extraArgs: string[] = []) {
  return spawnSync(process.execPath, [
    '--import', import.meta.resolve('tsx'), resolve('scripts/real-benchmark.ts'), ...extraArgs.length ? extraArgs : ['--mode=sequential'],
  ], {
    cwd: directory,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      NO_COLOR: '1',
      ...environment,
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

test('real benchmark CLI refuses dry-run before loading credentials or touching native/provider boundaries', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuebolt-benchmark-dry-run-refusal-'));
  try {
    const result = runBenchmarkCli(directory, { AGENT_DRY_RUN: 'true' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /must explicitly set AGENT_DRY_RUN=false/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('real benchmark CLI accepts DeepSeek selection and reaches native configuration validation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuebolt-benchmark-provider-deepseek-'));
  try {
    const result = runBenchmarkCli(directory, {
      AGENT_DRY_RUN: 'false',
      AGENT_PAIRING_CODE: '0123456789abcdef',
      AGENT_MODEL_PROVIDER: 'deepseek',
      DEEPSEEK_MODEL: 'deepseek-flash',
      DEEPSEEK_THINKING: 'disabled',
    });
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stderr, /Gemini-locked/, 'DeepSeek must no longer be locked out of the real benchmark');
    assert.match(result.stderr, /WINDOWS_AGENT_PATH is required/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('real benchmark CLI requires an explicit DeepSeek model and rejects mixed multi-step prompt modes', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuebolt-benchmark-deepseek-guards-'));
  const base: Record<string, string> = {
    AGENT_DRY_RUN: 'false',
    AGENT_PAIRING_CODE: '0123456789abcdef',
    AGENT_MODEL_PROVIDER: 'deepseek',
    DEEPSEEK_THINKING: 'disabled',
    DEEPSEEK_API_KEY: 'dummy-deepseek-secret',
    WINDOWS_AGENT_PATH: 'C:////cuebolt////native////WindowsAgent////publish////win-x64////Cuebolt.WindowsAgent.exe',
    AGENT_ALLOWED_TARGETS: 'One,Two,Plus',
    AGENT_REQUIRE_APPROVAL: 'false',
  };
  try {
    const missingModel = runBenchmarkCli(directory, base, ['--mode=sequential', '--allow-unattended-input']);
    assert.equal(missingModel.status, 1, missingModel.stderr);
    assert.match(missingModel.stderr, /DEEPSEEK_MODEL must be set explicitly/);
    assert.doesNotMatch(missingModel.stderr, /Gemini-locked/);

    const mixedMode = runBenchmarkCli(directory, {
      ...base,
      DEEPSEEK_MODEL: 'deepseek-flash',
      AGENT_MULTI_STEP: 'true',
    }, ['--mode=sequential', '--single-step', '--allow-unattended-input']);
    assert.equal(mixedMode.status, 1, mixedMode.stderr);
    if (process.platform === 'win32') {
      assert.match(mixedMode.stderr, /AGENT_MULTI_STEP=false/);
    } else {
      assert.match(mixedMode.stderr, /requires Windows/);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
