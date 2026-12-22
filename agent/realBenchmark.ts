import { createHash } from 'node:crypto';
import {
  CueboltEngine,
  commandStaleReason,
  rebaseTrustedCommand,
  revalidationFrameError,
  trustedTargetIdentity,
} from '../src/engine/CueboltEngine';
import { delay } from '../src/engine/async';
import { eligibleElements, normalizeText } from '../src/engine/perception';
import {
  completeCommandStream,
  markCommandDispatched,
  markCommandExecutorAck,
  markCommandExecutorStarted,
  markCommandQueued,
  measureElapsed,
  measureFinalIntentToAction,
  measureLatestStimulusToAction,
  measureNativePhaseAttribution,
  mergeCommandTiming,
  mergeRequestTiming,
  updateDeltaBeforeStreamEnd,
  type CommandTiming,
  type CommandTimingPhase,
} from '../src/engine/telemetry';
import type {
  Command,
  CommandDraft,
  Executor,
  IntentState,
  ModelAdapter,
  ModelInput,
  ScreenFrame,
} from '../src/engine/types';
import {
  GeminiModelAdapter,
  isOfficialVertexHostname,
  vertexLocationFromHostname,
  type GeminiAdapterOptions,
} from './GeminiModelAdapter';
import {
  DeepSeekModelAdapter,
  type DeepSeekAdapterOptions,
  type DeepSeekImageDetail,
} from './DeepSeekModelAdapter';
import {
  accumulateProviderUsage,
  type DeepSeekReasoningEffort,
  type DeepSeekThinking,
  type ModelProvider,
  type ProviderPromptDiagnostic,
  type ProviderRequestTiming,
  type ProviderUsage,
} from './ProviderTelemetry';
import {
  WindowsNativeExecutor,
  type ApprovalHandler,
  type NativeCapture,
} from './Executors';

export const REAL_BENCHMARK_MODEL = 'gemini-3.5-flash-lite';
/** DeepSeek model IDs are never defaulted or aliased; the operator selects DEEPSEEK_MODEL explicitly. */
export const CALCULATOR_INSTRUCTION = 'Click 1, then plus, then 2, then equals';
export const CALCULATOR_SINGLE_STEP_INSTRUCTION = 'Click 1';
export const CALCULATOR_TARGET_TITLE = 'Calculator';

export type RealBenchmarkLatencyBucket = 'model-text' | 'model-vision';
export type RealBenchmarkPhase = 'warmup' | 'measured';

export type BenchmarkPercentileCoverage = 'empty' | 'unavailable' | 'partial' | 'complete';

export interface BenchmarkMetricSummary {
  plannedTrials: number;
  validSamples: number;
  meanMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  /** Fraction of all planned trials under 1,000 ms; missing/failed trials are not passes. */
  under1sPassRate: number | null;
  under1sPercentage: number | null;
  completeCoverage: boolean;
  /** Descriptive percentiles never substitute for planned-trial coverage. */
  percentileCoverage: BenchmarkPercentileCoverage;
  /** Null only for an empty plan; false for incomplete/invalid coverage or p95 >= 1,000 ms. */
  gatePassed: boolean | null;
}

export interface BenchmarkCohortGateInput {
  declaredBucket: RealBenchmarkLatencyBucket | null;
  homogeneous: boolean;
}

export interface RealBenchmarkCohortReport extends BenchmarkCohortGateInput {
  declaredBucket: RealBenchmarkLatencyBucket | null;
  plannedTrials: number;
  completedTrials: number;
  observedOrigins: string[];
  observedRoutes: string[];
  localCommandCount: number;
  modelCommandCount: number;
  homogeneous: boolean;
  /** The real CLI does not install LocalCommandRouter; zero local commands is not a local benchmark. */
  localRouterExercised: false;
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value) ?? 'null').digest('hex');
}

export type RealBenchmarkMode = 'sequential' | 'concurrent';

export interface BenchmarkModelHooks {
  onPrompt?: (diagnostic: ProviderPromptDiagnostic) => void;
  onTiming?: (timing: ProviderRequestTiming) => void;
  onUsage?: (usage: ProviderUsage) => void;
}

export interface BenchmarkExecutorHooks {
  onAction: (command: Command, ok: boolean, detail: string) => void;
  fence: (command: Command) => void;
}

export interface BenchmarkContract {
  provider?: ModelProvider;
  allowlistSha256: string;
  allowlistCount: number;
  adapterSha256: string;
  /** Credential-free settings used to compute adapterSha256. */
  adapter: Record<string, unknown>;
  native: {
    protocol: 1;
    requireApproval: boolean;
    fullUiaTree: boolean;
  };
}

/** Injectable boundary used by deterministic tests and the real CLI driver. */
export interface BenchmarkDriver {
  capture(options: { mediaIncluded: boolean; captureMedia: boolean }): Promise<ScreenFrame>;
  createModel(options: { multiStep: boolean; hooks: BenchmarkModelHooks; latencyBucket?: RealBenchmarkLatencyBucket | null }): ModelAdapter;
  createExecutor(hooks: BenchmarkExecutorHooks): Executor;
  /** Optional real-driver signal used to keep polling out of the click/ack window. */
  nativeInputInFlight?(): boolean;
  contract?(multiStep: boolean, latencyBucket?: RealBenchmarkLatencyBucket | null): BenchmarkContract;
  close(): void | Promise<void>;
}

export interface BenchmarkCaptureEvidence {
  native: 'windows-ui-automation';
  fullUiaTree: boolean;
  snapshotTruncated: boolean | undefined;
  foregroundHwnd: string;
  foregroundWindow: string;
  snapshotElementCount: number;
  eligibleAllowlistedCount: number;
  textEligibleCount: number;
  jpeg?: {
    sha256: string;
    bytes: number;
    width: number;
    height: number;
    captureMs: number;
    foregroundHwnd: string;
  };
}

/** Trusted local metadata; image bytes themselves are never written to JSON. */
export type BenchmarkScreenFrame = ScreenFrame & { benchmarkCapture?: BenchmarkCaptureEvidence };

export interface RealBenchmarkDriverOptions {
  provider?: ModelProvider;
  gemini?: GeminiAdapterOptions;
  deepseek?: DeepSeekAdapterOptions;
  windowsAgentPath: string;
  allowedTargets: string[];
  requireApproval?: boolean;
  approvalHandler?: ApprovalHandler;
  fullUiaTree?: boolean;
  /** Explicit benchmark precondition: exactly 34 unique allowlisted eligible targets. */
  require34?: boolean;
  targetTitle?: string;
}

/**
 * Real Windows Calculator capture/provider/executor driver. It never falls back
 * to a virtual model or a coordinate-click executor.
 */
export class RealBenchmarkDriver implements BenchmarkDriver {
  private readonly native: WindowsNativeExecutor;
  private readonly allowedTargets: string[];
  private readonly fullUiaTree: boolean;
  private readonly require34: boolean;
  private readonly targetTitle: string;
  private readonly models = new Set<ModelAdapter>();
  private actionHook: BenchmarkExecutorHooks['onAction'] = () => undefined;
  private fenceHook: BenchmarkExecutorHooks['fence'] = () => undefined;
  private frameSequence = 0;
  private uiVersion = 0;
  private lastSemanticHash: string | null = null;

  constructor(private readonly options: RealBenchmarkDriverOptions) {
    this.allowedTargets = [...options.allowedTargets];
    this.fullUiaTree = options.fullUiaTree === true;
    this.require34 = options.require34 === true;
    this.targetTitle = options.targetTitle ?? CALCULATOR_TARGET_TITLE;
    const provider = options.provider ?? 'gemini';
    if (provider !== 'gemini' && provider !== 'deepseek') throw new Error(`Unsupported benchmark provider: ${String(provider)}`);
    if (provider === 'deepseek' && !options.deepseek) throw new Error('DeepSeek benchmark driver requires DeepSeek adapter options');
    if (provider === 'gemini' && !options.gemini) throw new Error('Gemini benchmark driver requires Gemini adapter options');
    if (new Set(this.allowedTargets).size !== this.allowedTargets.length) {
      throw new Error('Real benchmark allowlist entries must be unique');
    }
    if (this.require34 && this.allowedTargets.length !== 34) {
      throw new Error('--full-uia requires exactly 34 exact, unique AGENT_ALLOWED_TARGETS entries; no allowlist expansion is performed');
    }
    this.native = new WindowsNativeExecutor(
      options.windowsAgentPath,
      this.allowedTargets,
      options.requireApproval === true,
      options.approvalHandler ?? (async () => false),
      (command, ok, detail) => this.actionHook(command, ok, detail),
      (command) => this.fenceHook(command),
      { fullUiaTree: this.fullUiaTree },
    );
  }

  nativeInputInFlight(): boolean {
    return this.native.nativeInputInFlight;
  }

  contract(multiStep: boolean, latencyBucket: RealBenchmarkLatencyBucket | null = null): BenchmarkContract {
    const provider = this.options.provider ?? 'gemini';
    const common = {
      allowlistSha256: digest(this.allowedTargets),
      allowlistCount: this.allowedTargets.length,
      native: {
        protocol: 1 as const,
        requireApproval: this.options.requireApproval === true,
        fullUiaTree: this.fullUiaTree,
      },
    };
    if (provider === 'deepseek') {
      const deepseek = this.options.deepseek!;
      const baseUrl = deepseek.baseUrl ?? 'https://api.deepseek.com';
      const endpointHost = new URL(baseUrl).hostname.toLowerCase();
      const adapter = {
        provider: 'deepseek',
        model: deepseek.model,
        baseUrlSha256: digest(baseUrl),
        endpointHost,
        endpointLocation: null,
        authMode: deepseek.apiKey ? 'apiKey' : 'missing',
        thinking: deepseek.thinking ?? null,
        reasoningEffort: deepseek.thinking === 'enabled' ? (deepseek.reasoningEffort ?? null) : null,
        imageDetail: deepseek.imageDetail ?? null,
        mediaMode: latencyBucket === 'model-text' ? 'never' : latencyBucket === 'model-vision' ? 'always' : deepseek.mediaMode ?? 'auto',
        latencyBucket,
        maxOutputTokens: deepseek.maxOutputTokens ?? null,
        elementLimit: deepseek.elementLimit ?? 50,
        transport: 'openai-compatible-sse',
        multiStep,
      };
      return {
        provider: 'deepseek',
        ...common,
        adapterSha256: digest(adapter),
        adapter,
      };
    }
    const gemini = this.options.gemini!;
    const baseUrl = gemini.baseUrl ?? 'https://generativelanguage.googleapis.com';
    const endpointHost = new URL(baseUrl).hostname.toLowerCase();
    const officialVertex = isOfficialVertexHostname(endpointHost);
    const hostnameLocation = officialVertex ? vertexLocationFromHostname(endpointHost) : undefined;
    const configuredLocation = gemini.vertexLocation?.toLowerCase();
    if (hostnameLocation && configuredLocation && hostnameLocation !== configuredLocation) {
      throw new Error(`GEMINI_VERTEX_LOCATION=${configuredLocation} conflicts with GEMINI_BASE_URL region ${hostnameLocation}`);
    }
    const endpointLocation = officialVertex
      ? (configuredLocation ?? hostnameLocation ?? 'global')
      : null;
    const adapter = {
      provider: 'gemini',
      model: REAL_BENCHMARK_MODEL,
      baseUrlSha256: digest(baseUrl),
      endpointHost,
      endpointLocation,
      authMode: gemini.accessToken ? 'accessToken' : gemini.apiKey ? 'apiKey' : 'missing',
      cachedContentSha256: gemini.cachedContent ? digest(gemini.cachedContent) : null,
      thinkingBudget: gemini.thinkingBudget ?? null,
      thinkingLevel: gemini.thinkingLevel ?? null,
      mediaResolution: gemini.mediaResolution ?? null,
      mediaMode: latencyBucket === 'model-text' ? 'never' : latencyBucket === 'model-vision' ? 'always' : gemini.mediaMode ?? 'auto',
      latencyBucket,
      maxOutputTokens: gemini.maxOutputTokens ?? null,
      elementLimit: gemini.elementLimit ?? 50,
      transport: gemini.transport ?? 'http2',
      priorityPayGo: gemini.priorityPayGo === true,
      priorityOnly: gemini.priorityOnly === true,
      vertexProjectSha256: gemini.vertexProject ? digest(gemini.vertexProject) : null,
      vertexLocation: endpointLocation,
      retryBackoffMs: gemini.retryBackoffMs ?? 50,
      multiStep,
    };
    return {
      provider: 'gemini',
      ...common,
      adapterSha256: digest(adapter),
      adapter,
    };
  }

  createModel({ multiStep, hooks, latencyBucket = null }: { multiStep: boolean; hooks: BenchmarkModelHooks; latencyBucket?: RealBenchmarkLatencyBucket | null }): ModelAdapter {
    const provider = this.options.provider ?? 'gemini';
    const mediaMode = latencyBucket === 'model-text' ? 'never' : latencyBucket === 'model-vision' ? 'always' : undefined;
    if (provider === 'deepseek') {
      const deepseek = this.options.deepseek!;
      const model = new DeepSeekModelAdapter({
        ...deepseek,
        mediaMode: mediaMode ?? deepseek.mediaMode,
        allowedTargets: this.allowedTargets,
        multiStep,
        onPrompt: hooks.onPrompt,
        onTiming: hooks.onTiming,
        onUsage: hooks.onUsage,
      });
      this.models.add(model);
      return model;
    }
    const gemini = this.options.gemini!;
    const model = new GeminiModelAdapter({
      ...gemini,
      model: REAL_BENCHMARK_MODEL,
      allowedTargets: this.allowedTargets,
      mediaMode: mediaMode ?? gemini.mediaMode,
      multiStep,
      onPrompt: hooks.onPrompt,
      onTiming: hooks.onTiming,
      onUsage: hooks.onUsage,
    });
    this.models.add(model);
    return model;
  }

  createExecutor(hooks: BenchmarkExecutorHooks): Executor {
    this.actionHook = hooks.onAction;
    this.fenceHook = hooks.fence;
    return this.native;
  }

  async capture({ mediaIncluded, captureMedia }: { mediaIncluded: boolean; captureMedia: boolean }): Promise<ScreenFrame> {
    const snapshot = await this.native.snapshot({ fullUiaTree: this.fullUiaTree });
    if (snapshot.truncated !== false) throw new Error('Calculator UIA snapshot is missing, incomplete, or unverified; input is disabled');
    if (this.fullUiaTree && snapshot.fullUiaTree !== true) {
      throw new Error('The native helper did not confirm full-UIA mode; refusing a partial 34-element benchmark');
    }
    const snapshotHwnd = this.foregroundHandle(snapshot.foregroundHwnd);
    this.assertCalculator(snapshot.scene.title);
    const provisional: ScreenFrame = {
      frameId: this.frameSequence + 1,
      capturedAt: snapshot.capturedAt,
      foregroundHwnd: snapshotHwnd,
      uiVersion: this.uiVersion + 1,
      semanticHash: snapshot.semanticHash,
      scene: snapshot.scene,
    };
    const eligible = eligibleElements({ frame: provisional }, new Set(this.allowedTargets), true);
    const textEligible = eligibleElements({ frame: provisional }, new Set(this.allowedTargets), false);
    if (this.require34 && eligible.length !== 34) {
      throw new Error(`--full-uia requires 34 eligible allowlisted Calculator targets; snapshot resolved ${eligible.length}`);
    }

    let captured: NativeCapture | null = null;
    if (captureMedia || mediaIncluded) {
      if (!this.native.capture) throw new Error('The native helper does not support JPEG capture');
      captured = await this.native.capture();
      const captureHwnd = this.foregroundHandle(captured.foregroundHwnd);
      if (snapshotHwnd !== captureHwnd) {
        throw new Error('Foreground window changed between UIA and JPEG capture; recapture before sending');
      }
      if (!captured.foregroundWindow) throw new Error('Native JPEG capture omitted its foreground window title');
      this.assertCalculator(captured.foregroundWindow);
    }
    if (this.lastSemanticHash !== snapshot.semanticHash) {
      this.uiVersion += 1;
      this.lastSemanticHash = snapshot.semanticHash;
    }
    const frame: BenchmarkScreenFrame = {
      frameId: ++this.frameSequence,
      capturedAt: captured?.capturedAt ?? snapshot.capturedAt ?? Date.now(),
      foregroundHwnd: snapshotHwnd,
      uiVersion: this.uiVersion,
      semanticHash: snapshot.semanticHash,
      scene: snapshot.scene,
      ...(captured ? {
        media: {
          width: captured.width,
          height: captured.height,
          encoding: 'jpeg' as const,
          data: captured.jpeg,
        },
      } : {}),
      benchmarkCapture: {
        native: 'windows-ui-automation',
        fullUiaTree: snapshot.fullUiaTree === true,
        snapshotTruncated: snapshot.truncated,
        foregroundHwnd: snapshotHwnd,
        foregroundWindow: snapshot.scene.title,
        snapshotElementCount: snapshot.scene.elements.length,
        eligibleAllowlistedCount: eligible.length,
        textEligibleCount: textEligible.length,
        ...(captured ? {
          jpeg: {
            sha256: createHash('sha256').update(captured.jpeg).digest('hex'),
            bytes: captured.jpeg.byteLength,
            width: captured.width,
            height: captured.height,
            captureMs: captured.captureMs,
            foregroundHwnd: this.foregroundHandle(captured.foregroundHwnd),
          },
        } : {}),
      },
    };
    return frame;
  }

  private foregroundHandle(value: string | undefined): string {
    if (!value || !/^-?\d+$/.test(value) || BigInt(value) === 0n) {
      throw new Error('Native capture returned a missing or invalid foreground window handle');
    }
    return value;
  }

  private assertCalculator(title: string): void {
    const expected = normalizeText(this.targetTitle);
    const actual = normalizeText(title);
    // Do not accept a substring such as "Not Calculator" as the target.
    if (!expected || actual !== expected) {
      throw new Error(`Benchmark target mismatch: expected ${this.targetTitle}, got ${title || 'unknown foreground window'}`);
    }
  }

  async close(): Promise<void> {
    for (const model of this.models) model.close?.();
    this.models.clear();
    this.native.close();
  }
}

export interface RealBenchmarkOptions {
  mode: RealBenchmarkMode;
  provider?: ModelProvider;
  iterations?: number;
  instruction?: string;
  model?: string;
  targetTitle?: string;
  multiStep?: boolean;
  mediaIncluded?: boolean;
  captureMedia?: boolean;
  fullUiaTree?: boolean;
  require34?: boolean;
  expectedSteps?: number;
  maxRounds?: number;
  captureIntervalMs?: number;
  minInferenceIntervalMs?: number;
  timeoutMs?: number;
  quiesceMs?: number;
  includePrompts?: boolean;
  /** Separate real warm-up runs; never included in measured latency statistics. */
  warmupIterations?: number;
  /** Declared homogeneous single-step route; mixed-route artifacts cannot claim this bucket. */
  latencyBucket?: RealBenchmarkLatencyBucket | null;
}

export interface BenchmarkPromptRecord {
  requestId: string;
  bytes: number;
  sha256: string;
  targetCount: number;
  eligibleCount: number;
  omittedCount: number;
  rankMs: number;
  text?: string;
}

export interface BenchmarkCaptureRecord {
  frameId: number;
  capturedAt: number;
  uiVersion: number;
  semanticHash: string;
  title: string;
  elementCount: number;
  frameMediaAttached: boolean;
  /** Legacy alias for frame attachment; provider request fields are authoritative. */
  mediaIncluded: boolean;
  mediaBytes?: number;
  native?: BenchmarkCaptureEvidence;
}

export interface RealBenchmarkRun {
  trial: number;
  phase: RealBenchmarkPhase;
  /** True only for the first executed run in this process, including a warm-up. */
  coldStartup: boolean;
  mode: RealBenchmarkMode;
  ok: boolean;
  /** Null means no independent application-outcome label was supplied. */
  taskComplete: boolean | null;
  /** Planned native acknowledgements only; this is not task-success evidence. */
  acknowledgedStepsComplete: boolean;
  outcomeVerification: 'unverified';
  error?: string;
  startedAt: number;
  intentAt: number;
  finishedAt: number;
  totalMs: number | null;
  /** Final intent → first executable parsed command; provider TTFT is not a substitute. */
  timeToFirstCommandMs: number | null;
  /** Final intent → first successful native click acknowledgement; raw precision. */
  finalIntentToActionMs: number | null;
  /** Legacy alias for finalIntentToActionMs, retained for older comparators. */
  firstActionMs: number | null;
  observedOrigins: string[];
  observedRoutes: string[];
  localCommandCount: number;
  modelCommandCount: number;
  successfulClicks: number;
  expectedSteps: number;
  actions: Record<string, unknown>[];
  actionTimings: Record<string, unknown>[];
  commandTimings: CommandTiming[];
  providerRequests: ProviderRequestTiming[];
  usage: ProviderUsage;
  prompts: BenchmarkPromptRecord[];
  captures: BenchmarkCaptureRecord[];
  captureCount: number;
  drops: Record<string, unknown>[];
  errors: string[];
  deferredCommands: number;
  completedStreams: number;
  completedProviderRequests: number;
  engineStats?: unknown;
  [key: string]: unknown;
}

export interface RealBenchmarkAggregate {
  timeToFirstCommand: BenchmarkMetricSummary;
  finalIntentToAction: BenchmarkMetricSummary;
  /** True only for a declared, homogeneous cohort with complete planned runs and raw successful-click evidence. */
  cohortGatePassed: boolean | null;
  /** True only when the cohort and both requested metric p95/coverage gates pass. */
  subSecondGatePassed: boolean | null;
  /** Completed measured runs actually present in the artifact. */
  trials: number;
  /** Predeclared measured runs; missing runs fail coverage and the pass-rate denominator. */
  plannedTrials: number;
  validLatencySamples: number;
  meanMs: number | null;
  medianMs: number | null;
  p95Ms: number | null;
  /** Null only for a genuinely empty plan; false for malformed/incomplete coverage or p95 >= 1,000 ms. */
  latencyGatePassed: boolean | null;
  under1sPassRate: number | null;
  totalTokens: number;
  usageComplete: boolean;
  successfulClicks: number;
  acknowledgedStepsCompleteTrials: number;
  taskCompleteTrials: number;
  outcomeUnverifiedTrials: number;
}

export interface RealBenchmarkResult {
  kind: 'cuebolt-real-benchmark-v1';
  mode: RealBenchmarkMode;
  ok: boolean;
  provider: ModelProvider;
  model: string;
  instruction: string;
  targetTitle: string;
  multiStep: boolean;
  mediaIncluded: boolean;
  captureMedia: boolean;
  fullUiaTree: boolean;
  require34: boolean;
  expectedSteps: number;
  /** Planned measured trials; warm-ups are declared and stored separately. */
  iterations: number;
  warmupIterations: number;
  latencyBucket: RealBenchmarkLatencyBucket | null;
  endpoint: { host: string; region: string | null } | null;
  cohort: RealBenchmarkCohortReport;
  metricDefinitions: {
    timeToFirstCommandMs: string;
    finalIntentToActionMs: string;
    providerRequestTimeToFirstCommandMs: string;
  };
  coldStartup: {
    phase: RealBenchmarkPhase;
    trial: number;
    totalMs: number | null;
    timeToFirstCommandMs: number | null;
    finalIntentToActionMs: number | null;
    includedInMeasuredAggregate: boolean;
  } | null;
  taskSuccessVerified: false;
  /** Null only for injected test drivers; the real CLI always supplies this. */
  contract: BenchmarkContract | null;
  /** Measured runs only; warm-up runs never enter this array or its aggregate. */
  runs: RealBenchmarkRun[];
  warmupRuns: RealBenchmarkRun[];
  aggregate: RealBenchmarkAggregate;
  warmupAggregate: RealBenchmarkAggregate;
  notes: string[];
  [key: string]: unknown;
}

interface InternalAction {
  command: Command;
  ok: boolean;
  detail: string;
  actionAt: number;
}

class TrialContext {
  readonly startedAt: number;
  intentAt: number;
  lastProviderActionAt: number;
  readonly usage: ProviderUsage = {};
  readonly providerRequests = new Map<string, ProviderRequestTiming>();
  readonly commandTimings = new Map<string, CommandTiming>();
  readonly prompts: BenchmarkPromptRecord[] = [];
  readonly captures: BenchmarkCaptureRecord[] = [];
  readonly drops: Record<string, unknown>[] = [];
  readonly errors: string[] = [];
  readonly events: Record<string, unknown>[] = [];
  readonly completedStreamIds = new Set<string>();
  readonly completedProviderRequestIds = new Set<string>();
  readonly actions: InternalAction[] = [];
  readonly actionRecorded = new WeakSet<Command>();
  private readonly cohortRecorded = new WeakSet<Command>();
  private readonly observedOrigins = new Set<string>();
  private readonly observedRoutes = new Set<string>();
  private firstExecutableCommandAt: number | undefined;
  private executableCommandCount = 0;
  private localCommandCount = 0;
  private modelCommandCount = 0;
  captureCount = 0;
  activeExecutions = 0;
  actionBarrierCount = 0;
  private readonly actionBarriers = new WeakSet<Command>();
  roundsCompleted = 0;
  engineStats: unknown;

  constructor(
    readonly trial: number,
    readonly options: NormalizedBenchmarkOptions,
    readonly now: () => number,
    readonly phase: RealBenchmarkPhase = 'measured',
    readonly coldStartup = false,
  ) {
    this.startedAt = now();
    this.intentAt = this.startedAt;
    this.lastProviderActionAt = this.startedAt;
  }

  get successfulClicks(): number {
    return this.actions.filter((action) => action.ok && action.command.type === 'click').length;
  }

  get completedStreams(): number {
    return this.completedStreamIds.size;
  }

  get completedProviderRequests(): number {
    return this.completedProviderRequestIds.size;
  }

  get deferredCommands(): number {
    // Shared sequential/concurrent meaning: rejected before executor invocation.
    // The currently failed action has executorStartedAt and is not deferred.
    return [...this.commandTimings.values()].filter((timing) =>
      timing.invalidatedAt !== undefined && timing.executorStartedAt === undefined).length;
  }

  beginIntent(): void {
    // Initial device/helper setup is not part of final-intent latency. Both
    // modes call this immediately after their first capture and before sending
    // the same final instruction.
    this.intentAt = this.now();
    this.lastProviderActionAt = this.intentAt;
  }

  modelHooks(): BenchmarkModelHooks {
    return {
      onPrompt: (diagnostic) => {
        this.prompts.push({
          requestId: diagnostic.requestId,
          bytes: diagnostic.bytes,
          sha256: diagnostic.sha256,
          targetCount: diagnostic.targetCount,
          eligibleCount: diagnostic.eligibleCount,
          omittedCount: diagnostic.omittedCount,
          rankMs: diagnostic.rankMs,
          ...(this.options.includePrompts ? { text: diagnostic.text } : {}),
        });
      },
      onTiming: (timing) => this.recordProviderTiming(timing),
      onUsage: (usage) => {
        accumulateProviderUsage(this.usage, usage);
        this.lastProviderActionAt = this.now();
      },
    };
  }

  executorHooks(fence: (command: Command) => void): BenchmarkExecutorHooks {
    return {
      onAction: (command, ok, detail) => {
        if (ok && !this.actionBarriers.has(command)) {
          this.actionBarriers.add(command);
          this.actionBarrierCount += 1;
        }
        this.recordAction(command, ok, detail);
      },
      fence,
    };
  }

  settleAction(command: Command): void {
    if (!this.actionBarriers.delete(command)) return;
    this.actionBarrierCount = Math.max(0, this.actionBarrierCount - 1);
  }

  rememberTiming(timing: CommandTiming): void {
    const key = `${timing.requestId ?? timing.streamId}:${timing.commandIndex}`;
    const previous = this.commandTimings.get(key);
    const merged = mergeCommandTiming(previous, timing);
    this.commandTimings.delete(key);
    this.commandTimings.set(key, merged);
  }

  commandPhase(command: Command, phase: CommandTimingPhase): void {
    if (phase === 'parsed' && command.type !== 'need_vision' && !this.cohortRecorded.has(command)) {
      this.cohortRecorded.add(command);
      this.executableCommandCount += 1;
      const origin = command.origin ?? 'unknown';
      const route = command.route ?? 'unknown';
      this.observedOrigins.add(origin);
      this.observedRoutes.add(route);
      if (origin === 'local') this.localCommandCount += 1;
      if (origin === 'model') this.modelCommandCount += 1;
      const parsedAt = command.timing?.parsedAt;
      if (parsedAt !== undefined && Number.isFinite(parsedAt) &&
          (this.firstExecutableCommandAt === undefined || parsedAt < this.firstExecutableCommandAt)) {
        this.firstExecutableCommandAt = parsedAt;
      }
    }
    if (command.timing) this.rememberTiming({ ...command.timing });
  }

  validateDeclaredCohort(): void {
    // This driver has no local-router benchmark cohort. Never pool an injected
    // local/unknown command with model latency and then relabel the aggregate.
    for (const origin of this.observedOrigins) {
      if (origin !== 'model') this.error(`Real benchmark observed unsupported command origin=${origin}; local and model cohorts are not mixed`);
    }
    const bucket = this.options.latencyBucket;
    if (bucket === null) return;
    const expectedRoute = bucket === 'model-text' ? 'text' : 'vision';
    const expectedMedia = bucket === 'model-vision';
    for (const request of this.providerRequests.values()) {
      if (request.route !== expectedRoute || request.mediaIncluded !== expectedMedia) {
        this.error(`Declared ${bucket} cohort observed route=${request.route}, mediaIncluded=${request.mediaIncluded} on ${request.requestId}`);
      }
    }
    for (const route of this.observedRoutes) {
      if (route !== expectedRoute) this.error(`Declared ${bucket} cohort observed command route=${route}`);
    }
    for (const action of this.actions) {
      if (action.command.origin !== 'model' || action.command.route !== expectedRoute) {
        this.error(`Declared ${bucket} cohort observed action origin=${action.command.origin ?? 'unknown'}, route=${action.command.route ?? 'unknown'}`);
      }
    }
  }

  recordProviderTiming(timing: ProviderRequestTiming): void {
    const previous = this.providerRequests.get(timing.requestId);
    const merged = mergeRequestTiming(previous, timing);
    const terminalStatus = previous && ['completed', 'error', 'aborted'].includes(previous.finalStatus)
      ? previous.finalStatus
      : undefined;
    for (const commandTiming of timing.commandTimings ?? []) this.rememberTiming(commandTiming);
    this.providerRequests.set(timing.requestId, {
      ...merged,
      primaryAttempts: merged.attempts?.length ?? merged.primaryAttempts ?? 0,
      fallbackUsed: merged.fallbackUsed === true,
      fallbackModel: merged.fallbackModel ?? null,
      finalStatus: terminalStatus ?? merged.finalStatus ?? (merged.error
        ? 'error'
        : merged.streamCompletedAt !== undefined ? 'completed' : 'streaming'),
      usage: merged.usage ? { ...merged.usage } : undefined,
      attempts: merged.attempts?.map((attempt) => ({ ...attempt, usage: attempt.usage ? { ...attempt.usage } : undefined })),
      commandTimings: [...this.commandTimings.values()]
        .filter((commandTiming) => commandTiming.requestId === timing.requestId)
        .map((commandTiming) => ({ ...commandTiming })),
    });
    if (merged.streamCompletedAt !== undefined) this.completedProviderRequestIds.add(timing.requestId);
    this.lastProviderActionAt = this.now();
  }

  markDone(streamId: string): void {
    this.completedStreamIds.add(streamId);
    this.lastProviderActionAt = this.now();
  }

  recordAction(command: Command, ok: boolean, detail: string): void {
    if (this.actionRecorded.has(command)) return;
    this.actionRecorded.add(command);
    const actionAt = ok ? (command.timing?.executorAckAt ?? this.now()) : this.now();
    if (ok) markCommandExecutorAck(command, actionAt);
    if (command.timing) this.rememberTiming({ ...command.timing });
    const boundedDetail = detail.slice(0, 500);
    this.actions.push({ command, ok, detail: boundedDetail, actionAt });
    if (!ok) this.errors.push(`Executor rejected ${command.id}: ${boundedDetail}`);
    this.lastProviderActionAt = actionAt;
  }

  recordDrop(reason: string, command?: Command): void {
    if (command?.timing) this.rememberTiming({ ...command.timing });
    this.drops.push({ at: this.now(), reason: reason.slice(0, 500), ...(command ? { commandId: command.id, target: command.target, requestId: command.requestId } : {}) });
  }

  recordCapture(frame: ScreenFrame): void {
    this.captureCount += 1;
    const media = frame.media;
    const bytes = media?.data instanceof Uint8Array ? media.data.byteLength : media?.data instanceof ArrayBuffer ? media.data.byteLength : undefined;
    const evidence = (frame as BenchmarkScreenFrame).benchmarkCapture;
    this.captures.push({
      frameId: frame.frameId,
      capturedAt: frame.capturedAt,
      uiVersion: frame.uiVersion,
      semanticHash: frame.semanticHash,
      title: frame.scene.title,
      elementCount: frame.scene.elements.length,
      // This describes frame attachment only. Provider mediaIncluded/route is
      // the authoritative evidence that Gemini actually received the image.
      frameMediaAttached: Boolean(media),
      mediaIncluded: Boolean(media),
      mediaBytes: bytes,
      ...(evidence ? { native: evidence } : {}),
    });
    // Benchmark artifacts are complete for the trial; unlike the interactive
    // runtime ledger, this export must not silently discard earlier captures.
  }

  error(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.errors.push(message.slice(0, 1000));
    this.lastProviderActionAt = this.now();
  }

  finalize(): RealBenchmarkRun {
    const commandTimings = [...this.commandTimings.values()].map((timing) => {
      updateDeltaBeforeStreamEnd(timing);
      return { ...timing };
    });
    const providerRequests = [...this.providerRequests.values()].map((request) => ({
      ...request,
      usage: request.usage ? { ...request.usage } : undefined,
      attempts: request.attempts?.map((attempt) => ({ ...attempt, usage: attempt.usage ? { ...attempt.usage } : undefined })),
      commandTimings: commandTimings.filter((timing) => timing.requestId === request.requestId),
    }));
    const actions = this.actions.map((action) => actionRecord(action, this.intentAt));
    const first = this.actions.find((action) => action.ok && action.command.type === 'click');
    const finishedAt = this.now();
    // Benchmark TTFC starts at the same final-intent boundary as end-to-end
    // latency, not at provider request start. The adapter's request-scoped
    // timeToFirstCommandMs remains available separately in providerRequests.
    const timeToFirstCommandMs = measureElapsed(this.intentAt, this.firstExecutableCommandAt) ?? null;
    const finalIntentToActionMs = measureElapsed(this.intentAt, first?.actionAt) ?? null;
    const errors = [...this.errors];
    if (this.executableCommandCount > 0 && timeToFirstCommandMs === null) errors.push('Invalid time-to-first-command clock delta');
    if (first && finalIntentToActionMs === null) errors.push('Invalid first-action clock delta');
    const successfulClicks = this.successfulClicks;
    const acknowledgedStepsComplete = successfulClicks >= this.options.expectedSteps;
    return {
      trial: this.trial,
      phase: this.phase,
      coldStartup: this.coldStartup,
      mode: this.options.mode,
      ok: errors.length === 0 && successfulClicks > 0,
      // No screenshot diff, Calculator display reader, or human outcome label
      // is part of this runner. Never turn input acknowledgement into success.
      taskComplete: null,
      acknowledgedStepsComplete,
      outcomeVerification: 'unverified',
      ...(errors.length ? { error: errors.join(' | ') } : {}),
      startedAt: this.startedAt,
      intentAt: this.intentAt,
      finishedAt,
      totalMs: measureElapsed(this.startedAt, finishedAt) ?? null,
      timeToFirstCommandMs,
      finalIntentToActionMs,
      firstActionMs: finalIntentToActionMs,
      observedOrigins: [...this.observedOrigins].sort(),
      observedRoutes: [...this.observedRoutes].sort(),
      localCommandCount: this.localCommandCount,
      modelCommandCount: this.modelCommandCount,
      successfulClicks,
      expectedSteps: this.options.expectedSteps,
      actions,
      actionTimings: actions,
      commandTimings,
      providerRequests,
      usage: { ...this.usage },
      prompts: this.prompts.map((prompt) => ({ ...prompt })),
      captures: this.captures.map((capture) => ({ ...capture })),
      captureCount: this.captureCount,
      drops: this.drops.map((drop) => ({ ...drop })),
      errors,
      deferredCommands: this.deferredCommands,
      completedStreams: this.completedStreams,
      completedProviderRequests: this.completedProviderRequests,
      roundsCompleted: this.roundsCompleted,
      ...(this.engineStats ? { engineStats: this.engineStats } : {}),
    };
  }
}

interface NormalizedBenchmarkOptions extends RealBenchmarkOptions {
  mode: RealBenchmarkMode;
  provider: ModelProvider;
  iterations: number;
  instruction: string;
  model: string;
  targetTitle: string;
  multiStep: boolean;
  mediaIncluded: boolean;
  captureMedia: boolean;
  fullUiaTree: boolean;
  require34: boolean;
  expectedSteps: number;
  maxRounds: number;
  captureIntervalMs: number;
  minInferenceIntervalMs: number;
  timeoutMs: number;
  quiesceMs: number;
  includePrompts: boolean;
  warmupIterations: number;
  latencyBucket: RealBenchmarkLatencyBucket | null;
}

function normalizeOptions(options: RealBenchmarkOptions): NormalizedBenchmarkOptions {
  const provider: ModelProvider = options.provider ?? 'gemini';
  if (provider !== 'gemini' && provider !== 'deepseek') throw new Error(`Unsupported benchmark provider: ${String(provider)}`);
  const rawModel = options.model ?? (provider === 'gemini' ? REAL_BENCHMARK_MODEL : '');
  const model = provider === 'gemini' ? rawModel.replace(/^models\//i, '') : rawModel.trim();
  if (provider === 'gemini' && model !== REAL_BENCHMARK_MODEL) throw new Error(`Real benchmark requires exactly ${REAL_BENCHMARK_MODEL}`);
  if (provider === 'deepseek' && (!model || model.length > 128 || /[\r\n\0]/.test(model))) {
    throw new Error('DeepSeek real benchmark requires an explicit DEEPSEEK_MODEL; no model alias is chosen by the benchmark');
  }
  if (!['sequential', 'concurrent'].includes(options.mode)) throw new Error('--mode must be sequential or concurrent');
  const integer = (value: number | undefined, fallback: number, min: number, max: number, name: string) => {
    const result = value ?? fallback;
    if (!Number.isInteger(result) || result < min || result > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
    return result;
  };
  const boundedNumber = (value: number | undefined, fallback: number, min: number, max: number, name: string) => {
    const result = value ?? fallback;
    if (!Number.isFinite(result) || result < min || result > max) throw new Error(`${name} must be between ${min} and ${max}`);
    return result;
  };
  const fullUiaTree = options.fullUiaTree === true;
  const multiStep = options.multiStep ?? true;
  const latencyBucket = options.latencyBucket ?? null;
  if (latencyBucket !== null && !['model-text', 'model-vision'].includes(latencyBucket)) {
    throw new Error('latencyBucket must be model-text, model-vision, or null');
  }
  if (!multiStep && options.mode !== 'sequential') {
    throw new Error('Single-step benchmarks require sequential mode so multiple commands can be rejected before input');
  }
  const expectedSteps = integer(options.expectedSteps, multiStep ? 4 : 1, 1, 8, 'expectedSteps');
  const maxRounds = integer(options.maxRounds, multiStep ? 4 : 1, 1, 8, 'maxRounds');
  if (!multiStep && (expectedSteps !== 1 || maxRounds !== 1)) {
    throw new Error('Single-step benchmarks require exactly one expected step and one model round');
  }
  const bucketMedia = latencyBucket === null ? undefined : latencyBucket === 'model-vision';
  if (bucketMedia !== undefined && options.mediaIncluded !== undefined && options.mediaIncluded !== bucketMedia) {
    throw new Error(`mediaIncluded=${options.mediaIncluded} conflicts with declared ${latencyBucket} cohort`);
  }
  return {
    ...options,
    mode: options.mode,
    provider,
    iterations: integer(options.iterations, 1, 1, 30, 'iterations'),
    instruction: options.instruction ?? (multiStep ? CALCULATOR_INSTRUCTION : CALCULATOR_SINGLE_STEP_INSTRUCTION),
    model,
    targetTitle: options.targetTitle ?? CALCULATOR_TARGET_TITLE,
    multiStep,
    mediaIncluded: bucketMedia ?? options.mediaIncluded === true,
    captureMedia: options.captureMedia ?? (latencyBucket === 'model-text' ? false : true),
    fullUiaTree,
    require34: options.require34 ?? fullUiaTree,
    expectedSteps,
    maxRounds,
    captureIntervalMs: boundedNumber(options.captureIntervalMs, 1000 / 30, -1, 60_000, 'captureIntervalMs'),
    minInferenceIntervalMs: integer(options.minInferenceIntervalMs, 0, 0, 60_000, 'minInferenceIntervalMs'),
    timeoutMs: integer(options.timeoutMs, 60_000, 100, 300_000, 'timeoutMs'),
    quiesceMs: integer(options.quiesceMs, 250, 0, 10_000, 'quiesceMs'),
    includePrompts: options.includePrompts === true,
    warmupIterations: integer(options.warmupIterations, 0, 0, 3, 'warmupIterations'),
    latencyBucket,
  };
}

export function measureBenchmarkFirstAction(
  action: { actionAt: number; command: Pick<Command, 'intentAt'> } | undefined,
): number | null {
  // Keep raw precision for nearest-rank acceptance; display metrics may round
  // separately, but 999.6 ms must not be rounded up to 1,000 ms and rejected.
  return action ? measureElapsed(action.command.intentAt, action.actionAt) ?? null : null;
}

function actionRecord(action: InternalAction, intentAt: number): Record<string, unknown> {
  const { command, ok, detail, actionAt } = action;
  const timing = command.timing;
  return {
    commandId: command.id,
    requestId: command.requestId,
    streamId: timing?.streamId,
    commandIndex: timing?.commandIndex,
    type: command.type,
    target: command.target,
    ok,
    detail,
    actionAt,
    intentAt: command.intentAt,
    frameAt: command.frameAt,
    finalIntentToActionMs: measureFinalIntentToAction(command, actionAt),
    latestStimulusToActionMs: measureLatestStimulusToAction(command, actionAt),
    route: command.route,
    origin: command.origin,
    parsedAt: timing?.parsedAt,
    queuedAt: timing?.queuedAt,
    dispatchedAt: timing?.dispatchedAt,
    executorStartedAt: timing?.executorStartedAt,
    executorReceivedAt: timing?.executorReceivedAt,
    nativeCallStartAt: timing?.nativeCallStartAt,
    nativeCallReturnAt: timing?.nativeCallReturnAt,
    ackSentAt: timing?.ackSentAt,
    executorAckAt: timing?.executorAckAt,
    streamCompletedAt: timing?.streamCompletedAt,
    deltaBeforeStreamEndMs: timing?.deltaBeforeStreamEndMs,
    executorDurationMs: timing?.executorDurationMs,
    queueDurationMs: timing?.queueDurationMs,
    approvalMs: timing?.approvalMs,
    nativeSnapshotMs: timing?.nativeSnapshotMs,
    nativeValidationMs: timing?.nativeValidationMs,
    nativeSendInputMs: timing?.nativeSendInputMs,
    nativeTotalMs: timing?.nativeTotalMs,
    nativeRoundTripMs: timing?.nativeRoundTripMs,
    ...measureNativePhaseAttribution(command),
    invalidatedAt: timing?.invalidatedAt,
    invalidationReason: timing?.invalidationReason,
    intentRevision: command.intentRevision,
    benchmarkIntentAt: intentAt,
  };
}

function staleError(reason: string): Error {
  const error = new Error(reason);
  error.name = 'StaleCommandError';
  return error;
}

function fenceDraft(
  draft: CommandDraft,
  frame: ScreenFrame,
  intent: IntentState,
  streamId: string,
  index: number,
  now: () => number,
  multiStep: boolean,
): Command {
  const timestamp = now();
  const timing: CommandTiming = {
    ...(draft.timing ?? {}),
    streamId: draft.timing?.streamId ?? streamId,
    requestId: draft.timing?.requestId ?? draft.requestId,
    commandIndex: draft.timing?.commandIndex !== undefined && draft.timing.commandIndex >= 0 ? draft.timing.commandIndex : index,
    multiStep,
    parsedAt: draft.timing?.parsedAt ?? timestamp,
  };
  const identity = trustedTargetIdentity(frame, draft.target);
  return {
    ...draft,
    timing,
    origin: draft.origin ?? 'model',
    route: draft.route ?? 'text',
    requestId: draft.requestId ?? timing.requestId,
    frameId: frame.frameId,
    uiVersion: frame.uiVersion,
    semanticHash: frame.semanticHash,
    foregroundHwnd: frame.foregroundHwnd,
    targetUiaId: identity?.uiaId,
    targetFingerprint: identity?.fingerprint,
    intentRevision: intent.revision,
    intentAt: intent.updatedAt,
    frameAt: frame.capturedAt,
    completedAt: timestamp,
  };
}

function instrumentExecutor(executor: Executor, context: TrialContext): Executor {
  return {
    validate: (command, frame) => executor.validate?.(command, frame) ?? true,
    execute: async (command, frame) => {
      context.activeExecutions += 1;
      if (command.timing && command.timing.executorReceivedAt === undefined) {
        command.timing.executorReceivedAt = context.now();
      }
      try {
        await executor.execute(command, frame);
        // A return from execute() is not an acknowledgement. Real native clicks
        // and injected test executors must explicitly call onAction; otherwise
        // the trial remains without a successful action instead of inventing one.
        if (command.type === 'click' && context.actions.find((action) => action.command === command)?.ok !== true) {
          throw new Error('Executor returned without explicit successful click acknowledgement');
        }
      } catch (error) {
        context.recordAction(command, false, error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        context.activeExecutions -= 1;
        // Sequential mode has no periodic producer; its next trusted capture is
        // the explicit rebasing boundary. Concurrent mode settles in the engine
        // hook only after that boundary and all successor updates finish.
        if (context.options.mode === 'sequential') context.settleAction(command);
      }
    },
  };
}

async function runSequentialTrial(driver: BenchmarkDriver, context: TrialContext): Promise<void> {
  const options = context.options;
  let currentFrame: ScreenFrame | null = null;
  const intent: IntentState = { text: options.instruction, final: true, revision: 1, updatedAt: context.intentAt, utteranceId: `sequential-${context.trial}` };
  const executor = driver.createExecutor(context.executorHooks((command) => {
    const reason = currentFrame ? commandStaleReason(command, currentFrame, intent) : 'no current capture';
    if (reason) throw staleError(reason);
  }));
  const instrumented = instrumentExecutor(executor, context);
  const model = driver.createModel({ multiStep: options.multiStep, hooks: context.modelHooks(), latencyBucket: options.latencyBucket });
  const controllers: AbortController[] = [];
  let nativeFenceTripped = false;
  try {
    for (let round = 0; round < options.maxRounds && !nativeFenceTripped; round += 1) {
      context.roundsCompleted = round + 1;
      // Capture -> Send -> Wait for full response -> Execute -> Repeat.
      currentFrame = await driver.capture({ mediaIncluded: options.mediaIncluded, captureMedia: options.captureMedia });
      context.recordCapture(currentFrame);
      if (round === 0) {
        context.beginIntent();
        intent.updatedAt = context.intentAt;
      }
      const controller = new AbortController();
      controllers.push(controller);
      const streamId = `sequential-${context.trial}-${round}`;
      const drafts: CommandDraft[] = [];
      let done = false;
      for await (const event of model.stream({ frame: currentFrame, intent, signal: controller.signal, streamId, multiStep: options.multiStep })) {
        if (event.type === 'command') drafts.push(event.command);
        if (event.type === 'done') {
          done = true;
          context.markDone(streamId);
          break;
        }
        // Deliberately no executor call in this loop: this is the baseline.
      }
      if (!done) throw new Error('Sequential model stream ended without a successful done/EOF event');
      if (!options.multiStep && drafts.filter((draft) => draft.type !== 'need_vision').length > 1) {
        throw new Error('Single-step benchmark received more than one executable command; no input was dispatched');
      }

      // Buffer and fence the complete response before the first handoff. Only a
      // capture immediately following an acknowledged click may rebase successors;
      // an external/pre-action UI change remains fatal to this stream epoch.
      const streamFrame = currentFrame;
      const commands = drafts.map((draft, index) =>
        fenceDraft(draft, streamFrame, intent, streamId, index, context.now, options.multiStep));
      for (const command of commands) context.commandPhase(command, 'parsed');
      let authorizedFrame = streamFrame;
      let rebaseAfterAcknowledgedClick = false;
      let invalidatedReason: string | null = null;
      const dropFrom = (start: number, reason: string) => {
        for (let rest = start; rest < commands.length; rest += 1) {
          const stale = commands[rest];
          if (stale.timing) {
            if (stale.timing.invalidatedAt === undefined) stale.timing.invalidatedAt = context.now();
            if (stale.timing.invalidationReason === undefined) stale.timing.invalidationReason = reason;
          }
          context.commandPhase(stale, 'dropped');
          context.recordDrop(reason, stale);
        }
      };
      for (let index = 0; index < commands.length; index += 1) {
        // The first handoff reuses the pre-response capture: the native helper
        // takes its own fresh snapshot inside Click() and rejects any semantic
        // hash mismatch, so a second host-side snapshot here would only repeat
        // ~125 ms of UIA traversal with the same fail-closed outcome. Every
        // successor (after an acknowledged click or wait) still captures afresh
        // so rebasing/invalidation remains bound to a new frame.
        // Single-step first handoff reuses the pre-response capture: the native
        // helper takes its own fresh snapshot inside Click() and rejects any
        // semantic-hash mismatch before SendInput, so a second host-side
        // snapshot here would only repeat ~125 ms of UIA traversal with the same
        // fail-closed outcome. Multi-step and all successor handoffs keep the
        // fresh capture before every dispatch.
        let latest = !options.multiStep && index === 0
          ? streamFrame
          : await driver.capture({ mediaIncluded: options.mediaIncluded, captureMedia: options.captureMedia });
        if (latest !== streamFrame) context.recordCapture(latest);
        currentFrame = latest;
        if (rebaseAfterAcknowledgedClick && options.multiStep) {
          invalidatedReason = revalidationFrameError(authorizedFrame, latest);
          const replacements: Command[] = [];
          if (!invalidatedReason) {
            // Prepare every replacement before mutating the buffered plan. One
            // bad successor invalidates the entire remainder, never a prefix.
            for (let rest = index; rest < commands.length; rest += 1) {
              const rebased = rebaseTrustedCommand(commands[rest], streamFrame, latest);
              if ('reason' in rebased) {
                invalidatedReason = `successor revalidation failed · ${rebased.reason}`;
                break;
              }
              try {
                if (!(instrumented.validate?.(rebased.command, latest) ?? true)) {
                  invalidatedReason = 'successor revalidation failed · target is not allowlisted/valid in the fresh snapshot';
                  break;
                }
              } catch (error) {
                invalidatedReason = `successor revalidation failed · ${error instanceof Error ? error.message : String(error)}`;
                break;
              }
              replacements.push(rebased.command);
            }
          }
          if (!invalidatedReason) {
            for (let offset = 0; offset < replacements.length; offset += 1) {
              commands[index + offset] = replacements[offset];
            }
            authorizedFrame = latest;
          }
        } else if (latest.uiVersion !== authorizedFrame.uiVersion || latest.semanticHash !== authorizedFrame.semanticHash) {
          invalidatedReason = 'UI version changed before sequential handoff';
        }
        // One post-action capture authorizes at most one rebasing boundary.
        rebaseAfterAcknowledgedClick = false;
        if (invalidatedReason) {
          dropFrom(index, invalidatedReason);
          break;
        }

        const command = commands[index];
        const reason = commandStaleReason(command, currentFrame, intent);
        if (reason) {
          dropFrom(index, reason);
          break;
        }
        if (!(instrumented.validate?.(command, currentFrame) ?? true)) {
          const invalidReason = 'invalid target or unsupported operation';
          dropFrom(index, invalidReason);
          break;
        }
        const dispatchedAt = context.now();
        markCommandQueued(command, dispatchedAt);
        markCommandDispatched(command, dispatchedAt);
        context.commandPhase(command, 'queued');
        context.commandPhase(command, 'dispatched');
        markCommandExecutorStarted(command, context.now());
        context.commandPhase(command, 'executorStarted');
        try {
          await instrumented.execute(command, currentFrame);
          // recordAction(), called explicitly by the executor, is the only
          // acknowledgement boundary. A bare Promise return is not evidence.
          rebaseAfterAcknowledgedClick = options.multiStep && command.type === 'click' &&
            command.timing?.executorAckAt !== undefined;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (command.timing) {
            if (command.timing.invalidatedAt === undefined) command.timing.invalidatedAt = context.now();
            if (command.timing.invalidationReason === undefined) command.timing.invalidationReason = reason;
          }
          context.commandPhase(command, 'dropped');
          context.recordDrop(reason, command);
          // Every executor failure rejects the whole unexecuted remainder. The
          // native fence additionally prevents another round for this intent.
          dropFrom(index + 1, reason);
          if (error instanceof Error && error.name === 'StaleCommandError') {
            nativeFenceTripped = true;
            break;
          }
          throw error;
        }
      }
      if (context.successfulClicks >= options.expectedSteps) break;
      if (drafts.length === 0) break;
    }
  } finally {
    for (const controller of controllers) controller.abort();
    model.close?.();
  }
}

async function runConcurrentTrial(driver: BenchmarkDriver, context: TrialContext): Promise<void> {
  const options = context.options;
  let currentFrame = await driver.capture({ mediaIncluded: options.mediaIncluded, captureMedia: options.captureMedia });
  context.recordCapture(currentFrame);
  context.beginIntent();
  const intent: IntentState = { text: options.instruction, final: true, revision: 1, updatedAt: context.intentAt, utteranceId: `concurrent-${context.trial}` };
  let engine: CueboltEngine | null = null;
  const executor = driver.createExecutor(context.executorHooks((command) => {
    const reason = engine?.commandFenceReason(command) ?? (currentFrame ? commandStaleReason(command, currentFrame, intent) : 'no current capture');
    if (reason) throw staleError(reason);
  }));
  const instrumented = instrumentExecutor(executor, context);
  const model = driver.createModel({ multiStep: options.multiStep, hooks: context.modelHooks(), latencyBucket: options.latencyBucket });
  let postActionCaptureBusy = false;
  let activeCapture: Promise<void> | null = null;
  const observedModel: ModelAdapter = {
    async *stream(input: ModelInput) {
      for await (const event of model.stream(input)) {
        if (event.type === 'done') context.markDone(input.streamId ?? `concurrent-${context.trial}-unknown`);
        yield event;
      }
    },
    close: () => model.close?.(),
  };
  engine = new CueboltEngine({
    model: observedModel,
    executor: instrumented,
    now: context.now,
    minInferenceIntervalMs: options.minInferenceIntervalMs,
    streamedMultiStep: options.multiStep,
    // The benchmark may replan after a fresh capture. Every old stream and
    // queued command remains subject to the same epoch/UI/native fences.
    allowPostActionUiInference: true,
    captureAfterAction: options.multiStep ? async () => {
      postActionCaptureBusy = true;
      try {
        // A periodic capture may already be inside the helper when input ends.
        // Serialize behind it; its completion guard will discard the stale frame.
        if (activeCapture) await activeCapture;
        const next = await driver.capture({ mediaIncluded: options.mediaIncluded, captureMedia: options.captureMedia });
        currentFrame = next;
        context.recordCapture(next);
        return next;
      } finally {
        postActionCaptureBusy = false;
      }
    } : undefined,
    onCommandTiming: (command, phase) => {
      context.commandPhase(command, phase);
      if (phase === 'streamCompleted' && command.timing) context.markDone(command.timing.streamId);
    },
    onExecutionSettled: (command) => context.settleAction(command),
    onEvent: (event) => {
      context.events.push({ ...event });
      if (event.type === 'drop') context.recordDrop(event.message);
      if ((event.type === 'infer' && event.message.startsWith('model error')) ||
          (event.type === 'system' && event.message.startsWith('loop stopped')) ||
          (event.type === 'drop' && event.message.startsWith('execution failed'))) {
        context.error(event.message);
      }
    },
  });
  let producing = true;
  let captureBusy = false;
  let captureTimer: ReturnType<typeof setTimeout> | null = null;
  const produce = () => {
    if (!producing || captureBusy) return;
    if (postActionCaptureBusy || context.activeExecutions > 0 || context.actionBarrierCount > 0 || driver.nativeInputInFlight?.()) {
      if (options.captureIntervalMs >= 0) captureTimer = setTimeout(produce, options.captureIntervalMs);
      return;
    }
    captureBusy = true;
    activeCapture = (async () => {
      try {
        const next = await driver.capture({ mediaIncluded: options.mediaIncluded, captureMedia: options.captureMedia });
        if (!producing) return;
        if (postActionCaptureBusy || context.activeExecutions > 0 || context.actionBarrierCount > 0 || driver.nativeInputInFlight?.()) return;
        currentFrame = next;
        context.recordCapture(next);
        engine?.pushFrame(next);
      } catch (error) {
        if (producing) {
          context.error(error);
          producing = false;
        }
      } finally {
        captureBusy = false;
        if (producing && options.captureIntervalMs >= 0) {
          captureTimer = setTimeout(produce, options.captureIntervalMs);
        }
      }
    })();
  };

  try {
    engine.start();
    engine.pushFrame(currentFrame);
    engine.pushAudio({ text: options.instruction, final: true, utteranceId: intent.utteranceId, at: context.intentAt });
    if (options.captureIntervalMs >= 0) captureTimer = setTimeout(produce, options.captureIntervalMs);
    const timeoutAt = context.now() + options.timeoutMs;
    let erroredAt: number | null = null;
    while (true) {
      const snapshot = engine.getSnapshot();
      const idle = snapshot.activeInference === null && (snapshot.actionQueueSize ?? 0) === 0 &&
        context.activeExecutions === 0 && context.actionBarrierCount === 0;
      const completed = context.completedStreams > 0;
      const quiet = context.now() - context.lastProviderActionAt >= options.quiesceMs;
      if (context.errors.length > 0) {
        // A failed action must not truncate successor accounting. Keep reading
        // the already-open stream until it ends so every late command is parsed
        // and recorded as invalidated rather than silently disappearing when
        // the engine is stopped. Bounded so a wedged adapter cannot hang.
        erroredAt ??= context.now();
        if (snapshot.activeInference === null && idle) break;
        if (context.now() - erroredAt >= Math.min(2000, options.timeoutMs)) break;
      } else if (idle && completed && ((context.successfulClicks >= options.expectedSteps) || quiet)) {
        break;
      }
      if (context.now() >= timeoutAt) throw new Error(`Concurrent benchmark timed out after ${options.timeoutMs} ms`);
      await delay(5);
    }
    // Let the execute loop publish its final acknowledgement/stat update.
    await delay(10);
    context.engineStats = engine.getSnapshot().stats;
  } finally {
    producing = false;
    if (captureTimer) clearTimeout(captureTimer);
    if (activeCapture) await activeCapture;
    context.engineStats = engine.getSnapshot().stats;
    await engine.stop();
    model.close?.();
  }
}

function finiteLatency(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function hasOwn(run: RealBenchmarkRun, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(run, field);
}

function metricValue(run: RealBenchmarkRun, metric: 'timeToFirstCommandMs' | 'finalIntentToActionMs'): number | null {
  if (metric === 'timeToFirstCommandMs') return finiteLatency(run.timeToFirstCommandMs);
  // Artifacts written before the explicit field was introduced remain readable;
  // a present null/invalid new field never falls back to a different measurement.
  return finiteLatency(hasOwn(run, 'finalIntentToActionMs') ? run.finalIntentToActionMs : run.firstActionMs);
}

function completePlannedTrials(runs: RealBenchmarkRun[], plannedTrials: number): boolean {
  if (runs.length !== plannedTrials) return false;
  const ids = new Set(runs.map((run) => run.trial));
  return ids.size === plannedTrials && runs.every((run) =>
    Number.isInteger(run.trial) && run.trial >= 0 && run.trial < plannedTrials);
}

function unverifiedPlannedOutcomes(runs: RealBenchmarkRun[], plannedTrials: number): number {
  const byTrial = new Map<number, RealBenchmarkRun>();
  for (const run of runs) {
    if (Number.isInteger(run.trial) && run.trial >= 0 && run.trial < plannedTrials && !byTrial.has(run.trial)) {
      byTrial.set(run.trial, run);
    }
  }
  let count = 0;
  for (let trial = 0; trial < plannedTrials; trial += 1) {
    const run = byTrial.get(trial);
    if (!run || run.taskComplete === null || run.taskComplete === undefined) count += 1;
  }
  return count;
}

export function summarizeBenchmarkMetric(
  runs: RealBenchmarkRun[],
  plannedTrials: number,
  metric: 'timeToFirstCommandMs' | 'finalIntentToActionMs',
): BenchmarkMetricSummary {
  if (!Number.isInteger(plannedTrials) || plannedTrials < 0) throw new Error('plannedTrials must be a nonnegative integer');
  const values = runs.map((run) => metricValue(run, metric)).filter((value): value is number => value !== null).sort((a, b) => a - b);
  const percentile = (p: number) => values.length ? values[Math.min(values.length - 1, Math.max(0, Math.ceil((p / 100) * values.length) - 1))] : null;
  const completeCoverage = completePlannedTrials(runs, plannedTrials) && values.length === plannedTrials;
  const emptyPlan = plannedTrials === 0 && runs.length === 0;
  const percentileCoverage: BenchmarkPercentileCoverage = emptyPlan ? 'empty' : values.length === 0 ? 'unavailable' : completeCoverage ? 'complete' : 'partial';
  const p95Ms = percentile(95);
  const under1sPassRate = plannedTrials ? values.filter((value) => value < 1000).length / plannedTrials : null;
  return {
    plannedTrials,
    validSamples: values.length,
    meanMs: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
    p50Ms: percentile(50),
    p95Ms,
    under1sPassRate,
    under1sPercentage: under1sPassRate === null ? null : under1sPassRate * 100,
    completeCoverage,
    percentileCoverage,
    gatePassed: emptyPlan ? null : !completeCoverage ? false : p95Ms !== null && p95Ms < 1000,
  };
}

export function summarizeRealRuns(
  runs: RealBenchmarkRun[],
  plannedTrials = runs.length,
  cohort: BenchmarkCohortGateInput = { declaredBucket: null, homogeneous: false },
): RealBenchmarkAggregate {
  if (!Number.isInteger(plannedTrials) || plannedTrials < 0) throw new Error('plannedTrials must be a nonnegative integer');
  const timeToFirstCommand = summarizeBenchmarkMetric(runs, plannedTrials, 'timeToFirstCommandMs');
  const finalIntentToAction = summarizeBenchmarkMetric(runs, plannedTrials, 'finalIntentToActionMs');
  const tokenValue = (run: RealBenchmarkRun) => run.usage.totalTokens ?? run.usage.totalTokenCount;
  const totalTokens = runs.reduce((sum, run) => sum + (typeof tokenValue(run) === 'number' && Number.isFinite(tokenValue(run)) ? Number(tokenValue(run)) : 0), 0);
  const coverage = completePlannedTrials(runs, plannedTrials);
  const emptyPlan = plannedTrials === 0 && runs.length === 0;
  const cohortGatePassed = emptyPlan ? null : coverage && cohort.declaredBucket !== null && cohort.homogeneous;
  return {
    timeToFirstCommand,
    finalIntentToAction,
    cohortGatePassed,
    subSecondGatePassed: emptyPlan ? null : cohortGatePassed === true && timeToFirstCommand.gatePassed === true && finalIntentToAction.gatePassed === true,
    trials: runs.length,
    plannedTrials,
    validLatencySamples: finalIntentToAction.validSamples,
    meanMs: finalIntentToAction.meanMs,
    medianMs: finalIntentToAction.p50Ms,
    p95Ms: finalIntentToAction.p95Ms,
    latencyGatePassed: finalIntentToAction.gatePassed,
    under1sPassRate: finalIntentToAction.under1sPassRate,
    totalTokens,
    usageComplete: plannedTrials > 0 && coverage && runs.every((run) => typeof tokenValue(run) === 'number' && Number.isFinite(tokenValue(run))),
    successfulClicks: runs.reduce((sum, run) => sum + run.successfulClicks, 0),
    acknowledgedStepsCompleteTrials: runs.filter((run) => run.acknowledgedStepsComplete).length,
    taskCompleteTrials: runs.filter((run) => run.taskComplete === true).length,
    outcomeUnverifiedTrials: unverifiedPlannedOutcomes(runs, plannedTrials),
  };
}

export interface BenchmarkEvidenceGates {
  acknowledgementGatePassed: boolean;
  visionEvidencePassed: boolean;
  fullUiaEvidencePassed: boolean;
  jpegEvidencePassed: boolean;
  technicalGatePassed: boolean;
}

/** Technical/evidence gates only; none of these labels verifies app outcomes. */
export function evaluateBenchmarkEvidence(
  result: RealBenchmarkResult,
  options: { vision?: boolean; fullUia?: boolean },
): BenchmarkEvidenceGates {
  const completeRunSet = result.runs.length > 0 && completePlannedTrials(result.runs, result.iterations);
  const acknowledgementGatePassed = result.ok && completeRunSet &&
    result.runs.every((run) => run.acknowledgedStepsComplete);
  const visionRequired = options.vision === true || result.latencyBucket === 'model-vision' || result.mediaIncluded === true;
  const visionEvidencePassed = !visionRequired || (completeRunSet && result.runs.every((run) => {
    const captureHashes = new Set(run.captures.map((capture) => capture.native?.jpeg?.sha256).filter((hash): hash is string => Boolean(hash)));
    return run.providerRequests.length > 0 && run.providerRequests.every((request) =>
      request.mediaIncluded === true && request.route === 'vision' &&
      typeof request.mediaSha256 === 'string' && captureHashes.has(request.mediaSha256));
  }));
  const fullUiaRequired = options.fullUia === true || result.fullUiaTree === true || result.require34 === true;
  const fullUiaEvidencePassed = !fullUiaRequired || (completeRunSet && result.runs.every((run) =>
    run.captures.length > 0 && run.captures.every((capture) =>
      capture.native?.fullUiaTree === true && capture.native.snapshotTruncated === false &&
      capture.native.eligibleAllowlistedCount === 34) &&
    run.prompts.length > 0 && run.prompts.every((prompt) =>
      prompt.eligibleCount === 34 && prompt.targetCount === 34)));
  // Text-only single-step runs deliberately capture no JPEG. Older artifacts
  // with no captureMedia declaration retain the previous JPEG requirement.
  const jpegRequired = visionRequired || result.captureMedia !== false;
  const jpegEvidencePassed = !jpegRequired || (completeRunSet && result.runs.every((run) =>
    run.captures.length > 0 && run.captures.every((capture) =>
      Boolean(capture.native?.jpeg) && Number(capture.mediaBytes) > 0)));
  const cohortEvidencePassed = result.latencyBucket == null ||
    (result.cohort?.homogeneous === true && result.aggregate.cohortGatePassed === true);
  return {
    acknowledgementGatePassed,
    visionEvidencePassed,
    fullUiaEvidencePassed,
    jpegEvidencePassed,
    technicalGatePassed: result.contract !== null && acknowledgementGatePassed && visionEvidencePassed && fullUiaEvidencePassed && jpegEvidencePassed && cohortEvidencePassed,
  };
}

function cohortReport(runs: RealBenchmarkRun[], options: NormalizedBenchmarkOptions): RealBenchmarkCohortReport {
  const observedOrigins = [...new Set(runs.flatMap((run) => run.observedOrigins ?? []))].sort();
  const observedRoutes = [...new Set(runs.flatMap((run) => run.observedRoutes ?? []))].sort();
  const expectedRoute = options.latencyBucket === 'model-text' ? 'text' : options.latencyBucket === 'model-vision' ? 'vision' : null;
  const expectedMedia = options.latencyBucket === 'model-vision';
  const homogeneous = options.latencyBucket !== null && runs.length > 0 && runs.every((run) =>
    (run.observedOrigins ?? []).length > 0 && (run.observedOrigins ?? []).every((origin) => origin === 'model') &&
    (run.observedRoutes ?? []).length > 0 && (run.observedRoutes ?? []).every((route) => route === expectedRoute) &&
    run.providerRequests.length > 0 && run.providerRequests.every((request) =>
      request.route === expectedRoute && request.mediaIncluded === expectedMedia) &&
    run.actions.some((action) => action.ok === true && action.type === 'click' && action.origin === 'model' && action.route === expectedRoute) &&
    run.actions.every((action) => action.origin === 'model' && action.route === expectedRoute));
  return {
    declaredBucket: options.latencyBucket,
    plannedTrials: options.iterations,
    completedTrials: runs.length,
    observedOrigins,
    observedRoutes,
    localCommandCount: runs.reduce((sum, run) => sum + (run.localCommandCount ?? 0), 0),
    modelCommandCount: runs.reduce((sum, run) => sum + (run.modelCommandCount ?? 0), 0),
    homogeneous,
    localRouterExercised: false,
  };
}

export async function runRealBenchmark(driver: BenchmarkDriver, rawOptions: RealBenchmarkOptions): Promise<RealBenchmarkResult> {
  const options = normalizeOptions(rawOptions);
  const runs: RealBenchmarkRun[] = [];
  const warmupRuns: RealBenchmarkRun[] = [];
  let contract: BenchmarkContract | null = null;
  let executedTrials = 0;
  let stop = false;
  const executeTrial = async (phase: RealBenchmarkPhase, trial: number): Promise<void> => {
    const context = new TrialContext(trial, options, Date.now, phase, executedTrials === 0);
    executedTrials += 1;
    try {
      if (options.mode === 'sequential') await runSequentialTrial(driver, context);
      else await runConcurrentTrial(driver, context);
    } catch (error) {
      context.error(error);
    }
    context.validateDeclaredCohort();
    const run = context.finalize();
    if (phase === 'warmup') warmupRuns.push(run);
    else runs.push(run);
    // Do not repeatedly send provider/input requests after any unsuccessful
    // trial (including a no-click warm-up). Unrun planned trials remain absent
    // and therefore fail coverage rather than disappearing from the denominator.
    if (!run.ok) stop = true;
  };
  try {
    contract = driver.contract?.(options.multiStep, options.latencyBucket) ?? null;
    for (let trial = 0; trial < options.warmupIterations && !stop; trial += 1) {
      await executeTrial('warmup', trial);
    }
    for (let trial = 0; trial < options.iterations && !stop; trial += 1) {
      await executeTrial('measured', trial);
    }
  } finally {
    await driver.close();
  }
  const cohort = cohortReport(runs, options);
  const warmupCohort = cohortReport(warmupRuns, { ...options, iterations: options.warmupIterations });
  const aggregate = summarizeRealRuns(runs, options.iterations, cohort);
  const warmupAggregate = summarizeRealRuns(warmupRuns, options.warmupIterations, warmupCohort);
  const coldRun = warmupRuns[0] ?? runs[0] ?? null;
  const endpointHost = typeof contract?.adapter.endpointHost === 'string' ? contract.adapter.endpointHost : 'unknown';
  const endpointRegion = typeof contract?.adapter.endpointLocation === 'string' ? contract.adapter.endpointLocation : null;
  const warmupComplete = warmupRuns.length === options.warmupIterations && warmupRuns.every((run) => run.ok);
  return {
    kind: 'cuebolt-real-benchmark-v1',
    mode: options.mode,
    ok: warmupComplete && runs.length === options.iterations && runs.every((run) => run.ok),
    provider: options.provider,
    model: options.model,
    instruction: options.instruction,
    targetTitle: options.targetTitle,
    multiStep: options.multiStep,
    mediaIncluded: options.mediaIncluded,
    captureMedia: options.captureMedia,
    fullUiaTree: options.fullUiaTree,
    require34: options.require34,
    expectedSteps: options.expectedSteps,
    iterations: options.iterations,
    warmupIterations: options.warmupIterations,
    latencyBucket: options.latencyBucket,
    endpoint: contract ? { host: endpointHost, region: endpointRegion } : null,
    cohort,
    metricDefinitions: {
      timeToFirstCommandMs: 'final intent timestamp after initial capture to first executable parsed command; missing/invalid clocks are null',
      finalIntentToActionMs: 'final intent timestamp after initial capture to first successful native click acknowledgement; raw precision; legacy firstActionMs aliases this field',
      providerRequestTimeToFirstCommandMs: 'provider request startedAt to first parsed provider command, retained only inside providerRequests; not substituted for benchmark timeToFirstCommandMs or TTFT',
    },
    coldStartup: coldRun ? {
      phase: coldRun.phase,
      trial: coldRun.trial,
      totalMs: coldRun.totalMs,
      timeToFirstCommandMs: coldRun.timeToFirstCommandMs,
      finalIntentToActionMs: coldRun.finalIntentToActionMs,
      includedInMeasuredAggregate: coldRun.phase === 'measured',
    } : null,
    taskSuccessVerified: false,
    contract,
    runs,
    warmupRuns,
    aggregate,
    warmupAggregate,
    notes: [
      'Real driver only: no ScriptedModel, DemoWorld, coordinate click, or virtual executor fallback.',
      'Sequential buffers the complete response before executor handoff, then re-captures and re-fences before each buffered command; concurrent dispatches validated commands as their JSON objects close. Single-step mode is sequential-only and rejects multiple executable commands before input.',
      'timeToFirstCommandMs is final intent timestamp (after initial capture) to the first executable parsed command; it is not provider TTFT or the adapter request-scoped timeToFirstCommandMs. finalIntentToActionMs and legacy firstActionMs are final intent to first explicit successful native click acknowledgement, with raw precision.',
      'Initial capture/helper startup is excluded from both final-intent metrics but included in totalMs. The first executed run is marked coldStartup; warm-up runs are stored separately and never silently removed from the artifact. A fresh provider adapter is created per trial, so warm-up does not prove a reused warm provider connection.',
      'taskComplete is null and taskSuccessVerified is false unless an independent outcome label is added later; acknowledgedStepsComplete is only a planned-click count.',
      'under1sPassRate and under1sPercentage use all planned measured trials as their denominator, so failed, missing, and no-action trials are not passes. Percentiles use nearest rank over valid samples and never replace the coverage gate; percentileCoverage marks empty/unavailable/partial/complete distributions. outcomeUnverifiedTrials includes unrun planned trials.',
      'cohortGatePassed requires a declared homogeneous complete cohort with raw provider/command route/origin evidence and a successful model click; it does not verify application outcome.',
      'latencyGatePassed covers finalIntentToActionMs; subSecondGatePassed requires a declared homogeneous complete cohort plus both requested metrics with complete planned coverage and nearest-rank p95 strictly < 1,000 ms. Unbucketed/mixed-route artifacts cannot pass the combined gate. Null means a genuinely empty plan with no runs, not zero latency; zero planned trials with actual runs is malformed and fails. Technical evidence and task-success gates remain separate.',
      'Declared model-text/model-vision buckets are checked against actual provider and command route/origin metadata. This real CLI does not install LocalCommandRouter; local/unknown origins fail closed rather than entering a model aggregate, and no local performance cohort is fabricated.',
      'totalTokens sums reported provider usage; usageComplete=false means the total is a lower bound, not an exact session total. DeepSeek reasoningTokens/reasoningTokensDerived and promptCacheHitTokens/promptCacheMissTokens are recorded per request from provider-reported usage only.',
      'External UI/intent changes invalidate remaining multi-step commands. A trusted capture immediately after an acknowledged click may atomically rebase successors by unique original UIA identity; target metadata, bounds, foreground, allowlist, or completeness mismatches still drop the whole remainder.',
      'Provider requests are stateless: no server-side conversation store is used. Gemini uses GenerateContent; DeepSeek uses OpenAI-compatible Chat Completions SSE with thinking explicitly disabled or enabled by DEEPSEEK_THINKING.',
    ],
  };
}
