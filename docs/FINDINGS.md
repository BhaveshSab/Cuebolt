# Engineering findings

For the supplied Live Test 5 exports, exact evidence limits, corrections, and retest gates, see [`TEST5-FINDINGS.md`](./TEST5-FINDINGS.md).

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

A successful click also records its target for the current intent revision. A fresh-UI inference requesting that target again is dropped as `commandsDuplicate`; different targets and ordinary non-fence failed-click retries remain allowed. An executor-thrown `StaleCommandError` instead blocks all automatic re-dispatch for that final intent revision until a new final transcript arrives, with no wall-clock re-arming; routine pre-execution stale-UI drops retain fresh-UI replanning. A successful untexted non-command wait suppresses UI-only replanning; timed waits retain multi-step behavior. Local attempts are scoped to intent + semantic frame: pending/successful/duplicate work suppresses duplicate provider work for that frame, ordinary failure/drop wakes one provider fallback, and a fresh frame can dispatch a different local next step. The exact three-click scripted deployment still reaches success. **Trade-off:** an intentional same-target repeat under one finalized intent is blocked; a distinct accepted final utterance ID creates a new epoch, while duplicate IDs/provider segment retries remain suppressed. This guard does not infer whether two identical labels on different screens are semantically different tasks.

**Residual risk:** physical input is not transactional. A user or application can change the UI after the final native fence. Input acknowledgement also does not prove task success. Human/input arbitration and post-action verification are still required.

## 3. Mid-sentence edits must invalidate permission, not just text

A revised instruction is a new authorization epoch. Interim edits wake the supervisor and abort active inference; interim text never starts replacement inference. Final non-empty text starts against the latest frame, and old-epoch commands fail execution fencing.

Real STT introduced an additional bug during implementation: retaining finalized utterance text could append a previous command to the next utterance, and a later `UtteranceEnd` could duplicate a final intent. The adapter now:

- keeps all pre-endpoint updates non-executable;
- emits only provider-final accumulated segments at `speech_final`/`UtteranceEnd`, with `speech_final` handled independently of `is_final`;
- requests configurable `utterance_end_ms` (default 1,000 ms) instead of handling an event that was never enabled, and ignores stale `last_word_end: -1` notifications;
- refuses to finalize interim-only speech and clears its visible hypothesis with an empty non-final update; an unresolved interim correction at either endpoint also suppresses the older accumulated prefix rather than risking a stale click;
- resets accepted utterance state and suppresses duplicate endpoint finals;
- uses result start/channel identity when available to reject repeated final segments without blocking identical text at a new stream position;
- assigns distinct runtime final-utterance IDs so intentional same-text repeats receive new intent epochs while repeated IDs stay suppressed;
- regresses these cases in deterministic tests. Untimed provider messages still rely on the conservative legacy text/time fallback, and real provider behavior remains unmeasured.

**Trade-off:** immediate invalidation on every hypothesis can waste provider credits. Safety invalidation should remain immediate; debouncing new model starts is a separate policy.

## 4. Continuous awareness should be event-driven

Natural model completion does not notify the semantic change signal. Another stream requires a semantic UI change, new intent epoch, or explicit retry after cancellation. There is at most one active stream and the default minimum start interval is 500 ms.

The real runtime serializes start/stop so disconnecting during provider/native initialization cannot leave an orphaned engine or let an older startup stop a newer session. Lifecycle generations also reject late native snapshots, transcripts, usage, and action callbacks from an older session. Audio and typed intent received before a complete native target snapshot are dropped rather than queued. Native transport failure disables that helper session rather than risking crossed requests after a timeout.

Gemini uses cancellable streaming HTTP/SSE with a persistent HTTP/2 pool by default and optional existing cached content. Concurrency, abort isolation, pre-response abort/reset, session reuse, lowercase header, and early-body-cancellation regressions pass locally. Only successful EOF/parser completion sets `streamCompletedAt`; an aborted or early-terminated response is not mislabeled as a completed stream. Adaptive media keeps dense UIA scenes text-only unless sparse/visual/need_vision cues require the downscaled image. Gemini 3 uses LOW media when an image is attached and exact-model-gated thinking levels. Live prompts use bounded compact-ID mappings intersected with the original-UIA allowlist, omit live native IDs/coordinates, and fail closed for real structural metadata; legacy adapter-only scenes retain their exact-ID behavior. Exact Flash Lite alone receives the 48-token default/64 cap; other models retain 512. Standard Vertex regional/publisher/auth forms and official-origin-only Priority headers are mocked-test covered, not live-validated. Deepgram uses a persistent WebSocket. Provider-side cache creation/refresh, delta-only UI context, real sequential mode, and live quality/latency evaluation remain unimplemented or unmeasured.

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

- **Latest Test 5 correction automated checkpoint: 91/91 passed.** Engine/routing/perception **27/27**; agent **63/63** covering binary framing, parsing, mocked Gemini/Vertex/media/config, non-command/indirect/post-fence behavior, successful-stream timestamps and early-body cancellation, Deepgram utterance/segment identity and endpoint boundaries, HTTP/2 concurrency/abort/reset/reuse, local routing and queue-drop fallback, direct executor fencing, dry-run runtime, fake-native compact mapping/fencing, early-input dropping, snapshot transitions, late-session races, media-free metrics, and per-reason capture/audio diagnostics; Node WebRTC **1/1** with default STUN. The requested build also passed. These are deterministic/mocked checks except for WebRTC, not live provider or physical-input proof.
- **Node WebRTC integration:** offer/answer and JPEG, PCM, and control messages across all three data channels passed with default Google STUN at the Test 5 correction checkpoint. `AGENT_TEST_STUN=off` was executed separately and timed out while opening channels in this sandbox; this is not browser or production-network proof.
- **Actual Chromium dry-run:** Vite `/agent` proxy → signaling → browser/Node WebRTC → runtime → typed instruction → complete command → explicit `DRY RUN — no OS input was sent` receipt.
- **Actual Chromium capture with fake devices:** latest saved run captured 26 frames, encoded 25, dropped 6, and sent 17 audio packets with 0 audio drops. Screen preview, JPEG encoding/send, PCM worklet/send, drop counters, and disconnect worked without browser errors. Fake devices are not physical hardware.
- **Diagnostics hygiene:** typed, capture, and correct-pairing smokes recursively asserted omission of ICE/TURN credential, username, pairing-code, and API-key fields. Capture also asserted JPEG-byte omission. Exports can still contain transcripts/UI text.
- **Responsive regression:** Real agent, Live lab, Architecture, and Benchmark had zero horizontal overflow at 390 px and no browser errors.
- **Windows compile:** the latest .NET Release build succeeded with 0 warnings/errors. An earlier `win-x64` publish produced a PE32+ executable, but the latest source has not been re-published or run; no Windows UI Automation or input call has run here.

No new live Gemini/Deepgram request, physical microphone/screen test, native Windows click, or real latency measurement was made in this continuation. Earlier saved live-mode evidence does exist, but it contains only four acknowledged clicks with p50 **928 ms**, p95/p99 **1,723 ms**, mean **1,205 ms**, and `targetUnder1000Ms: false`; application outcomes/wrong-click labels are unverified. It fails the latency gate and is not a representative quality sample.

## 7. Remaining engineering risks

- **Audio backpressure:** bounded overflow can drop PCM and lose words. Browser/host per-reason metrics are present; a production jitter buffer/overlap and capture-backpressure policy is not. The supplied Test 5 aggregates cannot allocate the historical 29-drop increase, so a new instrumented run is required.
- **Pixel/accessibility alignment:** latest browser JPEG and latest native snapshot are not atomic pairs. Final input fencing does not completely solve model-context mismatch.
- **Action-queue saturation:** queues are bounded and drops observable; durable command logging and model-stream backpressure are not implemented.
- **Conflicting human input:** version fences detect many conflicts but cannot arbitrate physical input or make it transactional.
- **Foreground/approval:** same-machine browser focus can invalidate another app's foreground hash. Second-device approval or an explicit controlled-demo risk decision is required.
- **Sensitive data:** no pixel/audio/accessibility redaction exists. Use a dedicated test desktop and minimal allowlist.
- **Action coverage:** only allowlisted id-based click, wait, and screenshot are enabled; typing, keys/hotkeys, scroll, double-click, right-click, shell, and coordinate actions are rejected at execution.
- **Native/provider parity:** C# cross-compilation and fake-native TypeScript tests do not prove real UIA metadata/dedup/modal parity, Vertex credentials/regional support, Priority capacity, or physical input behavior.
- **Evaluation:** saved real latency fails p95 at **1,723 ms** with only four acknowledged clicks. New real command success, wrong-click rate, cancellation recovery, task completion, sequential baseline, and p50/p95/p99 measurements are still required.

The next valid acceptance gate is an on-device real-adapter benchmark with raw per-trial results—not another simulated timer run.
