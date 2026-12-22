import { createHash } from 'node:crypto';
import type {
  ActionRoute,
  CommandDraft,
  ModelAdapter,
  ModelEvent,
  ModelInput,
} from '../src/engine/types';
import { DEFAULT_PROMPT_ELEMENT_LIMIT } from '../src/engine/perception';
import { completeCommandStream, measureElapsed, type CommandTiming } from '../src/engine/telemetry';
import { isAbortError } from '../src/engine/async';
import {
  CommandPlanner,
  commandSystemPrompt,
  encodeCommandMedia,
  type CommandMediaDecision,
  type CommandMediaMode,
} from './CommandPlanning';
import { CommandStreamParser, readSse } from './CommandStream';
import {
  accumulateProviderUsage,
  type DeepSeekReasoningEffort,
  type DeepSeekThinking,
  type ProviderPromptDiagnostic,
  type ProviderRequestAttempt,
  type ProviderRequestTiming,
  type ProviderUsage,
} from './ProviderTelemetry';

export type DeepSeekMediaMode = CommandMediaMode;
export type DeepSeekImageDetail = 'low' | 'high' | 'original' | 'auto';
export type DeepSeekUsage = ProviderUsage;
export type DeepSeekRequestAttempt = ProviderRequestAttempt;
export type DeepSeekRequestTiming = ProviderRequestTiming;
export type DeepSeekPromptDiagnostic = ProviderPromptDiagnostic;

export interface DeepSeekAdapterOptions {
  apiKey: string;
  /** Explicit user-selected model ID; no model alias is chosen by the adapter. */
  model: string;
  /** OpenAI-compatible base URL, normally https://api.deepseek.com. */
  baseUrl?: string;
  /** Explicit user-selected thinking toggle; provider defaults are not relied on. */
  thinking?: DeepSeekThinking;
  /** Required for enabled thinking; must be omitted for disabled thinking. */
  reasoningEffort?: DeepSeekReasoningEffort;
  /** Optional provider image processing detail; omitted means provider default. */
  imageDetail?: DeepSeekImageDetail;
  /** auto = UIA-first with generic vision triggers; always/never are explicit overrides. */
  mediaMode?: DeepSeekMediaMode;
  /** Optional max_tokens. If omitted, DeepSeek's documented model default applies. */
  maxOutputTokens?: number;
  /** Defaults to 50; production configuration accepts 40–60. */
  elementLimit?: number;
  /** Live executor allowlist, containing original UIA identities, not compact IDs. */
  allowedTargets?: readonly string[];
  /** Opt-in multi-object NDJSON output; default preserves one-next-action prompts. */
  multiStep?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  highResolutionNow?: () => number;
  logPrompts?: boolean;
  onPrompt?: (diagnostic: DeepSeekPromptDiagnostic) => void;
  onUsage?: (usage: DeepSeekUsage) => void;
  onTiming?: (timing: DeepSeekRequestTiming) => void;
}

const ENABLED_EFFORTS = new Set<DeepSeekReasoningEffort>(['low', 'high', 'max', 'minimal', 'medium', 'xhigh']);
const ALL_EFFORTS = new Set<DeepSeekReasoningEffort>(['none', ...ENABLED_EFFORTS]);
const IMAGE_DETAILS = new Set<DeepSeekImageDetail>(['low', 'high', 'original', 'auto']);

/** Convert only provider-reported numeric usage; omitted values remain unknown. */
export function deepSeekUsageFromResponse(usage: any): DeepSeekUsage | null {
  if (!usage || typeof usage !== 'object') return null;
  const details = usage.completion_tokens_details && typeof usage.completion_tokens_details === 'object'
    ? usage.completion_tokens_details
    : {};
  const promptDetails = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
    ? usage.prompt_tokens_details
    : {};
  const reasoning = details.reasoning_tokens;
  const converted: DeepSeekUsage = {
    provider: 'deepseek',
    thoughtsTokenCountDerived: reasoning === undefined ? null : false,
    reasoningTokensDerived: reasoning === undefined ? null : false,
  };
  const numbers: Array<[keyof DeepSeekUsage, unknown]> = [
    ['promptTokens', usage.prompt_tokens],
    ['promptTokenCount', usage.prompt_tokens],
    ['completionTokens', usage.completion_tokens],
    ['candidatesTokens', usage.completion_tokens],
    ['candidatesTokenCount', usage.completion_tokens],
    ['totalTokens', usage.total_tokens],
    ['totalTokenCount', usage.total_tokens],
    ['promptCacheHitTokens', usage.prompt_cache_hit_tokens],
    ['promptCacheMissTokens', usage.prompt_cache_miss_tokens],
    ['cachedContentTokens', usage.prompt_cache_hit_tokens],
    ['cachedTokens', promptDetails.cached_tokens],
    ['safetyTokens', details.safety_tokens],
  ];
  for (const [key, value] of numbers) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      (converted as Record<string, unknown>)[key] = value;
    }
  }
  // Keep raw null distinct from an omitted field. The aliases let existing
  // runtime dashboards show reasoning without confusing it with final content.
  if (reasoning !== undefined) {
    if (reasoning === null || (typeof reasoning === 'number' && Number.isFinite(reasoning))) {
      converted.reasoningTokens = reasoning;
      converted.thoughtsTokens = reasoning;
      converted.thoughtsTokenCount = reasoning;
    } else {
      converted.reasoningTokensDerived = null;
      converted.thoughtsTokenCountDerived = null;
    }
  }
  return converted;
}

/**
 * DeepSeek Chat Completions adapter. It shares the exact prompt/target safety
 * boundary with Gemini but has an independent OpenAI-compatible SSE transport.
 * Mocked tests of this class are not live-provider acceptance evidence.
 */
export class DeepSeekModelAdapter implements ModelAdapter {
  private readonly fetchImpl: typeof fetch;
  private readonly planner: CommandPlanner;
  private readonly now: () => number;
  private readonly maxOutputTokens?: number;
  private requestSequence = 0;

  constructor(private readonly options: DeepSeekAdapterOptions) {
    if (!options.apiKey?.trim()) throw new Error('DeepSeek API key is required');
    if (!options.model?.trim()) throw new Error('DeepSeek model is required; set DEEPSEEK_MODEL explicitly');
    if (!options.thinking) throw new Error('DeepSeek thinking must be explicitly enabled or disabled');
    if (options.reasoningEffort && !ALL_EFFORTS.has(options.reasoningEffort)) {
      throw new Error(`DeepSeek reasoningEffort is not supported: ${options.reasoningEffort}`);
    }
    if (options.thinking === 'enabled' && (!options.reasoningEffort || !ENABLED_EFFORTS.has(options.reasoningEffort))) {
      throw new Error('DeepSeek enabled thinking requires an explicit low, high, max, minimal, medium, or xhigh reasoningEffort');
    }
    if (options.thinking === 'disabled' && options.reasoningEffort !== undefined) {
      throw new Error('DeepSeek disabled thinking requires reasoningEffort to be omitted');
    }
    if (options.imageDetail && !IMAGE_DETAILS.has(options.imageDetail)) {
      throw new Error('DeepSeek imageDetail must be low, high, original, or auto');
    }
    this.maxOutputTokens = options.maxOutputTokens;
    if (this.maxOutputTokens !== undefined && (!Number.isInteger(this.maxOutputTokens) || this.maxOutputTokens < 1 || this.maxOutputTokens > 393_216)) {
      throw new Error('DeepSeek maxOutputTokens must be an integer from 1 to 393216');
    }
    const elementLimit = options.elementLimit ?? DEFAULT_PROMPT_ELEMENT_LIMIT;
    if (!Number.isInteger(elementLimit) || elementLimit < 40 || elementLimit > 60) {
      throw new Error('DeepSeek elementLimit must be an integer from 40 to 60');
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.planner = new CommandPlanner({
      allowedTargets: options.allowedTargets,
      elementLimit,
      highResolutionNow: options.highResolutionNow,
    });
    // Validate the endpoint at construction, before any live runtime starts.
    this.endpoint();
  }

  /** Interim-only candidate ranking; no provider request or execution occurs. */
  prewarm(input: ModelInput): void {
    if (input.intent.final || input.signal.aborted) return;
    try {
      this.planner.prewarm(input);
    } catch {
      // Pre-warming is an optimization. The final request remains authoritative.
    }
  }

  close(): void {
    this.planner.close();
  }

  async *stream(input: ModelInput): AsyncGenerator<ModelEvent> {
    const initialDecision = this.mediaDecision(input);
    let emittedExecutable = false;
    let escalateToVision = false;

    for await (const event of this.requestEvents(input, initialDecision)) {
      if (event.type === 'command') {
        const command = event.command;
        const visionSignal = command.type === 'need_vision';
        if (visionSignal && !initialDecision.includeMedia && !emittedExecutable && this.consumeVisionRetry(input)) {
          // Closing this iterator cancels the text response before one bounded
          // image pass. need_vision itself is never an executable action.
          escalateToVision = true;
          break;
        }
        if (command.type === 'need_vision') continue;
        emittedExecutable = true;
      }
      yield event;
    }

    if (escalateToVision && !input.signal.aborted) {
      const retryDecision = this.mediaDecision(input, true, true, true);
      for await (const event of this.requestEvents(input, retryDecision)) {
        if (event.type === 'command' && event.command.type === 'need_vision') continue;
        yield event;
      }
    }
    if (!input.signal.aborted) yield { type: 'done' };
  }

  private endpoint(): URL {
    const baseUrl = (this.options.baseUrl ?? 'https://api.deepseek.com').replace(/\/+$/, '');
    let endpoint: URL;
    try {
      endpoint = new URL(`${baseUrl}/chat/completions`);
    } catch {
      throw new Error('DeepSeek baseUrl must be a valid OpenAI-compatible base URL');
    }
    if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash || endpoint.search) {
      throw new Error('DeepSeek baseUrl must be an HTTP(S) origin without credentials, query, or fragment');
    }
    return endpoint;
  }

  private mediaDecision(
    input: ModelInput,
    forceVision = false,
    modelRequested = false,
    visionRetry = false,
  ): CommandMediaDecision {
    return this.planner.mediaDecision(
      input,
      this.options.mediaMode ?? 'auto',
      forceVision,
      modelRequested,
      visionRetry,
    );
  }

  private consumeVisionRetry(input: ModelInput): boolean {
    return this.planner.consumeVisionRetry(input, this.options.mediaMode ?? 'auto');
  }

  private async *requestEvents(
    input: ModelInput,
    decision: CommandMediaDecision,
  ): AsyncGenerator<ModelEvent> {
    const requestId = `deepseek-${++this.requestSequence}`;
    const model = this.options.model.trim();
    const { includeMedia, route } = decision;
    const prompt = this.planner.promptFor(input, includeMedia);
    const media = includeMedia ? encodeCommandMedia(input.frame, 'DeepSeek') : null;
    const mediaBytes = media ? Buffer.from(media.data, 'base64') : null;
    const endpoint = this.endpoint();
    const multiStep = input.multiStep ?? (this.options.multiStep === true);
    const userContent: unknown = media
      ? [
          { type: 'text', text: prompt.text },
          {
            type: 'image_url',
            image_url: {
              url: `data:${media.mimeType};base64,${media.data}`,
              ...(this.options.imageDetail ? { detail: this.options.imageDetail } : {}),
            },
          },
        ]
      : prompt.text;
    const reasoningEffort = this.options.thinking === 'enabled'
      ? this.options.reasoningEffort!
      : undefined;
    const body: Record<string, unknown> = {
      model,
      messages: [
        { role: 'system', content: commandSystemPrompt(true, multiStep) },
        { role: 'user', content: userContent },
      ],
      stream: true,
      stream_options: { include_usage: true },
      thinking: { type: this.options.thinking },
      // Disabled thinking deliberately omits this property rather than sending none.
      ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
      // JSON mode cannot represent multi-object NDJSON. In that mode the
      // shared strict parser validates every closed object locally instead.
      ...(!multiStep ? { response_format: { type: 'json_object' } } : {}),
      ...(this.maxOutputTokens !== undefined ? { max_tokens: this.maxOutputTokens } : {}),
    };
    const serializedBody = JSON.stringify(body);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: `Bearer ${this.options.apiKey}`,
    };

    const commandTimings: CommandTiming[] = [];
    const attempts: DeepSeekRequestAttempt[] = [];
    const logicalUsage: DeepSeekUsage = {};
    let hasLogicalUsage = false;
    const timing: DeepSeekRequestTiming = {
      provider: 'deepseek',
      requestId,
      model,
      route,
      startedAt: this.now(),
      promptBytes: Buffer.byteLength(prompt.text),
      promptSha256: createHash('sha256').update(prompt.text).digest('hex'),
      promptTargetCount: prompt.targetCount,
      promptEligibleCount: prompt.eligibleCount,
      promptOmittedCount: prompt.omittedCount,
      rankMs: prompt.rankMs,
      mediaIncluded: Boolean(media),
      ...(media && mediaBytes ? {
        mediaSha256: createHash('sha256').update(mediaBytes).digest('hex'),
        mediaBytes: mediaBytes.byteLength,
        mediaMimeType: media.mimeType,
      } : {}),
      needVision: decision.needVision,
      intentRequiresVision: decision.intentRequiresVision,
      visionReason: decision.reason,
      visionRetry: decision.visionRetry,
      priorityRequested: false,
      retryCount: 0,
      primaryAttempts: 0,
      fallbackUsed: false,
      fallbackModel: null,
      finalStatus: 'streaming',
      attempts,
      commandTimings,
      serverSideConversationStorage: false,
      streaming: true,
      thinking: this.options.thinking,
      reasoningEffort,
      imageDetail: this.options.imageDetail,
    };
    let finalStatus: DeepSeekRequestTiming['finalStatus'] = 'streaming';
    const publish = () => this.options.onTiming?.({
      ...timing,
      primaryAttempts: attempts.length,
      fallbackUsed: false,
      fallbackModel: null,
      finalStatus: finalStatus !== 'streaming'
        ? finalStatus
        : timing.streamCompletedAt !== undefined
          ? 'completed'
          : input.signal.aborted
            ? 'aborted'
            : timing.error ? 'error' : 'streaming',
      usage: hasLogicalUsage ? { ...logicalUsage } : undefined,
      attempts: attempts.map((attempt) => ({
        ...attempt,
        usage: attempt.usage ? { ...attempt.usage } : undefined,
      })),
      commandTimings: commandTimings.map((commandTiming) => ({ ...commandTiming })),
    });
    this.options.onPrompt?.({
      requestId,
      text: prompt.text,
      bytes: timing.promptBytes,
      sha256: timing.promptSha256,
      targetCount: prompt.targetCount,
      eligibleCount: prompt.eligibleCount,
      omittedCount: prompt.omittedCount,
      rankMs: prompt.rankMs,
    });
    if (this.options.logPrompts) console.log(`[deepseek prompt ${requestId}]\n${prompt.text}`);
    publish();

    const attempt: DeepSeekRequestAttempt = { attempt: 1, startedAt: this.now() };
    attempts.push(attempt);
    const parser = new CommandStreamParser({
      strict: true,
      strictProvider: 'DeepSeek',
      commandIdPrefix: 'deepseek',
    });
    const attemptCommandTimings: CommandTiming[] = [];
    let attemptUsage: DeepSeekUsage = {};
    let usageReported = false;
    let attemptCompleted = false;
    let receivedDone = false;
    let commandSequence = 0;
    let finalError: unknown;
    let rawContent = '';

    const reportUsage = () => {
      if (usageReported || !Object.keys(attemptUsage).length) return;
      usageReported = true;
      attempt.usage = { ...attemptUsage };
      accumulateProviderUsage(logicalUsage, attemptUsage);
      hasLogicalUsage = true;
      this.options.onUsage?.({ ...attemptUsage });
    };
    const dispatch = (draft: CommandDraft): ModelEvent => {
      const parsedAt = this.now();
      // Every DeepSeek command uses the strict compact contract and the same
      // exact prompted-ID resolver as Gemini; reasoning never reaches here.
      const command = this.planner.resolveCommand(draft, input, prompt);
      const commandIndex = commandSequence++;
      const commandTiming: CommandTiming = {
        streamId: input.streamId ?? requestId,
        requestId,
        commandIndex,
        multiStep,
        parsedAt,
      };
      commandTimings.push(commandTiming);
      attemptCommandTimings.push(commandTiming);
      const commandAt = this.now();
      if (attempt.firstCommandAt === undefined) attempt.firstCommandAt = commandAt;
      if (timing.firstCommandAt === undefined) {
        timing.firstCommandAt = commandAt;
        timing.timeToFirstCommandMs = measureElapsed(timing.startedAt, commandAt);
      }
      if (command.type === 'need_vision') timing.needVision = true;
      publish();
      return {
        type: 'command',
        command: {
          ...command,
          id: `${requestId}-command-${commandIndex + 1}`,
          route: route as ActionRoute,
          requestId,
          origin: 'model',
          timing: commandTiming,
        },
      };
    };

    try {
      const response = await this.fetchImpl(endpoint.toString(), {
        method: 'POST',
        headers,
        body: serializedBody,
        signal: input.signal,
      });
      attempt.httpStatus = response.status;
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 500);
        // Deliberately no retry: HTTP/rate-limit/server failures stay visible,
        // and a stream is never repeated after executable output may escape.
        throw new Error(`DeepSeek HTTP ${response.status}: ${detail}`);
      }
      if (!response.body) throw new Error('DeepSeek returned no response stream');
      for await (const event of readSse(response.body, { onDone: () => { receivedDone = true; } })) {
        if (input.signal.aborted) throw abortError(input.signal);
        const usage = deepSeekUsageFromResponse(event.usage);
        if (usage) {
          // Usage is cumulative for this HTTP attempt; report the latest once.
          attemptUsage = usage;
        }
        for (const choice of Array.isArray(event.choices) ? event.choices : []) {
          const delta = choice?.delta;
          if (!delta || typeof delta !== 'object') continue;
          const reasoning = delta.reasoning_content;
          if (reasoning !== undefined && reasoning !== null && typeof reasoning !== 'string') {
            throw new Error('DeepSeek reasoning_content must be text or null');
          }
          if (typeof reasoning === 'string' && reasoning.length > 0) {
            const reasoningAt = this.now();
            if (attempt.firstReasoningAt === undefined) attempt.firstReasoningAt = reasoningAt;
            if (timing.firstReasoningAt === undefined) timing.firstReasoningAt = reasoningAt;
            attempt.reasoningChars = (attempt.reasoningChars ?? 0) + reasoning.length;
            timing.reasoningChars = (timing.reasoningChars ?? 0) + reasoning.length;
            publish();
            // Do not yield or parse reasoning_content. It is not final intent,
            // executable content, or a provider TTFT measurement. Content in
            // the same delta is still handled independently below.
          }
          const content = delta.content;
          if (content !== undefined && content !== null && typeof content !== 'string') {
            throw new Error('DeepSeek content must be text or null');
          }
          if (typeof content !== 'string' || content.length === 0) continue;
          const tokenAt = this.now();
          if (attempt.firstTokenAt === undefined) attempt.firstTokenAt = tokenAt;
          if (timing.firstTokenAt === undefined) {
            timing.firstTokenAt = tokenAt;
            timing.ttftMs = measureElapsed(timing.startedAt, tokenAt);
          }
          publish();
          rawContent = (rawContent + content).slice(-4000);
          yield { type: 'delta', commandId: requestId, delta: content };
          // Dispatch each complete object immediately; EOF is not a prerequisite.
          for (const command of parser.push(content)) yield dispatch(command);
        }
      }
      if (input.signal.aborted) throw abortError(input.signal);
      if (!receivedDone) throw new Error('DeepSeek stream ended before [DONE]');
      for (const command of parser.flush()) yield dispatch(command);
      // Only a fully consumed, terminated, successfully parsed stream earns EOF.
      attemptCompleted = true;
      attempt.streamCompletedAt = this.now();
      timing.streamCompletedAt = attempt.streamCompletedAt;
      timing.streamDurationMs = measureElapsed(timing.startedAt, attempt.streamCompletedAt);
    } catch (error) {
      finalError = error;
      if (process.env.DEEPSEEK_DEBUG_RAW === '1') {
        console.error(`[deepseek raw ${requestId}]`, JSON.stringify(rawContent));
      }
      attempt.error = errorMessage(error).slice(0, 500);
      timing.error = attempt.error;
      throw error;
    } finally {
      reportUsage();
      if (attemptCompleted && attempt.streamCompletedAt !== undefined) {
        for (const commandTiming of attemptCommandTimings) {
          completeCommandStream(commandTiming, attempt.streamCompletedAt);
        }
      }
      finalStatus = attemptCompleted
        ? 'completed'
        : input.signal.aborted || isAbortError(finalError)
          ? 'aborted'
          : finalError || timing.error ? 'error' : 'aborted';
      publish();
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('DeepSeek request aborted');
  error.name = 'AbortError';
  return error;
}
