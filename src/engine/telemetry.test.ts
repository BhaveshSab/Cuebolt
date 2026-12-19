import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeCommandTiming, mergeRequestTiming, type CommandTiming, type RequestTimingLike } from './telemetry';

const base = (): CommandTiming => ({
  streamId: 'stream-A', requestId: 'request-A', commandIndex: 0,
  multiStep: true, parsedAt: 100,
});

test('timing merge preserves first observations and recomputes every derived duration', () => {
  const previous: CommandTiming = {
    ...base(), dispatchedAt: 110, executorStartedAt: 120, executorAckAt: 130,
    queueDurationMs: 999, executorDurationMs: 999, deltaBeforeStreamEndMs: 999,
  };
  const lateProviderSnapshot: CommandTiming = {
    ...base(), parsedAt: 999, dispatchedAt: 999, executorStartedAt: 999,
    executorAckAt: 999, streamCompletedAt: 150,
    queueDurationMs: 0, executorDurationMs: 0, deltaBeforeStreamEndMs: 0,
  };
  const merged = mergeCommandTiming(previous, lateProviderSnapshot);
  assert.equal(merged.parsedAt, 100);
  assert.equal(merged.dispatchedAt, 110);
  assert.equal(merged.executorStartedAt, 120);
  assert.equal(merged.executorAckAt, 130);
  assert.equal(merged.streamCompletedAt, 150);
  assert.equal(merged.queueDurationMs, 10);
  assert.equal(merged.executorDurationMs, 10);
  assert.equal(merged.deltaBeforeStreamEndMs, 40);
  assert.equal(previous.streamCompletedAt, undefined, 'merge does not mutate the earlier snapshot');
  assert.equal(lateProviderSnapshot.deltaBeforeStreamEndMs, 0, 'merge does not mutate the incoming snapshot');
});

test('timing merge clears derived values when their source timestamps are absent', () => {
  const merged = mergeCommandTiming(
    { ...base(), queueDurationMs: 999, executorDurationMs: 999, deltaBeforeStreamEndMs: 999 },
    base(),
  );
  assert.equal(merged.queueDurationMs, undefined);
  assert.equal(merged.executorDurationMs, undefined);
  assert.equal(merged.deltaBeforeStreamEndMs, undefined);
});

test('request timing merge preserves first events, attempts, and omitted usage', () => {
  const previous: RequestTimingLike = {
    startedAt: 100, firstTokenAt: 110, firstCommandAt: 120, streamCompletedAt: 150,
    ttftMs: 10, timeToFirstCommandMs: 20, streamDurationMs: 50,
    usage: { totalTokens: 12 },
    attempts: [{ attempt: 1, startedAt: 100, firstTokenAt: 110, streamCompletedAt: 150, usage: { totalTokens: 12 } }],
  };
  const merged = mergeRequestTiming<RequestTimingLike>(previous, {
    startedAt: 999, firstTokenAt: 999, firstCommandAt: 999, streamCompletedAt: 999,
    ttftMs: 0, timeToFirstCommandMs: 0, streamDurationMs: 0,
    attempts: [],
  });
  assert.equal(merged.startedAt, 100);
  assert.equal(merged.firstTokenAt, 110);
  assert.equal(merged.firstCommandAt, 120);
  assert.equal(merged.streamCompletedAt, 150);
  assert.equal(merged.ttftMs, 10);
  assert.equal(merged.timeToFirstCommandMs, 20);
  assert.equal(merged.streamDurationMs, 50);
  assert.deepEqual(merged.usage, { totalTokens: 12 });
  assert.equal(merged.attempts?.length, 1);
  assert.equal(merged.attempts?.[0].startedAt, 100);
  assert.deepEqual(merged.attempts?.[0].usage, { totalTokens: 12 });

  const withSecondAttempt = mergeRequestTiming<RequestTimingLike>(merged, {
    startedAt: 1000,
    attempts: [{ attempt: 2, startedAt: 200, streamCompletedAt: 250 }],
  });
  assert.equal(withSecondAttempt.startedAt, 100);
  assert.deepEqual(withSecondAttempt.attempts?.map((attempt) => attempt.attempt), [1, 2]);
  assert.equal(withSecondAttempt.attempts?.[1].startedAt, 200);
});

test('timing merge retains newly observed fields and first stream completion', () => {
  const previous = { ...base(), streamCompletedAt: 140, dispatchedAt: 110, deltaBeforeStreamEndMs: 30 };
  const merged = mergeCommandTiming(previous, {
    ...base(), streamCompletedAt: 150, executorStartedAt: 120,
    invalidatedAt: 160, invalidationReason: 'UI version changed',
  });
  assert.equal(merged.streamCompletedAt, 140);
  assert.equal(merged.deltaBeforeStreamEndMs, 30);
  assert.equal(merged.queueDurationMs, 10);
  assert.equal(merged.invalidatedAt, 160);
  assert.equal(merged.invalidationReason, 'UI version changed');

  const lateDispatch = mergeCommandTiming(undefined, {
    ...base(), streamCompletedAt: 90, dispatchedAt: 110,
    executorStartedAt: 120, executorAckAt: 130,
  });
  assert.equal(lateDispatch.deltaBeforeStreamEndMs, -20, 'post-EOF dispatch remains visible as a negative delta');
  assert.equal(lateDispatch.queueDurationMs, 10);
  assert.equal(lateDispatch.executorDurationMs, 10);
});
