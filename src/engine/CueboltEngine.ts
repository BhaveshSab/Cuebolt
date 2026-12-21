import {
  AsyncQueue,
  ChangeSignal,
  LatestSlot,
  delay,
  isAbortError,
  monotonicNow,
} from './async';
import {
  completeCommandStream,
  markCommandDispatched,
  markCommandExecutorStarted,
  markCommandQueued,
  measureFinalIntentToAction,
  measureLatestStimulusToAction,
  type CommandTiming,
} from './telemetry';
import { uiaIdentity } from './perception';
import {
  AudioChunk,
  Command,
  CommandDraft,
  EngineEvent,
  EngineOptions,
  EngineSnapshot,
  EngineStats,
  IntentState,
  ModelInput,
  ScreenFrame,
  TranscriptUpdate,
  UiElement,
  defaultStats,
} from './types';

interface ActiveInference {
  controller: AbortController;
  streamId: string;
  uiVersion: number;
  semanticHash: string;
  intentRevision: number;
  startedAt: number;
  promise: Promise<void>;
}

interface StreamEpoch {
  streamId: string;
  uiVersion: number;
  semanticHash: string;
  intentRevision: number;
  multiStep: boolean;
  /** Original prompt frame: model compact IDs always refer to this frame. */
  sourceFrame: ScreenFrame;
  /** Latest frame trusted after an acknowledged-click revalidation. */
  revalidatedFrame?: ScreenFrame;
}

export interface TrustedTargetIdentity {
  uiaId: string;
  fingerprint: string;
}

/** Only stable target metadata is compared; focus and display text are deliberately excluded. */
function targetFingerprint(element: UiElement): string {
  return JSON.stringify({
    uiaId: uiaIdentity(element),
    label: element.label,
    kind: element.kind,
    controlType: element.controlType,
    controlPatterns: element.controlPatterns,
    enabled: element.enabled,
    offscreen: element.offscreen,
    rect: element.rect,
  });
}

export function trustedTargetIdentity(frame: ScreenFrame, target: string | undefined): TrustedTargetIdentity | null {
  if (!target) return null;
  const matches = frame.scene.elements.filter((element) => element.id === target);
  if (matches.length !== 1) return null;
  const element = matches[0];
  const identity = uiaIdentity(element);
  if (!identity) return null;
  return { uiaId: identity, fingerprint: targetFingerprint(element) };
}

function commandTargetKey(command: Command): string | undefined {
  return command.targetUiaId ?? command.target;
}

export type RebasedCommand = { command: Command } | { reason: string };

/** Re-resolve a trusted command against a fresh frame without trusting its old compact ID. */
export function rebaseTrustedCommand(command: Command, sourceFrame: ScreenFrame, nextFrame: ScreenFrame): RebasedCommand {
  const original = command.targetUiaId && command.targetFingerprint
    ? { uiaId: command.targetUiaId, fingerprint: command.targetFingerprint }
    : trustedTargetIdentity(sourceFrame, command.target);
  const frameFields = {
    frameId: nextFrame.frameId,
    uiVersion: nextFrame.uiVersion,
    semanticHash: nextFrame.semanticHash,
    foregroundHwnd: nextFrame.foregroundHwnd,
    frameAt: nextFrame.capturedAt,
  };
  if (!command.target) {
    if (command.frameSensitive === false) return { command: { ...command, ...frameFields } };
    return { reason: 'successor has no exact target identity' };
  }
  if (!original) return { reason: 'original target identity is unavailable' };
  const matches = nextFrame.scene.elements.filter((element) => uiaIdentity(element) === original.uiaId);
  if (matches.length !== 1) return { reason: `original UIA identity ${original.uiaId} is not unique in the fresh snapshot` };
  const target = matches[0];
  if (targetFingerprint(target) !== original.fingerprint) {
    return { reason: `target metadata changed for original UIA identity ${original.uiaId}` };
  }
  return {
    command: {
      ...command,
      ...frameFields,
      target: target.id,
      targetUiaId: original.uiaId,
      targetFingerprint: original.fingerprint,
    },
  };
}

/** Validate the trusted capture boundary shared by interactive and benchmark revalidation. */
export function revalidationFrameError(source: ScreenFrame, next: ScreenFrame): string | null {
  if (source.foregroundHwnd !== undefined || next.foregroundHwnd !== undefined) {
    if (!source.foregroundHwnd || !next.foregroundHwnd || source.foregroundHwnd !== next.foregroundHwnd) {
      return 'foreground window changed during post-action capture';
    }
  } else if (source.scene.title !== next.scene.title) {
    // Legacy adapter-only frames have no HWND; live native frames must supply it.
    return 'foreground window title changed during post-action capture';
  }
  if (source.scene.accessibility === 'ui-automation' &&
      (next.scene.accessibility !== 'ui-automation' || next.scene.accessibilityTruncated !== false)) {
    return 'fresh UIA snapshot is incomplete or unverified';
  }
  return null;
}

/**
 * Returns a fencing error, if any. Execution must call this again after any await.
 * Frame-insensitive commands (for example `wait`) still belong to an intent epoch.
 */
export function commandStaleReason(
  command: Command,
  frame: ScreenFrame | null,
  intent: IntentState | null,
): string | null {
  if (!frame || !intent) return 'no current perception state';
  if (!intent.final) return 'intent is still interim';
  if (command.intentRevision !== intent.revision) return 'intent epoch changed';
  // A frame-insensitive operation in an authorized multi-step stream still
  // belongs to that stream's UI epoch. This is intentionally stricter than the
  // legacy single-action wait behavior.
  if (command.timing?.multiStep && (command.uiVersion !== frame.uiVersion || command.semanticHash !== frame.semanticHash)) {
    return 'multi-step UI epoch changed';
  }
  if (command.frameSensitive !== false && command.uiVersion !== frame.uiVersion) {
    return `UI v${command.uiVersion} → v${frame.uiVersion}`;
  }
  if (command.frameSensitive !== false && command.semanticHash !== frame.semanticHash) {
    return 'UI layout hash changed';
  }
  return null;
}

/**
 * Four concurrent loops with latest-only perception and version-fenced execution.
 *
 * Input adapters push frames/audio into bounded queues. The observe loop always
 * replaces the latest frame, but only semantic changes wake inference. The infer
 * supervisor owns at most one model stream and aborts it when its snapshot becomes
 * stale. The execute loop consumes complete commands independently of the model.
 */
export class CueboltEngine {
  private readonly frameQueue = new AsyncQueue<ScreenFrame>(1);
  private readonly audioQueue = new AsyncQueue<AudioChunk>(256);
  private readonly actionQueue: AsyncQueue<Command>;
  private readonly frameSlot = new LatestSlot<ScreenFrame>();
  private readonly intentSlot = new LatestSlot<IntentState>();
  private readonly changes = new ChangeSignal();
  private readonly listenAbort = new AbortController();
  private readonly now: () => number;
  private readonly minInferenceIntervalMs: number;
  private readonly allowPostActionUiInference: boolean;
  private readonly streamedMultiStep: boolean;
  private readonly onEvent?: (event: EngineEvent) => void;
  private readonly stats: EngineStats = defaultStats();

  private active: ActiveInference | null = null;
  private streamSequence = 0;
  private localCommandSequence = 0;
  private readonly streamEpochs = new Map<string, StreamEpoch>();
  private readonly invalidatedStreamIds = new Set<string>();
  private readonly completedStreamIds = new Set<string>();
  private running = false;
  private started = false;
  private lastInferenceAt = Number.NEGATIVE_INFINITY;
  private eventId = 0;
  private done: Promise<void> | null = null;
  private completedClickRevision = -1;
  /** Untexted wait is the provider's non-command/no-op response for this revision. */
  private completedNoOpRevision = -1;
  /** A stale/execution fence consumes this final intent until a new transcript revision. */
  private fencedIntentRevision = -1;
  /** Local routing is scoped to one intent and one semantic frame, not one global revision. */
  private readonly localAttempts = new Map<string, 'pending' | 'succeeded' | 'failed' | 'duplicate'>();
  private readonly localAttemptKeys = new WeakMap<Command, string>();
  private readonly seenFinalUtterances = new Set<string>();
  private lastFrameChangeVersion = 0;
  private lastIntentChangeVersion = 0;
  /** Synchronous producer sequence numbers close the queue-callback race during capture. */
  private frameInputVersion = 0;
  private intentInputVersion = 0;
  private frameInputPending = 0;
  private intentInputPending = 0;
  private readonly completedClickTargets = new Set<string>();

  constructor(private readonly options: EngineOptions) {
    this.now = options.now ?? monotonicNow;
    this.minInferenceIntervalMs = options.minInferenceIntervalMs ?? 500;
    this.allowPostActionUiInference = options.allowPostActionUiInference ?? false;
    this.streamedMultiStep = options.streamedMultiStep ?? false;
    this.actionQueue = new AsyncQueue<Command>(options.actionQueueLimit ?? 64);
    this.onEvent = options.onEvent;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.running = true;
    this.emit('system', 'four loops online · latest-only perception', 'live');
    this.done = Promise.all([this.observe(), this.listen(), this.infer(), this.execute()])
      .then(() => undefined)
      .catch((error: unknown) => {
        this.running = false;
        this.stats.inferenceErrors += 1;
        this.emit('system', `loop stopped: ${errorMessage(error)}`, 'warning');
      });
  }

  pushFrame(frame: ScreenFrame): boolean {
    const replaced = this.frameQueue.pushLatest(frame);
    if (replaced === null) return false;
    this.frameInputVersion += 1;
    // pushLatest reports queued values coalesced away by this producer. Keep
    // the pending count aligned with values that observe() can still deliver.
    this.frameInputPending = Math.max(0, this.frameInputPending - replaced) + 1;
    this.stats.framesSeen += 1;
    // Frames replaced before observe() ever saw them are backpressure, not errors.
    if (replaced > 0) this.stats.framesCoalesced += replaced;
    return true;
  }

  pushAudio(chunk: AudioChunk): boolean {
    const pushed = this.audioQueue.push(chunk);
    // Audio may asynchronously become an intent replacement. Reject capture
    // authorization conservatively instead of racing the queued transcription.
    if (pushed) {
      this.intentInputVersion += 1;
      this.intentInputPending += 1;
    }
    if (!pushed && this.running) {
      this.stats.queueDropped += 1;
      this.emit('drop', 'audio input queue full · audio adapter must slow down', 'warning');
    }
    return pushed;
  }

  getSnapshot(): EngineSnapshot {
    return {
      running: this.running,
      frame: this.frameSlot.value,
      intent: this.intentSlot.value,
      stats: { ...this.stats, latencySamples: [...this.stats.latencySamples] },
      activeInference: this.active
        ? {
            uiVersion: this.active.uiVersion,
            intentRevision: this.active.intentRevision,
            startedAt: this.active.startedAt,
            streamId: this.active.streamId,
          }
        : null,
      actionQueueSize: this.actionQueue.size,
    };
  }

  /** Trusted host re-fence, including multi-step stream invalidation. */
  commandFenceReason(command: Command): string | null {
    const snapshot = this.getSnapshot();
    return this.streamInvalidationReason(command) ?? commandStaleReason(command, snapshot.frame, snapshot.intent);
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.running = false;
    this.active?.controller.abort();
    this.listenAbort.abort();
    this.frameQueue.close();
    this.audioQueue.close();
    this.actionQueue.close();
    this.changes.notify();
    await this.done;
    this.emit('system', 'engine stopped', 'muted');
  }

  /** Four loops are intentionally started together, not chained. */
  private async observe(): Promise<void> {
    let previousHash: string | null = null;
    let previousUiVersion = -1;

    for await (const frame of this.frameQueue) {
      if (!this.running) break;
      const semanticChange =
        previousHash === null || frame.semanticHash !== previousHash || frame.uiVersion !== previousUiVersion;

      // Always retain the freshest pixels, even when they do not justify inference.
      this.frameSlot.replace(frame);
      this.frameInputPending = Math.max(0, this.frameInputPending - 1);

      if (!semanticChange) {
        this.stats.framesCoalesced += 1;
        continue;
      }

      previousHash = frame.semanticHash;
      previousUiVersion = frame.uiVersion;
      this.invalidateChangedMultiStepStreams();
      this.stats.framesAccepted += 1;
      this.emit('frame', `UI v${frame.uiVersion} · frame #${frame.frameId} accepted`, 'neutral');
      this.lastFrameChangeVersion = this.changes.notify();
    }
  }

  private async listen(): Promise<void> {
    for await (const chunk of this.audioQueue) {
      try {
        if (!this.running) break;
        const previous = this.intentSlot.value;
        let update: TranscriptUpdate;
        try {
          update = this.options.transcribe
            ? await this.options.transcribe(chunk, previous, this.listenAbort.signal)
            : {
                text: chunk.text ?? '',
                final: chunk.final,
                ...(chunk.utteranceId ? { utteranceId: chunk.utteranceId } : {}),
              };
        } catch (error) {
          if (isAbortError(error) || this.listenAbort.signal.aborted) break;
          this.emit('system', `STT error · ${errorMessage(error)}`, 'warning');
          continue;
        }
        if (!this.running) break;
        const utteranceId = update.utteranceId ?? chunk.utteranceId;
        if (update.final && utteranceId) {
          // Provider retries can arrive after a newer utterance. Deduplicate the
          // stable ID across the session, not just against the previous text.
          if (this.seenFinalUtterances.has(utteranceId)) continue;
          this.seenFinalUtterances.add(utteranceId);
          while (this.seenFinalUtterances.size > 256) {
            const oldest = this.seenFinalUtterances.values().next().value;
            if (oldest === undefined) break;
            this.seenFinalUtterances.delete(oldest);
          }
        }
        const distinctFinalUtterance = update.final && previous?.final === true &&
          utteranceId !== undefined && utteranceId !== previous.utteranceId;
        const changed =
          !previous || previous.text !== update.text || previous.final !== update.final || distinctFinalUtterance;
        if (!changed) continue;

        const next: IntentState = {
          ...update,
          ...(utteranceId ? { utteranceId } : {}),
          revision: (previous?.revision ?? 0) + 1,
          updatedAt: chunk.at ?? this.now(),
        };
        this.intentSlot.replace(next);
        this.invalidateChangedMultiStepStreams();
        this.stats.intentRevisions += 1;
        this.emit(
          'intent',
          `${next.final ? 'final' : 'interim'} #${next.revision} · “${next.text || '…'}”`,
          next.final ? 'live' : 'muted',
        );
        if (!next.final) this.prewarm(next);
        // Interim edits wake the supervisor too: it can cancel old work immediately.
        this.lastIntentChangeVersion = this.changes.notify();
      } finally {
        this.intentInputPending = Math.max(0, this.intentInputPending - 1);
      }
    }
  }

  private prewarm(intent: IntentState): void {
    const frame = this.frameSlot.value;
    if (!frame || intent.final || !intent.text.trim()) return;
    const input: ModelInput = { frame, intent, signal: this.listenAbort.signal };
    try {
      this.options.localRouter?.prewarm?.(input);
      this.options.model.prewarm?.(input);
    } catch (error) {
      // Pre-warming is best-effort and must never make interim speech executable.
      this.emit('system', `prewarm skipped · ${errorMessage(error)}`, 'muted');
    }
  }

  private async infer(): Promise<void> {
    let handledChange = this.changes.version;
    let restart = false;

    while (this.running) {
      const current = this.active;

      if (current) {
        const changeWait = this.changes.wait(handledChange);
        const event = await Promise.race([
          current.promise.then(() => ({ kind: 'done' as const })),
          changeWait.promise.then((version) => ({ kind: 'change' as const, version })),
        ]);
        changeWait.cancel();
        if (!this.running) break;

        if (event.kind === 'done') {
          // A naturally completed stream is not, by itself, a reason to infer again.
          continue;
        }

        handledChange = event.version;
        const latestFrame = this.frameSlot.value;
        const latestIntent = this.intentSlot.value;
        const intentInvalid =
          !latestIntent ||
          !latestIntent.final ||
          latestIntent.revision !== current.intentRevision;
        const uiInvalid =
          !latestFrame ||
          latestFrame.uiVersion !== current.uiVersion ||
          latestFrame.semanticHash !== current.semanticHash;

        if (intentInvalid || uiInvalid) {
          const suppressUiRestart = !intentInvalid && uiInvalid && !this.allowPostActionUiInference &&
            (this.completedClickRevision === current.intentRevision || this.completedNoOpRevision === current.intentRevision) &&
            latestIntent?.revision === current.intentRevision;
          restart = !suppressUiRestart;
          if (suppressUiRestart) this.stats.inferencesSuppressed += 1;
          if (!current.controller.signal.aborted) {
            this.stats.inferencesCancelled += 1;
            this.emit(
              'infer',
              suppressUiRestart
                ? `cancelled · post-action UI change suppressed for intent #${current.intentRevision}`
                : `cancelled · ${intentInvalid ? 'intent epoch' : 'UI version'} changed`,
              suppressUiRestart ? 'muted' : 'warning',
            );
            current.controller.abort();
          }
        }
        continue;
      }

      // No model is running. Wait for an external change unless a cancelled stream
      // explicitly asked to be retried against the latest state.
      const changeBaseline = handledChange;
      if (!restart && this.changes.version <= handledChange) {
        const wait = this.changes.wait(handledChange);
        handledChange = await wait.promise;
      } else if (!restart) {
        handledChange = this.changes.version;
      }
      if (!this.running) break;

      const uiOnlyChange = !restart && this.lastFrameChangeVersion > changeBaseline &&
        this.lastIntentChangeVersion <= changeBaseline;
      let frame = this.frameSlot.value;
      let intent = this.intentSlot.value;
      if (!frame || !intent?.final || !intent.text.trim()) {
        restart = false;
        handledChange = this.changes.version;
        continue;
      }

      if (this.shouldSuppressFencedIntent(intent)) {
        restart = false;
        handledChange = this.changes.version;
        continue;
      }
      if (this.tryLocalCommand(frame, intent)) {
        restart = false;
        handledChange = this.changes.version;
        continue;
      }
      if (this.shouldSuppressPostActionUi(frame, intent, uiOnlyChange)) {
        this.stats.inferencesSuppressed += 1;
        this.emit('infer', `post-action UI change suppressed · intent #${intent.revision}`, 'muted');
        restart = false;
        handledChange = this.changes.version;
        continue;
      }

      // Rate-limit provider starts, but never delay a confident local command.
      // When the timer fires we take the newest snapshot, so slow models never
      // build a backlog.
      const waitMs = Math.max(0, this.minInferenceIntervalMs - (this.now() - this.lastInferenceAt));
      if (waitMs > 0) await delay(waitMs);
      if (!this.running) break;

      frame = this.frameSlot.value;
      intent = this.intentSlot.value;
      if (!frame || !intent?.final || !intent.text.trim()) {
        restart = false;
        handledChange = this.changes.version;
        continue;
      }
      // Re-evaluate the change kind after the rate-limit await. An intent edit
      // during that await must never be mistaken for a UI-only change.
      const delayedUiOnlyChange = !restart && this.lastFrameChangeVersion > changeBaseline &&
        this.lastIntentChangeVersion <= changeBaseline;
      if (this.shouldSuppressFencedIntent(intent)) {
        restart = false;
        handledChange = this.changes.version;
        continue;
      }
      if (this.tryLocalCommand(frame, intent)) {
        restart = false;
        handledChange = this.changes.version;
        continue;
      }
      if (this.shouldSuppressPostActionUi(frame, intent, delayedUiOnlyChange)) {
        this.stats.inferencesSuppressed += 1;
        this.emit('infer', `post-action UI change suppressed · intent #${intent.revision}`, 'muted');
        restart = false;
        handledChange = this.changes.version;
        continue;
      }

      const controller = new AbortController();
      const streamId = `stream-${++this.streamSequence}`;
      const snapshot: ModelInput = {
        frame,
        intent,
        signal: controller.signal,
        streamId,
        multiStep: this.streamedMultiStep,
      };
      const active = {
        controller,
        streamId,
        uiVersion: frame.uiVersion,
        semanticHash: frame.semanticHash,
        intentRevision: intent.revision,
        startedAt: this.now(),
      } as ActiveInference;

      this.rememberStreamEpoch({
        streamId,
        uiVersion: frame.uiVersion,
        semanticHash: frame.semanticHash,
        intentRevision: intent.revision,
        multiStep: this.streamedMultiStep,
        sourceFrame: frame,
      });
      this.active = active;
      this.lastInferenceAt = active.startedAt;
      this.stats.inferencesStarted += 1;
      restart = false;
      handledChange = this.changes.version;
      this.emit(
        'infer',
        `stream opened · UI v${frame.uiVersion} / intent #${intent.revision}`,
        'live',
      );

      active.promise = this.runInference(snapshot)
        .catch((error: unknown) => {
          if (!isAbortError(error) && !controller.signal.aborted) {
            this.stats.inferenceErrors += 1;
            this.emit('infer', `model error · ${errorMessage(error)}`, 'warning');
          }
        })
        .finally(() => {
          if (this.active === active) this.active = null;
        });
    }
  }

  private rememberStreamEpoch(epoch: StreamEpoch): void {
    this.streamEpochs.delete(epoch.streamId);
    this.streamEpochs.set(epoch.streamId, epoch);
    while (this.streamEpochs.size > 256) {
      const oldest = this.streamEpochs.keys().next().value;
      if (oldest === undefined) break;
      this.streamEpochs.delete(oldest);
    }
  }

  /**
   * Multi-step commands share one authorization epoch. Once its UI or intent
   * changes, every not-yet-executed command from that stream is fail-closed,
   * including frame-insensitive waits. Single-next-action streams retain their
   * historical behavior and are still protected by commandStaleReason().
   */
  private invalidateChangedMultiStepStreams(): void {
    const frame = this.frameSlot.value;
    const intent = this.intentSlot.value;
    for (const epoch of this.streamEpochs.values()) {
      if (!epoch.multiStep || this.invalidatedStreamIds.has(epoch.streamId)) continue;
      const uiChanged = !frame || frame.uiVersion !== epoch.uiVersion || frame.semanticHash !== epoch.semanticHash;
      const intentChanged = !intent?.final || intent.revision !== epoch.intentRevision;
      if (!uiChanged && !intentChanged) continue;
      const reason = intentChanged ? 'intent epoch changed' : 'UI version changed';
      // Remove pending work immediately instead of leaving aborted commands in
      // front of newer intent epochs. The currently executing command is not in
      // this queue and is still protected by the post-await/native fences.
      const removed = this.invalidatePendingStream(epoch.streamId, epoch.multiStep, reason);
      this.emit(
        'drop',
        `stream ${epoch.streamId} invalidated · ${reason}; ${removed.length} queued command(s) aborted`,
        'warning',
      );
    }
  }

  /** Mark an epoch before draining it so later parser events fail closed too. */
  private invalidatePendingStream(streamId: string, multiStep: boolean, reason: string): Command[] {
    if (!multiStep) return [];
    this.invalidatedStreamIds.add(streamId);
    while (this.invalidatedStreamIds.size > 256) {
      const oldest = this.invalidatedStreamIds.values().next().value;
      if (oldest === undefined) break;
      this.invalidatedStreamIds.delete(oldest);
    }
    const removed = this.actionQueue.removeWhere((command) => command.timing?.streamId === streamId);
    for (const command of removed) this.recordInvalidatedCommand(command, reason);
    return removed;
  }

  private invalidateCommandSuccessors(command: Command, reason: string): void {
    const timing = command.timing;
    if (timing?.streamId) this.invalidatePendingStream(timing.streamId, timing.multiStep, reason);
  }

  private markCommandInvalidated(command: Command, reason: string): void {
    const timing = command.timing;
    if (timing) {
      // The first invalidation observation is the meaningful epoch boundary.
      if (timing.invalidatedAt === undefined) timing.invalidatedAt = this.now();
      if (timing.invalidationReason === undefined) timing.invalidationReason = reason;
    }
    this.notifyCommandTiming(command, 'dropped');
  }

  private recordInvalidatedCommand(command: Command, reason: string): void {
    this.markCommandInvalidated(command, reason);
    this.stats.commandsStale += 1;
    this.finishLocalAttempt(command, 'failed', false);
    this.emit('drop', `stale ${command.type} dropped · ${reason}`, 'warning');
  }

  private recordInvalidCommand(command: Command, reason: string): void {
    this.markCommandInvalidated(command, reason);
    this.stats.commandsInvalid += 1;
    this.finishLocalAttempt(command, 'failed', true);
    this.emit('drop', `invalid ${command.type} dropped · ${reason}`, 'warning');
  }

  private notifyCommandTiming(command: Command, phase: Parameters<NonNullable<EngineOptions['onCommandTiming']>>[1]): void {
    this.options.onCommandTiming?.(command, phase);
  }

  private streamInvalidationReason(command: Command): string | null {
    const timing = command.timing;
    if (!timing?.multiStep || !timing.streamId) return null;
    if (this.invalidatedStreamIds.has(timing.streamId)) {
      return `stream ${timing.streamId} invalidated by UI/intent change`;
    }
    const epoch = this.streamEpochs.get(timing.streamId);
    const frame = this.frameSlot.value;
    const intent = this.intentSlot.value;
    if (!epoch) return null;
    if (!intent?.final || intent.revision !== epoch.intentRevision) return 'intent epoch changed';
    if (!frame || frame.uiVersion !== epoch.uiVersion || frame.semanticHash !== epoch.semanticHash) {
      return 'UI version changed';
    }
    return null;
  }

  private shouldSuppressFencedIntent(intent: IntentState): boolean {
    if (this.fencedIntentRevision !== intent.revision) return false;
    this.stats.inferencesSuppressed += 1;
    this.emit(
      'infer',
      `post-fence inference suppressed · intent #${intent.revision}; new final intent required`,
      'muted',
    );
    return true;
  }

  private suppressFencedIntent(command: Command): void {
    const current = this.intentSlot.value;
    // An old command rejected after a newer transcript must not fence the new epoch.
    if (!current?.final || current.revision !== command.intentRevision) return;
    this.fencedIntentRevision = command.intentRevision;
    const active = this.active;
    if (active?.intentRevision === command.intentRevision && !active.controller.signal.aborted) {
      this.stats.inferencesCancelled += 1;
      this.emit(
        'infer',
        `cancelled · execution fence requires a new final intent for #${command.intentRevision}`,
        'warning',
      );
      active.controller.abort();
    }
  }

  private shouldSuppressPostActionUi(frame: ScreenFrame, intent: IntentState, uiOnlyChange: boolean): boolean {
    // A failed local attempt explicitly asks for provider fallback, even when
    // the same intent previously completed a different local step.
    if (this.localAttempts.get(this.localAttemptKey(frame, intent)) === 'failed') return false;
    return !this.allowPostActionUiInference && uiOnlyChange &&
      (this.completedClickRevision === intent.revision || this.completedNoOpRevision === intent.revision);
  }

  private localAttemptKey(frame: ScreenFrame, intent: IntentState): string {
    return JSON.stringify([intent.revision, frame.uiVersion, frame.semanticHash]);
  }

  private setLocalAttempt(key: string, status: 'pending' | 'succeeded' | 'failed' | 'duplicate'): void {
    this.localAttempts.delete(key);
    this.localAttempts.set(key, status);
    // Frame keys are diagnostic state only; bound them during long sessions.
    while (this.localAttempts.size > 256) {
      const oldest = this.localAttempts.keys().next().value;
      if (oldest === undefined) break;
      this.localAttempts.delete(oldest);
    }
  }

  /**
   * Return true when local routing owns this frame (queued, pending, completed,
   * or duplicate). False means the provider may run; a failed attempt therefore
   * falls back once instead of being retried in a tight local loop.
   */
  private tryLocalCommand(frame: ScreenFrame, intent: IntentState): boolean {
    const router = this.options.localRouter;
    if (!router) return false;
    const key = this.localAttemptKey(frame, intent);
    const previous = this.localAttempts.get(key);
    if (previous === 'pending' || previous === 'succeeded' || previous === 'duplicate') return true;
    if (previous === 'failed') return false;

    const input: ModelInput = { frame, intent, signal: this.listenAbort.signal };
    let draft: CommandDraft | null;
    try {
      draft = router.resolve(input);
    } catch (error) {
      this.emit('system', `local router skipped · ${errorMessage(error)}`, 'warning');
      return false;
    }
    // The fast path is intentionally limited to ordinary id-based clicks. All
    // other universal schema operations continue to the provider/fail-closed path.
    if (!draft || draft.type !== 'click' || !draft.target || draft.xy) return false;
    const command = this.fenceCommand(draft, input, 'local');
    this.localAttemptKeys.set(command, key);
    this.setLocalAttempt(key, 'pending');
    this.stats.commandsLocal += 1;
    this.emit('command', `${command.type} · ${command.label} · fast-path complete`, 'neutral');

    // Do not even queue a known repeat. Keeping this frame in the duplicate
    // state prevents a provider stream from immediately requesting it again.
    if (this.isDuplicateClick(command)) {
      this.setLocalAttempt(key, 'duplicate');
      this.stats.commandsDuplicate += 1;
      this.emit('drop', `duplicate click dropped · ${command.target} already completed for intent #${command.intentRevision}`, 'warning');
      return true;
    }
    // A synchronous queue drop has already marked this attempt failed and
    // notified the supervisor. Return false so the caller does not consume that
    // wakeup as though the local command had been queued successfully.
    return this.enqueueCommand(command);
  }

  private enqueueCommand(command: Command): boolean {
    // Validate before the early handoff for honest dispatch telemetry. The
    // execute loop repeats this check after queueing and after every executor
    // await, so this is not a replacement for the existing safety fence.
    const frame = this.frameSlot.value;
    let valid = false;
    try {
      valid = Boolean(frame && (this.options.executor.validate?.(command, frame) ?? true));
    } catch (error) {
      this.emit('drop', `validation error · ${errorMessage(error)}`, 'warning');
    }
    if (!valid) {
      const reason = 'target unavailable or unsupported operation';
      this.recordInvalidCommand(command, reason);
      this.invalidateCommandSuccessors(command, reason);
      return false;
    }
    const pushed = this.actionQueue.push(command);
    if (!pushed) {
      this.finishLocalAttempt(command, 'failed', true);
      this.stats.queueDropped += 1;
      this.notifyCommandTiming(command, 'dropped');
      this.emit('drop', `action queue full · dropped ${command.id}`, 'warning');
      return false;
    }
    const dispatchedAt = this.now();
    markCommandQueued(command, dispatchedAt);
    markCommandDispatched(command, dispatchedAt);
    this.notifyCommandTiming(command, 'queued');
    this.notifyCommandTiming(command, 'dispatched');
    return true;
  }

  private async runInference(input: ModelInput): Promise<void> {
    const streamTimings: CommandTiming[] = [];
    const streamCommands: Command[] = [];
    let commandIndex = 0;
    for await (const event of this.options.model.stream(input)) {
      if (input.signal.aborted || !this.running) break;
      if (event.type === 'delta') {
        // Delta events are observable in the UI, but are never executable.
        continue;
      }
      if (event.type === 'done') {
        if (input.streamId) {
          this.completedStreamIds.add(input.streamId);
          while (this.completedStreamIds.size > 256) {
            const oldest = this.completedStreamIds.values().next().value;
            if (oldest === undefined) break;
            this.completedStreamIds.delete(oldest);
          }
        }
        // Gemini records the provider EOF itself. This fallback gives other
        // adapters the same diagnostics without mislabeling aborts as EOF.
        const completedAt = this.now();
        for (const timing of streamTimings) completeCommandStream(timing, completedAt);
        for (const command of streamCommands) this.notifyCommandTiming(command, 'streamCompleted');
        // EOF is a hard boundary. A broken adapter must not be able to emit an
        // executable object after the stream has been marked complete.
        break;
      }
      if (event.type !== 'command') continue;

      const command = this.fenceCommand(event.command, input, 'model');
      streamCommands.push(command);
      this.notifyCommandTiming(command, 'parsed');
      const timing = command.timing!;
      if (timing.commandIndex < 0) timing.commandIndex = commandIndex;
      commandIndex += 1;
      // Register every parsed object before any revalidation early-continue so
      // rejected late successors still receive EOF and ordinal telemetry.
      streamTimings.push(timing);
      const revalidationError = this.commandRevalidationErrors.get(command);
      if (revalidationError) {
        this.recordInvalidatedCommand(command, revalidationError);
        this.invalidateCommandSuccessors(command, revalidationError);
        continue;
      }
      const invalidated = this.streamInvalidationReason(command);
      if (invalidated) {
        this.recordInvalidatedCommand(command, invalidated);
        continue;
      }
      this.stats.commandsStreamed += 1;
      this.emit('command', `${command.type} · ${command.label} · complete`, 'neutral');
      // The execute loop can run this now; it does not wait for stream completion.
      this.enqueueCommand(command);
    }
  }

  private fenceCommand(draft: CommandDraft, input: ModelInput, origin: 'local' | 'model'): Command {
    const now = this.now();
    const timing: CommandTiming = draft.timing ?? {
      streamId: origin === 'local'
        ? `local-${++this.localCommandSequence}`
        : input.streamId ?? draft.requestId ?? `model-${this.streamSequence}`,
      requestId: origin === 'local' ? undefined : draft.requestId,
      // Model ordinals are assigned by runInference; -1 distinguishes an
      // engine-created timing from a trusted adapter-supplied ordinal.
      commandIndex: origin === 'model' ? -1 : 0,
      multiStep: origin === 'model' && input.multiStep === true,
      parsedAt: now,
    };
    const identity = trustedTargetIdentity(input.frame, draft.target);
    const command: Command = {
      ...draft,
      // Trusted routing metadata is assigned here, never accepted from model
      // JSON. Keep the adapter's provider route/request id when present.
      origin,
      route: origin === 'local' ? 'fast-path' : draft.route ?? 'model',
      requestId: origin === 'local' ? undefined : draft.requestId,
      timing,
      frameId: input.frame.frameId,
      uiVersion: input.frame.uiVersion,
      semanticHash: input.frame.semanticHash,
      foregroundHwnd: input.frame.foregroundHwnd,
      targetUiaId: identity?.uiaId,
      targetFingerprint: identity?.fingerprint,
      intentRevision: input.intent.revision,
      intentAt: input.intent.updatedAt,
      frameAt: input.frame.capturedAt,
      completedAt: now,
    };
    if (origin === 'model' && timing.multiStep && timing.streamId) {
      const epoch = this.streamEpochs.get(timing.streamId);
      if (epoch?.revalidatedFrame) {
        const rebased = rebaseTrustedCommand(command, epoch.sourceFrame, epoch.revalidatedFrame);
        if ('reason' in rebased) {
          this.commandRevalidationErrors.set(command, rebased.reason);
        } else {
          Object.assign(command, rebased.command);
        }
      }
    }
    return command;
  }

  private readonly commandRevalidationErrors = new WeakMap<Command, string>();

  private finishLocalAttempt(
    command: Command,
    status: 'succeeded' | 'failed' | 'duplicate',
    wake = false,
  ): void {
    if (command.origin !== 'local') return;
    const key = this.localAttemptKeys.get(command);
    if (!key) return;
    this.setLocalAttempt(key, status);
    // Execution failures/drops are not frame or intent changes. Wake the
    // supervisor explicitly so it can make the one allowed provider fallback.
    if (wake && this.running) this.changes.notify();
  }

  private isDuplicateClick(command: Command): boolean {
    const target = commandTargetKey(command);
    return command.type === 'click'
      && Boolean(target)
      && command.intentRevision === this.completedClickRevision
      && this.completedClickTargets.has(target!);
  }

  private recordCompletedClick(command: Command): void {
    const target = commandTargetKey(command);
    if (command.type !== 'click' || !target) return;
    if (command.intentRevision !== this.completedClickRevision) {
      this.completedClickRevision = command.intentRevision;
      this.completedClickTargets.clear();
    }
    this.completedClickTargets.add(target);
  }

  private shouldRevalidateAfterAction(command: Command): boolean {
    const timing = command.timing;
    if (!this.streamedMultiStep || command.type !== 'click' || !timing?.multiStep ||
        !timing.streamId || timing.executorAckAt === undefined || !this.options.captureAfterAction) return false;
    const epoch = this.streamEpochs.get(timing.streamId);
    if (!epoch || this.invalidatedStreamIds.has(timing.streamId)) return false;
    // Do not add a capture to a finished single-click stream. An open provider
    // stream may still supply successors, so it does need the fresh snapshot.
    return (this.active?.streamId === timing.streamId && !this.completedStreamIds.has(timing.streamId)) ||
      this.actionQueue.snapshot().some((pending) => pending.timing?.streamId === timing.streamId);
  }

  private async revalidateAfterAcknowledgedClick(command: Command): Promise<string | null> {
    const timing = command.timing!;
    const streamId = timing.streamId!;
    const epoch = this.streamEpochs.get(streamId);
    const capture = this.options.captureAfterAction;
    if (!epoch || !capture) return 'post-action revalidation is not configured';
    // A producer can have submitted input whose queue callback has not run yet.
    // Do not mistake the old slot for a quiet epoch in that case.
    if (this.frameInputPending !== 0) return 'frame input pending before post-action capture';
    if (this.intentInputPending !== 0) return 'intent input pending before post-action capture';
    const frameVersion = this.frameSlot.version;
    const intentVersion = this.intentSlot.version;
    const frameInputVersion = this.frameInputVersion;
    const intentInputVersion = this.intentInputVersion;
    let next: ScreenFrame | null;
    try {
      next = await capture(command);
    } catch (error) {
      return `post-action UIA snapshot failed · ${errorMessage(error)}`;
    }
    if (!next) return 'post-action UIA snapshot unavailable';
    // LatestSlot.version changes for every external replacement, even when a
    // broken producer reuses the same semantic hash/UI version. Only the frame
    // returned by this trusted callback may authorize the next stream epoch.
    if (this.frameSlot.version !== frameVersion || this.frameInputVersion !== frameInputVersion ||
        this.frameInputPending !== 0) {
      return 'frame changed during post-action capture';
    }
    if (this.intentSlot.version !== intentVersion || this.intentInputVersion !== intentInputVersion ||
        this.intentInputPending !== 0) {
      return 'intent changed during post-action capture';
    }
    if (this.invalidatedStreamIds.has(streamId)) return 'stream invalidated during post-action capture';
    const intent = this.intentSlot.value;
    if (!intent?.final || intent.revision !== command.intentRevision) return 'intent epoch changed during post-action capture';
    const source = epoch.sourceFrame;
    const frameError = revalidationFrameError(source, next);
    if (frameError) return frameError;

    // Prepare every replacement before mutating the queue. Any failure drops
    // the whole remainder rather than leaving a partially rebased plan.
    const pending = this.actionQueue.snapshot().filter((candidate) => candidate.timing?.streamId === streamId);
    const replacements = new Map<Command, Command>();
    for (const successor of pending) {
      const rebased = rebaseTrustedCommand(successor, source, next);
      if ('reason' in rebased) return `successor revalidation failed · ${rebased.reason}`;
      try {
        if (!(this.options.executor.validate?.(rebased.command, next) ?? true)) {
          return 'successor revalidation failed · target is not allowlisted/valid in the fresh snapshot';
        }
      } catch (error) {
        return `successor revalidation failed · ${errorMessage(error)}`;
      }
      replacements.set(successor, rebased.command);
    }
    if (pending.length > 0) {
      const result = this.actionQueue.updateWhere(
        (candidate) => candidate.timing?.streamId === streamId,
        (candidate) => replacements.get(candidate) ?? null,
      );
      if (result.removed.length > 0) return 'successor queue changed during post-action revalidation';
    }

    epoch.uiVersion = next.uiVersion;
    epoch.semanticHash = next.semanticHash;
    epoch.revalidatedFrame = next;
    this.frameSlot.replace(next);
    if (this.active?.streamId === streamId) {
      this.active.uiVersion = next.uiVersion;
      this.active.semanticHash = next.semanticHash;
    }
    this.emit('system', `stream ${streamId} revalidated after acknowledged click · UI v${next.uiVersion}`, 'muted');
    return null;
  }

  private dropRevalidatedSuccessors(command: Command, reason: string): void {
    const timing = command.timing;
    if (!timing?.streamId) return;
    const removed = this.invalidatePendingStream(timing.streamId, true, reason);
    if (this.active?.streamId === timing.streamId && !this.active.controller.signal.aborted) {
      this.active.controller.abort();
    }
    this.emit('drop', `stream ${timing.streamId} successor revalidation failed · ${reason}; ${removed.length} queued command(s) dropped`, 'warning');
  }

  private async execute(): Promise<void> {
    for await (const command of this.actionQueue) {
      try {
        // Even a command dequeued as the loop stops must release its barrier.
        if (!this.running) break;
        // A successor may have arrived while the post-action capture was in
        // flight. Re-resolve it against the latest trusted stream frame before
        // evaluating staleness; external frames never satisfy this condition.
        const streamId = command.timing?.streamId;
        const epoch = streamId ? this.streamEpochs.get(streamId) : undefined;
        const latestTrusted = this.frameSlot.value;
        if (epoch?.revalidatedFrame && latestTrusted &&
            latestTrusted.uiVersion === epoch.uiVersion && latestTrusted.semanticHash === epoch.semanticHash &&
            !this.invalidatedStreamIds.has(streamId!)) {
          const rebased = rebaseTrustedCommand(command, epoch.sourceFrame, epoch.revalidatedFrame);
          if ('reason' in rebased) {
            this.recordInvalidatedCommand(command, rebased.reason);
            this.invalidateCommandSuccessors(command, rebased.reason);
            continue;
          }
          Object.assign(command, rebased.command);
        }
        const frame = this.frameSlot.value;
        const intent = this.intentSlot.value;
        const staleReason = this.streamInvalidationReason(command) ?? commandStaleReason(command, frame, intent);

        if (staleReason) {
          this.recordInvalidatedCommand(command, staleReason);
          this.invalidateCommandSuccessors(command, staleReason);
          this.finishLocalAttempt(command, 'failed', true);
          continue;
        }

        // A click can change UI v1 → v2 and wake another inference for the same
        // final intent. Do not repeat that successful target; different targets
        // still allow multi-step plans, and a new intent revision rearms clicks.
        if (this.isDuplicateClick(command)) {
          this.finishLocalAttempt(command, 'duplicate');
          this.stats.commandsDuplicate += 1;
          this.emit(
            'drop',
            `duplicate click dropped · ${command.target} already completed for intent #${command.intentRevision}`,
            'warning',
          );
          continue;
        }

        let valid = true;
        try {
          valid = this.options.executor.validate?.(command, frame!) ?? true;
        } catch (error) {
          valid = false;
          this.emit('drop', `validation error · ${errorMessage(error)}`, 'warning');
        }
        if (!valid) {
          const reason = 'target unavailable or unsupported operation';
          this.recordInvalidCommand(command, reason);
          this.invalidateCommandSuccessors(command, reason);
          continue;
        }

        // dispatchedAt was recorded at the validated bounded-queue handoff.
        // Record the actual invocation separately so queueing delay is visible.
        const executorStartedAt = this.now();
        if (command.timing && command.timing.dispatchedAt === undefined) {
          markCommandDispatched(command, executorStartedAt);
          this.notifyCommandTiming(command, 'dispatched');
        }
        markCommandExecutorStarted(command, executorStartedAt);
        this.notifyCommandTiming(command, 'executorStarted');
        this.emit('execute', `${command.type} · ${command.label}`, 'live');
        try {
          if (command.timing && command.timing.executorReceivedAt === undefined) {
            command.timing.executorReceivedAt = this.now();
          }
          await this.options.executor.execute(command, frame!);
          // A trusted revalidation boundary must never be bypassed by a bare
          // executor return. Legacy virtual executors without captureAfterAction
          // retain their diagnostic-only behavior, but this live multi-step path
          // fails closed before any successor can be released.
          if (command.type === 'click' && this.streamedMultiStep && command.timing?.multiStep &&
              this.options.captureAfterAction && command.timing.executorAckAt === undefined) {
            throw new Error('Executor returned without explicit successful click acknowledgement');
          }
          // Executor return means only that the call returned. Trusted executors
          // report input acknowledgement through their explicit action callback;
          // the engine must not turn an arbitrary return into native evidence.
          // Spatial executors must repeat their own fence after every await: a click
          // is allowed to change the UI, so the engine cannot use the old UI version
          // as a post-condition here. Intent changes are still always fatal.
          const currentIntent = this.intentSlot.value;
          if (!currentIntent?.final || currentIntent.revision !== command.intentRevision) {
            const reason = 'post-execution fence · intent epoch changed';
            this.recordInvalidatedCommand(command, reason);
            this.invalidateCommandSuccessors(command, reason);
            this.finishLocalAttempt(command, 'failed', true);
            continue;
          }
          const revalidationError = this.shouldRevalidateAfterAction(command)
            ? await this.revalidateAfterAcknowledgedClick(command)
            : null;
          this.recordCompletedClick(command);
          if (command.type === 'wait' && (command.text ?? '').trim().length === 0) {
            // Untexted wait is the strict prompt's non-command response. Timed
            // waits retain the existing UI-driven multi-step replanning behavior.
            this.completedNoOpRevision = command.intentRevision;
          }
          this.finishLocalAttempt(command, 'succeeded');
          this.stats.commandsExecuted += 1;
          const acknowledgedAt = command.timing?.executorAckAt;
          if (command.frameSensitive !== false && acknowledgedAt !== undefined) {
            // The explicit executor callback is the acknowledgement boundary. Do
            // not sample a later post-return clock and call it the same metric.
            const finalLatency = measureFinalIntentToAction(command, acknowledgedAt);
            const stimulusLatency = measureLatestStimulusToAction(command, acknowledgedAt);
            if (finalLatency === undefined || stimulusLatency === undefined) {
              this.emit('action', `${command.label} · acknowledged · invalid latency clock evidence`, 'warning');
            } else {
              this.stats.lastLatencyMs = finalLatency;
              this.stats.latencySamples.push(finalLatency);
              if (this.stats.latencySamples.length > 128) this.stats.latencySamples.shift();
              this.emit(
                'action',
                `${command.label} · ${finalLatency} ms final intent → ack · ${stimulusLatency} ms latest stimulus`,
                'success',
                finalLatency,
              );
            }
          } else {
            // A bare virtual-executor return is not an acknowledgement and must
            // not manufacture a latency sample or an acknowledgement timestamp.
            this.emit('action', `${command.label} · complete · acknowledgement not reported`, 'success');
          }
          if (revalidationError) {
            // The acknowledged click remains an acknowledged click; only its
            // not-yet-executed successors are rejected.
            this.dropRevalidatedSuccessors(command, revalidationError);
          }
        } catch (error) {
          if (error instanceof Error && error.name === 'StaleCommandError') {
            this.stats.commandsStale += 1;
            this.markCommandInvalidated(command, error.message);
            this.invalidateCommandSuccessors(command, error.message);
            this.suppressFencedIntent(command);
            this.emit('drop', `execution fence · ${error.message}`, 'warning');
          } else {
            const reason = `execution failed · ${errorMessage(error)}`;
            this.stats.executionErrors += 1;
            this.markCommandInvalidated(command, reason);
            this.invalidateCommandSuccessors(command, reason);
            this.emit('drop', reason, 'warning');
          }
          this.finishLocalAttempt(command, 'failed', true);
        }
      } finally {
        this.options.onExecutionSettled?.(command);
      }
    }
  }

  private emit(
    type: EngineEvent['type'],
    message: string,
    tone: EngineEvent['tone'],
    latencyMs?: number,
  ): void {
    this.onEvent?.({
      id: ++this.eventId,
      at: this.now(),
      type,
      message,
      tone,
      latencyMs,
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
