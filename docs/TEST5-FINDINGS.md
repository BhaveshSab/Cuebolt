# Live Test 5 diagnostics and correction checkpoint

Source base: `8d9727d09a9bb76e173256a75689df47847a667f`. Record the actual tested HEAD with every new export.

Evidence inspected:

- `uploads/test 2 Part A and B.json` — earlier Part A/B baseline, exported 2026-12-19T14:05:23.794Z.
- `uploads/start.json.json` — Test 5 start, exported 2026-12-19T14:19:56.941Z.
- `uploads/end.json.json` — Test 5 end, exported 2026-12-19T14:20:54.834Z.

These are bounded diagnostic snapshots, not a durable trace. They contain no raw Gemini SSE payloads, no raw Deepgram WebSocket messages, no per-frame JPEGs, no native truncation-reason history, and no per-reason audio-drop history. Conclusions below distinguish direct code/counter proof from mechanisms that still require a new instrumented run.

## 1. False-positive click and same-intent replay

### What the evidence proves

- The first final intent was the stray phrase `And that is`. The old system instructions did not explicitly require `wait` for conversational, incomplete, filler, background, or noisy speech, and did not forbid inferring intent from a small target count.
- The first model command reached the native execution fence and was dropped with `Native UI snapshot is incomplete; input is disabled`. The engine's `complete` command log precedes execution validation; it is not proof of input.
- A model-origin fence drop did not itself call the provider again. Instead, the unchanged final intent revision remained in `intentSlot`; semantic UI v2 and v3 changes woke `src/engine/SkyDiveEngine.ts` and opened new streams for that same revision.
- The accepted click occurred 3,941 ms after final-intent receipt. This was UI-driven re-dispatch of the old final intent, not a new utterance and not proof that the first fence had relaxed.

### Correction

- `agent/GeminiModelAdapter.ts`: both strict and universal instructions now require untexted `{"op":"wait"}` for conversational/incomplete/filler/stray/background/noise input or speech that does not clearly request interaction with a listed target. A target count of one or two is explicitly not evidence of intent. Clear indirect references remain valid only when they unambiguously identify one listed target; the exact prompted ID must still be copied.
- `src/engine/SkyDiveEngine.ts`: an executor-thrown `StaleCommandError` (the Test 5 native execution fence) now consumes that final intent revision. Automatic re-dispatch count for the fenced revision is **zero**, including UI recovery and local/provider fallback. A new final transcript revision is required. There is **no millisecond age threshold**: wall-clock expiry would eventually re-arm the same unsafe utterance, while a revision guard is deterministic.
- Routine pre-execution stale-UI queue drops and ordinary non-fence execution errors retain the previous fresh-UI retry behavior; they do not set the execution-fence guard. A separate regression proves later UI changes can still replan after a routine stale drop. No executor, allowlist, approval, stale-check, or native fence was weakened.
- A successfully executed **untexted** wait marks that revision as a non-command/no-op and suppresses UI-only provider replanning. A timed wait with `text` retains UI-driven multi-step replanning.

### Wait semantics and test limit

`parseCommand()` accepts strict `{"op":"wait"}` as non-spatial output with no target. The native executor still performs its existing bounded delay (default 35 ms, capped at 1,000 ms) and post-wait fence; wait is therefore not a literal zero-duration function. It sends no click. Tests prove zero clicks and no UI-retry loop for mocked untexted wait outputs, plus exact-ID handling for a mocked valid indirect command. They do **not** prove that the real model will always choose wait; live stray/filler/indirect-command acceptance remains required.

## 2. Deepgram buffering and finalization

### Root cause in `agent/DeepgramStt.ts`

- The connection enabled `interim_results=true`, VAD events, and `endpointing=300`, but did **not** set `utterance_end_ms`, even though the message handler accepted `UtteranceEnd`.
- Provider-final (`is_final=true`) segments were accumulated until `speech_final` or `UtteranceEnd`. Without a requested utterance-end event, a final segment lacking `speech_final` could remain buffered indefinitely and later segments could be stitched onto it.
- `speech_final` was honored only inside the `is_final=true` branch, although it is an independent utterance-boundary signal.
- Interim-only text was correctly never executable, but an endpoint cleared internal state without clearing the visible stale hypothesis.

The exports prove the long interim accumulation/final revision timeline. Without raw Deepgram messages they do not prove which flags the provider sent or why its VAD/endpoint heuristic behaved as it did. Background noise is a documented possibility, not a proven Test 5 cause.

### Minimal safe correction

- `agent/DeepgramStt.ts`, `agent/config.ts`, `.env.example`: request independent server-side `utterance_end_ms`, default **1,000 ms**, configurable as `DEEPGRAM_UTTERANCE_END_MS` within Deepgram's documented **1,000–5,000 ms** range. `DEEPGRAM_ENDPOINTING_MS` remains **300 ms** by default and configurable; it was not silently retuned.
- Flush accumulated provider-final segments on `speech_final` or a valid `UtteranceEnd` only when no unresolved interim hypothesis remains. Never promote an interim hypothesis to final intent.
- Honor `speech_final` independently of `is_final`, without appending the interim transcript. If an endpoint arrives while an interim correction is unresolved, clear the pending state with an empty non-final update rather than executing an older finalized prefix. This fail-closed case can drop an utterance; it must not turn a correction into a stale click.
- Ignore `UtteranceEnd` with `last_word_end: -1` as Deepgram's documented stale/already-finalized notification.
- Clear an interim-only visible hypothesis with `{ text: '', final: false }`; this is not executable intent.
- Preserve segment-identity duplicate suppression and identical-text/new-position handling.

No arbitrary client-side silence timer was added. Such a timer could flush a prefix during `Click One... actually click Two`. Tests cover a final segment without `speech_final` followed by a valid endpoint, two silence-separated utterances, correction/barge-in **before** the endpoint remaining one final epoch, unresolved interim corrections at both endpoint types producing no stale final, and duplicate endpoints. A correction after a provider-declared endpoint is intentionally a new epoch; semantic continuity across that boundary cannot be guaranteed and needs live testing.

Official references: [Deepgram end-of-speech detection](https://developers.deepgram.com/docs/understanding-end-of-speech-detection) and [Utterance End](https://developers.deepgram.com/docs/utterance-end).

## 3. Frame drops, transport wave, and audio drops

### Exact historical frame-drop allocation

In the old `src/real/RealAgentClient.ts`, `framesCaptured − framesEncoded` equals **post-capture send/encode failures plus any attempt still in flight at export**. One encode could be in flight. The only other historical `framesDropped` increment was the initial `encodingFrame` busy skip. The old aggregates therefore bound, rather than exactly identify, the split:

| Export | Captured | Encoded | Total dropped | Post-capture drops | Encoder-busy drops |
| --- | ---: | ---: | ---: | ---: | ---: |
| Part A/B baseline | 1,326 | 1,326 | 7 | 0 | 7 |
| Test 5 start | 68 | 67 | 26 | 0–1 | 25–26 |
| Test 5 end | 666 | 665 | 1,060 | 0–1 | 1,059–1,060 |
| Start → end delta | 598 | 598 | 1,034 | 0–1 | 1,033–1,034 |

Cumulative post-capture drops cannot decrease, which bounds the delta as shown. Thus **at least 1,033 of the 1,034 additional Test 5 drops were encoder-busy timer ticks**, and at most one was post-capture. The baseline's seven are exactly busy drops because captured equaled encoded with no in-flight remainder. The browser schedules every 33.3 ms but permits one asynchronous draw/JPEG encode/readback at a time. A busy tick increments dropped without incrementing captured, so dropped can exceed captured. This dominant mechanism is direct counter algebra, not an OS guess; the exact one-drop remainder requires the new per-reason counters.

### Transport and synchronous-work defects

- `capturedAt` is recorded before `drawImage`, asynchronous `canvas.toBlob`, `blob.arrayBuffer()`, and packet construction. `agent/AgentRuntime.ts` measures `frameTransportMs` on host packet receipt. The existing metric therefore includes browser encode/readback and scheduling as well as send/host time; it is not a pure network measurement. Its definition was not changed.
- Test 5 ended with approximately **1 ms signal RTT**, and its clock offset changed only about **0.5 ms** from start to end. Those values cannot explain a roughly 140 ms wave by themselves.
- Before this correction, `AgentRuntime.getMetrics()` returned `engine.getSnapshot()` including `ScreenFrame.media`. `PeerSession.send()` JSON-stringified that object. A `Uint8Array` becomes a large numeric-key JSON object, causing synchronous host serialization and browser parse/render work. The Test 5 export's JPEG-redaction marker proves frame media was present before export redaction. Actual Test 5 JPEG sizes are unavailable, so its exact byte cost and exact share of the 140 ms wave are not claimed.
- The host also computed a JPEG SHA-256 on every packet even when the native UIA semantic hash was authoritative. That unnecessary synchronous hash was removed; fallback hashing behavior is unchanged.

### Corrections and remaining measurement gate

- `agent/AgentRuntime.ts`: metrics now omit frame media **before** control-channel serialization. Diagnostics receive the same media-free snapshot; export redaction remains defense in depth. Native semantic-hash behavior is unchanged.
- `src/real/RealAgentClient.ts`: added bounded `frameEncodeMs` samples (last 256) for draw through JPEG readback/packet construction, excluding WebRTC send/host receipt. Added per-reason frame drops: `encoder-busy`, `capture-unavailable`, `channel-not-open`, `channel-backpressure`, and `capture-error`.
- Previously silent browser audio channel-unavailable/send-error cases are now counted, alongside `channel-backpressure`. Historical zero does not retroactively prove those old paths never occurred.
- No capture pacing was changed to make the counter look better, and no WebRTC channel reliability/retransmit setting was changed. The frame channel remains unordered with zero retransmits; audio remains ordered.

A new on-PC run must compare `frameEncodeMs`, `frameTransportMs`, and per-reason drops during the same UI churn. Until then, the code defects are fixed but the precise Edge/OS-versus-application share of the bimodal wave is **not proven closed**.

### Why host audio rose while browser audio stayed zero

They are different layers. Old host drops could occur at native-not-ready/incomplete gates, missing STT, closed Deepgram socket, packet size over 64 KiB, or Deepgram `bufferedAmount > 1,000,000`. Old browser `audioDropped` counted only its own 512 KiB WebRTC backpressure path and silently ignored some unavailable/send-failure paths. Normal worklet PCM chunks are 1,024 Int16 samples = 2,048 bytes, below the host size limit.

The two exports are not simultaneous, and old host packets received while stopped were ignored rather than counted. Consequently the 29-packet increase cannot be assigned honestly among native gating, Deepgram backpressure, closure, or timing from these aggregates. `agent/AgentRuntime.ts` now reports `audioPacketsDroppedByReason`: `not-running`, `native-unavailable`, `native-incomplete`, `stt-unavailable`, `stt-closed`, `stt-packet-too-large`, and `stt-backpressure`. Native-not-ready audio is still dropped rather than queued; that safety behavior was not relaxed. A new export is required to identify the actual 29-drop equivalent.

## 4. Incomplete snapshot and zero eligible targets

These were related in time but are **different states**:

- The exact execution-fence message comes from `agent/AgentRuntime.ts` when its cached `nativeSnapshot.truncated` is true. `native/WindowsAgent/AgentBridge.cs` marks truncation for traversal bounds and for `ElementNotAvailableException`/`ArgumentException` while the live tree changes. The export does not identify which trigger occurred, so naming one as the proven cause would be guessing.
- Gemini request 2 separately reported `visionReason: no-eligible-targets` and `promptEligibleCount: 0`. `src/engine/perception.ts` returns that reason for complete, non-truncated UIA after generic capability/allowlist filtering yields zero eligible elements. It is not the `truncated` reason. The exact UI v2 scene was not retained, so a foreground transition or filtering change cannot be selected as proven from these files.
- Vision inclusion for zero eligible targets and abortion when UI v3 arrived were intentional fail-closed/stale-work behavior. Native polling remains every 500 ms with a busy flag that prevents overlapping snapshot requests. No native helper code or fence was changed.

## Verification on this Linux workspace

- `npm run build` — passed.
- `npm test` — **27/27 passed**.
- `npm run agent:test` — **63/63 passed**.
- Requested commands combined — **90/90 passed**, zero skips.
- `npm run agent:test:webrtc` — **1/1 passed**.
- Including Node WebRTC — **91/91 passed**.

Not run here: physical Windows/UI Automation, real Edge capture, live Gemini, live Deepgram, real microphone/audio hardware, or a repeated Test 5 workload. The optional Playwright browser smoke was also not run because its Chromium binary is absent; no browser binary was downloaded. Mocked prompt/parser tests are not live model-quality proof. The manual gates in `docs/WINDOWS-RUNBOOK.md` and the instrumented comparisons above remain required before claiming the incident closed.
