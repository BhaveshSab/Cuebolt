import type { Command, CommandDraft } from './types';

/**
 * Trusted timing metadata created by the adapter/engine, never by model JSON.
 * The object is shared by the parser, engine, executor, and diagnostics writer so
 * a late stream-completion timestamp can be attached to an earlier acknowledgement.
 */
export interface CommandTiming {
  streamId: string;
  requestId?: string;
  commandIndex: number;
  multiStep: boolean;
  parsedAt: number;
  queuedAt?: number;
  dispatchedAt?: number;
  /** Actual executor invocation, after any queue wait; distinct from queue handoff. */
  executorStartedAt?: number;
  /** Entry to the trusted executor, before its own validation/approval work. */
  executorReceivedAt?: number;
  /** Host immediately before writing the native click request. */
  nativeCallStartAt?: number;
  /** Host immediately after receiving the native click response. */
  nativeCallReturnAt?: number;
  /** Helper-reported pre-WriteAsync timestamp; legacy helpers may mean post-SendInput. Not flush/host receipt. */
  ackSentAt?: number;
  executorAckAt?: number;
  streamCompletedAt?: number;
  /** streamCompletedAt - dispatchedAt; negative means dispatch happened after EOF. */
  deltaBeforeStreamEndMs?: number;
  executorDurationMs?: number;
  queueDurationMs?: number;
  approvalMs?: number;
  nativeSnapshotMs?: number;
  nativeValidationMs?: number;
  nativeSendInputMs?: number;
  /** Helper-measured Click() duration; absent when an older helper omits it. */
  nativeTotalMs?: number;
  /** Monotonic host request/response round trip; wall timestamps are for correlation. */
  nativeRoundTripMs?: number;
  /** Same-machine wall-clock boundaries for optional helper IPC diagnostics. */
  nativeRequestSubmittedAt?: number;
  nativeHelperReceivedAt?: number;
  nativeResponseSentAt?: number;
  nativeHostReceivedAt?: number;
  /** Monotonic host stdin write callback duration; not helper receipt or flush proof. */
  nativeHostWriteMs?: number;
  /** Helper Stopwatch parse/dispatch duration, excluding response serialization/write. */
  nativeHelperDispatchMs?: number;
  /** Helper read − host submit; includes host serialization/write, pipe delivery, and helper queueing. */
  nativeRequestDeliveryMs?: number;
  /** Host receipt − helper pre-write timestamp; includes serialization/write/IPC/scheduling. */
  nativeResponseResidualMs?: number;
  invalidatedAt?: number;
  invalidationReason?: string;
}

export type CommandTimingPhase = 'parsed' | 'queued' | 'dispatched' | 'executorStarted' | 'executorAck' | 'streamCompleted' | 'dropped';

/** Finite, ordered elapsed time; invalid clock evidence stays unknown. */
export function measureElapsed(start: number | undefined, end: number | undefined): number | undefined {
  if (start === undefined || end === undefined || !Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  const delta = end - start;
  return Number.isFinite(delta) && delta >= 0 ? delta : undefined;
}

/** Shared acknowledgement-boundary metrics; invalid clock evidence stays unknown. */
function measuredLatency(start: number, end: number): number | undefined {
  const delta = measureElapsed(start, end);
  return delta === undefined ? undefined : Math.round(delta);
}

export function measureFinalIntentToAction(command: Pick<Command, 'intentAt'>, acknowledgedAt: number): number | undefined {
  return measuredLatency(command.intentAt, acknowledgedAt);
}

export function measureLatestStimulusToAction(
  command: Pick<Command, 'intentAt' | 'frameAt'>,
  acknowledgedAt: number,
): number | undefined {
  const latestStimulus = Math.max(command.intentAt, command.frameAt);
  return measuredLatency(latestStimulus, acknowledgedAt);
}

export function commandTimingKey(timing: CommandTiming): string {
  return `${timing.requestId ?? timing.streamId}:${timing.commandIndex}`;
}

export function markCommandQueued(command: Command, at: number): void {
  const timing = command.timing;
  if (!timing || timing.queuedAt !== undefined) return;
  timing.queuedAt = at;
}

export function markCommandDispatched(command: Command, at: number): void {
  const timing = command.timing;
  if (!timing || timing.dispatchedAt !== undefined) return;
  timing.dispatchedAt = at;
  updateDeltaBeforeStreamEnd(timing);
}

export function markCommandExecutorStarted(command: Command, at: number): void {
  const timing = command.timing;
  if (!timing || timing.executorStartedAt !== undefined) return;
  timing.executorStartedAt = at;
  if (timing.dispatchedAt !== undefined) {
    timing.queueDurationMs = measureElapsed(timing.dispatchedAt, at);
  }
}

export function markCommandExecutorAck(command: Command, at: number): void {
  const timing = command.timing;
  if (!timing) return;
  if (timing.executorAckAt === undefined) timing.executorAckAt = at;
  const startedAt = timing.executorStartedAt ?? timing.dispatchedAt;
  if (startedAt !== undefined) {
    timing.executorDurationMs = measureElapsed(startedAt, timing.executorAckAt);
  }
}

export interface NativePhaseAttribution {
  /** Executor entry → native request start; includes validation/approval/target resolution. */
  hostPreNativeMs?: number;
  /** Native response receipt → explicit host executor acknowledgement callback. */
  hostResponseToAckMs?: number;
  /**
   * Host round trip − helper Stopwatch total. This is only an approximate
   * IPC/serialization/write/scheduling residual, never a pure network metric.
   */
  nativeRoundTripResidualMs?: number;
}

/** Derived diagnostics stay unknown when a phase is absent or clocks disagree. */
export function measureNativePhaseAttribution(command: Pick<Command, 'timing'>): NativePhaseAttribution {
  const timing = command.timing;
  const elapsed = (start: number | undefined, end: number | undefined): number | undefined =>
    start !== undefined && end !== undefined && Number.isFinite(start) && Number.isFinite(end) && end >= start
      ? end - start
      : undefined;
  const roundTrip = timing?.nativeRoundTripMs;
  const helperTotal = timing?.nativeTotalMs;
  const residual = roundTrip !== undefined && helperTotal !== undefined &&
    Number.isFinite(roundTrip) && Number.isFinite(helperTotal) &&
    roundTrip >= 0 && helperTotal >= 0 && roundTrip >= helperTotal
    ? roundTrip - helperTotal
    : undefined;
  return {
    hostPreNativeMs: elapsed(timing?.executorReceivedAt, timing?.nativeCallStartAt),
    hostResponseToAckMs: elapsed(timing?.nativeCallReturnAt, timing?.executorAckAt),
    nativeRoundTripResidualMs: residual,
  };
}

export function completeCommandStream(timing: CommandTiming, streamCompletedAt: number): void {
  if (timing.streamCompletedAt !== undefined) return;
  timing.streamCompletedAt = streamCompletedAt;
  updateDeltaBeforeStreamEnd(timing);
}

export function updateDeltaBeforeStreamEnd(timing: CommandTiming): void {
  if (timing.streamCompletedAt === undefined || timing.dispatchedAt === undefined) {
    timing.deltaBeforeStreamEndMs = undefined;
    return;
  }
  const delta = timing.streamCompletedAt - timing.dispatchedAt;
  timing.deltaBeforeStreamEndMs = Number.isFinite(delta) ? delta : undefined;
}

/**
 * Merge callback snapshots without allowing an older provider snapshot to
 * erase a newer engine/executor observation. Event timestamps are first-write
 * wins; derived values are always recomputed from the merged timestamps.
 */
export function mergeCommandTiming(previous: CommandTiming | undefined, next: CommandTiming): CommandTiming {
  const merged: CommandTiming = { ...next };
  if (previous) {
    for (const [field, value] of Object.entries(previous)) {
      if (value !== undefined) (merged as unknown as Record<string, unknown>)[field] = value;
    }
  }
  merged.queueDurationMs = measureElapsed(merged.dispatchedAt, merged.executorStartedAt);
  merged.nativeRequestDeliveryMs = measureElapsed(
    merged.nativeRequestSubmittedAt,
    merged.nativeHelperReceivedAt,
  );
  merged.nativeResponseResidualMs = measureElapsed(
    merged.nativeResponseSentAt,
    merged.nativeHostReceivedAt,
  );
  // Never substitute wall-clock timestamps for the executor's monotonic
  // duration. An older/incomplete snapshot leaves this measurement unknown;
  // a later real monotonic observation can still fill the missing field.
  if (merged.nativeRoundTripMs !== undefined &&
      (!Number.isFinite(merged.nativeRoundTripMs) || merged.nativeRoundTripMs < 0)) {
    merged.nativeRoundTripMs = undefined;
  }
  if (merged.nativeRoundTripMs === undefined && next.nativeRoundTripMs !== undefined &&
      Number.isFinite(next.nativeRoundTripMs) && next.nativeRoundTripMs >= 0) {
    merged.nativeRoundTripMs = next.nativeRoundTripMs;
  }
  const executorStartedAt = merged.executorStartedAt ?? merged.dispatchedAt;
  merged.executorDurationMs = measureElapsed(executorStartedAt, merged.executorAckAt);
  updateDeltaBeforeStreamEnd(merged);
  return merged;
}

export interface RequestAttemptTimingLike {
  attempt: number;
  startedAt: number;
  firstTokenAt?: number;
  firstCommandAt?: number;
  streamCompletedAt?: number;
  usage?: unknown;
  error?: string;
}

export interface RequestTimingLike {
  startedAt: number;
  firstTokenAt?: number;
  firstCommandAt?: number;
  streamCompletedAt?: number;
  ttftMs?: number;
  timeToFirstCommandMs?: number;
  streamDurationMs?: number;
  attempts?: RequestAttemptTimingLike[];
  usage?: unknown;
  error?: string;
}

const firstRequestFields = ['startedAt', 'firstTokenAt', 'firstCommandAt', 'streamCompletedAt'] as const;

/** Merge incremental request snapshots without regressing first observations. */
export function mergeRequestTiming<T extends RequestTimingLike>(previous: T | undefined, next: T): T {
  const merged: T = { ...previous, ...next };
  if (previous) {
    for (const field of firstRequestFields) {
      if (previous[field] !== undefined) {
        (merged as unknown as Record<string, unknown>)[field] = previous[field];
      }
    }
    if (previous.error !== undefined) merged.error = previous.error;
    if (previous.usage !== undefined && next.usage === undefined) merged.usage = previous.usage;
    if (previous.attempts || next.attempts) {
      const attempts = new Map<number, RequestAttemptTimingLike>();
      for (const attempt of previous.attempts ?? []) attempts.set(attempt.attempt, { ...attempt });
      for (const attempt of next.attempts ?? []) {
        const earlier = attempts.get(attempt.attempt);
        const combined: RequestAttemptTimingLike = { ...earlier, ...attempt };
        if (earlier) {
          for (const field of firstRequestFields) {
            if (earlier[field] !== undefined) {
              (combined as unknown as Record<string, unknown>)[field] = earlier[field];
            }
          }
          if (earlier.error !== undefined) combined.error = earlier.error;
          if (earlier.usage !== undefined && attempt.usage === undefined) combined.usage = earlier.usage;
        }
        attempts.set(attempt.attempt, combined);
      }
      merged.attempts = [...attempts.values()]
        .sort((left, right) => left.attempt - right.attempt) as T['attempts'];
    }
  }
  merged.ttftMs = measureElapsed(merged.startedAt, merged.firstTokenAt);
  merged.timeToFirstCommandMs = measureElapsed(merged.startedAt, merged.firstCommandAt);
  merged.streamDurationMs = measureElapsed(merged.startedAt, merged.streamCompletedAt);
  return merged;
}

export function timingFor(command: Command | CommandDraft): CommandTiming | undefined {
  return command.timing;
}
