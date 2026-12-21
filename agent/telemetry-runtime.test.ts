import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentRuntime } from './AgentRuntime';
import type { AgentConfig } from './config';
import type { Command } from '../src/engine/types';
import { completeCommandStream } from '../src/engine/telemetry';

const config = (): AgentConfig => ({
  host: '127.0.0.1', port: 0, dryRun: true, pairingCode: '', serveConsole: false, iceServers: [],
  gemini: { apiKey: '', model: '', baseUrl: 'https://generativelanguage.googleapis.com' },
  deepgram: { apiKey: '', model: 'nova-3', endpointingMs: 300, utteranceEndMs: 1000 },
  windowsAgentPath: '', allowedTargets: [], requireApproval: true,
});

test('runtime accumulates usage and exports retry/command/executor timing by request identity', async () => {
  const runtime = new AgentRuntime(config());
  const internal = runtime as any;
  const generation = internal.lifecycleGeneration;
  internal.recordUsage(generation, { promptTokenCount: 10, totalTokenCount: 12, thoughtsTokenCountDerived: null });
  internal.recordUsage(generation, { promptTokenCount: 20, totalTokenCount: 22, thoughtsTokenCountDerived: null });
  assert.equal(runtime.getMetrics().usage.promptTokenCount, 30);
  assert.equal(runtime.getMetrics().usage.totalTokenCount, 34);
  assert.equal(runtime.getMetrics().usage.thoughtsTokenCountDerived, null);

  const command: Command = {
    id: 'gemini-1', type: 'click', target: '1', label: 'One', frameSensitive: true,
    frameId: 1, uiVersion: 1, semanticHash: 'a'.repeat(64), intentRevision: 1,
    intentAt: 100, frameAt: 100, completedAt: 110, requestId: 'request-A', origin: 'model', route: 'text',
    timing: {
      streamId: 'stream-A', requestId: 'request-A', commandIndex: 0, multiStep: true, parsedAt: 110, dispatchedAt: 111,
      executorReceivedAt: 112, nativeCallStartAt: 113, nativeCallReturnAt: 120, ackSentAt: 121,
      nativeRoundTripMs: 20, nativeTotalMs: 12, nativeSnapshotMs: 5, nativeValidationMs: 4, nativeSendInputMs: 1,
    },
  };
  internal.recordProviderTiming(generation, {
    requestId: 'request-A', model: 'gemini-3.5-flash-lite', route: 'text', startedAt: 100,
    promptBytes: 1, promptSha256: 'a'.repeat(64), promptTargetCount: 1, promptEligibleCount: 1,
    promptOmittedCount: 0, rankMs: 0, mediaIncluded: false, needVision: false,
    intentRequiresVision: false, visionReason: 'clean', visionRetry: false, priorityRequested: false,
    retryCount: 1, commandTimings: [{ ...command.timing! }],
  });
  completeCommandStream(command.timing!, 150);
  internal.recordCommandTiming(command, 'dispatched');
  internal.recordAction(command, true, 'acknowledged');
  const metrics = runtime.getMetrics();
  assert.equal(metrics.providerRequests.length, 1);
  assert.equal(metrics.providerRequests[0].retryCount, 1);
  assert.equal(metrics.providerRequests[0].commandTimings?.length, 1);
  const exported = metrics.providerRequests[0].commandTimings![0];
  assert.equal(exported.parsedAt, 110);
  assert.equal(exported.dispatchedAt, 111);
  assert.equal(exported.streamCompletedAt, 150);
  assert.equal(exported.deltaBeforeStreamEndMs, 39);
  assert.ok(Number.isFinite(exported.executorAckAt));
  assert.equal(exported.executorReceivedAt, 112);
  assert.equal(exported.nativeCallStartAt, 113);
  assert.equal(exported.nativeCallReturnAt, 120);
  assert.equal(exported.ackSentAt, 121);
  assert.equal(exported.nativeRoundTripMs, 20, 'snapshot merges preserve the monotonic host measurement');
  assert.equal(metrics.actionTimings[0].executorReceivedAt, 112);
  assert.equal(metrics.actionTimings[0].nativeCallStartAt, 113);
  assert.equal(metrics.actionTimings[0].nativeCallReturnAt, 120);
  assert.equal(metrics.actionTimings[0].ackSentAt, 121);
  assert.equal(metrics.actionTimings[0].nativeRoundTripMs, 20);
  assert.equal(metrics.actionTimings[0].hostPreNativeMs, 1);
  assert.equal(metrics.actionTimings[0].nativeRoundTripResidualMs, 8);
  assert.equal(metrics.actionTimings[0].hostResponseToAckMs,
    metrics.actionTimings[0].actionAt - 120);
  assert.equal(metrics.providerRequests[0].primaryAttempts, 0);
  assert.equal(metrics.providerRequests[0].fallbackUsed, false);
  assert.equal(metrics.providerRequests[0].fallbackModel, null);
  assert.equal(metrics.providerRequests[0].finalStatus, 'streaming');
  assert.equal(metrics.actionTimings[0].requestId, 'request-A');
  assert.equal(metrics.actionTimings[0].deltaBeforeStreamEndMs, 39);
  assert.equal(metrics.commandTimings.length, 1);

  const phases: string[] = [];
  const originalRecord = internal.recordCommandTiming.bind(internal);
  internal.recordCommandTiming = (command: Command, phase: string) => {
    phases.push(phase);
    originalRecord(command, phase);
  };
  const failedCommand: Command = {
    ...command,
    id: 'gemini-2', requestId: 'request-B',
    timing: { streamId: 'stream-B', requestId: 'request-B', commandIndex: 0, multiStep: true, parsedAt: 110 },
  };
  internal.recordAction(failedCommand, false, 'rejected by test');
  assert.deepEqual(phases, ['dropped'], 'a failed action is not an executor acknowledgement phase');
  const failedAction = runtime.getMetrics().actionTimings.at(-1);
  assert.ok(failedAction);
  assert.equal(failedAction.ok, false);
  assert.equal(failedAction.executorAckAt, undefined);
  await runtime.stop();
});

test('runtime exports and preserves granular native IPC phase evidence', async () => {
  const runtime = new AgentRuntime(config());
  const internal = runtime as any;
  const command: Command = {
    id: 'gemini-ipc', type: 'click', target: '1', label: 'One', frameSensitive: true,
    frameId: 1, uiVersion: 1, semanticHash: 'a'.repeat(64), intentRevision: 1,
    intentAt: 100, frameAt: 100, completedAt: 110, requestId: 'request-ipc', origin: 'model', route: 'text',
    timing: {
      streamId: 'stream-ipc', requestId: 'request-ipc', commandIndex: 0, multiStep: true,
      parsedAt: 110, executorReceivedAt: 110, nativeCallStartAt: 111,
      nativeRequestSubmittedAt: 111, nativeHelperReceivedAt: 113,
      nativeResponseSentAt: 120, nativeHostReceivedAt: 122, nativeCallReturnAt: 122,
      ackSentAt: 120, executorAckAt: 123, nativeHostWriteMs: 1.5, nativeHelperDispatchMs: 6,
      nativeRoundTripMs: 11, nativeTotalMs: 6,
    },
  };
  internal.recordAction(command, true, 'acknowledged');
  let action = runtime.getMetrics().actionTimings[0];
  assert.equal(action.nativeRequestDeliveryMs, 2);
  assert.equal(action.nativeResponseResidualMs, 2);
  assert.equal(action.nativeHostWriteMs, 1.5);
  assert.equal(action.nativeHelperDispatchMs, 6);
  assert.equal(action.nativeRoundTripResidualMs, 5);

  internal.rememberCommandTiming({
    ...command.timing!, nativeRequestSubmittedAt: 999, nativeHelperReceivedAt: 999,
    nativeResponseSentAt: 999, nativeHostReceivedAt: 999,
    nativeRequestDeliveryMs: 0, nativeResponseResidualMs: 0,
  });
  action = runtime.getMetrics().actionTimings[0];
  assert.equal(action.nativeRequestSubmittedAt, 111);
  assert.equal(action.nativeRequestDeliveryMs, 2);
  assert.equal(action.nativeResponseResidualMs, 2);
  await runtime.stop();
});

test('late provider snapshots update action rows without regressing first timing observations', async () => {
  const runtime = new AgentRuntime(config());
  const internal = runtime as any;
  const generation = internal.lifecycleGeneration;
  const now = Date.now();
  const command: Command = {
    id: 'gemini-1', type: 'click', target: '1', label: 'One', frameSensitive: true,
    frameId: 1, uiVersion: 1, semanticHash: 'a'.repeat(64), intentRevision: 1,
    intentAt: now - 100, frameAt: now - 100, completedAt: now - 30,
    requestId: 'request-late', origin: 'model', route: 'text',
    timing: {
      streamId: 'stream-late', requestId: 'request-late', commandIndex: 0,
      multiStep: true, parsedAt: now - 30, dispatchedAt: now - 20,
    },
  };
  const request = {
    requestId: 'request-late', model: 'gemini-3.5-flash-lite', route: 'text', startedAt: now - 100,
    promptBytes: 1, promptSha256: 'a'.repeat(64), promptTargetCount: 1, promptEligibleCount: 1,
    promptOmittedCount: 0, rankMs: 0, mediaIncluded: false, needVision: false,
    intentRequiresVision: false, visionReason: 'clean', visionRetry: false,
    priorityRequested: false, retryCount: 0, streaming: true, serverSideConversationStorage: false,
    usage: { totalTokens: 12 },
    attempts: [{ attempt: 1, startedAt: now - 100 }],
    commandTimings: [{ ...command.timing! }],
  };
  internal.recordProviderTiming(generation, request);
  internal.recordAction(command, true, 'explicit test acknowledgement');
  assert.equal(runtime.getMetrics().actionTimings[0].streamCompletedAt, undefined);

  const completedAt = now + 100;
  completeCommandStream(command.timing!, completedAt);
  internal.recordProviderTiming(generation, {
    ...request,
    streamCompletedAt: completedAt,
    commandTimings: [{ ...command.timing! }],
  });
  let metrics = runtime.getMetrics();
  assert.equal(metrics.actionTimings[0].streamCompletedAt, completedAt);
  assert.equal(metrics.actionTimings[0].deltaBeforeStreamEndMs, completedAt - (now - 20));

  internal.recordProviderTiming(generation, {
    ...request,
    startedAt: now - 999,
    streamCompletedAt: now + 50,
    streamDurationMs: 0,
    usage: undefined,
    attempts: [],
    commandTimings: [{
      streamId: 'stream-late', requestId: 'request-late', commandIndex: 0,
      multiStep: true, parsedAt: 1, dispatchedAt: 2, streamCompletedAt: now + 50,
    }],
  });
  metrics = runtime.getMetrics();
  const action = metrics.actionTimings[0];
  const exported = metrics.providerRequests[0];
  assert.equal(action.parsedAt, now - 30);
  assert.equal(action.dispatchedAt, now - 20);
  assert.equal(action.streamCompletedAt, completedAt);
  assert.equal(action.deltaBeforeStreamEndMs, completedAt - (now - 20));
  assert.equal(metrics.commandTimings[0].streamCompletedAt, completedAt);
  assert.equal(exported.startedAt, now - 100);
  assert.equal(exported.streamCompletedAt, completedAt);
  assert.equal(exported.streamDurationMs, 200);
  assert.deepEqual(exported.usage, { totalTokens: 12 });
  assert.equal(exported.attempts?.length, 1);
  assert.equal(exported.commandTimings?.[0].parsedAt, now - 30);
  await runtime.stop();
});

test('explicit acknowledgements and late native phases survive snapshot merges', async () => {
  const runtime = new AgentRuntime(config());
  const internal = runtime as any;
  const generation = internal.lifecycleGeneration;
  const command: Command = {
    id: 'gemini-phase', type: 'click', target: '1', label: 'One', frameSensitive: true,
    frameId: 1, uiVersion: 1, semanticHash: 'a'.repeat(64), intentRevision: 1,
    intentAt: 100, frameAt: 100, completedAt: 110, requestId: 'request-phase', origin: 'model', route: 'text',
    timing: {
      streamId: 'stream-phase', requestId: 'request-phase', commandIndex: 0, multiStep: true,
      parsedAt: 110, dispatchedAt: 111, executorStartedAt: 112, executorAckAt: 130,
    },
  };
  internal.recordAction(command, true, 'explicit acknowledgement');
  internal.recordAction(command, true, 'duplicate callback must not create another action');
  assert.equal(runtime.getMetrics().actionTimings.length, 1);
  assert.equal(runtime.getMetrics().actionTimings[0].actionAt, 130);
  assert.equal(runtime.getMetrics().actionTimings[0].finalIntentToActionMs, 30);

  const request = {
    requestId: 'request-phase', model: 'gemini-3.5-flash-lite', route: 'text', startedAt: 100,
    promptBytes: 1, promptSha256: 'a'.repeat(64), promptTargetCount: 1, promptEligibleCount: 1,
    promptOmittedCount: 0, rankMs: 0, mediaIncluded: false, needVision: false,
    intentRequiresVision: false, visionReason: 'clean', visionRetry: false,
    priorityRequested: false, retryCount: 0, primaryAttempts: 1, fallbackUsed: false, fallbackModel: null,
    finalStatus: 'streaming', streaming: true, serverSideConversationStorage: false,
    commandTimings: [{
      ...command.timing!, executorReceivedAt: 112, nativeCallStartAt: 113, nativeCallReturnAt: 120,
      ackSentAt: 121, nativeRoundTripMs: 20, nativeTotalMs: 12, nativeSnapshotMs: 5,
      nativeValidationMs: 4, nativeSendInputMs: 1,
    }],
  };
  internal.recordProviderTiming(generation, request);
  let action = runtime.getMetrics().actionTimings[0];
  assert.equal(action.executorReceivedAt, 112);
  assert.equal(action.nativeCallStartAt, 113);
  assert.equal(action.nativeCallReturnAt, 120);
  assert.equal(action.ackSentAt, 121);
  assert.equal(action.nativeRoundTripMs, 20);
  assert.equal(action.hostPreNativeMs, 1);
  assert.equal(action.hostResponseToAckMs, 10);
  assert.equal(action.nativeRoundTripResidualMs, 8);

  internal.recordProviderTiming(generation, {
    ...request,
    commandTimings: [{
      streamId: 'stream-phase', requestId: 'request-phase', commandIndex: 0, multiStep: true,
      parsedAt: 999, dispatchedAt: 999, executorStartedAt: 999, executorAckAt: 999,
      executorReceivedAt: 999, nativeCallStartAt: 999, nativeCallReturnAt: 999,
      ackSentAt: 999, nativeRoundTripMs: 0, nativeTotalMs: 999,
    }],
  });
  action = runtime.getMetrics().actionTimings[0];
  const exported = runtime.getMetrics().providerRequests[0].commandTimings?.[0];
  assert.equal(action.parsedAt, 110);
  assert.equal(action.executorAckAt, 130);
  assert.equal(action.nativeCallStartAt, 113);
  assert.equal(action.nativeRoundTripMs, 20);
  assert.equal(action.nativeTotalMs, 12);
  assert.equal(action.hostResponseToAckMs, 10);
  assert.equal(exported?.nativeCallStartAt, 113);
  assert.equal(exported?.nativeRoundTripMs, 20);
  await runtime.stop();
});
