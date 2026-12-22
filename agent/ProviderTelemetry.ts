import type { CommandTiming } from '../src/engine/telemetry';
import type { CommandRoute, CommandVisionReason } from './CommandPlanning';

export type ModelProvider = 'gemini' | 'deepseek';
export type DeepSeekThinking = 'enabled' | 'disabled';
export type DeepSeekReasoningEffort = 'none' | 'low' | 'high' | 'max' | 'minimal' | 'medium' | 'xhigh';

/**
 * Provider usage with historical Gemini/UI aliases retained for existing
 * consumers. DeepSeek-native fields are additive; missing values stay unknown.
 */
export interface ProviderUsage {
  provider?: ModelProvider;
  promptTokens?: number;
  cachedContentTokens?: number;
  candidatesTokens?: number;
  thoughtsTokens?: number | null;
  totalTokens?: number;
  /** Provider-native names are retained alongside the original UI aliases. */
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number | null;
  /** false = raw provider value (including zero/null); null = provider omitted it. */
  thoughtsTokenCountDerived?: boolean | null;
  totalTokenCount?: number;
  trafficType?: string;
  /** DeepSeek Chat Completions native usage fields. */
  completionTokens?: number;
  reasoningTokens?: number | null;
  reasoningTokensDerived?: boolean | null;
  promptCacheHitTokens?: number;
  promptCacheMissTokens?: number;
  cachedTokens?: number;
  safetyTokens?: number;
}

const USAGE_NUMBER_KEYS = [
  'promptTokens', 'cachedContentTokens', 'candidatesTokens', 'totalTokens',
  'promptTokenCount', 'candidatesTokenCount', 'totalTokenCount',
  'completionTokens', 'promptCacheHitTokens', 'promptCacheMissTokens', 'cachedTokens', 'safetyTokens',
] as const;

/** Add one provider attempt's usage without manufacturing missing values. */
export function accumulateProviderUsage(total: ProviderUsage, delta: ProviderUsage): ProviderUsage {
  for (const key of USAGE_NUMBER_KEYS) {
    const value = delta[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      total[key] = (total[key] ?? 0) + value;
    }
  }
  const hasThoughts = Object.hasOwn(delta, 'thoughtsTokenCount') || Object.hasOwn(delta, 'thoughtsTokens');
  const rawThoughts = delta.thoughtsTokenCount !== undefined ? delta.thoughtsTokenCount : delta.thoughtsTokens;
  const alreadyUnknown = total.thoughtsTokenCountDerived === null;
  if (!hasThoughts || delta.thoughtsTokenCountDerived === null) {
    // An omitted provider field is unknown, not zero. Once any attempt is
    // unknown, later numeric attempts cannot make the session total exact.
    delete total.thoughtsTokens;
    delete total.thoughtsTokenCount;
    total.thoughtsTokenCountDerived = null;
  } else if (rawThoughts === null) {
    total.thoughtsTokens = null;
    total.thoughtsTokenCount = null;
    total.thoughtsTokenCountDerived = alreadyUnknown ? null : false;
  } else if (typeof rawThoughts === 'number' && Number.isFinite(rawThoughts)) {
    if (!alreadyUnknown && total.thoughtsTokens !== null && total.thoughtsTokenCount !== null) {
      total.thoughtsTokens = (total.thoughtsTokens ?? 0) + rawThoughts;
      total.thoughtsTokenCount = (total.thoughtsTokenCount ?? 0) + rawThoughts;
      total.thoughtsTokenCountDerived = false;
    }
  }

  // Reasoning tokens are a DeepSeek-native measurement. Do not add an
  // unknown reasoning field to legacy Gemini-only aggregates.
  if (delta.provider === 'deepseek' || Object.hasOwn(delta, 'reasoningTokens') || Object.hasOwn(delta, 'reasoningTokensDerived')) {
    const hasReasoning = Object.hasOwn(delta, 'reasoningTokens');
    const rawReasoning = delta.reasoningTokens;
    const reasoningAlreadyUnknown = total.reasoningTokensDerived === null;
    if (!hasReasoning || delta.reasoningTokensDerived === null) {
      delete total.reasoningTokens;
      total.reasoningTokensDerived = null;
    } else if (rawReasoning === null) {
      total.reasoningTokens = null;
      total.reasoningTokensDerived = reasoningAlreadyUnknown ? null : false;
    } else if (typeof rawReasoning === 'number' && Number.isFinite(rawReasoning)) {
      if (!reasoningAlreadyUnknown && total.reasoningTokens !== null) {
        total.reasoningTokens = (total.reasoningTokens ?? 0) + rawReasoning;
        total.reasoningTokensDerived = false;
      }
    }
  }
  if (delta.provider) total.provider = delta.provider;
  if (delta.trafficType) total.trafficType = delta.trafficType;
  return total;
}

export interface ProviderRequestAttempt {
  attempt: number;
  startedAt: number;
  firstTokenAt?: number;
  /** First reasoning-only delta; never treated as executable content/TTFT. */
  firstReasoningAt?: number;
  reasoningChars?: number;
  firstCommandAt?: number;
  streamCompletedAt?: number;
  httpStatus?: number;
  usage?: ProviderUsage;
  error?: string;
}

export interface ProviderRequestTiming {
  /** Optional only for legacy callers/fixtures; real adapters always set it. */
  provider?: ModelProvider;
  /** Selected interactive provider; dry-run is excluded from live summaries. */
  runtimeProvider?: ModelProvider | 'dry-run';
  requestId: string;
  model: string;
  route: CommandRoute;
  startedAt: number;
  firstTokenAt?: number;
  /** Reasoning is counted/reported separately and is never parsed as a command. */
  firstReasoningAt?: number;
  reasoningChars?: number;
  firstCommandAt?: number;
  streamCompletedAt?: number;
  ttftMs?: number;
  timeToFirstCommandMs?: number;
  streamDurationMs?: number;
  promptBytes: number;
  promptSha256: string;
  promptTargetCount: number;
  promptEligibleCount: number;
  promptOmittedCount: number;
  rankMs: number;
  mediaIncluded: boolean;
  /** Hash/length of the exact encoded image attached to this request, when present. */
  mediaSha256?: string;
  mediaBytes?: number;
  mediaMimeType?: string;
  /** True when vision is included or required but unavailable/overridden. */
  needVision: boolean;
  /** Independent intent-only signal; use visionReason for UIA/model/mode causes. */
  intentRequiresVision: boolean;
  visionReason: CommandVisionReason;
  visionRetry: boolean;
  priorityRequested: boolean;
  usage?: ProviderUsage;
  error?: string;
  /** Number of fast retries after the initial HTTP attempt. */
  retryCount?: number;
  /** HTTP attempts made to the configured primary model (including retries). */
  primaryAttempts: number;
  /** No secondary-model fallback is configured; never infer one from retries. */
  fallbackUsed: boolean;
  fallbackModel: string | null;
  finalStatus: 'streaming' | 'completed' | 'error' | 'aborted';
  attempts?: ProviderRequestAttempt[];
  /** Trusted per-command parser/dispatch/ack timestamps for this logical stream. */
  commandTimings?: CommandTiming[];
  /** These adapters are stateless; no server-side conversation store is enabled. */
  serverSideConversationStorage?: false;
  streaming?: boolean;
  /** Explicit provider generation settings, recorded without secrets. */
  thinking?: DeepSeekThinking;
  reasoningEffort?: DeepSeekReasoningEffort;
  imageDetail?: 'low' | 'high' | 'original' | 'auto';
}

export interface ProviderPromptDiagnostic {
  requestId: string;
  text: string;
  bytes: number;
  sha256: string;
  targetCount: number;
  eligibleCount: number;
  omittedCount: number;
  rankMs: number;
}
