import 'dotenv/config';
import { existsSync } from 'node:fs';
import {
  isOfficialVertexHostname,
  type GeminiMediaMode,
  type GeminiMediaResolution,
  type GeminiThinkingLevel,
  type GeminiTransportMode,
} from './GeminiModelAdapter';
import type { DeepSeekImageDetail } from './DeepSeekModelAdapter';
import type {
  DeepSeekReasoningEffort,
  DeepSeekThinking,
  ModelProvider,
} from './ProviderTelemetry';

const THINKING_LEVELS: readonly GeminiThinkingLevel[] = ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'];
const MEDIA_RESOLUTIONS: readonly GeminiMediaResolution[] = [
  'MEDIA_RESOLUTION_UNSPECIFIED',
  'MEDIA_RESOLUTION_LOW',
  'MEDIA_RESOLUTION_MEDIUM',
  'MEDIA_RESOLUTION_HIGH',
];
const MEDIA_MODES: readonly GeminiMediaMode[] = ['auto', 'always', 'never'];
const TRANSPORT_MODES: readonly GeminiTransportMode[] = ['http2', 'fetch'];
const MODEL_PROVIDERS: readonly ModelProvider[] = ['gemini', 'deepseek'];
const DEEPSEEK_THINKING_MODES: readonly DeepSeekThinking[] = ['enabled', 'disabled'];
const DEEPSEEK_REASONING_EFFORTS: readonly DeepSeekReasoningEffort[] = [
  'none', 'low', 'high', 'max', 'minimal', 'medium', 'xhigh',
];
const DEEPSEEK_IMAGE_DETAILS: readonly DeepSeekImageDetail[] = ['low', 'high', 'original', 'auto'];

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return !['0', 'false', 'no', 'off'].includes(value.toLowerCase());
}

function number(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function enumValue<T extends string>(value: string | undefined, allowed: readonly T[], name: string): T | undefined {
  const normalized = value?.trim().toUpperCase();
  if (!normalized) return undefined;
  if (!allowed.includes(normalized as T)) throw new Error(`${name} must be one of: ${allowed.join(', ')}`);
  return normalized as T;
}

function lowerEnumValue<T extends string>(value: string | undefined, allowed: readonly T[], name: string, fallback: T): T {
  const normalized = (value?.trim() || fallback).toLowerCase() as T;
  if (!allowed.includes(normalized)) throw new Error(`${name} must be one of: ${allowed.join(', ')}`);
  return normalized;
}

function optionalLowerEnumValue<T extends string>(value: string | undefined, allowed: readonly T[], name: string): T | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (!allowed.includes(normalized as T)) throw new Error(`${name} must be one of: ${allowed.join(', ')}`);
  return normalized as T;
}

function boundedInteger(value: string | undefined, fallback: number, minimum: number, maximum: number, name: string): number {
  if (value === undefined || !value.trim()) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

function geminiBaseUrl(): string {
  const explicit = process.env.GEMINI_BASE_URL?.trim();
  if (explicit) return explicit.replace(/\/$/, '');
  const region = (process.env.GEMINI_VERTEX_LOCATION ?? process.env.GEMINI_REGION ?? 'global').trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(region)) {
    throw new Error('Gemini region/location must be a valid lowercase region id');
  }
  if (process.env.GEMINI_VERTEX_PROJECT?.trim()) {
    if (region === 'global') return 'https://aiplatform.googleapis.com';
    if (region === 'us' || region === 'eu') return `https://aiplatform.${region}.rep.googleapis.com`;
    // Standard Vertex regional endpoints use REGION-aiplatform.googleapis.com.
    return `https://${region}-aiplatform.googleapis.com`;
  }
  // No official AI Studio regional hostname was established for this adapter.
  // Do not invent one; an explicit base URL is required for a regional provider.
  if (region !== 'global') {
    throw new Error('GEMINI_REGION is only supported as global for AI Studio; use GEMINI_BASE_URL for an explicit regional/provider endpoint');
  }
  return 'https://generativelanguage.googleapis.com';
}

export interface AgentConfig {
  host: string;
  port: number;
  dryRun: boolean;
  pairingCode: string;
  serveConsole: boolean;
  iceServers: RTCIceServer[];
  /** Optional only for legacy hand-built fixtures; env loading always sets it. */
  provider?: ModelProvider;
  /** Shared interactive runtime settings; legacy fixtures fall back to gemini fields. */
  runtime?: {
    multiStep: boolean;
    minInferenceIntervalMs: number;
    nativePollIntervalMs: number;
    fullUiaTree: boolean;
  };
  gemini: {
    apiKey: string;
    model: string;
    cachedContent?: string;
    thinkingBudget?: number;
    thinkingLevel?: GeminiThinkingLevel;
    mediaResolution?: GeminiMediaResolution;
    mediaMode?: GeminiMediaMode;
    maxOutputTokens?: number;
    elementLimit?: number;
    transport?: GeminiTransportMode;
    priorityPayGo?: boolean;
    priorityOnly?: boolean;
    accessToken?: string;
    vertexProject?: string;
    vertexLocation?: string;
    logPrompts?: boolean;
    /** Opt-in NDJSON mode for the real streamed benchmark; default false. */
    multiStep?: boolean;
    retryBackoffMs?: number;
    minInferenceIntervalMs?: number;
    nativePollIntervalMs?: number;
    fullUiaTree?: boolean;
    baseUrl: string;
  };
  /** Separate provider settings; never reused as Gemini credentials or evidence. */
  deepseek?: {
    apiKey: string;
    model: string;
    baseUrl: string;
    thinking?: DeepSeekThinking;
    reasoningEffort?: DeepSeekReasoningEffort;
    imageDetail?: DeepSeekImageDetail;
    mediaMode?: GeminiMediaMode;
    maxOutputTokens?: number;
    elementLimit?: number;
    logPrompts?: boolean;
  };
  deepgram: {
    apiKey: string;
    model: string;
    endpointingMs: number;
    utteranceEndMs: number;
  };
  windowsAgentPath: string;
  allowedTargets: string[];
  requireApproval: boolean;
}

function iceServers(): RTCIceServer[] {
  const raw = process.env.AGENT_ICE_SERVERS;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as RTCIceServer[];
    if (!Array.isArray(parsed)) throw new Error('not an array');
    return parsed;
  } catch {
    throw new Error('AGENT_ICE_SERVERS must be a JSON array of RTCIceServer objects');
  }
}

export function selectedProvider(config: AgentConfig): ModelProvider {
  const provider = config.provider ?? 'gemini';
  if (provider !== 'gemini' && provider !== 'deepseek') {
    throw new Error(`Unsupported model provider: ${String(provider)}`);
  }
  return provider;
}

export function selectedModel(config: AgentConfig): string {
  return selectedProvider(config) === 'deepseek'
    ? (config.deepseek?.model ?? '')
    : config.gemini.model;
}

export function providerRuntimeSettings(config: AgentConfig): NonNullable<AgentConfig['runtime']> {
  return config.runtime ?? {
    multiStep: config.gemini.multiStep === true,
    minInferenceIntervalMs: config.gemini.minInferenceIntervalMs ?? 500,
    nativePollIntervalMs: config.gemini.nativePollIntervalMs ?? 500,
    fullUiaTree: config.gemini.fullUiaTree === true,
  };
}

export function loadConfig(): AgentConfig {
  return readConfig(bool(process.env.AGENT_DRY_RUN, true));
}

/**
 * Load settings for the standalone real native benchmark. This is deliberately
 * live-mode configuration: a dry-run environment must never be mistaken for a
 * real provider/native measurement. The host's live pairing guard remains in
 * force even though this CLI does not open a browser console.
 */
export function loadBenchmarkConfig(): AgentConfig {
  return readConfig(false);
}

/** Separate CLI gate: loading live settings must not silently accept dry-run. */
export function benchmarkDryRunRequested(): boolean {
  return bool(process.env.AGENT_DRY_RUN, true);
}

function readConfig(dryRun: boolean): AgentConfig {
  const pairingCode = process.env.AGENT_PAIRING_CODE ?? '';
  if (!dryRun && pairingCode.length < 16) {
    throw new Error('Live mode requires an AGENT_PAIRING_CODE of at least 16 characters. The host refuses weak or unauthenticated live control.');
  }
  const allowedTargets = (process.env.AGENT_ALLOWED_TARGETS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (allowedTargets.length > 64 || new Set(allowedTargets).size !== allowedTargets.length || allowedTargets.some((target) => target.length > 128 || /[\r\n\0]/.test(target))) {
    throw new Error('AGENT_ALLOWED_TARGETS must contain at most 64 unique, single-line targets of at most 128 characters');
  }
  const port = number(process.env.AGENT_PORT, 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('AGENT_PORT must be an integer from 1 to 65535');
  const provider = lowerEnumValue(process.env.AGENT_MODEL_PROVIDER, MODEL_PROVIDERS, 'AGENT_MODEL_PROVIDER', 'gemini');
  const legacyMultiStep = bool(process.env.GEMINI_MULTI_STEP, false);
  const runtime = {
    multiStep: bool(process.env.AGENT_MULTI_STEP, legacyMultiStep),
    minInferenceIntervalMs: boundedInteger(
      process.env.AGENT_MIN_INFERENCE_INTERVAL_MS ?? process.env.GEMINI_MIN_INFERENCE_INTERVAL_MS,
      500,
      0,
      60_000,
      'AGENT_MIN_INFERENCE_INTERVAL_MS',
    ),
    nativePollIntervalMs: boundedInteger(process.env.NATIVE_POLL_INTERVAL_MS, 500, 50, 60_000, 'NATIVE_POLL_INTERVAL_MS'),
    fullUiaTree: bool(process.env.NATIVE_FULL_UIA_TREE, false),
  };
  const deepseekThinking = optionalLowerEnumValue(process.env.DEEPSEEK_THINKING, DEEPSEEK_THINKING_MODES, 'DEEPSEEK_THINKING');
  const deepseekReasoningEffort = optionalLowerEnumValue(process.env.DEEPSEEK_REASONING_EFFORT, DEEPSEEK_REASONING_EFFORTS, 'DEEPSEEK_REASONING_EFFORT');
  if (deepseekThinking === 'enabled' && deepseekReasoningEffort === 'none') {
    throw new Error('DEEPSEEK_REASONING_EFFORT=none cannot be combined with DEEPSEEK_THINKING=enabled');
  }
  if (deepseekThinking === 'disabled' && deepseekReasoningEffort !== undefined) {
    throw new Error('DEEPSEEK_THINKING=disabled requires DEEPSEEK_REASONING_EFFORT to be unset so reasoning_effort is omitted');
  }
  return {
    host: process.env.AGENT_HOST ?? '127.0.0.1',
    port,
    dryRun,
    pairingCode,
    serveConsole: bool(process.env.AGENT_SERVE_CONSOLE, true),
    iceServers: iceServers(),
    provider,
    runtime,
    gemini: {
      apiKey: process.env.GEMINI_API_KEY ?? '',
      model: process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite',
      cachedContent: process.env.GEMINI_CACHE_NAME || undefined,
      thinkingBudget: process.env.GEMINI_THINKING_BUDGET === undefined
        ? undefined
        : number(process.env.GEMINI_THINKING_BUDGET, 0),
      thinkingLevel: enumValue(process.env.GEMINI_THINKING_LEVEL, THINKING_LEVELS, 'GEMINI_THINKING_LEVEL'),
      mediaResolution: enumValue(process.env.GEMINI_MEDIA_RESOLUTION, MEDIA_RESOLUTIONS, 'GEMINI_MEDIA_RESOLUTION'),
      mediaMode: lowerEnumValue(process.env.GEMINI_MEDIA_MODE, MEDIA_MODES, 'GEMINI_MEDIA_MODE', 'auto'),
      maxOutputTokens: process.env.GEMINI_MAX_OUTPUT_TOKENS === undefined || !process.env.GEMINI_MAX_OUTPUT_TOKENS.trim()
        ? undefined
        : boundedInteger(process.env.GEMINI_MAX_OUTPUT_TOKENS, 48, 1, 512, 'GEMINI_MAX_OUTPUT_TOKENS'),
      elementLimit: boundedInteger(process.env.GEMINI_ELEMENT_LIMIT, 50, 40, 60, 'GEMINI_ELEMENT_LIMIT'),
      transport: lowerEnumValue(process.env.GEMINI_TRANSPORT, TRANSPORT_MODES, 'GEMINI_TRANSPORT', 'http2'),
      priorityPayGo: bool(process.env.GEMINI_PRIORITY_PAYGO, false),
      priorityOnly: bool(process.env.GEMINI_PRIORITY_ONLY, false),
      accessToken: process.env.GEMINI_VERTEX_ACCESS_TOKEN || undefined,
      vertexProject: process.env.GEMINI_VERTEX_PROJECT?.trim() || undefined,
      vertexLocation: (process.env.GEMINI_VERTEX_LOCATION ?? process.env.GEMINI_REGION)?.trim().toLowerCase() || undefined,
      logPrompts: bool(process.env.GEMINI_LOG_PROMPTS, false),
      multiStep: bool(process.env.GEMINI_MULTI_STEP, false),
      retryBackoffMs: boundedInteger(process.env.GEMINI_RETRY_BACKOFF_MS, 50, 0, 1000, 'GEMINI_RETRY_BACKOFF_MS'),
      minInferenceIntervalMs: boundedInteger(process.env.GEMINI_MIN_INFERENCE_INTERVAL_MS, 500, 0, 60_000, 'GEMINI_MIN_INFERENCE_INTERVAL_MS'),
      nativePollIntervalMs: boundedInteger(process.env.NATIVE_POLL_INTERVAL_MS, 500, 50, 60_000, 'NATIVE_POLL_INTERVAL_MS'),
      fullUiaTree: bool(process.env.NATIVE_FULL_UIA_TREE, false),
      baseUrl: geminiBaseUrl(),
    },
    deepseek: {
      apiKey: process.env.DEEPSEEK_API_KEY ?? '',
      // Deliberately no model or thinking default: the user selects both.
      model: process.env.DEEPSEEK_MODEL?.trim() ?? '',
      baseUrl: (process.env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com').replace(/\/+$/, ''),
      thinking: deepseekThinking,
      reasoningEffort: deepseekReasoningEffort,
      imageDetail: optionalLowerEnumValue(process.env.DEEPSEEK_IMAGE_DETAIL, DEEPSEEK_IMAGE_DETAILS, 'DEEPSEEK_IMAGE_DETAIL'),
      mediaMode: lowerEnumValue(process.env.DEEPSEEK_MEDIA_MODE, MEDIA_MODES, 'DEEPSEEK_MEDIA_MODE', 'auto'),
      maxOutputTokens: process.env.DEEPSEEK_MAX_OUTPUT_TOKENS === undefined || !process.env.DEEPSEEK_MAX_OUTPUT_TOKENS.trim()
        ? undefined
        : boundedInteger(process.env.DEEPSEEK_MAX_OUTPUT_TOKENS, 512, 1, 393_216, 'DEEPSEEK_MAX_OUTPUT_TOKENS'),
      elementLimit: boundedInteger(process.env.DEEPSEEK_ELEMENT_LIMIT, 50, 40, 60, 'DEEPSEEK_ELEMENT_LIMIT'),
      logPrompts: bool(process.env.DEEPSEEK_LOG_PROMPTS, false),
    },
    deepgram: {
      apiKey: process.env.DEEPGRAM_API_KEY ?? '',
      model: process.env.DEEPGRAM_MODEL ?? 'nova-3',
      endpointingMs: number(process.env.DEEPGRAM_ENDPOINTING_MS, 300),
      utteranceEndMs: boundedInteger(process.env.DEEPGRAM_UTTERANCE_END_MS, 1000, 1000, 5000, 'DEEPGRAM_UTTERANCE_END_MS'),
    },
    windowsAgentPath: process.env.WINDOWS_AGENT_PATH ?? '',
    allowedTargets,
    requireApproval: bool(process.env.AGENT_REQUIRE_APPROVAL, true),
  };
}

function isOfficialVertexBaseUrl(baseUrl: string): boolean {
  try {
    return isOfficialVertexHostname(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

export function validateLiveConfig(config: AgentConfig): string[] {
  const missing: string[] = [];
  if (selectedProvider(config) === 'deepseek') {
    const deepseek = config.deepseek;
    if (!deepseek?.apiKey) missing.push('DEEPSEEK_API_KEY');
    if (!deepseek?.model) missing.push('DEEPSEEK_MODEL');
    if (!deepseek?.thinking) missing.push('DEEPSEEK_THINKING (enabled or disabled)');
    if (deepseek?.thinking === 'enabled' && !deepseek.reasoningEffort) {
      missing.push('DEEPSEEK_REASONING_EFFORT (required when thinking is enabled)');
    }
    if (deepseek?.thinking === 'enabled' && deepseek.reasoningEffort === 'none') {
      missing.push('DEEPSEEK_REASONING_EFFORT (none cannot enable thinking)');
    }
    if (deepseek?.thinking === 'disabled' && deepseek.reasoningEffort !== undefined) {
      missing.push('DEEPSEEK_REASONING_EFFORT (must be unset when thinking is disabled)');
    }
  } else {
    if (!config.gemini.apiKey && !config.gemini.accessToken) missing.push('GEMINI_API_KEY or GEMINI_VERTEX_ACCESS_TOKEN');
    if (!config.gemini.model) missing.push('GEMINI_MODEL');
    const officialVertex = isOfficialVertexBaseUrl(config.gemini.baseUrl);
    if (officialVertex && !config.gemini.vertexProject) missing.push('GEMINI_VERTEX_PROJECT');
    if (officialVertex && !config.gemini.accessToken) missing.push('GEMINI_VERTEX_ACCESS_TOKEN (required by the official Vertex endpoint)');
  }
  if (!config.deepgram.apiKey) missing.push('DEEPGRAM_API_KEY');
  if (process.platform !== 'win32') missing.push('Windows host (current platform is not win32)');
  if (!config.windowsAgentPath) missing.push('WINDOWS_AGENT_PATH');
  else if (process.platform === 'win32' && !existsSync(config.windowsAgentPath)) missing.push('WINDOWS_AGENT_PATH (file not found)');
  if (!config.allowedTargets.length) missing.push('AGENT_ALLOWED_TARGETS (comma-separated allowlist)');
  return missing;
}
