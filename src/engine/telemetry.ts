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
  nativeTotalMs?: number;
  invalidatedAt?: number;
  invalidationReason?: string;
}

export type CommandTimingPhase = 'parsed' | 'queued' | 'dispatched' | 'executorStarted' | 'executorAck' | 'streamCompleted' | 'dropped';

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
    timing.queueDurationMs = Math.max(0, at - timing.dispatchedAt);
  }
}

export function markCommandExecutorAck(command: Command, at: number): void {
  const timing = command.timing;
  if (!timing) return;
  if (timing.executorAckAt === undefined) timing.executorAckAt = at;
  const startedAt = timing.executorStartedAt ?? timing.dispatchedAt;
  if (startedAt !== undefined) {
    timing.executorDurationMs = Math.max(0, timing.executorAckAt - startedAt);
  }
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
  timing.deltaBeforeStreamEndMs = timing.streamCompletedAt - timing.dispatchedAt;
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
  merged.queueDurationMs = merged.dispatchedAt !== undefined && merged.executorStartedAt !== undefined
    ? Math.max(0, merged.executorStartedAt - merged.dispatchedAt)
    : undefined;
  const executorStartedAt = merged.executorStartedAt ?? merged.dispatchedAt;
  merged.executorDurationMs = merged.executorAckAt !== undefined && executorStartedAt !== undefined
    ? Math.max(0, merged.executorAckAt - executorStartedAt)
    : undefined;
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
  const duration = (start: number | undefined, end: number | undefined) =>
    start === undefined || end === undefined ? undefined : Math.max(0, end - start);
  merged.ttftMs = duration(merged.startedAt, merged.firstTokenAt);
  merged.timeToFirstCommandMs = duration(merged.startedAt, merged.firstCommandAt);
  merged.streamDurationMs = duration(merged.startedAt, merged.streamCompletedAt);
  return merged;
}

export function timingFor(command: Command | CommandDraft): CommandTiming | undefined {
  return command.timing;
}
