import 'dotenv/config';
import { existsSync } from 'node:fs';
import type { GeminiMediaResolution, GeminiThinkingLevel } from './GeminiModelAdapter';

const THINKING_LEVELS: readonly GeminiThinkingLevel[] = ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'];
const MEDIA_RESOLUTIONS: readonly GeminiMediaResolution[] = [
  'MEDIA_RESOLUTION_UNSPECIFIED',
  'MEDIA_RESOLUTION_LOW',
  'MEDIA_RESOLUTION_MEDIUM',
  'MEDIA_RESOLUTION_HIGH',
];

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

export interface AgentConfig {
  host: string;
  port: number;
  dryRun: boolean;
  pairingCode: string;
  serveConsole: boolean;
  iceServers: RTCIceServer[];
  gemini: {
    apiKey: string;
    model: string;
    cachedContent?: string;
    thinkingBudget?: number;
    thinkingLevel?: GeminiThinkingLevel;
    mediaResolution?: GeminiMediaResolution;
    baseUrl: string;
  };
  deepgram: {
    apiKey: string;
    model: string;
    endpointingMs: number;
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

export function loadConfig(): AgentConfig {
  const dryRun = bool(process.env.AGENT_DRY_RUN, true);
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
  return {
    host: process.env.AGENT_HOST ?? '127.0.0.1',
    port,
    dryRun,
    pairingCode,
    serveConsole: bool(process.env.AGENT_SERVE_CONSOLE, true),
    iceServers: iceServers(),
    gemini: {
      apiKey: process.env.GEMINI_API_KEY ?? '',
      model: process.env.GEMINI_MODEL ?? '',
      cachedContent: process.env.GEMINI_CACHE_NAME || undefined,
      thinkingBudget: process.env.GEMINI_THINKING_BUDGET === undefined
        ? undefined
        : number(process.env.GEMINI_THINKING_BUDGET, 0),
      thinkingLevel: enumValue(process.env.GEMINI_THINKING_LEVEL, THINKING_LEVELS, 'GEMINI_THINKING_LEVEL'),
      mediaResolution: enumValue(process.env.GEMINI_MEDIA_RESOLUTION, MEDIA_RESOLUTIONS, 'GEMINI_MEDIA_RESOLUTION'),
      baseUrl: (process.env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com').replace(/\/$/, ''),
    },
    deepgram: {
      apiKey: process.env.DEEPGRAM_API_KEY ?? '',
      model: process.env.DEEPGRAM_MODEL ?? 'nova-3',
      endpointingMs: number(process.env.DEEPGRAM_ENDPOINTING_MS, 300),
    },
    windowsAgentPath: process.env.WINDOWS_AGENT_PATH ?? '',
    allowedTargets,
    requireApproval: bool(process.env.AGENT_REQUIRE_APPROVAL, true),
  };
}

export function validateLiveConfig(config: AgentConfig): string[] {
  const missing: string[] = [];
  if (!config.gemini.apiKey) missing.push('GEMINI_API_KEY');
  if (!config.gemini.model) missing.push('GEMINI_MODEL');
  if (!config.deepgram.apiKey) missing.push('DEEPGRAM_API_KEY');
  if (process.platform !== 'win32') missing.push('Windows host (current platform is not win32)');
  if (!config.windowsAgentPath) missing.push('WINDOWS_AGENT_PATH');
  else if (process.platform === 'win32' && !existsSync(config.windowsAgentPath)) missing.push('WINDOWS_AGENT_PATH (file not found)');
  if (!config.allowedTargets.length) missing.push('AGENT_ALLOWED_TARGETS (comma-separated allowlist)');
  return missing;
}
