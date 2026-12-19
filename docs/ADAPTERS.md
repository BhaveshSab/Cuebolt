# Real adapter implementation and operating guide

This document describes the code that now exists. It does not mark unexecuted provider or Windows paths as validated.

## 1. Browser ↔ host transport

`src/real/RealAgentClient.ts` connects to relative `/agent/config` and `/agent/ws` URLs. Vite proxies those paths to the trusted host; the host can also serve the production console directly.

| Channel | Delivery | Payload | Backpressure |
| --- | --- | --- | --- |
| `skydive-control-v1` | Ordered, reliable | Signaling-follow-up control, transcripts, approvals, metrics, clock sync | Control channel must be open |
| `skydive-frame-v1` | Unordered, `maxRetransmits: 0` | `SKF1` binary header + JPEG | One encode in flight; 2 MiB browser send threshold; drop counters |
| `skydive-audio-v1` | Ordered, reliable | Mono 16 kHz PCM16 `ArrayBuffer` | 512 KiB browser threshold and 1 MB Deepgram threshold; drop counters |

- The signaling WebSocket requires protocol version 1 and the host pairing code. Live mode requires at least 16 pairing-code characters. Dry-run can intentionally remain open for local transport tests.
- One browser peer is accepted at a time. Runtime start/stop operations are serialized, and peer shutdown waits for runtime cleanup.
- Browser offers and host answers use trickle ICE. `AGENT_ICE_SERVERS` is a JSON array of `RTCIceServer` objects. Same-machine tests can use `[]`; the sandbox integration run needed STUN because it gathered no host candidates.
- Clock-sync messages estimate host/client offset and RTT. Frame timestamps are corrected onto the host clock before transport-age and stimulus-latency calculations.
- Live startup requires a nonzero real capture size and a successful native helper `ping`. It does not require the browser console's own foreground snapshot. Live frames are held and spatial input is disabled until a stable snapshot of the actual target window arrives; missing, incomplete, or failing snapshots fail closed. Dry-run connect-only mode instead injects an explicitly labeled synthetic static frame so typed transport commands can be tested.

### Frame format

`src/shared/realProtocol.ts` defines a 28-byte little-endian `SKF1` header: magic, frame id, float64 capture timestamp, width, height, JPEG length, quality, and reserved bits. Packets are capped at 8 MiB and inconsistent lengths/magic are rejected. The browser draws the shared track to a canvas capped at 1280 pixels wide, encodes JPEG quality 0.72, and schedules capture at 30 FPS. Scheduling at 30 FPS does not prove 30 encoded/sent frames per second; use the captured/encoded/dropped counters.

### Audio format

`public/pcm-worklet.js` mixes input to mono, downsamples to 16 kHz, and emits little-endian PCM16 buffers. The browser connects the worklet through a zero-gain sink and stops tracks, timers, the audio context, channels, and peer connection on disconnect. Dry-run counts but drops audio instead of sending it to a provider.

Audio is not treated like disposable video during normal operation, but bounded overflow protection can still drop PCM and lose words. These drops are metrics, not a claim of lossless backpressure. A production jitter buffer/overlap policy remains work.

## 2. Host runtime

`agent/AgentRuntime.ts` owns the real adapters and bridges them to `SkyDiveEngine`:

- Browser JPEG packets become `ScreenFrame.media` and enter latest-only ingestion.
- Deepgram transcript updates enter the bounded listen queue as cumulative interim/final intent revisions.
- Typed instructions use the same final-intent path as a fallback/test input.
- Gemini emits only schema-valid, complete JSON commands; deltas are never executable.
- The executor receives complete commands independently of overall model-stream completion.
- Metrics include received/dropped packets, frame transport samples, provider token usage, and engine counters.

**Synchronization limitation:** browser pixels and Windows UI Automation snapshots are separate producers. The host currently attaches the latest native snapshot (polled every 500 ms) to the latest browser packet; they are not an atomic, timestamp-matched pair. The final native hash fence prevents many stale clicks, but model pixels and accessibility context can still be from different instants. Timestamped/keyed native capture or a host-owned synchronized capture path is required before strong production claims.

## 3. Gemini adapter

`agent/GeminiModelAdapter.ts` calls:

```text
POST /v1beta/models/{model}:streamGenerateContent?alt=sse
x-goog-api-key: <server-side key>
```

The request contains a stable system prompt, JSON instruction/target context, and base64 `inlineData` JPEG. For every app, live targets are exact `id`/`label`/`kind` entries intersected with `AGENT_ALLOWED_TARGETS`—the same allowlist enforced by the executor—and filtered for enabled state and positive bounds. This intentionally preserves allowlisted controls that UIA reports as generic `card`; disabled controls, unallowlisted layout panes, zero-area elements, and normalized bounds are omitted. Adapter-only scenes without a live allowlist retain the `button`/`toggle` capability filter. UI Automation remains authoritative for target resolution and coordinates. The adapter supports an existing `cachedContent` resource; it does not create or refresh caches. Fetch receives the engine `AbortSignal`, so superseded inference cancels the HTTP request.

Gemini 3 requests default to global `generationConfig.mediaResolution: "MEDIA_RESOLUTION_LOW"`. Thinking defaults are exact-model gated rather than blindly applying `MINIMAL` to every 3.x model:

| Gemini 3 model IDs | Automatic `thinkingLevel` |
| --- | --- |
| `gemini-3.6-flash`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-3.1-flash-lite-image`, `gemini-3-flash-preview` | `MINIMAL` |
| `gemini-3.8-flash`, `gemini-3.1-pro-preview`, `gemini-3-pro-preview` | `LOW` |
| Unlisted/future aliases | No automatic thinking field; configure an override only after checking that model's documentation |

`GEMINI_THINKING_LEVEL` and `GEMINI_MEDIA_RESOLUTION` override these defaults. The thinking-level override is accepted only for Gemini 3.x models and rejected for other families. `thinkingBudget` remains available for older models, is never sent for Gemini 3, and is never combined with `thinkingLevel`. The global media field/enums and thinking field/enums were checked against Google's [GenerateContent OpenAPI schema](https://aistudio.google.com/api-reference/generate-content.openapi.json); model support comes from the official [thinking guide](https://aistudio.google.com/docs/thinking?generate-content=true) and [media-resolution guide](https://aistudio.google.com/docs/media-resolution?generate-content=true).

The incremental parser handles arbitrary SSE/chunk boundaries and fragmented/pretty JSON objects. It emits a command only after a complete object parses and passes schema checks. Spatial commands are forcibly frame-sensitive even if model output says otherwise. Usage metadata is forwarded when supplied.

The live prompt offers only `click`, `wait`, and `snapshot`-equivalent `screenshot` actions. Other parsed contract types are rejected by the native executor. Screen text and pixels are treated as untrusted data, not instructions. Prompt filtering is not a security boundary; allowlists and native validation remain authoritative.

After an executor acknowledges a click, the engine records its target for that intent revision. A fresh-UI inference that requests the same target again is dropped and counted as `commandsDuplicate`; different targets remain available for multi-step tasks, failed clicks are not remembered, and a revised intent rearms the target. This intentionally means an intentional same-target repeat requires a new finalized intent. UI-triggered inference itself is not globally disabled.

**Validation:** deterministic mocked request-body/SSE/media/parser tests and virtual repeat/multi-step regressions pass. No live Gemini request was made because no credential was supplied. LOW resolution and MINIMAL/LOW thinking still require on-PC provider-acceptance, task-quality, wrong-click, and latency validation. Browser dry-run evidence is saved separately in `benchmarks/smoke-typed.json` and `benchmarks/smoke-capture.json`; it does not exercise Gemini.

## 4. Deepgram adapter

`agent/DeepgramStt.ts` connects to `wss://api.deepgram.com/v1/listen` with server-side token authorization, `linear16`, 16 kHz, mono, interim results, smart formatting, punctuation, VAD events, endpointing, and KeepAlive messages.

Utterance state is deliberately conservative:

- Interim hypotheses update cumulative text with `final: false` and immediately invalidate older executable epochs.
- Provider-final segments accumulate while the utterance remains non-executable.
- `speech_final` or `UtteranceEnd` can emit only accumulated provider-final segments as final intent.
- Interim-only speech followed by `UtteranceEnd` does not become executable.
- Accepted final utterances reset state; duplicate endpoint notifications and prior-utterance text do not leak into the next command.

**Validation:** mocked protocol tests cover interim edits, final segments, duplicate `UtteranceEnd`, utterance reset, and interim-only endpointing. Audio quality, endpoint latency, real barge-in, and provider behavior remain unmeasured.

## 5. Windows native executor

`agent/Executors.ts` spawns `WINDOWS_AGENT_PATH` with `--allowed-targets <JSON>`. It maps bounded JSON-lines snapshots into engine scenes and sends click requests containing the exact target id and expected semantic hash.

The Node side checks unique target identity, allowlist, UI version/hash, and intent epoch. Approval is an await, so it fences again afterward. Native timeout/process/buffer failures permanently disable that transport until runtime restart; an old process cannot be confused with a new session.

`native/WindowsAgent` is a .NET 8 Windows helper with:

- Same-user `asInvoker` manifest and Per-Monitor V2 DPI awareness.
- Bounded foreground-window UI Automation traversal (256 elements / 2,048 visited / depth 10).
- SHA-256 semantic hashes over window identity, element identity, enabled state, runtime ids, and physical bounds.
- Fresh snapshot/hash comparison, duplicate/missing/disabled/offscreen rejection, foreground and bounds checks, center hit-testing, and a final pre-`SendInput` fence.
- Virtual-desktop normalized mouse move/down/up input and explicit acknowledgement semantics.

It refuses incomplete/unstable snapshots and background-window clicks. It does not implement typing, keyboard, scroll, shell execution, arbitrary coordinates, redaction, or human/input arbitration. See [`../native/WindowsAgent/README.md`](../native/WindowsAgent/README.md) for build and snapshot instructions.

**Validation:** the Node contract is tested against a fake native process, including proof that stale approval sends no click request. The C# project cross-compiled and published for `win-x64` with 0 warnings/errors. It has not run on Windows; real UI Automation providers, DPI/multi-monitor behavior, and input latency are unknown.

### Foreground/approval interaction

Focusing a same-machine browser to approve can change the foreground window and correctly invalidate the click. Use a second-device console for approved control of another app. Disabling approval is a controlled-demo risk decision, not a fix for this constraint.

## 6. Security and privacy boundary

- Provider keys remain in the host environment, not browser source. `.env` is git-ignored.
- Pairing authenticates signaling, but the deployment still needs a trusted local/HTTPS network path. Remote capture requires a secure browser context and appropriate TURN configuration.
- No password/notification/sensitive-region redaction exists. Use a dedicated test desktop.
- The allowlist is the primary action boundary. Keep it minimal and inspect actual snapshot ids before live mode.
- Input acknowledgement does not prove task success. Durable audit logs, post-action verification, and human/input arbitration remain unimplemented.
- Physical input cannot be made transactional with these fences alone; a simultaneous user/application change remains possible after the final check.

## 7. Real latency and quality harness — still required

The existing paired benchmark uses scripted adapters only. A real acceptance run must keep the model/workload identical between concurrent and sequential paths and save raw per-trial data for:

- capture interval, encoded rate, dropped/coalesced frames, and age of the frame used by inference;
- PCM drops, audio-to-interim latency, and audio-to-final endpoint latency;
- signaling/WebRTC RTT and clock offset;
- provider request start, first token, first complete valid command, full stream, and token usage;
- action-queue wait, validation/approval time, native snapshot/fence time, and input acknowledgement;
- final-intent→first-action and latest-stimulus→action p50/p95/p99;
- task success, wrong-click rate, stale-drop rate, cancellation recovery, and idle inference count.

Run representative static, changing-UI, mid-sentence barge-in, backpressure, and multi-step workloads on the target Windows hardware/network. Do not infer real p95 < 1,000 ms from `benchmarks/latest.json`.
