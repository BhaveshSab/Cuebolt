# Engineering findings

## 1. A 30 FPS producer and a 2 FPS model need different queue policies

A FIFO is the wrong backpressure policy for perception. Thirty frames per second consumed at two inferences per second can accumulate seconds of stale context even when every frame is eventually “processed.”

Skydive therefore uses:

- atomic capacity-one `pushLatest()` frame ingestion;
- a `LatestSlot<ScreenFrame>` that always retains the freshest pixels for execution and the next model snapshot;
- semantic hash/UI-version changes to wake inference rather than every cursor movement or identical frame;
- an inference-start timer that is not restarted by every frame, preventing continuous changes from starving inference indefinitely.

The real browser path adds one-encode-in-flight and bounded WebRTC `bufferedAmount` checks with explicit drop counters. Scheduling capture at 30 FPS is not proof of 30 encoded or delivered frames per second.

**Trade-off:** semantic hashing must be meaningful. The virtual world versions semantic mutations; the Windows helper hashes accessibility identity/bounds. Browser pixels and the 500 ms native accessibility poll are not atomically synchronized, so timestamp-matched capture remains a production improvement.

## 2. Concurrency is only safe with fencing

Every complete command carries `frameId`, `frameAt`, `uiVersion`, `semanticHash`, `intentRevision`, `intentAt`, and `completedAt`. Execution checks the latest frame/intent and target validity before calling the executor.

The real path adds three more boundaries:

1. `WindowsNativeExecutor` re-fences after an approval await.
2. The helper takes a fresh foreground-window snapshot and compares its semantic hash, target uniqueness, enabled state, bounds, and runtime identity.
3. It hit-tests the fresh center and repeats the bounds/enabled/foreground fence immediately before `SendInput`.

Deterministic tests prove that a UI change after validation drops a virtual click, stale intent/UI after approval sends **no native click request** to the fake helper, missing/truncated/error snapshots fence runtime commands, and a late snapshot cannot unlock a replacement session.

A successful click also records its target for the current intent revision. A fresh-UI inference requesting that target again is dropped as `commandsDuplicate`; different targets, failed-click retries, and revised intents remain allowed. The exact three-click scripted deployment still reaches success. **Trade-off:** an intentional same-target repeat under one finalized intent is blocked and requires a revised intent; this guard does not attempt to infer whether two identical labels on different screens are semantically different tasks.

**Residual risk:** physical input is not transactional. A user or application can change the UI after the final native fence. Input acknowledgement also does not prove task success. Human/input arbitration and post-action verification are still required.

## 3. Mid-sentence edits must invalidate permission, not just text

A revised instruction is a new authorization epoch. Interim edits wake the supervisor and abort active inference; interim text never starts replacement inference. Final non-empty text starts against the latest frame, and old-epoch commands fail execution fencing.

Real STT introduced an additional bug during implementation: retaining finalized utterance text could append a previous command to the next utterance, and a later `UtteranceEnd` could duplicate a final intent. The adapter now:

- keeps all pre-endpoint updates non-executable;
- emits only provider-final accumulated segments at `speech_final`/`UtteranceEnd`;
- refuses to finalize interim-only speech;
- resets accepted utterance state and suppresses duplicate endpoint finals;
- regresses these cases in deterministic tests.

**Trade-off:** immediate invalidation on every hypothesis can waste provider credits. Safety invalidation should remain immediate; debouncing new model starts is a separate policy.

## 4. Continuous awareness should be event-driven

Natural model completion does not notify the semantic change signal. Another stream requires a semantic UI change, new intent epoch, or explicit retry after cancellation. There is at most one active stream and the default minimum start interval is 500 ms.

The real runtime serializes start/stop so disconnecting during provider/native initialization cannot leave an orphaned engine or let an older startup stop a newer session. Lifecycle generations also reject late native snapshots, transcripts, usage, and action callbacks from an older session. Audio and typed intent received before a complete native target snapshot are dropped rather than queued. Native transport failure disables that helper session rather than risking crossed requests after a timeout.

Gemini currently uses cancellable streaming HTTP/SSE per inference with optional existing cached content. Gemini 3 defaults to LOW global media resolution and exact-model-gated thinking levels; its app-agnostic prompt intersects live targets with the executor allowlist so generic `card` controls are not discarded, while omitting disabled/unallowlisted/zero-area elements and pixel bounds. Deepgram uses a persistent WebSocket. Provider-side cache creation/refresh, delta-only UI context, and persistent Gemini transport are not implemented. The lower-resolution/thinking settings have not been evaluated for live task quality or latency.

## 5. What the simulated benchmark proves

Final seven-pair sample (2026-12-18, Node 20.20.2, Linux workspace):

| Metric | Concurrent | Sequential |
| --- | ---: | ---: |
| First-action p50 | 886.5 ms | 1,162.4 ms |
| First-action p95 | 888.2 ms | 1,165.2 ms |
| Median frames coalesced | 27 | 0 |

Median reduction: **275.9 ms / 23.7%**.

```text
concurrent = 600 think + 3×80 first-command fragments + 45 execute
           ≈ 885 ms

sequential = 33 capture + 600 think + 6×80 full-stream fragments + 45 execute
           ≈ 1,158 ms
```

The concurrent path executes the first complete command before the full stream and can cancel a stale tail. The sequential path waits for the entire two-command stream. This supports the orchestration hypothesis with identical scripted adapters; it says nothing about commercial model quality, real networks, physical capture, or native input.

## 6. What the real smoke tests actually establish

- **18 deterministic real-adapter tests:** binary framing, command parsing, SSE boundaries, mocked Gemini media/usage/request configuration/actionable-prompt filtering, Deepgram utterance state, dry-run runtime construction/typed execution, fake-native ping/allowlist/hash/approval/stale behavior, early-input dropping, missing/truncated/error snapshot fencing, browser-to-target transitions, and late-snapshot session races.
- **Node WebRTC integration:** offer/answer and JPEG, PCM, and control messages across all three data channels passed with default Google STUN. `AGENT_TEST_STUN=off` was executed separately and timed out while opening channels in this sandbox; this is not browser or production-network proof.
- **Actual Chromium dry-run:** Vite `/agent` proxy → signaling → browser/Node WebRTC → runtime → typed instruction → complete command → explicit `DRY RUN — no OS input was sent` receipt.
- **Actual Chromium capture with fake devices:** latest saved run captured 26 frames, encoded 25, dropped 6, and sent 17 audio packets with 0 audio drops. Screen preview, JPEG encoding/send, PCM worklet/send, drop counters, and disconnect worked without browser errors. Fake devices are not physical hardware.
- **Diagnostics hygiene:** typed, capture, and correct-pairing smokes recursively asserted omission of ICE/TURN credential, username, pairing-code, and API-key fields. Capture also asserted JPEG-byte omission. Exports can still contain transcripts/UI text.
- **Responsive regression:** Real agent, Live lab, Architecture, and Benchmark had zero horizontal overflow at 390 px and no browser errors.
- **Windows compile:** .NET build and `win-x64` publish succeeded with 0 warnings/errors and produced a PE32+ executable. No Windows UI Automation or input call has run here.

No live Gemini/Deepgram request, physical microphone/screen test, native Windows click, or real latency distribution has been observed.

## 7. Remaining engineering risks

- **Audio backpressure:** bounded overflow can drop PCM and lose words. Metrics are present; a production jitter buffer/overlap and capture-backpressure policy is not.
- **Pixel/accessibility alignment:** latest browser JPEG and latest native snapshot are not atomic pairs. Final input fencing does not completely solve model-context mismatch.
- **Action-queue saturation:** queues are bounded and drops observable; durable command logging and model-stream backpressure are not implemented.
- **Conflicting human input:** version fences detect many conflicts but cannot arbitrate physical input or make it transactional.
- **Foreground/approval:** same-machine browser focus can invalidate another app's foreground hash. Second-device approval or an explicit controlled-demo risk decision is required.
- **Sensitive data:** no pixel/audio/accessibility redaction exists. Use a dedicated test desktop and minimal allowlist.
- **Action coverage:** only allowlisted click, wait, and screenshot are enabled; typing, keys, scroll, and shell actions are rejected.
- **Evaluation:** real command success, wrong-click rate, cancellation recovery, task completion, and p50/p95/p99 remain unmeasured.

The next valid acceptance gate is an on-device real-adapter benchmark with raw per-trial results—not another simulated timer run.
