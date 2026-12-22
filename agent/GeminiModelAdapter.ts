import { createHash } from 'node:crypto';
import type {
  ActionRoute,
  CommandDraft,
  ModelAdapter,
  ModelEvent,
  ModelInput,
} from '../src/engine/types';
import { DEFAULT_PROMPT_ELEMENT_LIMIT } from '../src/engine/perception';
import {
  CommandPlanner,
  commandSystemPrompt,
  encodeCommandMedia,
  type CommandMediaDecision,
  type CommandMediaMode,
  type CommandPromptBuild,
  type CommandRoute,
  type CommandVisionReason,
} from './CommandPlanning';
import { PersistentHttp2Transport } from './PersistentHttp2Transport';
import { completeCommandStream, measureElapsed, type CommandTiming } from '../src/engine/telemetry';
import { abortableDelay, isAbortError } from '../src/engine/async';
import { CommandStreamParser, readSse } from './CommandStream';
import {
  accumulateProviderUsage,
  type ProviderRequestAttempt,
  type ProviderRequestTiming,
  type ProviderUsage,
} from './ProviderTelemetry';

export { CommandStreamParser, parseCommand, readSse } from './CommandStream';
export type { CommandParseOptions } from './CommandStream';

export type GeminiThinkingLevel = 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';
export type GeminiMediaResolution = 'MEDIA_RESOLUTION_UNSPECIFIED' | 'MEDIA_RESOLUTION_LOW' | 'MEDIA_RESOLUTION_MEDIUM' | 'MEDIA_RESOLUTION_HIGH';
export type GeminiMediaMode = CommandMediaMode;
export type GeminiTransportMode = 'http2' | 'fetch';

/** Automatic defaults for exact models in the current GenerateContent thinking table. */
const GEMINI_3_DEFAULT_THINKING: Readonly<Record<string, GeminiThinkingLevel>> = {
  'gemini-3.8-flash': 'LOW',
  'gemini-3.6-flash': 'MINIMAL',
  'gemini-3.5-flash-lite': 'MINIMAL',
  'gemini-3.1-pro-preview': 'LOW',
  'gemini-3.1-flash-lite': 'MINIMAL',
  'gemini-3.1-flash-lite-image': 'MINIMAL',
  'gemini-3-flash-preview': 'MINIMAL',
  'gemini-3-pro-preview': 'LOW',
};

function stripModelsPrefix(model: string): string {
  return model.replace(/^models\//i, '');
}

function normalizedModelId(model: string): string {
  return stripModelsPrefix(model).toLowerCase();
}

/** Official Vertex global, multi-region, and standard regional host forms. */
export function isOfficialVertexHostname(value: string): boolean {
  const hostname = value.toLowerCase();
  if (hostname === 'aiplatform.googleapis.com' || /^aiplatform\.(?:us|eu)\.rep\.googleapis\.com$/.test(hostname)) return true;
  const regional = hostname.match(/^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)-aiplatform\.googleapis\.com$/);
  // us/eu are multi-region codes, not standard regional host prefixes.
  return Boolean(regional && !['us', 'eu', 'global'].includes(regional[1]));
}

export function vertexLocationFromHostname(value: string): string | undefined {
  const hostname = value.toLowerCase();
  if (hostname === 'aiplatform.googleapis.com') return 'global';
  const multiRegion = hostname.match(/^aiplatform\.(us|eu)\.rep\.googleapis\.com$/);
  if (multiRegion) return multiRegion[1];
  const regional = hostname.match(/^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)-aiplatform\.googleapis\.com$/)?.[1];
  return regional && !['us', 'eu', 'global'].includes(regional) ? regional : undefined;
}

export function isGemini3Model(model: string): boolean {
  return /^gemini-3(?:\.|-|$)/i.test(stripModelsPrefix(model));
}

function defaultThinkingLevel(model: string): GeminiThinkingLevel | undefined {
  return GEMINI_3_DEFAULT_THINKING[normalizedModelId(model)];
}

export type GeminiUsage = ProviderUsage;
export type GeminiRequestAttempt = ProviderRequestAttempt;
export type GeminiRequestTiming = ProviderRequestTiming;
export type GeminiRoute = CommandRoute;
export type GeminiVisionReason = CommandVisionReason;
type MediaDecision = CommandMediaDecision;

/** Backwards-compatible name; the implementation is provider-neutral. */
export function accumulateGeminiUsage(total: GeminiUsage, delta: GeminiUsage): GeminiUsage {
  return accumulateProviderUsage(total, delta);
}

export interface GeminiPromptDiagnostic {
  requestId: string;
  text: string;
  bytes: number;
  sha256: string;
  targetCount: number;
  eligibleCount: number;
  omittedCount: number;
  rankMs: number;
}

export interface GeminiAdapterOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  cachedContent?: string;
  /** Used only when no thinkingLevel applies; never sent for Gemini 3. */
  thinkingBudget?: number;
  /** Gemini 3.x-only override; rejected for other families and takes precedence over budget. */
  thinkingLevel?: GeminiThinkingLevel;
  /** Defaults to LOW on Gemini 3 when an image is actually attached. */
  mediaResolution?: GeminiMediaResolution;
  /** auto = UIA-first with generic vision triggers; always/never are explicit overrides. */
  mediaMode?: GeminiMediaMode;
  /** Flash Lite defaults to 48 and is hard-capped at 64; other models retain 512. */
  maxOutputTokens?: number;
  /** Defaults to 50; production configuration accepts 40–60. */
  elementLimit?: number;
  /** Defaults to persistent HTTP/2; fetch is available for proxies/older runtimes. */
  transport?: GeminiTransportMode;
  /** Optional Vertex Priority PayGo headers; disabled by default because it costs more. */
  priorityPayGo?: boolean;
  priorityOnly?: boolean;
  /** Optional Vertex OAuth bearer token; API-key auth remains the default. */
  accessToken?: string;
  vertexProject?: string;
  vertexLocation?: string;
  /** Live executor allowlist, containing original UIA identities, not compact IDs. */
  allowedTargets?: readonly string[];
  /** Opt-in multi-object NDJSON output; default preserves one-next-action prompts. */
  multiStep?: boolean;
  /** Backoff before the single retry of an HTTP 503 UNAVAILABLE response. */
  retryBackoffMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  highResolutionNow?: () => number;
  logPrompts?: boolean;
  onPrompt?: (diagnostic: GeminiPromptDiagnostic) => void;
  onUsage?: (usage: GeminiUsage) => void;
  onTiming?: (timing: GeminiRequestTiming) => void;
}

function strictResponseSchema(targetIds: readonly string[]): Record<string, unknown> {
  const branch = (
    op: string,
    properties: Record<string, unknown>,
    required: string[],
    propertyOrdering: string[],
  ) => ({
    type: 'object',
    properties: {
      op: { type: 'string', enum: [op] },
      ...properties,
    },
    required,
    additionalProperties: false,
    propertyOrdering,
  });
  const branches: Record<string, unknown>[] = [];
  if (targetIds.length > 0) {
    branches.push(branch('click', {
      id: {
        type: 'string',
        enum: [...targetIds],
        description: 'Exact opaque id copied from one supplied target line; never an inferred ordinal, line number, label, or different identity.',
      },
    }, ['op', 'id'], ['op', 'id']));
  }
  branches.push(
    branch('wait', {
      text: { type: 'string', description: 'Optional wait duration in milliseconds.' },
    }, ['op'], ['op', 'text']),
    branch('screenshot', {}, ['op'], ['op']),
    branch('need_vision', {}, ['op'], ['op']),
  );
  // No sibling type: Gemini documents that anyOf beside type is not enforced.
  return { anyOf: branches };
}

type PromptBuild = CommandPromptBuild;

export class GeminiModelAdapter implements ModelAdapter {
  private readonly fetchImpl?: typeof fetch;
  private readonly http2 = new PersistentHttp2Transport();
  private readonly now: () => number;
  private readonly maxOutputTokens: number;
  private readonly retryBackoffMs: number;
  private readonly planner: CommandPlanner;
  private requestSequence = 0;

  constructor(private readonly options: GeminiAdapterOptions) {
    if (!options.apiKey && !options.accessToken) throw new Error('Gemini API key or access token is required');
    if (!options.model) throw new Error('Gemini model is required');
    if (options.thinkingLevel && !isGemini3Model(options.model)) {
      throw new Error('Gemini thinkingLevel override requires a Gemini 3.x model in this adapter');
    }
    const flashLite = normalizedModelId(options.model) === 'gemini-3.5-flash-lite';
    const defaultMaxOutputTokens = flashLite ? (options.multiStep ? 256 : 48) : 512;
    // The 64-token single-action cap is retained by default. An explicit
    // multi-step benchmark needs enough budget for several NDJSON objects.
    const maximumOutputTokens = flashLite && !options.multiStep ? 64 : 512;
    this.maxOutputTokens = options.maxOutputTokens ?? defaultMaxOutputTokens;
    if (!Number.isInteger(this.maxOutputTokens) || this.maxOutputTokens < 1 || this.maxOutputTokens > maximumOutputTokens) {
      throw new Error(`Gemini maxOutputTokens must be an integer from 1 to ${maximumOutputTokens}`);
    }
    const elementLimit = options.elementLimit ?? DEFAULT_PROMPT_ELEMENT_LIMIT;
    if (!Number.isInteger(elementLimit) || elementLimit < 40 || elementLimit > 60) {
      throw new Error('Gemini elementLimit must be an integer from 40 to 60');
    }
    this.retryBackoffMs = options.retryBackoffMs ?? 50;
    if (!Number.isFinite(this.retryBackoffMs) || this.retryBackoffMs < 0 || this.retryBackoffMs > 1000) {
      throw new Error('Gemini retryBackoffMs must be between 0 and 1000');
    }
    this.fetchImpl = options.fetchImpl ?? (options.transport === 'fetch' ? fetch : undefined);
    this.now = options.now ?? Date.now;
    this.planner = new CommandPlanner({
      allowedTargets: options.allowedTargets,
      elementLimit,
      highResolutionNow: options.highResolutionNow,
    });
  }

  /** Interim-only: rank candidates and open the persistent connection, never execute. */
  prewarm(input: ModelInput): void {
    if (input.intent.final || input.signal.aborted) return;
    try {
      this.planner.prewarm(input);
      if (!this.fetchImpl) this.http2.warm(this.endpoint());
    } catch {
      // Pre-warming is an optimization. The final request remains authoritative.
    }
  }

  close(): void {
    this.planner.close();
    this.http2.close();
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
          // Closing this iterator cancels the text response body before the one
          // bounded image pass. The signal itself is not an executable action.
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
        // A repeated need_vision on the image pass is never another retry.
        if (event.type === 'command' && event.command.type === 'need_vision') continue;
        yield event;
      }
    }
    if (!input.signal.aborted) yield { type: 'done' };
  }

  private systemPrompt(gemini3: boolean, multiStep = this.options.multiStep === true): string {
    return commandSystemPrompt(gemini3, multiStep);
  }

  private endpoint(): URL {
    const model = stripModelsPrefix(this.options.model);
    const baseUrl = (this.options.baseUrl ?? 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    const officialVertex = isOfficialVertexHostname(hostname);
    if (officialVertex) {
      if (!this.options.vertexProject) throw new Error('GEMINI_VERTEX_PROJECT is required for the official Vertex endpoint');
      const hostnameLocation = vertexLocationFromHostname(hostname);
      const configuredLocation = this.options.vertexLocation?.toLowerCase();
      const location = (configuredLocation ?? hostnameLocation ?? 'global').toLowerCase();
      if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(location)) {
        throw new Error('GEMINI_VERTEX_LOCATION must be a valid Vertex location id');
      }
      if (hostnameLocation && configuredLocation && hostnameLocation !== configuredLocation) {
        throw new Error(`GEMINI_VERTEX_LOCATION=${configuredLocation} conflicts with GEMINI_BASE_URL region ${hostnameLocation}`);
      }
      return new URL(`${baseUrl}/v1/projects/${encodeURIComponent(this.options.vertexProject)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`);
    }
    return new URL(`${baseUrl}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`);
  }

  private mediaDecision(
    input: ModelInput,
    forceVision = false,
    modelRequested = false,
    visionRetry = false,
  ): MediaDecision {
    return this.planner.mediaDecision(
      input,
      this.options.mediaMode ?? 'auto',
      forceVision,
      modelRequested,
      visionRetry,
    );
  }

  /** Consume at most one escalation for an intent + UI identity, across streams. */
  private consumeVisionRetry(input: ModelInput): boolean {
    return this.planner.consumeVisionRetry(input, this.options.mediaMode ?? 'auto');
  }

  private promptFor(input: ModelInput, includeEmptyLabels: boolean): PromptBuild {
    return this.planner.promptFor(input, includeEmptyLabels);
  }

  private resolveStrictCommand(command: CommandDraft, input: ModelInput, prompt: PromptBuild): CommandDraft {
    return this.planner.resolveCommand(command, input, prompt);
  }

  private async *requestEvents(
    input: ModelInput,
    decision: MediaDecision,
  ): AsyncGenerator<ModelEvent> {
    const requestId = `gemini-${++this.requestSequence}`;
    const model = stripModelsPrefix(this.options.model);
    const { includeMedia, route } = decision;
    const includeEmptyLabels = includeMedia;
    const prompt = this.promptFor(input, includeEmptyLabels);
    const media = includeMedia ? encodeCommandMedia(input.frame, 'Gemini') : null;
    const mediaBytes = media ? Buffer.from(media.data, 'base64') : null;
    const endpoint = this.endpoint();
    const officialVertex = isOfficialVertexHostname(endpoint.hostname);
    const interactionsApi = endpoint.pathname.includes('/interactions') || endpoint.pathname.includes(':interactions');
    const gemini3 = isGemini3Model(model);
    const generationConfig: Record<string, unknown> = {
      temperature: 0.1,
      maxOutputTokens: this.maxOutputTokens,
    };
    const multiStep = input.multiStep ?? (this.options.multiStep === true);
    if (gemini3 && !multiStep) {
      // A single JSON response schema cannot represent an NDJSON sequence.
      // Multi-step mode deliberately omits it and applies the same strict
      // allowlist validation to every closed object in the local parser.
      const schema = strictResponseSchema(prompt.targetIds);
      if (officialVertex) {
        generationConfig.responseMimeType = 'application/json';
        generationConfig.responseSchema = schema;
      } else {
        generationConfig.responseFormat = {
          text: { mimeType: 'APPLICATION_JSON', schema },
        };
      }
    }
    const mediaResolution = this.options.mediaResolution ?? (gemini3 ? 'MEDIA_RESOLUTION_LOW' : undefined);
    if (media && mediaResolution) generationConfig.mediaResolution = mediaResolution;

    // thinkingBudget and thinkingLevel are mutually exclusive. Thought summaries
    // are disabled; MINIMAL still does not guarantee zero raw thinking tokens.
    const thinkingLevel = this.options.thinkingLevel ?? (gemini3 ? defaultThinkingLevel(model) : undefined);
    if (thinkingLevel) {
      generationConfig.thinkingConfig = { thinkingLevel, includeThoughts: false };
    } else if (!gemini3 && this.options.thinkingBudget !== undefined) {
      generationConfig.thinkingConfig = { thinkingBudget: this.options.thinkingBudget, includeThoughts: false };
    }
    const parts: Record<string, unknown>[] = [{ text: prompt.text }];
    if (media) parts.push({ inlineData: { mimeType: media.mimeType, data: media.data } });
    const body: Record<string, unknown> = {
      contents: [{ role: 'user', parts }],
      systemInstruction: { parts: [{ text: this.systemPrompt(gemini3, multiStep) }] },
      generationConfig,
      // Current GenerateContent is stateless and has no server-side conversation
      // store. If an Interactions API endpoint is introduced, explicitly disable
      // storage and keep streaming on; never opt into store=true.
      ...(interactionsApi ? { store: false, stream: true } : {}),
    };
    if (this.options.cachedContent) body.cachedContent = this.options.cachedContent;
    const serializedBody = JSON.stringify(body);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (officialVertex) headers.authorization = `Bearer ${this.options.accessToken ?? ''}`;
    else if (this.options.accessToken) headers.authorization = `Bearer ${this.options.accessToken}`;
    else headers['x-goog-api-key'] = this.options.apiKey;
    if (this.options.priorityPayGo && !officialVertex) {
      throw new Error('Priority PayGo is supported only by the official Vertex endpoint');
    }
    if (this.options.priorityPayGo) {
      // Preserve the existing priority envelope; priorityOnly is reported by
      // the separate request-type header rather than replacing it.
      headers['X-Vertex-AI-LLM-Shared-Request-Type'] = 'priority';
      if (this.options.priorityOnly) headers['X-Vertex-AI-LLM-Request-Type'] = 'shared';
    }

    const commandTimings: CommandTiming[] = [];
    const attempts: GeminiRequestAttempt[] = [];
    const logicalUsage: GeminiUsage = {};
    let hasLogicalUsage = false;
    const timing: GeminiRequestTiming = {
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
      priorityRequested: this.options.priorityPayGo === true,
      retryCount: 0,
      primaryAttempts: 0,
      fallbackUsed: false,
      fallbackModel: null,
      finalStatus: 'streaming',
      attempts,
      commandTimings,
      serverSideConversationStorage: false,
      streaming: true,
    };
    let finalStatus: GeminiRequestTiming['finalStatus'] = 'streaming';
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
    const promptDiagnostic: GeminiPromptDiagnostic = {
      requestId,
      text: prompt.text,
      bytes: timing.promptBytes,
      sha256: timing.promptSha256,
      targetCount: prompt.targetCount,
      eligibleCount: prompt.eligibleCount,
      omittedCount: prompt.omittedCount,
      rankMs: prompt.rankMs,
    };
    this.options.onPrompt?.(promptDiagnostic);
    if (this.options.logPrompts) console.log(`[gemini prompt ${requestId}]\n${prompt.text}`);
    publish();

    let commandSequence = 0;
    let finalError: unknown;
    let completed = false;
    try {
      for (let attemptNumber = 1; attemptNumber <= 2 && !input.signal.aborted && !completed; attemptNumber += 1) {
        const attempt: GeminiRequestAttempt = { attempt: attemptNumber, startedAt: this.now() };
        attempts.push(attempt);
        timing.retryCount = attemptNumber - 1;
        const parser = new CommandStreamParser({ strict: gemini3 });
        const attemptCommandTimings: CommandTiming[] = [];
        let attemptUsage: GeminiUsage = {};
        let usageReported = false;
        let attemptCompleted = false;
        let retry = false;
        let attemptError: unknown;

        const reportUsage = () => {
          if (usageReported || !Object.keys(attemptUsage).length) return;
          usageReported = true;
          attempt.usage = { ...attemptUsage };
          accumulateGeminiUsage(logicalUsage, attemptUsage);
          hasLogicalUsage = true;
          // One callback per HTTP attempt lets AgentRuntime accumulate every
          // request without mistaking the latest request for the session total.
          this.options.onUsage?.({ ...attemptUsage });
        };
        const dispatch = (draft: CommandDraft): ModelEvent => {
          const parsedAt = this.now();
          const command = gemini3 ? this.resolveStrictCommand(draft, input, prompt) : draft;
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
              // Parser ordinals are request-local. Include the trusted request ID
              // so actionTimings never collapses distinct provider requests.
              id: `${requestId}-command-${commandIndex + 1}`,
              route: route as ActionRoute,
              requestId,
              origin: 'model',
              timing: commandTiming,
            },
          };
        };

        try {
          const response = this.fetchImpl
            ? await this.fetchImpl(endpoint.toString(), {
                method: 'POST',
                headers,
                body: serializedBody,
                signal: input.signal,
              })
            : await this.http2.request(endpoint, {
                method: 'POST',
                headers,
                body: serializedBody,
                signal: input.signal,
              });
          attempt.httpStatus = response.status;
          if (!response.ok) {
            const detail = (await response.text()).slice(0, 500);
            const error = new Error(`Gemini HTTP ${response.status}: ${detail}`);
            // Never repeat a stream after an executable object may have escaped.
            retry = attemptNumber === 1 && commandTimings.length === 0 && isRetryableUnavailable(response.status, detail);
            if (!retry) throw error;
            attemptError = error;
          } else {
            if (!response.body) throw new Error('Gemini returned no response stream');
            for await (const event of readSse(response.body)) {
          if (input.signal.aborted) throw abortError(input.signal);
            if (event.promptFeedback?.blockReason) throw new Error('Gemini blocked the request');
              const usage = event.usageMetadata;
              if (usage) {
                const converted: GeminiUsage = {
                  thoughtsTokenCountDerived: usage.thoughtsTokenCount === undefined ? null : false,
                  trafficType: usage.trafficType,
                };
                const numericFields: Array<[keyof GeminiUsage, unknown]> = [
                  ['promptTokens', usage.promptTokenCount],
                  ['cachedContentTokens', usage.cachedContentTokenCount],
                  ['candidatesTokens', usage.candidatesTokenCount],
                  ['totalTokens', usage.totalTokenCount],
                  ['promptTokenCount', usage.promptTokenCount],
                  ['candidatesTokenCount', usage.candidatesTokenCount],
                  ['totalTokenCount', usage.totalTokenCount],
                ];
                for (const [key, value] of numericFields) {
                  if (typeof value === 'number') (converted as Record<string, unknown>)[key] = value;
                }
                // Preserve provider-reported zero (and null) without manufacturing a
                // zero when the provider omitted the field altogether.
                if (usage.thoughtsTokenCount !== undefined) {
                  converted.thoughtsTokens = usage.thoughtsTokenCount;
                  converted.thoughtsTokenCount = usage.thoughtsTokenCount;
                }
                // usageMetadata is a cumulative report for this HTTP attempt. Keep
                // the latest report and emit it once in finally, not once per SSE event.
                attemptUsage = converted;
              }
              for (const candidate of event.candidates ?? []) {
                for (const part of candidate.content?.parts ?? []) {
                  if (typeof part.text !== 'string' || part.thought === true) continue;
                  const tokenAt = this.now();
                  if (attempt.firstTokenAt === undefined && part.text.length > 0) {
                    attempt.firstTokenAt = tokenAt;
                  }
                  if (timing.firstTokenAt === undefined && part.text.length > 0) {
                    timing.firstTokenAt = tokenAt;
                    timing.ttftMs = measureElapsed(timing.startedAt, tokenAt);
                  }
                  publish();
                  yield { type: 'delta', commandId: requestId, delta: part.text };
                  // Dispatch each complete object immediately; stream EOF is not a
                  // prerequisite for execution. NDJSON and arbitrary chunk boundaries
                  // use the same bounded JSON parser.
                  for (const command of parser.push(part.text)) yield dispatch(command);
                }
              }
            }
            if (!input.signal.aborted) {
              for (const command of parser.flush()) yield dispatch(command);
              // Only a fully consumed, successfully parsed EOF earns a completion
              // timestamp. Aborts, malformed SSE/JSON, and early consumer cancellation
              // must remain distinguishable in acceptance evidence.
              attemptCompleted = true;
              attempt.streamCompletedAt = this.now();
              timing.streamCompletedAt = attempt.streamCompletedAt;
              timing.streamDurationMs = measureElapsed(timing.startedAt, attempt.streamCompletedAt);
              completed = true;
            }
          }
        } catch (error) {
          attemptError = error;
          if (!retry) {
            attempt.error = errorMessage(error).slice(0, 500);
            timing.error = attempt.error;
          }
        } finally {
          reportUsage();
          if (attemptCompleted && attempt.streamCompletedAt !== undefined) {
            for (const commandTiming of attemptCommandTimings) {
              completeCommandStream(commandTiming, attempt.streamCompletedAt);
            }
          }
          publish();
        }

        if (completed) break;
        if (input.signal.aborted) {
          timing.error = timing.error ?? 'Request aborted';
          throw abortError(input.signal);
        }
        if (retry) {
          attempt.error = errorMessage(attemptError).slice(0, 500);
          publish();
          try {
            await abortableDelay(this.retryBackoffMs, input.signal);
          } catch (error) {
            if (isAbortError(error) || input.signal.aborted) break;
            throw error;
          }
          continue;
        }
        if (attemptError) {
          finalError = attemptError;
          timing.error = errorMessage(attemptError).slice(0, 500);
          publish();
          break;
        }
      }
      if (finalError) throw finalError;
    } finally {
      // Generator.return() also runs this path. Early consumer cancellation and
      // abort-during-backoff must never remain falsely labeled as streaming.
      finalStatus = completed
        ? 'completed'
        : input.signal.aborted
          ? 'aborted'
          : finalError || timing.error ? 'error' : 'aborted';
      publish();
    }
  }
}

function isRetryableUnavailable(status: number, detail: string): boolean {
  if (status !== 503) return false;
  try {
    const parsed = JSON.parse(detail) as { error?: { status?: unknown; message?: unknown } };
    if (parsed.error?.status === 'UNAVAILABLE') return true;
  } catch {
    // Some proxies return a plain-text UNAVAILABLE response.
  }
  return /\bUNAVAILABLE\b/i.test(detail);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('Gemini request aborted');
  error.name = 'AbortError';
  return error;
}
