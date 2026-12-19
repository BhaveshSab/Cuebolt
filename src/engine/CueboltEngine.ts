import {
  AsyncQueue,
  ChangeSignal,
  LatestSlot,
  delay,
  isAbortError,
  monotonicNow,
} from './async';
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
  defaultStats,
} from './types';

interface ActiveInference {
  controller: AbortController;
  uiVersion: number;
  semanticHash: string;
  intentRevision: number;
  startedAt: number;
  promise: Promise<void>;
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
  private readonly onEvent?: (event: EngineEvent) => void;
  private readonly stats: EngineStats = defaultStats();

  private active: ActiveInference | null = null;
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
  private readonly completedClickTargets = new Set<string>();

  constructor(private readonly options: EngineOptions) {
    this.now = options.now ?? monotonicNow;
    this.minInferenceIntervalMs = options.minInferenceIntervalMs ?? 500;
    this.allowPostActionUiInference = options.allowPostActionUiInference ?? false;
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
    this.stats.framesSeen += 1;
    // Frames replaced before observe() ever saw them are backpressure, not errors.
    if (replaced > 0) this.stats.framesCoalesced += replaced;
    return true;
  }

  pushAudio(chunk: AudioChunk): boolean {
    const pushed = this.audioQueue.push(chunk);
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
          }
        : null,
    };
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

      if (!semanticChange) {
        this.stats.framesCoalesced += 1;
        continue;
      }

      previousHash = frame.semanticHash;
      previousUiVersion = frame.uiVersion;
      this.stats.framesAccepted += 1;
      this.emit('frame', `UI v${frame.uiVersion} · frame #${frame.frameId} accepted`, 'neutral');
      this.lastFrameChangeVersion = this.changes.notify();
    }
  }

  private async listen(): Promise<void> {
    for await (const chunk of this.audioQueue) {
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
      this.stats.intentRevisions += 1;
      this.emit(
        'intent',
        `${next.final ? 'final' : 'interim'} #${next.revision} · “${next.text || '…'}”`,
        next.final ? 'live' : 'muted',
      );
      if (!next.final) this.prewarm(next);
      // Interim edits wake the supervisor too: it can cancel old work immediately.
      this.lastIntentChangeVersion = this.changes.notify();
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
      const snapshot: ModelInput = { frame, intent, signal: controller.signal };
      const active = {
        controller,
        uiVersion: frame.uiVersion,
        semanticHash: frame.semanticHash,
        intentRevision: intent.revision,
        startedAt: this.now(),
      } as ActiveInference;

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
    const pushed = this.actionQueue.push(command);
    if (!pushed) {
      this.finishLocalAttempt(command, 'failed', true);
      this.stats.queueDropped += 1;
      this.emit('drop', `action queue full · dropped ${command.id}`, 'warning');
    }
    return pushed;
  }

  private async runInference(input: ModelInput): Promise<void> {
    for await (const event of this.options.model.stream(input)) {
      if (input.signal.aborted || !this.running) break;
      if (event.type === 'delta') {
        // Delta events are observable in the UI, but are never executable.
        continue;
      }
      if (event.type !== 'command') continue;

      const command = this.fenceCommand(event.command, input, 'model');
      this.stats.commandsStreamed += 1;
      this.emit('command', `${command.type} · ${command.label} · complete`, 'neutral');
      // The execute loop can run this now; it does not wait for stream completion.
      this.enqueueCommand(command);
    }
  }

  private fenceCommand(draft: CommandDraft, input: ModelInput, origin: 'local' | 'model'): Command {
    return {
      ...draft,
      // Trusted routing metadata is assigned here, never accepted from model
      // JSON. Keep the adapter's provider route/request id when present.
      origin,
      route: origin === 'local' ? 'fast-path' : draft.route ?? 'model',
      requestId: origin === 'local' ? undefined : draft.requestId,
      frameId: input.frame.frameId,
      uiVersion: input.frame.uiVersion,
      semanticHash: input.frame.semanticHash,
      intentRevision: input.intent.revision,
      intentAt: input.intent.updatedAt,
      frameAt: input.frame.capturedAt,
      completedAt: this.now(),
    };
  }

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
    return command.type === 'click'
      && Boolean(command.target)
      && command.intentRevision === this.completedClickRevision
      && this.completedClickTargets.has(command.target!);
  }

  private recordCompletedClick(command: Command): void {
    if (command.type !== 'click' || !command.target) return;
    if (command.intentRevision !== this.completedClickRevision) {
      this.completedClickRevision = command.intentRevision;
      this.completedClickTargets.clear();
    }
    this.completedClickTargets.add(command.target);
  }

  private async execute(): Promise<void> {
    for await (const command of this.actionQueue) {
      if (!this.running) break;
      const frame = this.frameSlot.value;
      const intent = this.intentSlot.value;
      const staleReason = commandStaleReason(command, frame, intent);

      if (staleReason) {
        this.stats.commandsStale += 1;
        this.finishLocalAttempt(command, 'failed', true);
        this.emit('drop', `stale ${command.type} dropped · ${staleReason}`, 'warning');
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
        this.stats.commandsInvalid += 1;
        this.finishLocalAttempt(command, 'failed', true);
        this.emit('drop', `invalid ${command.type} dropped · target unavailable or unsupported operation`, 'warning');
        continue;
      }

      this.emit('execute', `${command.type} · ${command.label}`, 'live');
      try {
        await this.options.executor.execute(command, frame!);
        // Spatial executors must repeat their own fence after every await: a click
        // is allowed to change the UI, so the engine cannot use the old UI version
        // as a post-condition here. Intent changes are still always fatal.
        const currentIntent = this.intentSlot.value;
        if (!currentIntent?.final || currentIntent.revision !== command.intentRevision) {
          this.stats.commandsStale += 1;
          this.finishLocalAttempt(command, 'failed', true);
          this.emit('drop', 'post-execution fence · intent epoch changed', 'warning');
          continue;
        }
        this.recordCompletedClick(command);
        if (command.type === 'wait' && (command.text ?? '').trim().length === 0) {
          // Untexted wait is the strict prompt's non-command response. Timed
          // waits retain the existing UI-driven multi-step replanning behavior.
          this.completedNoOpRevision = command.intentRevision;
        }
        this.finishLocalAttempt(command, 'succeeded');
        this.stats.commandsExecuted += 1;
        if (command.frameSensitive !== false) {
          // For a multi-step task, measure from the latest stimulus (the new UI
          // frame or a revised intent), not from the original instruction forever.
          const stimulusAt = Math.max(command.intentAt, command.frameAt);
          const latency = this.now() - stimulusAt;
          this.stats.lastLatencyMs = latency;
          this.stats.latencySamples.push(latency);
          if (this.stats.latencySamples.length > 128) this.stats.latencySamples.shift();
          this.emit('action', `${command.label} · ${Math.round(latency)} ms stimulus → action`, 'success', latency);
        } else {
          this.emit('action', `${command.label} · complete`, 'success');
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'StaleCommandError') {
          this.stats.commandsStale += 1;
          this.suppressFencedIntent(command);
          this.emit('drop', `execution fence · ${error.message}`, 'warning');
        } else {
          this.stats.executionErrors += 1;
          this.emit('drop', `execution failed · ${errorMessage(error)}`, 'warning');
        }
        this.finishLocalAttempt(command, 'failed', true);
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
