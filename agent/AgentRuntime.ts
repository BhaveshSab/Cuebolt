import { createHash } from 'node:crypto';
import { applySpokenCorrection } from './SpokenCorrection';
import { CueboltEngine, commandStaleReason } from '../src/engine/CueboltEngine';
import type { ActionRoute, Command, EngineEvent, ModelAdapter, ScreenFrame } from '../src/engine/types';
import type { FramePacket, HostControlMessage } from '../src/shared/realProtocol';
import type { AgentConfig } from './config';
import {
  providerRuntimeSettings,
  selectedModel,
  selectedProvider,
  validateLiveConfig,
} from './config';
import { DeepgramStt } from './DeepgramStt';
import { DryRunModel } from './DryRunModel';
import { DryRunExecutor, WindowsNativeExecutor, type NativeSnapshot, type NativeSnapshotProvider } from './Executors';
import { GeminiModelAdapter } from './GeminiModelAdapter';
import { DeepSeekModelAdapter } from './DeepSeekModelAdapter';
import {
  accumulateProviderUsage,
  type ModelProvider,
  type ProviderRequestTiming,
  type ProviderUsage,
} from './ProviderTelemetry';
import {
  commandTimingKey,
  markCommandExecutorAck,
  measureFinalIntentToAction,
  measureLatestStimulusToAction,
  measureNativePhaseAttribution,
  mergeCommandTiming,
  mergeRequestTiming,
  type CommandTiming,
  type CommandTimingPhase,
} from '../src/engine/telemetry';
import { LocalCommandRouter, type LocalRouteDiagnostic } from './LocalCommandRouter';

export interface ActionTiming {
  commandId: string;
  type: Command['type'];
  target?: string;
  ok: boolean;
  intentRevision: number;
  intentAt: number;
  frameAt: number;
  commandCompletedAt: number;
  actionAt: number;
  finalIntentToActionMs?: number;
  latestStimulusToActionMs?: number;
  route?: ActionRoute;
  requestId?: string;
  origin?: 'local' | 'model';
  provider?: 'dry-run' | ModelProvider;
  detail: string;
  streamId?: string;
  commandIndex?: number;
  parsedAt?: number;
  queuedAt?: number;
  dispatchedAt?: number;
  executorStartedAt?: number;
  executorReceivedAt?: number;
  nativeCallStartAt?: number;
  nativeCallReturnAt?: number;
  ackSentAt?: number;
  executorAckAt?: number;
  streamCompletedAt?: number;
  deltaBeforeStreamEndMs?: number;
  executorDurationMs?: number;
  queueDurationMs?: number;
  approvalMs?: number;
  nativeSnapshotMs?: number;
  nativeValidationMs?: number;
  nativeSendInputMs?: number;
  nativeTotalMs?: number;
  nativeRoundTripMs?: number;
  nativeRequestSubmittedAt?: number;
  nativeHelperReceivedAt?: number;
  nativeResponseSentAt?: number;
  nativeHostReceivedAt?: number;
  nativeHostWriteMs?: number;
  nativeHelperDispatchMs?: number;
  nativeRequestDeliveryMs?: number;
  nativeResponseResidualMs?: number;
  hostPreNativeMs?: number;
  hostResponseToAckMs?: number;
  nativeRoundTripResidualMs?: number;
  invalidatedAt?: number;
  invalidationReason?: string;
}

type AudioDropReason =
  | 'not-running'
  | 'native-unavailable'
  | 'native-incomplete'
  | 'stt-unavailable'
  | 'stt-closed'
  | 'stt-packet-too-large'
  | 'stt-backpressure';

type AudioDropCounts = Record<AudioDropReason, number>;

const freshAudioDropCounts = (): AudioDropCounts => ({
  'not-running': 0,
  'native-unavailable': 0,
  'native-incomplete': 0,
  'stt-unavailable': 0,
  'stt-closed': 0,
  'stt-packet-too-large': 0,
  'stt-backpressure': 0,
});

interface RuntimeMetrics {
  framesReceived: number;
  audioPacketsReceived: number;
  audioPacketsDropped: number;
  audioPacketsDroppedByReason: AudioDropCounts;
  frameTransportMs: number[];
  actionTimings: ActionTiming[];
  usage: ProviderUsage;
  providerRequests: ProviderRequestTiming[];
  provider: 'dry-run' | ModelProvider;
  /** Trusted per-command timing records, keyed by request/stream + ordinal. */
  commandTimings: CommandTiming[];
  routes: LocalRouteDiagnostic[];
  mode: 'dry-run' | 'live';
  nativeState?: string;
  engine?: unknown;
}

/** Owns real adapters and bridges WebRTC input to the existing four-loop engine. */
export class AgentRuntime {
  private engine: CueboltEngine | null = null;
  private model: ModelAdapter | null = null;
  private executor: (NativeSnapshotProvider & { validate(command: Command, frame: ScreenFrame): boolean; execute(command: Command, frame: ScreenFrame): Promise<void>; close(): void }) | null = null;
  private stt: DeepgramStt | null = null;
  private nativePoll: ReturnType<typeof setTimeout> | null = null;
  private nativeSnapshot: NativeSnapshot | null = null;
  private nativeSnapshotBusy = false;
  private nativePostActionSnapshots = 0;
  /** Periodic polling yields the single helper pipe while an inference stream may produce a click. */
  private nativePollPausedForInference = false;
  private nativePollResumeTimer: ReturnType<typeof setTimeout> | null = null;
  private nativeCaptureChain: Promise<void> = Promise.resolve();
  private nativeActionBarriers = new WeakSet<Command>();
  private nativeActionBarrierCount = 0;
  private lifecycleGeneration = 0;
  private finalUtteranceSequence = 0;
  private lastNativeErrorAt = 0;
  private latestPacket: FramePacket | null = null;
  private lastSemanticHash = '';
  private uiVersion = 0;
  private running = false;
  private lifecycle: Promise<void> = Promise.resolve();
  private approvals = new Map<string, { resolve: (approved: boolean) => void; timer: ReturnType<typeof setTimeout> }>();
  private metrics: RuntimeMetrics;
  private readonly commandTimingLedger = new Map<string, CommandTiming>();
  /** Exact object identity avoids conflating repeated IDs such as `gemini-1`. */
  private readonly actionTimingCommands = new WeakMap<ActionTiming, Command>();
  private recordedActions = new WeakSet<Command>();
  private sendControl: (message: HostControlMessage) => void = () => undefined;
  private readonly config: AgentConfig;

  constructor(config: AgentConfig) {
    this.config = config;
    this.metrics = this.freshMetrics();
  }

  setControlSender(sender: (message: HostControlMessage) => void): void {
    this.sendControl = sender;
  }

  get mode(): 'dry-run' | 'live' {
    return this.config.dryRun ? 'dry-run' : 'live';
  }

  get isRunning(): boolean {
    return this.running;
  }

  get nativeState(): string {
    if (this.config.dryRun) return 'disabled';
    if (!this.running) return 'stopped';
    if (!this.nativeSnapshot) return 'waiting-for-native-snapshot';
    return this.nativeSnapshot.truncated ? 'incomplete-input-disabled' : 'ready';
  }

  start(): Promise<void> {
    return this.enqueueLifecycle(() => this.startLocked());
  }

  private async startLocked(): Promise<void> {
    if (this.running) return;
    const generation = ++this.lifecycleGeneration;
    if (!this.config.dryRun) {
      const missing = validateLiveConfig(this.config);
      if (missing.length) throw new Error(`Live mode is not configured: ${missing.join(', ')}`);
    }
    const runtimeSettings = providerRuntimeSettings(this.config);

    this.metrics = this.freshMetrics();
    this.commandTimingLedger.clear();
    this.nativeSnapshot = null;
    this.nativeSnapshotBusy = false;
    this.nativePostActionSnapshots = 0;
    this.nativePollPausedForInference = false;
    if (this.nativePollResumeTimer) clearTimeout(this.nativePollResumeTimer);
    this.nativePollResumeTimer = null;
    this.nativeCaptureChain = Promise.resolve();
    this.nativeActionBarriers = new WeakSet<Command>();
    this.nativeActionBarrierCount = 0;
    this.recordedActions = new WeakSet<Command>();
    // Do not inherit a previous session's native execution barrier.
    this.executor = null;
    this.finalUtteranceSequence = 0;
    this.lastSemanticHash = '';
    this.uiVersion = 0;
    this.lastNativeErrorAt = 0;
    let model: ModelAdapter;
    let localRouter: LocalCommandRouter | undefined;
    this.model = null;
    if (this.config.dryRun) {
      model = new DryRunModel();
      this.model = model;
      this.executor = new DryRunExecutor((command, ok, detail) => this.recordAction(command, ok, detail));
    } else {
      const provider = selectedProvider(this.config);
      const onUsage = (usage: ProviderUsage) => this.recordUsage(generation, usage);
      const onTiming = (timing: ProviderRequestTiming) => this.recordProviderTiming(generation, timing);
      if (provider === 'deepseek') {
        const settings = this.config.deepseek;
        if (!settings) throw new Error('DeepSeek provider settings are missing');
        model = new DeepSeekModelAdapter({
          apiKey: settings.apiKey,
          model: settings.model,
          baseUrl: settings.baseUrl,
          thinking: settings.thinking,
          reasoningEffort: settings.reasoningEffort,
          imageDetail: settings.imageDetail,
          mediaMode: settings.mediaMode,
          maxOutputTokens: settings.maxOutputTokens,
          elementLimit: settings.elementLimit,
          logPrompts: settings.logPrompts,
          allowedTargets: this.config.allowedTargets,
          multiStep: runtimeSettings.multiStep,
          onUsage,
          onTiming,
        });
      } else if (provider === 'gemini') {
        model = new GeminiModelAdapter({
          apiKey: this.config.gemini.apiKey,
          model: this.config.gemini.model,
          baseUrl: this.config.gemini.baseUrl,
          cachedContent: this.config.gemini.cachedContent,
          thinkingBudget: this.config.gemini.thinkingBudget,
          thinkingLevel: this.config.gemini.thinkingLevel,
          mediaResolution: this.config.gemini.mediaResolution,
          mediaMode: this.config.gemini.mediaMode,
          maxOutputTokens: this.config.gemini.maxOutputTokens,
          elementLimit: this.config.gemini.elementLimit,
          transport: this.config.gemini.transport,
          priorityPayGo: this.config.gemini.priorityPayGo,
          priorityOnly: this.config.gemini.priorityOnly,
          accessToken: this.config.gemini.accessToken,
          vertexProject: this.config.gemini.vertexProject,
          vertexLocation: this.config.gemini.vertexLocation,
          logPrompts: this.config.gemini.logPrompts,
          allowedTargets: this.config.allowedTargets,
          multiStep: runtimeSettings.multiStep,
          retryBackoffMs: this.config.gemini.retryBackoffMs,
          onUsage,
          onTiming,
        });
      } else {
        throw new Error(`Unsupported model provider: ${String(provider)}`);
      }
      this.model = model;
      localRouter = new LocalCommandRouter({
        allowedTargets: this.config.allowedTargets,
        onDiagnostic: (diagnostic) => {
          if (generation !== this.lifecycleGeneration) return;
          this.metrics.routes.push(diagnostic);
          if (this.metrics.routes.length > 256) this.metrics.routes.shift();
        },
      });
      this.executor = new WindowsNativeExecutor(
        this.config.windowsAgentPath,
        this.config.allowedTargets,
        this.config.requireApproval,
        (command) => this.requestApproval(command),
        (command, ok, detail) => {
          if (generation !== this.lifecycleGeneration) return;
          // The executor's own in-flight flag ends when execute() returns. Keep
          // a separate acknowledgement barrier through post-action revalidation.
          if (ok) this.holdNativeAction(command);
          this.recordAction(command, ok, detail);
        },
        (command) => {
          if (generation !== this.lifecycleGeneration) {
            const error = new Error('Session changed before native input');
            error.name = 'StaleCommandError';
            throw error;
          }
          this.assertCommandCurrent(command);
        },
        {
          fullUiaTree: runtimeSettings.fullUiaTree,
          onNativeInputSettled: () => this.scheduleNativePoll(generation, true),
        },
      );
      this.stt = new DeepgramStt({
        apiKey: this.config.deepgram.apiKey,
        model: this.config.deepgram.model,
        endpointingMs: this.config.deepgram.endpointingMs,
        utteranceEndMs: this.config.deepgram.utteranceEndMs,
      });
      this.stt.onTranscript = (update) => {
        if (generation !== this.lifecycleGeneration) return;
        // A single final can contain an abandoned clause plus a correction
        // ("Click one. Actually, click two."). Only the corrected clause may act.
        const effectiveText = update.final ? applySpokenCorrection(update.text).text : update.text;
        const effective = effectiveText === update.text ? update : { ...update, text: effectiveText };
        this.sendControl({ type: 'transcript', ...effective });
        // STT callbacks can arrive after the target changes or disconnects.
        // Never feed them into an engine that is no longer safely targeted.
        if (!this.running || (!this.config.dryRun && this.nativeState !== 'ready')) return;
        const utteranceId = update.final
          ? `stt-${generation}-${++this.finalUtteranceSequence}`
          : undefined;
        this.engine?.pushAudio({
          text: effectiveText,
          final: update.final,
          ...(utteranceId ? { utteranceId } : {}),
          at: Date.now(),
        });
      };
      this.stt.onStatus = (state) => {
        if (generation === this.lifecycleGeneration) this.sendControl({ type: 'status', state: `stt:${state}` });
      };
      this.stt.onError = (error) => {
        if (generation === this.lifecycleGeneration) this.sendControl({ type: 'host-error', message: `STT: ${error.message}` });
      };
      try {
        await this.stt.connect();
        // Verify the helper protocol now, but do not require the browser console's
        // own foreground snapshot. Spatial input stays disabled until a stable
        // snapshot of the actual target window arrives on the native poll.
        await this.executor!.ping();
      } catch (error) {
        await this.stopLocked();
        throw error;
      }
    }

    this.model = model;
    this.engine = new CueboltEngine({
      model,
      localRouter,
      executor: this.executor,
      now: () => Date.now(),
      minInferenceIntervalMs: runtimeSettings.minInferenceIntervalMs,
      streamedMultiStep: runtimeSettings.multiStep,
      captureAfterAction: !this.config.dryRun && runtimeSettings.multiStep
        ? (command) => this.capturePostActionFrame(generation)
        : undefined,
      onCommandTiming: (command, phase) => {
        if (generation === this.lifecycleGeneration) this.recordCommandTiming(command, phase);
      },
      onExecutionSettled: (command) => {
        if (generation === this.lifecycleGeneration) this.settleNativeAction(command);
      },
      // Live UI-only changes after an acknowledged click must not open another
      // provider stream for the same finalized intent revision.
      allowPostActionUiInference: false,
      onEvent: (event) => this.forwardEvent(event),
    });
    this.engine.start();
    this.running = true;
    if (this.config.dryRun) {
      // Explicitly synthetic: allows typed transport tests without camera/mic permission.
      this.lastSemanticHash = 'dry-run-static-ui';
      this.uiVersion = 1;
      this.engine.pushFrame({
        frameId: 0,
        capturedAt: Date.now(),
        uiVersion: 1,
        semanticHash: 'dry-run-static-ui',
        scene: { name: 'dry-run', title: 'Synthetic dry-run frame', elements: [], status: 'idle' },
      });
    }
    if (!this.config.dryRun) this.scheduleNativePoll(generation, true);
    this.sendControl({
      type: 'ready',
      dryRun: this.config.dryRun,
      native: this.nativeState,
      model: this.config.dryRun ? 'loopback' : selectedModel(this.config),
      provider: this.config.dryRun ? 'dry-run' : selectedProvider(this.config),
      stt: this.config.dryRun ? 'typed-input-only' : this.config.deepgram.model,
    });
  }

  pushFrame(packet: FramePacket): void {
    if (!this.running || !this.engine) return;
    this.latestPacket = packet;
    this.metrics.framesReceived += 1;
    const transport = Date.now() - packet.capturedAt;
    if (Number.isFinite(transport) && transport >= 0 && transport < 300_000) {
      this.metrics.frameTransportMs.push(transport);
      if (this.metrics.frameTransportMs.length > 256) this.metrics.frameTransportMs.shift();
    }
    this.acceptFrame(packet);
    if (this.metrics.framesReceived % 30 === 0) this.publishMetrics();
  }

  private acceptFrame(packet: FramePacket): void {
    if (!this.engine) return;
    // Hold live frames until UI Automation can supply matching target semantics.
    // The latest packet remains stored and is released when a stable snapshot arrives.
    if (!this.config.dryRun && (!this.nativeSnapshot || this.nativeSnapshot.truncated)) return;
    // Hold browser frames while native input is being acknowledged. The
    // post-action UIA capture below is the authoritative next semantic frame.
    if (this.nativePostActionSnapshots > 0 || this.nativeCaptureBlocked) return;
    const semanticHash = this.nativeSnapshot?.semanticHash ?? (this.config.dryRun
      ? 'dry-run-static-ui'
      : createHash('sha256').update(packet.jpeg).digest('hex'));
    if (semanticHash !== this.lastSemanticHash) {
      this.lastSemanticHash = semanticHash;
      this.uiVersion += 1;
    }
    const capturedAt = Math.abs(Date.now() - packet.capturedAt) < 300_000 ? packet.capturedAt : Date.now();
    const frame: ScreenFrame = {
      frameId: packet.frameId,
      capturedAt,
      foregroundHwnd: this.nativeSnapshot?.foregroundHwnd,
      uiVersion: this.uiVersion,
      semanticHash,
      scene: this.nativeSnapshot?.scene ?? {
        name: this.config.dryRun ? 'dry-run' : 'shared-screen',
        title: this.config.dryRun ? 'Dry-run shared screen' : 'Shared screen',
        subtitle: 'Waiting for native accessibility snapshot',
        elements: [],
        status: 'idle',
      },
      media: {
        width: packet.width,
        height: packet.height,
        encoding: 'jpeg',
        data: packet.jpeg,
      },
    };
    this.engine.pushFrame(frame);
  }

  pushAudio(data: ArrayBuffer | ArrayBufferView): void {
    this.metrics.audioPacketsReceived += 1;
    if (!this.running) {
      this.recordAudioDrop('not-running');
      return;
    }
    if (!this.config.dryRun && this.nativeState !== 'ready') {
      // Do not queue speech that was spoken before the target became ready.
      this.recordAudioDrop(this.nativeState === 'incomplete-input-disabled'
        ? 'native-incomplete'
        : 'native-unavailable');
      return;
    }
    if (this.config.dryRun || !this.stt) {
      this.recordAudioDrop('stt-unavailable');
      return;
    }
    const result = this.stt.send(data);
    if (result !== 'sent') {
      const reason: AudioDropReason = result === 'closed'
        ? 'stt-closed'
        : result === 'packet-too-large'
          ? 'stt-packet-too-large'
          : 'stt-backpressure';
      this.recordAudioDrop(reason);
    }
  }

  private recordAudioDrop(reason: AudioDropReason): void {
    this.metrics.audioPacketsDropped += 1;
    this.metrics.audioPacketsDroppedByReason[reason] += 1;
  }

  instruction(text: string): void {
    const raw = text.trim().slice(0, 4096);
    if (!raw || !this.engine || !this.running) return;
    if (!this.config.dryRun && this.nativeState !== 'ready') return;
    const cleaned = applySpokenCorrection(raw).text;
    const utteranceId = `typed-${this.lifecycleGeneration}-${++this.finalUtteranceSequence}`;
    this.engine.pushAudio({ text: cleaned, final: true, utteranceId, at: Date.now() });
    this.sendControl({ type: 'transcript', text: cleaned, final: true });
  }

  approval(commandId: string, approved: boolean): void {
    const pending = this.approvals.get(commandId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.approvals.delete(commandId);
    pending.resolve(approved);
  }

  getMetrics(): RuntimeMetrics {
    const commandTimings = [...this.commandTimingLedger.values()].map((timing) => ({ ...timing }));
    const engine = this.engine?.getSnapshot();
    const metricsEngine = engine
      ? { ...engine, frame: engine.frame ? { ...engine.frame } : null }
      : undefined;
    // Engine frames own JPEG bytes for inference. Metrics are JSON control
    // messages, not an image transport: omit media before serialization so a
    // Uint8Array never expands into a huge numeric-key object on the host or
    // browser main thread. Diagnostics receive the same media-free snapshot.
    if (metricsEngine?.frame) delete metricsEngine.frame.media;
    return {
      ...this.metrics,
      audioPacketsDroppedByReason: { ...this.metrics.audioPacketsDroppedByReason },
      frameTransportMs: [...this.metrics.frameTransportMs],
      actionTimings: this.metrics.actionTimings.map((timing) => ({ ...timing })),
      usage: { ...this.metrics.usage },
      commandTimings,
      providerRequests: this.metrics.providerRequests.map((request) => ({
        ...request,
        usage: request.usage ? { ...request.usage } : undefined,
        attempts: request.attempts?.map((attempt) => ({
          ...attempt,
          usage: attempt.usage ? { ...attempt.usage } : undefined,
        })),
        commandTimings: commandTimings.filter((timing) => timing.requestId === request.requestId),
      })),
      routes: this.metrics.routes.map((route) => ({ ...route })),
      nativeState: this.nativeState,
      engine: metricsEngine,
    };
  }

  publishMetrics(): void {
    this.sendControl({ type: 'metrics', metrics: this.getMetrics() });
  }

  stop(): Promise<void> {
    return this.enqueueLifecycle(() => this.stopLocked());
  }

  private enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
    const result = this.lifecycle.then(operation);
    this.lifecycle = result.catch(() => undefined);
    return result;
  }

  private async stopLocked(): Promise<void> {
    this.running = false;
    this.lifecycleGeneration += 1;
    this.nativeSnapshotBusy = false;
    this.nativePollPausedForInference = false;
    if (this.nativePollResumeTimer) clearTimeout(this.nativePollResumeTimer);
    this.nativePollResumeTimer = null;
    this.clearNativePollTimer();
    for (const pending of this.approvals.values()) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    this.approvals.clear();
    await this.engine?.stop();
    this.engine = null;
    this.model?.close?.();
    this.model = null;
    this.stt?.close();
    this.stt = null;
    this.executor?.close();
    this.executor = null;
    this.nativeSnapshot = null;
    this.latestPacket = null;
  }

  private holdNativeAction(command: Command): void {
    if (this.nativeActionBarriers.has(command)) return;
    this.nativeActionBarriers.add(command);
    this.nativeActionBarrierCount += 1;
    // Cancel only a pending timer. A helper read already in flight cannot be
    // cancelled safely; its generation/barrier checks below keep it stale.
    this.clearNativePollTimer();
  }

  private settleNativeAction(command: Command): void {
    if (!this.nativeActionBarriers.delete(command)) return;
    this.nativeActionBarrierCount = Math.max(0, this.nativeActionBarrierCount - 1);
    if (this.nativeActionBarrierCount === 0) {
      // Inference-driven pause ends once every acknowledged action has settled.
      if (this.nativePollPausedForInference) this.resumeNativePolling(this.lifecycleGeneration);
      else this.scheduleNativePoll(this.lifecycleGeneration, true);
    }
  }

  /**
   * Stop scheduling background periodic snapshots as soon as a final intent
   * opens an inference stream. The helper pipe stays free for the imminent
   * click; the click itself still performs a fresh snapshot + semantic-hash
   * validation inside the native helper, so no fence is weakened.
   */
  private pauseNativePollingForInference(): void {
    if (this.config.dryRun || !this.running) return;
    if (this.nativePollPausedForInference) return;
    this.nativePollPausedForInference = true;
    this.clearNativePollTimer();
    if (this.nativePollResumeTimer) clearTimeout(this.nativePollResumeTimer);
    // Bounded fallback: a stream that ends without an executable command must
    // never leave periodic polling paused indefinitely.
    this.nativePollResumeTimer = setTimeout(() => {
      this.nativePollResumeTimer = null;
      this.resumeNativePolling(this.lifecycleGeneration);
    }, 4000);
  }

  private resumeNativePolling(generation = this.lifecycleGeneration): void {
    if (this.nativePollResumeTimer) {
      clearTimeout(this.nativePollResumeTimer);
      this.nativePollResumeTimer = null;
    }
    if (!this.nativePollPausedForInference) return;
    this.nativePollPausedForInference = false;
    if (this.running && generation === this.lifecycleGeneration) this.scheduleNativePoll(generation, true);
  }

  private clearNativePollTimer(): void {
    if (this.nativePoll) clearTimeout(this.nativePoll);
    this.nativePoll = null;
  }

  /** One outstanding timer/read; the next delay starts after the prior read settles. */
  private scheduleNativePoll(generation: number, immediate = false): void {
    if (this.config.dryRun || !this.running || generation !== this.lifecycleGeneration ||
        this.nativeCaptureBlocked || this.nativePostActionSnapshots > 0 || this.nativePollPausedForInference) return;
    this.clearNativePollTimer();
    const interval = providerRuntimeSettings(this.config).nativePollIntervalMs;
    this.nativePoll = setTimeout(() => {
      this.nativePoll = null;
      void this.refreshNativeSnapshot(generation).finally(() => {
        this.scheduleNativePoll(generation);
      });
    }, immediate ? 0 : interval);
  }

  private get nativeCaptureBlocked(): boolean {
    return this.nativeActionBarrierCount > 0 ||
      (this.executor instanceof WindowsNativeExecutor && this.executor.nativeInputInFlight);
  }

  private assertCommandCurrent(command: Command): void {
    const snapshot = this.engine?.getSnapshot();
    const reason = command.frameSensitive !== false && !this.nativeSnapshot
      ? 'Waiting for a stable native UI snapshot; spatial input is disabled'
      : this.nativeSnapshot?.truncated
        ? 'Native UI snapshot is incomplete; input is disabled'
        : this.engine?.commandFenceReason?.(command) ?? commandStaleReason(command, snapshot?.frame ?? null, snapshot?.intent ?? null);
    if (reason || (this.nativeSnapshot && this.nativeSnapshot.semanticHash !== command.semanticHash)) {
      const error = new Error(reason ?? 'Native UI snapshot changed after approval');
      error.name = 'StaleCommandError';
      throw error;
    }
  }

  private async refreshNativeSnapshot(generation = this.lifecycleGeneration): Promise<void> {
    const executor = this.executor;
    if (!executor || this.nativeSnapshotBusy || this.nativePostActionSnapshots > 0 ||
        !this.running || generation !== this.lifecycleGeneration || this.nativeCaptureBlocked ||
        this.nativePollPausedForInference) return;
    this.nativeSnapshotBusy = true;
    const operation = this.nativeCaptureChain.then(() => this.refreshNativeSnapshotSerialized(generation, executor));
    this.nativeCaptureChain = operation.catch(() => undefined);
    try {
      await operation;
    } finally {
      if (generation === this.lifecycleGeneration) this.nativeSnapshotBusy = false;
    }
  }

  private async refreshNativeSnapshotSerialized(generation: number, executor: NonNullable<AgentRuntime['executor']>): Promise<void> {
    if (!this.running || generation !== this.lifecycleGeneration || executor !== this.executor ||
        this.nativePostActionSnapshots > 0 || this.nativeCaptureBlocked ||
        this.nativePollPausedForInference) return;
    const previousState = this.nativeState;
    try {
      const next = await executor.snapshot();
      // The click may have started while this older poll was inside the helper.
      // Its response is stale and must not overwrite the post-action epoch.
      if (!this.running || generation !== this.lifecycleGeneration || executor !== this.executor ||
          this.nativePostActionSnapshots > 0 || this.nativeCaptureBlocked) return;
      const changed = this.nativeSnapshot?.semanticHash !== next.semanticHash;
      this.nativeSnapshot = next;
      if (changed && this.latestPacket) this.acceptFrame(this.latestPacket);
      this.publishNativeState(previousState);
      if (changed) this.publishMetrics();
    } catch (error) {
      if (!this.running || generation !== this.lifecycleGeneration || executor !== this.executor) return;
      // Without a current accessibility snapshot, spatial execution must fail closed.
      this.nativeSnapshot = null;
      const now = Date.now();
      if (now - this.lastNativeErrorAt > 2000) {
        this.lastNativeErrorAt = now;
        this.sendControl({ type: 'host-error', message: `Native snapshot: ${errorMessage(error)}` });
      }
      this.publishNativeState(previousState);
    }
  }

  /** Capture the trusted post-click UIA frame used only by stream revalidation. */
  private async capturePostActionFrame(generation = this.lifecycleGeneration): Promise<ScreenFrame | null> {
    const executor = this.executor;
    if (this.config.dryRun || !executor || !this.running || generation !== this.lifecycleGeneration) return null;
    this.nativePostActionSnapshots += 1;
    this.clearNativePollTimer();
    const operation = this.nativeCaptureChain.then(() => this.capturePostActionFrameSerialized(generation, executor));
    this.nativeCaptureChain = operation.then(() => undefined, () => undefined);
    try {
      return await operation;
    } finally {
      if (generation === this.lifecycleGeneration) {
        this.nativePostActionSnapshots = Math.max(0, this.nativePostActionSnapshots - 1);
        if (this.nativePostActionSnapshots === 0) this.scheduleNativePoll(generation, true);
      }
    }
  }

  private async capturePostActionFrameSerialized(generation: number, executor: NonNullable<AgentRuntime['executor']>): Promise<ScreenFrame | null> {
    if (!this.running || generation !== this.lifecycleGeneration || executor !== this.executor) return null;
    const previousState = this.nativeState;
    try {
      // The queue above waits for any older periodic/post-action helper read.
      const next = await executor.snapshot();
      if (!this.running || generation !== this.lifecycleGeneration || executor !== this.executor) return null;
      const changed = this.nativeSnapshot?.semanticHash !== next.semanticHash;
      this.nativeSnapshot = next;
      this.lastSemanticHash = next.semanticHash;
      if (changed) this.uiVersion += 1;
      const previousFrame = this.engine?.getSnapshot().frame;
      const frame: ScreenFrame = {
        frameId: (previousFrame?.frameId ?? this.latestPacket?.frameId ?? 0) + 1,
        capturedAt: next.capturedAt,
        foregroundHwnd: next.foregroundHwnd,
        uiVersion: this.uiVersion,
        semanticHash: next.semanticHash,
        scene: next.scene,
      };
      this.publishNativeState(previousState);
      this.publishMetrics();
      return frame;
    } catch (error) {
      if (this.running && generation === this.lifecycleGeneration && executor === this.executor) {
        this.nativeSnapshot = null;
        this.sendControl({ type: 'host-error', message: `Native post-action snapshot: ${errorMessage(error)}` });
        this.publishNativeState(previousState);
      }
      return null;
    }
  }

  private publishNativeState(previousState: string): void {
    const state = this.nativeState;
    if (state === previousState) return;
    const detail = state === 'ready'
      ? 'Stable Windows target snapshot; spatial input enabled'
      : state === 'incomplete-input-disabled'
        ? 'Native snapshot is incomplete; spatial input disabled'
        : 'Waiting for a stable Windows target snapshot; spatial input disabled';
    this.sendControl({ type: 'status', state: `native:${state}`, detail });
    this.publishMetrics();
  }

  private requestApproval(command: Command): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.approvals.delete(command.id);
        resolve(false);
      }, 60_000);
      this.approvals.set(command.id, { resolve, timer });
      this.sendControl({
        type: 'approval',
        commandId: command.id,
        label: command.label,
        target: command.target,
      });
    });
  }

  private recordUsage(generation: number, usage: ProviderUsage): void {
    if (generation !== this.lifecycleGeneration) return;
    accumulateProviderUsage(this.metrics.usage, usage);
  }

  private rememberCommandTiming(timing: CommandTiming): void {
    const key = commandTimingKey(timing);
    const previous = this.commandTimingLedger.get(key);
    // Provider callbacks are snapshots and can arrive before/after engine
    // callbacks. Preserve observed event fields and recompute derived values.
    const merged = mergeCommandTiming(previous, timing);
    this.commandTimingLedger.delete(key);
    this.commandTimingLedger.set(key, merged);
    this.syncActionTiming(merged);
    // Live control messages remain bounded. Benchmark exports use their own
    // complete JSONL writer and are not truncated by this interactive ledger.
    while (this.commandTimingLedger.size > 4096) {
      const oldest = this.commandTimingLedger.keys().next().value;
      if (oldest === undefined) break;
      this.commandTimingLedger.delete(oldest);
    }
  }

  private syncActionTiming(next: CommandTiming): void {
    const fields = [
      'requestId', 'streamId', 'commandIndex', 'parsedAt', 'queuedAt', 'dispatchedAt',
      'executorStartedAt', 'executorReceivedAt', 'nativeCallStartAt', 'nativeCallReturnAt', 'ackSentAt',
      'executorAckAt', 'streamCompletedAt', 'deltaBeforeStreamEndMs',
      'executorDurationMs', 'queueDurationMs', 'approvalMs', 'nativeSnapshotMs',
      'nativeValidationMs', 'nativeSendInputMs', 'nativeTotalMs', 'nativeRoundTripMs',
      'nativeRequestSubmittedAt', 'nativeHelperReceivedAt', 'nativeResponseSentAt', 'nativeHostReceivedAt',
      'nativeHostWriteMs', 'nativeHelperDispatchMs', 'nativeRequestDeliveryMs', 'nativeResponseResidualMs',
      'invalidatedAt', 'invalidationReason',
    ] as const;
    for (const action of this.metrics.actionTimings) {
      const command = this.actionTimingCommands.get(action);
      if (!command?.timing || commandTimingKey(command.timing) !== commandTimingKey(next)) continue;
      const previous: CommandTiming = {
        streamId: action.streamId ?? command.timing.streamId,
        requestId: action.requestId ?? command.requestId,
        commandIndex: action.commandIndex ?? command.timing.commandIndex,
        multiStep: command.timing.multiStep,
        parsedAt: action.parsedAt ?? command.completedAt,
        queuedAt: action.queuedAt,
        dispatchedAt: action.dispatchedAt,
        executorStartedAt: action.executorStartedAt,
        executorReceivedAt: action.executorReceivedAt,
        nativeCallStartAt: action.nativeCallStartAt,
        nativeCallReturnAt: action.nativeCallReturnAt,
        ackSentAt: action.ackSentAt,
        executorAckAt: action.executorAckAt,
        streamCompletedAt: action.streamCompletedAt,
        deltaBeforeStreamEndMs: action.deltaBeforeStreamEndMs,
        executorDurationMs: action.executorDurationMs,
        queueDurationMs: action.queueDurationMs,
        approvalMs: action.approvalMs,
        nativeSnapshotMs: action.nativeSnapshotMs,
        nativeValidationMs: action.nativeValidationMs,
        nativeSendInputMs: action.nativeSendInputMs,
        nativeTotalMs: action.nativeTotalMs,
        nativeRoundTripMs: action.nativeRoundTripMs,
        nativeRequestSubmittedAt: action.nativeRequestSubmittedAt,
        nativeHelperReceivedAt: action.nativeHelperReceivedAt,
        nativeResponseSentAt: action.nativeResponseSentAt,
        nativeHostReceivedAt: action.nativeHostReceivedAt,
        nativeHostWriteMs: action.nativeHostWriteMs,
        nativeHelperDispatchMs: action.nativeHelperDispatchMs,
        nativeRequestDeliveryMs: action.nativeRequestDeliveryMs,
        nativeResponseResidualMs: action.nativeResponseResidualMs,
        invalidatedAt: action.invalidatedAt,
        invalidationReason: action.invalidationReason,
      };
      const merged = mergeCommandTiming(previous, next);
      for (const field of fields) {
        (action as unknown as Record<string, unknown>)[field] = merged[field];
      }
      Object.assign(action, measureNativePhaseAttribution({ timing: merged }));
    }
  }

  private recordCommandTiming(command: Command, _phase: CommandTimingPhase): void {
    if (command.timing) this.rememberCommandTiming({ ...command.timing });
  }

  private recordProviderTiming(generation: number, timing: ProviderRequestTiming): void {
    if (generation !== this.lifecycleGeneration) return;
    for (const commandTiming of timing.commandTimings ?? []) this.rememberCommandTiming(commandTiming);
    const index = this.metrics.providerRequests.findIndex((request) => request.requestId === timing.requestId);
    const previous = index >= 0 ? this.metrics.providerRequests[index] : undefined;
    const merged = mergeRequestTiming(previous, timing);
    const terminalStatus = previous && ['completed', 'error', 'aborted'].includes(previous.finalStatus)
      ? previous.finalStatus
      : undefined;
    const copy: ProviderRequestTiming = {
      ...merged,
      runtimeProvider: this.metrics.provider,
      primaryAttempts: merged.attempts?.length ?? merged.primaryAttempts ?? 0,
      fallbackUsed: merged.fallbackUsed === true,
      fallbackModel: merged.fallbackModel ?? null,
      finalStatus: terminalStatus ?? merged.finalStatus ?? (merged.error
        ? 'error'
        : merged.streamCompletedAt !== undefined ? 'completed' : 'streaming'),
      usage: merged.usage ? { ...merged.usage } : undefined,
      attempts: merged.attempts?.map((attempt) => ({
        ...attempt,
        usage: attempt.usage ? { ...attempt.usage } : undefined,
      })),
      // Store the same merged observations that getMetrics() exports; a late
      // provider snapshot must not reintroduce stale raw command fields.
      commandTimings: [...this.commandTimingLedger.values()]
        .filter((commandTiming) => commandTiming.requestId === timing.requestId)
        .map((commandTiming) => ({ ...commandTiming })),
    };
    if (index >= 0) this.metrics.providerRequests[index] = copy;
    else this.metrics.providerRequests.push(copy);
    if (this.metrics.providerRequests.length > 256) this.metrics.providerRequests.shift();
    if (copy.streamCompletedAt !== undefined || copy.error) this.publishMetrics();
  }

  private recordAction(command: Command, ok: boolean, detail: string): void {
    if (this.recordedActions.has(command)) return;
    this.recordedActions.add(command);
    // The executor's onAction callback is the acknowledgement boundary; the
    // engine deliberately does not infer acknowledgement from executor return.
    // Preserve an explicit timestamp supplied by the executor/test double rather
    // than replacing it with a later diagnostics callback clock.
    const actionAt = ok ? (command.timing?.executorAckAt ?? Date.now()) : Date.now();
    if (ok) markCommandExecutorAck(command, actionAt);
    this.recordCommandTiming(command, ok ? 'executorAck' : 'dropped');
    // Export the canonical merged record: derived phases are recomputed during
    // the merge and may not exist on the executor's original mutable object.
    const commandTiming = command.timing
      ? this.commandTimingLedger.get(commandTimingKey(command.timing)) ?? command.timing
      : undefined;
    const finalIntentToActionMs = measureFinalIntentToAction(command, actionAt);
    const timing: ActionTiming = {
      commandId: command.id,
      type: command.type,
      target: command.target,
      ok,
      intentRevision: command.intentRevision,
      intentAt: command.intentAt,
      frameAt: command.frameAt,
      commandCompletedAt: command.completedAt,
      actionAt,
      finalIntentToActionMs,
      latestStimulusToActionMs: measureLatestStimulusToAction(command, actionAt),
      route: command.route,
      requestId: command.requestId,
      origin: command.origin,
      provider: this.metrics.provider,
      detail: detail.slice(0, 500),
      streamId: commandTiming?.streamId,
      commandIndex: commandTiming?.commandIndex,
      parsedAt: commandTiming?.parsedAt,
      queuedAt: commandTiming?.queuedAt,
      dispatchedAt: commandTiming?.dispatchedAt,
      executorStartedAt: commandTiming?.executorStartedAt,
      executorReceivedAt: commandTiming?.executorReceivedAt,
      nativeCallStartAt: commandTiming?.nativeCallStartAt,
      nativeCallReturnAt: commandTiming?.nativeCallReturnAt,
      ackSentAt: commandTiming?.ackSentAt,
      executorAckAt: commandTiming?.executorAckAt,
      streamCompletedAt: commandTiming?.streamCompletedAt,
      deltaBeforeStreamEndMs: commandTiming?.deltaBeforeStreamEndMs,
      executorDurationMs: commandTiming?.executorDurationMs,
      queueDurationMs: commandTiming?.queueDurationMs,
      approvalMs: commandTiming?.approvalMs,
      nativeSnapshotMs: commandTiming?.nativeSnapshotMs,
      nativeValidationMs: commandTiming?.nativeValidationMs,
      nativeSendInputMs: commandTiming?.nativeSendInputMs,
      nativeTotalMs: commandTiming?.nativeTotalMs,
      nativeRoundTripMs: commandTiming?.nativeRoundTripMs,
      nativeRequestSubmittedAt: commandTiming?.nativeRequestSubmittedAt,
      nativeHelperReceivedAt: commandTiming?.nativeHelperReceivedAt,
      nativeResponseSentAt: commandTiming?.nativeResponseSentAt,
      nativeHostReceivedAt: commandTiming?.nativeHostReceivedAt,
      nativeHostWriteMs: commandTiming?.nativeHostWriteMs,
      nativeHelperDispatchMs: commandTiming?.nativeHelperDispatchMs,
      nativeRequestDeliveryMs: commandTiming?.nativeRequestDeliveryMs,
      nativeResponseResidualMs: commandTiming?.nativeResponseResidualMs,
      ...measureNativePhaseAttribution(command),
      invalidatedAt: commandTiming?.invalidatedAt,
      invalidationReason: commandTiming?.invalidationReason,
    };
    this.actionTimingCommands.set(timing, command);
    this.metrics.actionTimings.push(timing);
    if (this.metrics.actionTimings.length > 256) this.metrics.actionTimings.shift();
    this.sendControl({ type: 'action', commandId: command.id, ok, detail, latencyMs: finalIntentToActionMs });
  }

  private forwardEvent(event: EngineEvent): void {
    this.sendControl({ type: 'event', event });
    if (event.type === 'infer') {
      if (event.message.startsWith('stream opened')) this.pauseNativePollingForInference();
      else if (event.message.startsWith('model error') ||
        event.message.startsWith('cancelled') ||
        event.message.startsWith('post-fence inference suppressed')) this.resumeNativePolling();
    }
    if (event.type === 'intent' && this.engine) {
      const intent = this.engine.getSnapshot().intent;
      if (intent) this.sendControl({ type: 'transcript', text: intent.text, final: intent.final, revision: intent.revision });
    }
    if (event.type === 'action' || event.type === 'drop') this.publishMetrics();
  }

  private freshMetrics(): RuntimeMetrics {
    return {
      framesReceived: 0,
      audioPacketsReceived: 0,
      audioPacketsDropped: 0,
      audioPacketsDroppedByReason: freshAudioDropCounts(),
      frameTransportMs: [],
      actionTimings: [],
      usage: {},
      providerRequests: [],
      commandTimings: [],
      routes: [],
      mode: this.config.dryRun ? 'dry-run' : 'live',
      provider: this.config.dryRun ? 'dry-run' : selectedProvider(this.config),
    };
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message?.trim() ?? '';
    const name = error.name && error.name !== 'Error' ? error.name : '';
    const code = (error as { code?: unknown }).code;
    const codeText = typeof code === 'string' || typeof code === 'number' ? ` [${code}]` : '';
    if (message) return `${name ? `${name}: ` : ''}${message}${codeText}`;
    return `${name || 'Error'}${codeText || ' (no message)'}`;
  }
  const text = String(error ?? '').trim();
  return text || 'Unknown native snapshot error';
}
