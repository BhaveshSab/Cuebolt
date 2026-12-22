import test from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkDryRunRequested, loadBenchmarkConfig, loadConfig, validateLiveConfig } from './config';

const ENV_KEYS = [
  'AGENT_DRY_RUN', 'AGENT_PAIRING_CODE', 'AGENT_PORT', 'AGENT_ALLOWED_TARGETS',
  'GEMINI_MODEL', 'GEMINI_MAX_OUTPUT_TOKENS', 'GEMINI_ELEMENT_LIMIT',
  'GEMINI_BASE_URL', 'GEMINI_REGION', 'GEMINI_VERTEX_PROJECT', 'GEMINI_VERTEX_LOCATION',
  'AGENT_MODEL_PROVIDER', 'AGENT_MULTI_STEP', 'AGENT_MIN_INFERENCE_INTERVAL_MS',
  'DEEPSEEK_API_KEY', 'DEEPSEEK_MODEL', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_THINKING',
  'DEEPSEEK_REASONING_EFFORT', 'DEEPSEEK_IMAGE_DETAIL', 'DEEPSEEK_MEDIA_MODE',
  'DEEPSEEK_MAX_OUTPUT_TOKENS', 'DEEPSEEK_ELEMENT_LIMIT', 'DEEPSEEK_LOG_PROMPTS',
  'NATIVE_POLL_INTERVAL_MS', 'NATIVE_FULL_UIA_TREE',
  'DEEPGRAM_ENDPOINTING_MS', 'DEEPGRAM_UTTERANCE_END_MS',
] as const;

function isolatedEnv(run: () => void): void {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.AGENT_DRY_RUN = 'true';
  try {
    run();
  } finally {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('real benchmark config remains live and retains the live pairing guard', () => {
  isolatedEnv(() => {
    process.env.AGENT_DRY_RUN = 'true';
    process.env.AGENT_PAIRING_CODE = '0123456789abcdef';
    assert.equal(loadBenchmarkConfig().dryRun, false);
    process.env.AGENT_PAIRING_CODE = 'short';
    assert.throws(() => loadBenchmarkConfig(), /Live mode requires an AGENT_PAIRING_CODE/);
  });
});

test('real benchmark CLI separately refuses explicit and default dry-run mode', () => {
  isolatedEnv(() => {
    process.env.AGENT_DRY_RUN = 'true';
    process.env.AGENT_PAIRING_CODE = '0123456789abcdef';
    assert.equal(benchmarkDryRunRequested(), true);
    assert.equal(loadBenchmarkConfig().dryRun, false, 'live validation still uses readConfig(false)');
    process.env.AGENT_DRY_RUN = 'false';
    assert.equal(benchmarkDryRunRequested(), false);
    delete process.env.AGENT_DRY_RUN;
    assert.equal(benchmarkDryRunRequested(), true, 'unset defaults to safe dry-run and must be explicit for the real CLI');
  });
});

test('unset or blank Gemini output tokens defer to the model adapter', () => {
  isolatedEnv(() => {
    assert.equal(loadConfig().gemini.maxOutputTokens, undefined);
    process.env.GEMINI_MAX_OUTPUT_TOKENS = '   ';
    assert.equal(loadConfig().gemini.maxOutputTokens, undefined);
    process.env.GEMINI_MAX_OUTPUT_TOKENS = '64';
    assert.equal(loadConfig().gemini.maxOutputTokens, 64);
    process.env.GEMINI_MAX_OUTPUT_TOKENS = '512';
    assert.equal(loadConfig().gemini.maxOutputTokens, 512);
  });
});

test('Vertex config uses documented global, multi-region, and standard regional hosts', () => {
  isolatedEnv(() => {
    process.env.GEMINI_VERTEX_PROJECT = 'example-project';
    process.env.GEMINI_VERTEX_LOCATION = 'asia-south1';
    assert.equal(loadConfig().gemini.baseUrl, 'https://asia-south1-aiplatform.googleapis.com');
    assert.equal(loadConfig().gemini.vertexLocation, 'asia-south1');
    process.env.GEMINI_VERTEX_LOCATION = 'us-central1';
    assert.equal(loadConfig().gemini.baseUrl, 'https://us-central1-aiplatform.googleapis.com');
    assert.equal(loadConfig().gemini.vertexLocation, 'us-central1');
    process.env.GEMINI_VERTEX_LOCATION = 'us';
    assert.equal(loadConfig().gemini.baseUrl, 'https://aiplatform.us.rep.googleapis.com');
    process.env.GEMINI_VERTEX_LOCATION = 'eu';
    assert.equal(loadConfig().gemini.baseUrl, 'https://aiplatform.eu.rep.googleapis.com');
    process.env.GEMINI_VERTEX_LOCATION = 'global';
    assert.equal(loadConfig().gemini.baseUrl, 'https://aiplatform.googleapis.com');
    process.env.GEMINI_VERTEX_LOCATION = '../invalid';
    assert.throws(() => loadConfig(), /valid lowercase region id/);
  });
});

test('AI Studio regional configuration fails closed instead of inventing a hostname', () => {
  isolatedEnv(() => {
    process.env.GEMINI_REGION = 'us';
    assert.throws(() => loadConfig(), /use GEMINI_BASE_URL/);
  });
});

test('Deepgram keeps endpointing configurable and bounds the utterance-end word gap', () => {
  isolatedEnv(() => {
    assert.equal(loadConfig().deepgram.endpointingMs, 300);
    assert.equal(loadConfig().deepgram.utteranceEndMs, 1000);
    process.env.DEEPGRAM_ENDPOINTING_MS = '450';
    process.env.DEEPGRAM_UTTERANCE_END_MS = '1500';
    assert.equal(loadConfig().deepgram.endpointingMs, 450);
    assert.equal(loadConfig().deepgram.utteranceEndMs, 1500);
    for (const value of ['999', '5001', '1.5', 'not-a-number']) {
      process.env.DEEPGRAM_UTTERANCE_END_MS = value;
      assert.throws(() => loadConfig(), /DEEPGRAM_UTTERANCE_END_MS must be an integer from 1000 to 5000/);
    }
  });
});

test('Gemini output-token and element-limit config reject out-of-range values', () => {
  isolatedEnv(() => {
    for (const value of ['0', '513', '1.5', 'not-a-number']) {
      process.env.GEMINI_MAX_OUTPUT_TOKENS = value;
      assert.throws(() => loadConfig(), /GEMINI_MAX_OUTPUT_TOKENS must be an integer from 1 to 512/);
    }
    delete process.env.GEMINI_MAX_OUTPUT_TOKENS;
    process.env.GEMINI_ELEMENT_LIMIT = '40';
    assert.equal(loadConfig().gemini.elementLimit, 40);
    process.env.GEMINI_ELEMENT_LIMIT = '60';
    assert.equal(loadConfig().gemini.elementLimit, 60);
    for (const value of ['39', '61', '1.5']) {
      process.env.GEMINI_ELEMENT_LIMIT = value;
      assert.throws(() => loadConfig(), /GEMINI_ELEMENT_LIMIT must be an integer from 40 to 60/);
    }
  });
});

test('DeepSeek model and thinking have no implicit live defaults', () => {
  isolatedEnv(() => {
    const config = loadConfig();
    assert.equal(config.provider, 'gemini');
    assert.equal(config.deepseek?.model, '');
    assert.equal(config.deepseek?.thinking, undefined);
    assert.equal(config.deepseek?.reasoningEffort, undefined);
    process.env.AGENT_MODEL_PROVIDER = 'deepseek';
    const missing = validateLiveConfig(loadConfig());
    assert.ok(missing.includes('DEEPSEEK_API_KEY'));
    assert.ok(missing.includes('DEEPSEEK_MODEL'));
    assert.ok(missing.includes('DEEPSEEK_THINKING (enabled or disabled)'));
    assert.equal(missing.some((value) => value.startsWith('GEMINI_')), false);
  });
});

test('DeepSeek explicit settings and shared runtime settings round-trip', () => {
  isolatedEnv(() => {
    process.env.AGENT_MODEL_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'secret';
    process.env.DEEPSEEK_MODEL = 'deepseek-user-choice';
    process.env.DEEPSEEK_THINKING = 'enabled';
    process.env.DEEPSEEK_REASONING_EFFORT = 'max';
    process.env.DEEPSEEK_IMAGE_DETAIL = 'low';
    process.env.DEEPSEEK_MAX_OUTPUT_TOKENS = '256';
    process.env.AGENT_MULTI_STEP = 'true';
    process.env.AGENT_MIN_INFERENCE_INTERVAL_MS = '125';
    const config = loadConfig();
    assert.equal(config.provider, 'deepseek');
    assert.equal(config.deepseek?.model, 'deepseek-user-choice');
    assert.equal(config.deepseek?.thinking, 'enabled');
    assert.equal(config.deepseek?.reasoningEffort, 'max');
    assert.equal(config.deepseek?.imageDetail, 'low');
    assert.equal(config.deepseek?.maxOutputTokens, 256);
    assert.deepEqual(config.runtime, {
      multiStep: true,
      minInferenceIntervalMs: 125,
      nativePollIntervalMs: 500,
      fullUiaTree: false,
    });
    assert.equal(validateLiveConfig(config).some((value) => value.startsWith('DEEPSEEK_')), false);
  });
});

test('DeepSeek thinking/effort combinations fail closed', () => {
  isolatedEnv(() => {
    process.env.DEEPSEEK_THINKING = 'enabled';
    process.env.DEEPSEEK_REASONING_EFFORT = 'none';
    assert.throws(() => loadConfig(), /cannot be combined/);
    process.env.DEEPSEEK_THINKING = 'disabled';
    process.env.DEEPSEEK_REASONING_EFFORT = 'high';
    assert.throws(() => loadConfig(), /disabled requires/);
    process.env.DEEPSEEK_REASONING_EFFORT = 'none';
    assert.throws(() => loadConfig(), /disabled requires.*unset/);
    delete process.env.DEEPSEEK_REASONING_EFFORT;
    assert.equal(loadConfig().deepseek?.reasoningEffort, undefined);
    process.env.AGENT_MODEL_PROVIDER = 'other';
    assert.throws(() => loadConfig(), /AGENT_MODEL_PROVIDER/);
  });
});
