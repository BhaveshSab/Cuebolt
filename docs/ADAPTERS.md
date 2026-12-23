# Real adapter implementation and operating guide

This document describes the current source and the checks that have actually run. Mocked provider/native tests and cross-compilation are not live Windows or provider validation.

## 1. Browser ↔ host transport

`src/real/RealAgentClient.ts` connects to relative `/agent/config` and `/agent/ws` URLs. Vite proxies those paths to the trusted host; the host can also serve the production console directly.

| Channel | Delivery | Payload | Backpressure |
| --- | --- | --- | --- |
| `cuebolt-control-v1` | Ordered, reliable | Signaling follow-up, transcripts, approvals, metrics, clock sync | Control channel must be open |
| `cuebolt-frame-v1` | Unordered, `maxRetransmits: 0` | `CBF1` binary header + JPEG | One encode in flight; 2 MiB browser send threshold; drop counters |
| `cuebolt-audio-v1` | Ordered, reliable | Mono 16 kHz PCM16 `ArrayBuffer` | 512 KiB browser threshold and 1 MB Deepgram threshold; drop counters |

- The signaling WebSocket requires protocol version 1 and the host pairing code. Live mode requires at least 16 pairing-code characters. Dry-run can intentionally remain open for local transport tests.
- One browser peer is accepted at a time. Runtime start/stop operations are serialized, and peer shutdown waits for runtime cleanup.
- Browser offers and host answers use trickle ICE. `AGENT_ICE_SERVERS` is a JSON array of `RTCIceServer` objects. Same-machine tests can use `[]`; the sandbox integration run needed STUN because it gathered no usable host candidates.
- Clock-sync messages estimate host/client offset and RTT. Frame timestamps are corrected onto the host clock before transport-age and stimulus-latency calculations.
- Live startup requires a nonzero real capture size and a successful native helper `ping`. Live frames and spatial input are held until a complete native snapshot of the actual target window arrives; missing, incomplete, or failing snapshots fail closed. Dry-run connect-only mode injects an explicitly labeled synthetic static frame.

### Frame format

`src/shared/realProtocol.ts` defines a 28-byte little-endian `CBF1` header: magic, frame id, float64 capture timestamp, width, height, JPEG length, quality, and reserved bits. Packets are capped at 8 MiB and inconsistent lengths/magic are rejected. The browser targets a **448-pixel short edge**, also caps width at 1280 pixels, encodes JPEG quality 0.72, and schedules capture at 30 FPS. Extreme aspect ratios and the width cap can reduce the short edge further. Scheduling at 30 FPS does not prove 30 encoded/sent frames per second; use the captured/encoded/dropped counters. The 448-pixel provider downscale has not been measured on physical hardware.

### Audio format

`public/pcm-worklet.js` mixes input to mono, downsamples to 16 kHz, and emits little-endian PCM16 buffers. The browser connects the worklet through a zero-gain sink and stops tracks, timers, the audio context, channels, and peer connection on disconnect. Dry-run counts but drops audio instead of sending it to a provider.

Audio is not treated like disposable video during normal operation, but bounded overflow protection can still drop PCM and lose words. These drops are metrics, not a claim of lossless backpressure. A production jitter buffer/overlap policy remains work.

Capture diagnostics retain per-reason frame drops (`encoder-busy`, `capture-unavailable`, `channel-not-open`, `channel-backpressure`, `capture-error`) and the last 256 `frameEncodeMs` samples. Encode time covers `drawImage` through asynchronous JPEG blob readback and packet construction, excluding WebRTC send/host receipt. `frameTransportMs` retains its original capture-timestamp-to-host-receipt definition and therefore includes encode/readback and scheduling; it is not pure network latency. Browser audio drops distinguish channel unavailable, backpressure, and send error. Host audio drops separately identify stopped-session, native gate, STT availability/closure/size, and Deepgram backpressure causes.

Runtime metrics omit `ScreenFrame.media` before control-channel JSON serialization. JPEG bytes remain only in the binary frame channel and inference input, not metrics or diagnostic exports. This avoids expanding a `Uint8Array` into a large numeric-key JSON object on host/browser main threads. Export redaction remains defense in depth.

## 2. Host runtime

`agent/AgentRuntime.ts` owns the real adapters and bridges them to `CueboltEngine`:

- Browser JPEG packets become `ScreenFrame.media` and enter latest-only ingestion.
- Deepgram transcript updates enter the bounded listen queue as cumulative interim/final intent revisions. Interim updates prewarm local ranking and the provider connection but never execute or open a provider inference stream.
- Typed instructions use the same final-intent path as a fallback/test input. Each accepted final STT/typed utterance receives a distinct runtime identity; repeated identities are ignored by the engine, while a new identity with identical text creates a new intent epoch.
- The selected provider emits only complete JSON commands; deltas are never executable. DeepSeek `reasoning_content` is counted as separate telemetry and is never yielded or parsed as command content.
- The executor receives complete commands independently of overall model-stream completion.
- A conservative local router can dispatch a unique high-confidence direct label click through the same engine/native fences. Local attempts are scoped to intent + semantic frame: pending/successful/duplicate attempts suppress duplicate provider work for that frame, failed/dropped attempts wake one provider fallback, and a fresh semantic frame can make a new local decision.
- Metrics include received/dropped packets with per-reason audio/frame diagnostics, media-free engine state, frame transport/encode samples, provider request/route/token timing, local-route diagnostics, and engine counters. Native UIA supplies the live semantic hash, so the host does not unnecessarily rehash every JPEG. `streamCompletedAt` is set only after successful EOF and command parsing; aborts, malformed streams, and early consumer termination cancel the response body and leave it unset.

**Synchronization limitation:** browser pixels and Windows UI Automation snapshots are separate producers. The host currently attaches the latest native snapshot (polled every 500 ms) to the latest browser packet; they are not an atomic, timestamp-matched pair. The final native hash fence prevents many stale clicks, but model pixels and accessibility context can still be from different instants. Timestamped/keyed native capture or a host-owned synchronized capture path is required before strong production claims.

## 3. Gemini adapter

### Endpoints and authentication

AI Studio uses:

```text
POST /v1beta/models/{model}:streamGenerateContent?alt=sse
x-goog-api-key: <server-side key>
```

Standard Vertex uses an OAuth bearer token and a publisher-model path:

```text
POST /v1/projects/{project}/locations/{location}/publishers/google/models/{model}:streamGenerateContent?alt=sse
authorization: Bearer <access-token>
```

The configuration recognizes the documented global `aiplatform.googleapis.com`, US/EU `aiplatform.us.rep.googleapis.com` / `aiplatform.eu.rep.googleapis.com`, and standard `REGION-aiplatform.googleapis.com` hosts. It derives the location from the host when no explicit location is supplied. An explicit `GEMINI_VERTEX_LOCATION` that disagrees with a region already present in `GEMINI_BASE_URL` fails closed instead of sending a request to a mismatched host/path pair. `us-aiplatform.googleapis.com` and `eu-aiplatform.googleapis.com` are not accepted as substitutes for the `.rep.` multi-region forms. AI Studio regional hostnames are not guessed; use an explicit verified `GEMINI_BASE_URL` for a regional/provider endpoint. Real benchmark artifacts report the credential-free endpoint host and derived/configured region (or `null` when no Vertex region applies); this does not establish that the GCP project supports the region or model. Express mode is distinct from standard project/location Vertex authentication.

Priority PayGo is opt-in. When enabled, the adapter sends `X-Vertex-AI-LLM-Shared-Request-Type: priority` and, for priority-only mode, `X-Vertex-AI-LLM-Request-Type: shared`, only to recognized official Vertex origins. HTTP/2 header names are normalized to lowercase. Mocked URL/header tests do not prove OAuth credentials, model/region eligibility, Priority capacity, or tail-latency benefit.

### Adaptive media, thinking, and output budget

`GEMINI_MEDIA_MODE` supports `auto` (default), `always`, and `never`. Auto keeps a populated, non-sparse accessibility scene text-only; sparse scenes, generic visual/spatial cues, or a single `need_vision` fallback can attach the downscaled JPEG. `need_vision` retries at most once, only when no executable command was emitted, media exists, and mode is not `never`.

When an image is attached, Gemini 3 defaults to `generationConfig.mediaResolution: "MEDIA_RESOLUTION_LOW"`. Thinking defaults are exact-model gated rather than blindly applying `MINIMAL` to every 3.x model:

| Gemini 3 model IDs | Automatic `thinkingLevel` |
| --- | --- |
| `gemini-3.6-flash`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-3.1-flash-lite-image`, `gemini-3-flash-preview` | `MINIMAL` |
| `gemini-3.8-flash`, `gemini-3.1-pro-preview`, `gemini-3-pro-preview` | `LOW` |
| Unlisted/future aliases | No automatic thinking field; configure an override only after checking that model's documentation |

`GEMINI_THINKING_LEVEL` and `GEMINI_MEDIA_RESOLUTION` override these defaults. The thinking-level override is accepted only for Gemini 3.x models and rejected for other families. `thinkingBudget` remains available for older models, is never sent for Gemini 3, and is never combined with `thinkingLevel`. `includeThoughts: false` suppresses summaries, not necessarily raw thinking; MINIMAL does not prove `thoughtsTokenCount == 0`.

Exact `gemini-3.5-flash-lite` (optional `models/` prefix removed, case-insensitive) defaults to **48** output tokens and has a hard maximum of **64**. Other models retain **512** default/maximum. Unset or blank `GEMINI_MAX_OUTPUT_TOKENS` defers to the adapter; set values are parsed in the range 1..512 and then checked against the model-specific cap. `GEMINI_ELEMENT_LIMIT` accepts 40..60 and defaults to 50.

### Compact prompt and execution boundary

Live native snapshots carry a per-frame compact ID and the original UIA identity. The trusted TypeScript mapping filters/ranks the native elements and serializes at most the configured number of `compactId|kind|label` lines. Live compact prompts omit raw coordinates, center points, bounds, and native IDs. Legacy/adapter-only scenes without compact IDs can still serialize their exact legacy IDs. The instruction, intent/UI revisions, target counts, and foreground title are included as context; the title is not an app-specific routing/filter key, but it and all labels/transcripts can be sensitive and are not redacted.

The prompt allowlist intersection uses original UIA identities, never compact IDs. Enabled state, positive bounds, offscreen state, and generic interactive control-type/pattern metadata are checked. Real structural/noninteractive metadata fails closed; the legacy generic-`card` fallback is limited to scenes without real UIA metadata and an exact allowlist. Overlap deduplication does not collapse empty-label controls or distinct allowlisted interactive identities. UI Automation remains authoritative for target resolution and coordinates.

Gemini 3 requests use a strict per-frame structured-output contract. AI Studio receives `generationConfig.responseFormat.text` with `APPLICATION_JSON`; official Vertex receives `responseMimeType: "application/json"` plus `responseSchema`. The click branch's string enum contains exactly the opaque IDs emitted in that request's target lines, so native compact IDs need not be sequential and legacy original-ID fallback remains exact. Wait, screenshot, and need-vision branches expose only their supported fields. Numeric JSON IDs are normalized to strings only when they exactly match a prompted ID.

The host independently rejects legacy `type`/`target` commands, unknown operations, extra fields (including `xy` and `label`), unlisted IDs, duplicate compact/UIA mappings, changed identities, and non-unique executor IDs before an engine command is emitted. A valid compact ID resolves only to its unique current-frame element and exact original-UIA allowlist identity; the existing executor and native helper then repeat their fences. Provider schema enforcement is not a substitute for these checks. Strict-output rejections appear as adapter/provider errors, not as pre-validation engine `complete` logs or executor `commandsInvalid` drops.

The incremental parser handles arbitrary SSE/chunk boundaries and fragmented/pretty JSON objects. Non-Gemini-3 models retain the broader universal diagnostic schema, including coordinates and unsupported operation types, but parser acceptance is **not execution permission**. The live executor accepts only id-based `click`, `wait`, and `screenshot`; coordinate clicks, typing, keys/hotkeys, scroll, double-click, right-click, and shell actions fail closed. Model JSON cannot inject trusted route/request/origin metadata or opt spatial actions out of fencing.

Opt-in multi-step mode uses `input.multiStep ?? adapterDefault` consistently for the system prompt, Gemini 3 schema omission, and command timing; an explicit per-input `false` therefore overrides an adapter-level `true`, and vice versa. Multi-step output is flat NDJSON, not an array or nested command list. Command IDs/ordinals are scoped to the logical provider request. Provider rollups count actual primary HTTP attempts, never label same-model retries as fallback, and publish `streaming`/`completed`/`error`/`aborted` terminally on EOF, failure, abort/backoff, or early consumer return.

Both system prompts explicitly require untexted `{"op":"wait"}` for conversational, incomplete, filler, stray/background, noisy, or non-command speech. Few listed targets never justify guessing a button. Clear indirect commands remain valid only when one listed target is unambiguously identified; exact prompted-ID mapping and every executor fence still apply. Mocked tests prove parser/engine behavior, not real-model compliance.

After an executor acknowledges a click, the engine records its target for that intent revision. A repeated target is dropped and counted as `commandsDuplicate`; different targets remain available for multi-step plans. Routine pre-execution stale-UI drops and ordinary non-fence execution errors retain fresh-UI retry behavior. An executor-thrown `StaleCommandError` instead blocks **all automatic re-dispatch for that final intent revision**, including UI recovery, until a new final transcript revision arrives; there is no wall-clock expiry that re-arms the same utterance. A successful untexted wait marks a non-command/no-op revision and suppresses UI-only provider replanning, while timed waits with `text` retain UI-driven multi-step behavior. A new final utterance identity rearms inference. Default live policy otherwise suppresses UI-only provider replanning after completion, while a fresh semantic frame can still make a local routing decision.

For an enabled multi-step stream, an explicitly acknowledged click may authorize one trusted post-action UIA capture. Every queued/late successor is then re-resolved by its original unique UIA identity and stable metadata, never by reusing an old compact ID or ordinal. Replacements are prepared and validated before the queue is atomically updated. External frame/audio input already pending when capture starts or arriving during capture—even one reusing the same hash/UI version—foreground or completeness change, target metadata/bounds mismatch, allowlist/validation failure, or missing acknowledgement rejects the entire unexecuted remainder with ordinal/EOF/drop telemetry. Audio is treated conservatively as potential intent replacement until transcription finishes. The acknowledged click itself remains acknowledged; this is not task-success evidence. Runtime/benchmark periodic captures are serialized behind post-action capture, and stale poll results are discarded rather than overwriting the revalidation epoch. `onExecutionSettled` runs from an outer per-command `finally`, including stale, duplicate, validation, failure, and post-execution early-continue paths, so acknowledgement barriers cannot strand captures.

**Validation:** deterministic mocked request-body/SSE/media/parser/Vertex/config tests and virtual routing/repeat/multi-step/queue-drop regressions pass. Compact-ID regressions cover nonsequential native IDs, numeric versus string JSON, exact legacy fallback, separate executor/compact identities, duplicate mappings, invented ordinals, raw-identity substitution, and unsupported fields; the invented-ordinal regression failed before the strict mapper and passes afterward. Early consumer termination is tested to cancel the response body and omit `streamCompletedAt`; candidate caches require both UI version and semantic hash. No new live Gemini request was made in this continuation. LOW resolution, MINIMAL/LOW thinking, strict-schema provider acceptance, compact routing, Vertex, and Priority still require on-PC provider-acceptance, task-quality, wrong-click, token, and latency validation.

## 4. DeepSeek adapter (interactive; mocked validation only)

The interactive host can select a separate DeepSeek provider with `AGENT_MODEL_PROVIDER=deepseek`. The default remains `gemini`, and existing hand-built configurations without a provider retain that default. `agent/AgentRuntime.ts` constructs exactly one selected model adapter; ready/health messages and runtime metrics identify the provider and model. DeepSeek credentials are not read from or reported as Gemini credentials.

### Explicit configuration

| Setting | Behavior |
| --- | --- |
| `DEEPSEEK_API_KEY` | Required for live DeepSeek startup; sent only as a server-side bearer token. |
| `DEEPSEEK_MODEL` | Required and intentionally has no default. Set the exact model ID you choose for your account. |
| `DEEPSEEK_THINKING` | Required: `enabled` or `disabled`; the adapter does not rely on the provider's implicit thinking default. |
| `DEEPSEEK_REASONING_EFFORT` | Required when thinking is enabled: `low`, `high`, `max`, or documented compatibility values `minimal`, `medium`, `xhigh`. `none` cannot enable thinking. When disabled, leave it unset; any configured value, including `none`, is rejected so the request can omit `reasoning_effort`. |
| `DEEPSEEK_BASE_URL` | Defaults to `https://api.deepseek.com`; configure the base, not the full endpoint. |
| `DEEPSEEK_IMAGE_DETAIL` | Optional `low`, `high`, `original`, or `auto`; omitted means the provider default. |
| `DEEPSEEK_MEDIA_MODE` | `auto` (default), `always`, or `never`, using the shared UIA/vision decision logic. |
| `DEEPSEEK_MAX_OUTPUT_TOKENS` | Optional integer 1–393216. If unset, no `max_tokens` is sent and DeepSeek's model default applies. |
| `DEEPSEEK_ELEMENT_LIMIT` | Optional 40–60, default 50. |
| `AGENT_MULTI_STEP` | Shared interactive NDJSON switch; legacy `GEMINI_MULTI_STEP` remains a fallback. |

The request is `POST {DEEPSEEK_BASE_URL}/chat/completions` with `Authorization: Bearer ...`, `stream: true`, and `stream_options: { "include_usage": true }`. Enabled thinking sends explicit `thinking` and `reasoning_effort`; disabled thinking sends only `thinking: { "type": "disabled" }` and omits `reasoning_effort`. Single-step requests use `response_format: { "type": "json_object" }`; multi-step requests omit that object-only mode and use the shared flat-NDJSON prompt/parser. No temperature or penalties are sent. These are request-contract checks, not proof that every user-selected model accepts every option.

### Streaming, reasoning, images, and failures

- OpenAI-compatible SSE chunks may arrive at arbitrary boundaries. Complete final `delta.content` objects are parsed incrementally; the provider's explicit `data: [DONE]` is required before `streamCompletedAt` is set. EOF without `[DONE]`, malformed JSON, and invalid commands remain errors.
- `delta.reasoning_content` is never concatenated with `content`, yielded as a model delta, or passed to the command parser—even when both fields occur in one chunk. Reasoning character count/first observation are telemetry only. Provider `firstTokenAt`/TTFT refers to final content, not reasoning; reasoning tokens remain separate usage evidence.
- Inline JPEG/WebP frames use OpenAI `image_url` data URLs. Current official documentation describes DeepSeek vision input, but capability and acceptance for the exact user-selected model still require a live check. `need_vision` can escalate at most once under the same shared policy as Gemini; it is not executed as an action.
- HTTP errors, including 429/rate limits and 5xx responses, are surfaced with bounded response detail and are **not retried**. There is no secondary-model fallback. A stream is never repeated after executable output may have escaped. Abort/early consumer termination cancels the body and remains distinguishable from completed EOF.
- Usage preserves DeepSeek's prompt/completion/total, cache hit/miss, cached-token, safety, and reasoning-token fields when supplied. Existing UI aliases remain for compatibility; omitted reasoning is unknown, not zero. Reasoning text itself is not exported.

### Shared execution boundary and evidence limits

`agent/CommandPlanning.ts` and `agent/CommandStream.ts` are shared with Gemini for candidate ranking, compact prompt serialization, strict command parsing, vision decisions, and exact prompted-ID resolution. DeepSeek always uses the strict compact contract. A click must copy an ID emitted in that request's target lines and resolve to one current, unique, allowlisted UIA identity; invented ordinals, labels, coordinates, extra fields, changed mappings, and unsupported operations fail closed before engine dispatch. The existing engine, Windows executor, native helper, approval, and post-action revalidation fences remain authoritative.

The standalone `scripts/real-benchmark.ts` paired benchmark supports DeepSeek (`AGENT_MODEL_PROVIDER=deepseek`) for 8A multi-step and 8B single-step text/vision cohorts. Outputs record provider, model, thinking mode, endpoint host, imageDetail, media hash parity and provider-reported reasoning tokens; `benchmark:compare` enforces same-provider/model/thinking/endpoint/cohort parity. Live DeepSeek results are summarized in docs/FINDINGS.md: strength is 8A concurrent saving 193.6 ms mean (19.0%) and first-command p95 929–974 ms; weakness is model-routed `finalIntentToAction` p95 1125–1413 ms on multi-step/vision.

**Validation:** `agent/deepseek.test.ts` contains 11 deterministic mocked tests covering request settings/auth, disabled-thinking `reasoning_effort` omission, fragmented SSE, reasoning/content separation, exact-ID acceptance/rejection, inline vision, one vision escalation, multi-step NDJSON, native usage, explicit configuration errors, unterminated/malformed streams, and non-retried HTTP 429. The complete agent suite passed **126/126** at this checkpoint, with engine **50/50**, diagnostics **4/4**, and comparator **8/8**. `agent/provider-selection.test.ts` adds six mocked/local-only tests for Gemini and DeepSeek runtime construction, ready and health/config selection reporting without credentials, unsupported-provider refusal, and dry-run/DeepSeek benchmark refusal. Provider-labelled diagnostics retain separate DeepSeek routes and reject mixed provider cohorts. No DeepSeek endpoint was called, no credential was accessed, and no physical Windows/live-provider/task-quality acceptance is claimed. See [DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/), [thinking mode](https://api-docs.deepseek.com/guides/thinking_mode/), and [vision](https://api-docs.deepseek.com/guides/vision/) for the provider contract to re-check before a live run.

## 5. Deepgram adapter

`agent/DeepgramStt.ts` connects to `wss://api.deepgram.com/v1/listen` with server-side token authorization, `linear16`, 16 kHz, mono, interim results, smart formatting, punctuation, VAD events, endpointing, independent utterance-end detection, and KeepAlive messages. `DEEPGRAM_ENDPOINTING_MS` remains configurable with default **300 ms**. `DEEPGRAM_UTTERANCE_END_MS` defaults to **1,000 ms** and accepts Deepgram's documented **1,000–5,000 ms** range. The previous defect was handling `UtteranceEnd` without requesting `utterance_end_ms`, allowing provider-final segments without `speech_final` to remain buffered and later segments to stitch onto them.

Utterance state is deliberately conservative:

- Interim hypotheses update cumulative text with `final: false` and immediately invalidate older executable epochs.
- Provider-final segments accumulate while the utterance remains non-executable.
- `speech_final` (independently of `is_final`) or a valid `UtteranceEnd` can emit only accumulated provider-final segments as final intent. Interim text is never appended or promoted at that boundary. If an unresolved interim correction remains at either endpoint, pending state is cleared with an empty non-final update instead of executing an older finalized prefix; this fail-closed case can drop an utterance.
- `UtteranceEnd` with `last_word_end: -1` is ignored as Deepgram's stale/already-finalized notification.
- Interim-only speech followed by an endpoint is cleared with an empty non-final update; it never becomes executable and does not remain as a stale visible hypothesis.
- Accepted final utterances reset state; duplicate endpoint notifications and prior-utterance text do not leak into the next command.
- When result `start`/`channel_index` metadata is available, repeated final segment identities are rejected without appending twice. A repeated segment carrying a new `speech_final` flag can flush the existing accumulation once. Identical text at a new stream position remains a distinct intentional utterance; untimed messages retain the conservative legacy text/time fallback.
- The runtime assigns a distinct final utterance ID to each accepted STT final callback. The engine suppresses repeated IDs across the session, so identical repeated commands can receive new intent epochs without readmitting duplicate notifications.

No arbitrary client-side silence flush was added because it could execute a prefix during mid-sentence correction. Tests cover a final segment without `speech_final` followed by a valid endpoint, silence-separated utterances, correction/barge-in before the endpoint remaining one epoch, independent `speech_final`, unresolved corrections at both endpoint types producing no stale final, stale endpoints, and duplicate suppression. A correction after a provider-declared endpoint is a new epoch by design. Audio quality, endpoint latency, real barge-in, and provider behavior remain unmeasured. See [Deepgram end-of-speech detection](https://developers.deepgram.com/docs/understanding-end-of-speech-detection) and [Utterance End](https://developers.deepgram.com/docs/utterance-end).

## 6. Windows native executor

`agent/Executors.ts` spawns `WINDOWS_AGENT_PATH` with `--allowed-targets <JSON>`. It maps bounded JSON-lines snapshots into engine scenes and sends click requests containing the exact original target id, expected semantic hash, and string `compactId` when available.

The Node side checks unique target identity, original-UIA allowlist membership, UI version/hash, and intent epoch. `execute()` repeats schema/target validation rather than relying only on the engine's earlier validation call. Approval is an await, so it fences again afterward; the dry-run executor enforces the same click-only schema and unique-target boundary without OS input. Native timeout/process/buffer failures permanently disable that transport until runtime restart; an old process cannot be confused with a new session.

`native/WindowsAgent` is a .NET 8 Windows helper with:

- Same-user `asInvoker` manifest and Per-Monitor V2 DPI awareness.
- Bounded foreground-window UI Automation traversal (**2,048 elements / 8,192 visited / 8,192 queued / depth 12**). Truncation disables native input.
- Generic interactive control-type/pattern filtering, qualified metadata normalization, focus/modal metadata (including bounded window-ancestor modal checks), and label/overlap deduplication that preserves distinct allowlisted interactive identities.
- Per-snapshot compact IDs assigned after native deduplication. SHA-256 semantic hashes cover window identity, element identity/compact mapping, metadata, enabled state, runtime ids, and physical bounds.
- Fresh snapshot/hash comparison, duplicate/missing/disabled/offscreen rejection, foreground and bounds checks, center hit-testing, compact-mapping validation, and a final pre-`SendInput` fence. Hit-testing is strict for providers whose `FromPoint` resolves to the control (classic Win32/UWP, e.g. Calculator); for WinUI 3 / XAML providers that return an opaque ancestor container (e.g. Paint), it additionally requires that container to cover the target and that the fresh snapshot's unique smallest interactive element at the click point is the target or its descendant.
- Virtual-desktop normalized mouse move/down/up input and explicit acknowledgement semantics.
- Helper `Stopwatch` snapshot/validation/`SendInput`/total phases plus host monotonic round trip, host pre-native and response-to-callback attribution. `nativeRoundTripResidualMs` is round trip minus helper total, not pure network time; missing, negative, non-finite, null, string, or boolean evidence remains unknown rather than being coerced or clamped to zero. Malformed native bounds are rejected.

Current-helper `ackSentAt` is recorded immediately before `WriteAsync`, not after flush; older helpers may provide post-`SendInput` `acknowledgedAt` as a legacy fallback. Host `nativeCallReturnAt` and `executorAckAt` are the distinct response-receipt and explicit-callback boundaries. Fake-native phase values are synthetic, and no fresh physical Windows phase measurement currently proves the cause of historical latency.

It refuses incomplete/unstable snapshots and background-window clicks. It does not implement typing, keyboard, scroll, shell execution, arbitrary coordinates, redaction, or human/input arbitration. See [`../native/WindowsAgent/README.md`](../native/WindowsAgent/README.md) for build and snapshot instructions.

**Validation:** the Node contract is tested against a fake native process, including compact-ID mapping, string wire format, coordinate rejection, qualified metadata normalization, and proof that stale approval sends no click request. The C# project cross-compiled with 0 warnings/errors at the latest checkpoint. It has not run on Windows; real UI Automation providers, C#/TypeScript dedup parity, modal ancestry, DPI/multi-monitor behavior, and input latency remain unknown.

### Foreground/approval interaction

Focusing a same-machine browser to approve can change the foreground window and correctly invalidate the click. Use a second-device console for approved control of another app. Disabling approval is a controlled-demo risk decision, not a fix for this constraint.

## 7. Security and privacy boundary

- Provider keys remain in the host environment, not browser source. `.env` is git-ignored.
- Pairing authenticates signaling, but the deployment still needs a trusted local/HTTPS network path. Remote capture requires a secure browser context and appropriate TURN configuration.
- No password/notification/sensitive-region redaction exists. Window titles, labels, pixels, transcripts, and audio can be sensitive. Use a dedicated test desktop.
- The original-UIA allowlist is the primary action boundary. Keep it minimal and inspect actual snapshot ids before live mode. Compact IDs are not allowlist identities.
- Input acknowledgement does not prove task success. Durable audit logs, post-action verification, and human/input arbitration remain unimplemented.
- Physical input cannot be made transactional with these fences alone; a simultaneous user/application change remains possible after the final check.

## 8. Real latency and quality harness — still required

The Test 5 correction checkpoint passed the production build, **27/27 engine**, **63/63 agent**, and **1/1 Node WebRTC** tests on Linux (**91/91 including WebRTC**). These are deterministic/mocked checks plus Node WebRTC, not physical Windows, Edge, live-provider, or task-quality proof.

The existing paired benchmark uses scripted adapters only. A real acceptance run must keep the model/workload identical between concurrent and sequential paths and save raw per-trial data for:

- capture interval, encoded rate, dropped/coalesced frames, and age of the frame used by inference;
- PCM drops, audio-to-interim latency, and audio-to-final endpoint latency;
- signaling/WebRTC RTT and clock offset;
- provider request start, first token, first complete valid command, full stream, and token usage;
- action-queue wait, validation/approval time, native snapshot/fence time, and input acknowledgement;
- final-intent→first-action and latest-stimulus→action p50/p95/p99;
- task success, wrong-click rate, stale-drop rate, cancellation recovery, duplicate/drop/queue-full behavior, and idle inference count.

Run representative static, changing-UI, mid-sentence barge-in, identical-repeat, backpressure, and multi-step workloads on the target Windows hardware/network. The historical four-click summary is retired. Current DeepSeek evidence: first-command p95 929–974 ms (strength), model-routed `finalIntentToAction` p95 1125–1413 ms (weakness/open item). Do not infer latency or quality from `benchmarks/latest.json`, mocked prompts, microbenchmarks, or dry-run timings.
