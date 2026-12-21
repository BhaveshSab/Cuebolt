import test from 'node:test';
import assert from 'node:assert/strict';
import { measureElapsed, measureFinalIntentToAction, measureLatestStimulusToAction, measureNativePhaseAttribution, mergeCommandTiming, mergeRequestTiming, type CommandTiming, type RequestTimingLike } from './telemetry';

const base = (): CommandTiming => ({
  streamId: 'stream-A', requestId: 'request-A', commandIndex: 0,
  multiStep: true, parsedAt: 100,
});

test('acknowledgement latency rejects negative and non-finite clock evidence', () => {
  const command = { intentAt: 100, frameAt: 120 };
  assert.equal(measureFinalIntentToAction(command, 130), 30);
  assert.equal(measureLatestStimulusToAction(command, 130), 10);
  for (const invalidAt of [90, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(measureFinalIntentToAction(command, invalidAt), undefined);
    assert.equal(measureLatestStimulusToAction(command, invalidAt), undefined);
  }
  assert.equal(measureFinalIntentToAction({ intentAt: Number.NaN }, 130), undefined);
  assert.equal(measureLatestStimulusToAction({ intentAt: 100, frameAt: Number.NaN }, 130), undefined);
  assert.equal(measureElapsed(100, 90), undefined);
  assert.equal(measureElapsed(100, Number.NaN), undefined);
  const invalidCommand = mergeCommandTiming(undefined, {
    ...base(), dispatchedAt: 100, executorStartedAt: 90, executorAckAt: 80,
  });
  assert.equal(invalidCommand.queueDurationMs, undefined);
  assert.equal(invalidCommand.executorDurationMs, undefined);
  const invalidRequest = mergeRequestTiming<RequestTimingLike>(undefined, {
    startedAt: 100, firstTokenAt: 90, firstCommandAt: 80, streamCompletedAt: 70,
  });
  assert.equal(invalidRequest.ttftMs, undefined);
  assert.equal(invalidRequest.timeToFirstCommandMs, undefined);
  assert.equal(invalidRequest.streamDurationMs, undefined);
});

test('timing merge preserves first observations and recomputes timestamp-derived durations', () => {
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

test('native attribution preserves monotonic round trip and leaves inconsistent phases unknown', () => {
  const timing: CommandTiming = {
    ...base(), executorReceivedAt: 112, nativeCallStartAt: 113, nativeCallReturnAt: 120,
    executorAckAt: 130, nativeRoundTripMs: 20, nativeTotalMs: 12,
  };
  const merged = mergeCommandTiming(timing, {
    ...base(), nativeCallStartAt: 999, nativeCallReturnAt: 999, nativeRoundTripMs: 0,
  });
  assert.equal(merged.nativeRoundTripMs, 20);
  assert.deepEqual(measureNativePhaseAttribution({ timing: merged }), {
    hostPreNativeMs: 1, hostResponseToAckMs: 10, nativeRoundTripResidualMs: 8,
  });
  assert.deepEqual(measureNativePhaseAttribution({
    timing: { ...timing, nativeRoundTripMs: 10, executorAckAt: undefined },
  }), {
    hostPreNativeMs: 1, hostResponseToAckMs: undefined, nativeRoundTripResidualMs: undefined,
  });
  const wallClockOnly = mergeCommandTiming(undefined, {
    ...base(), nativeCallStartAt: 100, nativeCallReturnAt: 110,
  });
  assert.equal(wallClockOnly.nativeRoundTripMs, undefined, 'wall-clock timestamps never substitute for a monotonic measurement');
  const lateMonotonic = mergeCommandTiming(wallClockOnly, {
    ...base(), nativeCallStartAt: 999, nativeCallReturnAt: 999, nativeRoundTripMs: 20,
  });
  assert.equal(lateMonotonic.nativeRoundTripMs, 20, 'a later real monotonic observation fills an unknown field');
  const recoveredInvalid = mergeCommandTiming(
    { ...base(), nativeRoundTripMs: -5 },
    { ...base(), nativeRoundTripMs: 20 },
  );
  assert.equal(recoveredInvalid.nativeRoundTripMs, 20, 'an invalid earlier value does not block valid later evidence');
  assert.equal(measureNativePhaseAttribution({
    timing: { ...timing, nativeRoundTripMs: -5, nativeTotalMs: -10 },
  }).nativeRoundTripResidualMs, undefined, 'negative source phases remain unknown');
});

test('native IPC diagnostics recompute same-machine wall phases and reject reversed clocks', () => {
  const observed: CommandTiming = {
    ...base(),
    nativeRequestSubmittedAt: 100,
    nativeHelperReceivedAt: 112,
    nativeResponseSentAt: 120,
    nativeHostReceivedAt: 135,
    nativeRequestDeliveryMs: 999,
    nativeResponseResidualMs: 999,
    nativeHostWriteMs: 2,
    nativeHelperDispatchMs: 5,
  };
  const merged = mergeCommandTiming(observed, {
    ...base(),
    nativeRequestSubmittedAt: 999,
    nativeHelperReceivedAt: 999,
    nativeResponseSentAt: 999,
    nativeHostReceivedAt: 999,
    nativeRequestDeliveryMs: 0,
    nativeResponseResidualMs: 0,
    nativeHostWriteMs: 999,
  });
  assert.equal(merged.nativeRequestDeliveryMs, 12);
  assert.equal(merged.nativeResponseResidualMs, 15);
  assert.equal(merged.nativeHostWriteMs, 2, 'monotonic host evidence is first-write wins');
  assert.equal(merged.nativeHelperDispatchMs, 5);
  assert.equal(mergeCommandTiming(undefined, {
    ...base(), nativeRequestSubmittedAt: 100, nativeHelperReceivedAt: 90,
    nativeResponseSentAt: 100, nativeHostReceivedAt: 90,
  }).nativeRequestDeliveryMs, undefined);
  assert.equal(mergeCommandTiming(undefined, {
    ...base(), nativeRequestSubmittedAt: 100, nativeHelperReceivedAt: 90,
    nativeResponseSentAt: 100, nativeHostReceivedAt: 90,
  }).nativeResponseResidualMs, undefined);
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
