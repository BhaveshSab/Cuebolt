# Cuebolt — Operation Theater

## 🎬 Demo video

[![Watch the Cuebolt live Windows walkthrough](docs/demo/cuebolt-demo-poster.jpg)](https://bhaveshsab.github.io/Cuebolt/demo/)

**▶ [Watch the Cuebolt live walkthrough (1 min 10 s)](https://bhaveshsab.github.io/Cuebolt/demo/)** · Google Drive mirror: https://drive.google.com/file/d/1P2iyT72h9oh6kE0CsKbcB1QkT_2JXVpU/view?usp=sharing

Live 70-second Windows walkthrough with real microphone voice, full-screen capture, burned captions and a closing metrics card. The video lives in this repo at [`docs/demo/cuebolt-demo.mp4`](docs/demo/cuebolt-demo.mp4).

Submission docs: [`ARCHITECTURE.md`](ARCHITECTURE.md) · [`BENCHMARKS.md`](BENCHMARKS.md) · [`docs/Challenges_Faced_and_Solutions.docx`](docs/Challenges_Faced_and_Solutions.docx)

- Act 1: voice “Press the first digit” → native click `1` in **853 ms** final intent → ack.
- Act 2: voice “Click one plus two equals” → one stream, 4 clicks, first click **798 ms**, display `3`.
- Act 3: spatial voice prompt → vision route (`imageDetail=low`), clicks `6` in 1128 ms.
- Act 4: focus switches to browser mid-stream → 1 click executed, **3 queued clicks fenced, 0 stray clicks**.

A concurrent computer-use agent prototype with four independent async loops—**observe, listen, infer, execute**—plus latest-frame backpressure, intent/UI fencing, a virtual demo, and a real-adapter path using a browser console, trusted local WebRTC host, Gemini or DeepSeek, Deepgram, and a Windows UI Automation helper.

> **Live-verified on Windows with DeepSeek (2026-12-22):** `AGENT_MODEL_PROVIDER=deepseek`, model `deepseek-flash`, `DEEPSEEK_THINKING=disabled` (`reasoningTokens=0`), `DEEPSEEK_IMAGE_DETAIL=low`, endpoint `api.deepseek.com`, Deepgram `nova-3`, WebRTC and the C# Windows UI Automation helper. **Sub-second results:** `timeToFirstCommand` p95 **974 ms** sequential / **929 ms** concurrent / **834 ms** single-step text; single demo click **841 ms** final intent → native ack; local fast-path p95 **148 ms**. Concurrent streaming saves **193.6 ms mean (19.0%)** over sequential in 30+30 paired trials; Step 8 live trials: **30/30 task success, 0 wrong clicks**. Vision spatial prompts **3/3 correct**; barge-in corrections **10/10** with 0 abandoned-target clicks; 60 s idle uses **0 inferences / 0 tokens**. Model-routed `finalIntentToAction` p95 is above 1 s on the recorded runs (8A 1349/1125 ms, 8B text 1112 ms, vision 1413 ms); only allowlisted click/wait/screenshot execute.
>
> See [`docs/VALIDATION.md`](docs/VALIDATION.md) for the condition-by-condition acceptance checklist and [`docs/WINDOWS-RUNBOOK.md`](docs/WINDOWS-RUNBOOK.md) for the step-by-step PC verification procedure.

## Strengths and weaknesses at a glance

**Strengths (measured live on Windows, DeepSeek `deepseek-flash`, 34 allowlisted targets):**
- Sub-second first-command latency: p95 **974 ms** sequential, **929 ms** concurrent, **834 ms** single-step text.
- Single click **841 ms** final intent → native ack in the demo; local fast-path **p50 133 ms / p95 148 ms**.
- Concurrent streaming saves **193.6 ms mean (19.0%)** over sequential across 30 paired trials.
- Step 8: **30/30 task success, 0 wrong clicks**; 60 s idle = **0 inferences / 0 tokens**; vision spatial prompts **3/3**; barge-in corrections **10/10** with 0 abandoned-target clicks.
- Every click is allowlisted, hash-validated against a fresh UIA snapshot and fenced against focus/UI changes.

**Weaknesses / open work:**
- Model-routed `finalIntentToAction` p95 is above 1 s on multi-step and vision (1125–1413 ms; 63–87% of actions under 1 s depending on cohort). Cause: waiting for full streamed command tokens plus ~136 ms fresh UIA snapshot.
- Action scope is allowlisted id-based click/wait/screenshot only; no typing, hotkeys or scrolling.
- Task outcomes are manually labeled; acknowledgement is not application verification.
- DPI test covered 125% scaling on one monitor only.

## Validation matrix

| Path | State | Evidence |
| --- | --- | --- |
| Four-loop engine, local routing, perception, and diagnostic export | Working in virtual/mocked tests | **50/50** tests, including acknowledged-click rebasing, external capture-race invalidation, atomic successor drops, timing merges, and recursive credential/binary omission |
| Sequential vs concurrent harness | **Live DeepSeek 8A/8B measured** | **Strengths:** `timeToFirstCommand` p95 974/929 ms (8A seq/conc) and 834 ms (8B text); concurrent saves 193.6 ms mean (19.0%) `finalIntentToActionMs`; 30/30 task success, 0 wrong clicks. **Weaknesses:** model-routed `finalIntentToAction` p95 is 1125–1413 ms, so the 1 s tail is not met on multi-step/vision; see README comparison block |
| Protocol/provider/executor adapters | Gemini + selectable DeepSeek; **DeepSeek live-verified** | Agent suite passes (117 pass, 0 fail, 16 skipped) including DeepSeek 8A/8B CLI, comparator parity, diagnostics summary, spoken-correction and vision geometry tests; live Step 7 tests and 8A/8B/Step 8 runs recorded on Windows |
| Node↔Node WebRTC | Current sandbox checkpoint; not physical-network acceptance | Default STUN passed **1/1** offer/answer plus JPEG, PCM, and control channels; the earlier `AGENT_TEST_STUN=off` timeout is not claimed fixed |
| Chromium→Vite proxy→Node host | Working in dry-run at the earlier smoke checkpoint | Real browser signaling, WebRTC, typed instruction, complete command, dry-run action receipt |
| Chromium screen/microphone capture | Transport tested with Chromium fake devices | JPEG and 16 kHz PCM observed; drop counters exercised; no browser errors |
| Windows UI Automation / `SendInput` helper | **Live on Windows** | Native phases populated on every click; delivery p50 1 ms; fresh snapshot p50 135.8 ms; 7A race and 7B 125% DPI checks recorded |
| Live DeepSeek + Deepgram + physical hardware + native click | **Verified on Windows** | Steps 1–7 live tests, 8A/8B benchmarks and 30 Step 8 trials completed with DeepSeek + Deepgram + native helper |
| Real p50/p95/p99 and wrong-click rate | **Measured live** | 8A/8B p50/p95 recorded above; `timeToFirstCommand` p95 <1 s; local fast-path p95 148 ms; 30/30 manual success and 0 wrong clicks in Step 8 outcomes |

## Run the virtual lab

Requires Node.js 20+.

```bash
npm install
npm run dev -- --port 3000
# open http://localhost:3000
```

- **Live lab:** default deployment, `Race UI`, `Change my mind`, typed/preset intent, architecture, and fresh browser trials.
- **Benchmark:** saved Node results and fresh paired browser trials.
- The virtual targets inject instructions; they do not bypass the engine or directly mutate the world.

## Run the real dry-run transport

Use two terminals:

```bash
# Terminal 1 — safe default: loopback model/executor, no OS input
npm run agent:host

# Terminal 2
npm run dev -- --port 3000
```

Open `http://localhost:3000`, select **Real agent**, then:

1. **Connect dry-run** tests pairing/signaling/WebRTC and typed instructions without device permissions.
2. **Share screen + mic** additionally tests browser capture. In dry-run, JPEG frames reach the host but microphone packets are counted and dropped rather than transcribed. The model and executor remain synthetic and no OS input is possible.
3. Submit a typed instruction and inspect host events, inference/execution counters, capture drops, clock offset, and RTT.

The host allows one console peer. Vite forwards `/agent` HTTP and WebSocket traffic to `127.0.0.1:8787`; set `AGENT_PROXY_TARGET` to change that target. The host can also serve `dist` directly after `npm run build`.

Screen capture requires localhost or HTTPS. A remote browser needs a secure HTTPS deployment and suitable STUN/TURN configuration; do not expose the trusted host as an unauthenticated LAN service.

## Windows / live setup

Use a **dedicated test desktop** with non-sensitive content. Screen pixels, microphone audio, window titles, and accessibility labels can leave the machine; **redaction is not implemented**.

1. Install Node.js 20+, the .NET 8 SDK, and the .NET 8 Windows Desktop Runtime.
2. Build the native helper:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File ./native/WindowsAgent/build.ps1
   ```

   Keep the whole publish directory together. See [`native/WindowsAgent/README.md`](native/WindowsAgent/README.md) for snapshot inspection and the native safety sequence.

3. Copy `.env.example` to `.env` and set at least:

   ```dotenv
   AGENT_DRY_RUN=false
   AGENT_PAIRING_CODE=replace-with-at-least-16-random-characters
   AGENT_MODEL_PROVIDER=gemini
   GEMINI_API_KEY=...
   GEMINI_MODEL=choose-a-current-fast-multimodal-model
   DEEPGRAM_API_KEY=...
   WINDOWS_AGENT_PATH=C:\cuebolt\native\WindowsAgent\publish\win-x64\Cuebolt.WindowsAgent.exe
   AGENT_ALLOWED_TARGETS=harmless-button
   AGENT_REQUIRE_APPROVAL=true
   ```

   To use DeepSeek instead, set `AGENT_MODEL_PROVIDER=deepseek`, remove the requirement for Gemini credentials, and choose your own model/thinking values:

   ```dotenv
   AGENT_MODEL_PROVIDER=deepseek
   DEEPSEEK_API_KEY=...
   DEEPSEEK_MODEL=your-exact-account-model-id
   DEEPSEEK_THINKING=choose-enabled-or-disabled
   # DEEPSEEK_REASONING_EFFORT=choose-only-when-enabled
   # For disabled thinking, leave DEEPSEEK_REASONING_EFFORT unset; the request
   # omits reasoning_effort rather than sending none.
   ```

   These are configuration examples, not a model/thinking recommendation or a live compatibility claim. Enabled thinking requires an explicit effort; the adapter never chooses a DeepSeek model or thinking default for you.

   Target ids are exact and case-sensitive: UI Automation `AutomationId`, or `name:<Name>` when no AutomationId exists. Inspect a snapshot before allowlisting. Live startup refuses weak/missing pairing, missing provider configuration, a helper protocol failure, an empty allowlist, or missing real capture. It then waits for a stable snapshot of the actual target foreground window; spatial input remains disabled while the snapshot is missing, incomplete, or failing.

4. Run `npm run build` and `npm run agent:host`, then open `http://127.0.0.1:8787` and select **Real agent**. Alternatively use the Vite proxy during development. After **Share screen + mic**, switch to the harmless target window and wait until the console shows **Native: ready** before speaking. The helper is pinged at startup, but frames and spatial input are held until that target snapshot is stable. Early audio/typed intent is dropped rather than queued, and a late snapshot from a disconnected session cannot unlock its replacement.

The current live executor accepts only **allowlisted id-based click, wait, and screenshot** commands. Typing, keys, hotkeys, scrolling, double-click, right-click, shell execution, and arbitrary/coordinate clicks are rejected at execution even if the diagnostic parser can represent them. Gemini calls use streaming HTTP/SSE with a persistent HTTP/2 pool by default (fetch is configurable); DeepSeek uses its OpenAI-compatible streaming Chat Completions endpoint; Deepgram uses a persistent streaming WebSocket. Optional Gemini `cachedContent` must already exist—the host does not create or manage a cache.

### Native snapshot, polling, and IPC diagnostics

The helper now calls `GetUpdatedCache` for one element at its original dequeue boundary, batching seven metadata properties without materializing children with `FindAll` or moving reads into sibling enumeration. Full element references remain in use for supported-pattern enumeration, runtime IDs, ancestor-modal checks, hit-testing, and every live click fence. `Click()` still takes a fresh snapshot; the semantic-hash canonicalization, deduplication, and 2,048-element / 8,192-visited / 8,192-queue / depth-12 bounds are unchanged. `CUEBOLT_VALIDATE_UIA_CACHE=1` is an opt-in Windows diagnostic that compares cached and live metadata and aborts on mismatch; it is not evidence until run on the target providers. See [`native/WindowsAgent/README.md`](native/WindowsAgent/README.md) for the required paired baseline check.

Native polling uses one completion-chained timeout: the configured delay starts after the previous read settles, so reads do not overlap. An action cancels a pending timer but cannot cancel a helper read already in flight; barrier/generation checks keep that response stale, post-action capture remains serialized behind it, and polling resumes after action success or failure. This changes polling cadence to **delay + read time**, not a measured latency improvement.

### Gemini 3 prompt/latency controls

When an image is actually attached, Gemini 3 requests default to `generationConfig.mediaResolution: "MEDIA_RESOLUTION_LOW"`; dense UIA-first requests can remain text-only, while sparse scenes, generic visual cues, or `need_vision` can select the downscaled image route. Thinking uses `thinkingLevel`, never `thinkingBudget`: supported models default to `MINIMAL`, documented models without `MINIMAL` use `LOW`, and unknown Gemini 3 aliases receive no automatic thinking field. Older models retain optional `thinkingBudget`. `GEMINI_THINKING_LEVEL` and `GEMINI_MEDIA_RESOLUTION` provide explicit overrides; the thinking-level override is accepted only for Gemini 3.x models. Exact `gemini-3.5-flash-lite` (including an optional `models/` prefix, case-insensitively) defaults to **48** output tokens and is capped at **64**; other models retain **512** default/maximum. Unset or blank `GEMINI_MAX_OUTPUT_TOKENS` defers to those adapter defaults. See [`docs/ADAPTERS.md`](docs/ADAPTERS.md) for the capability table and Vertex configuration.

### DeepSeek provider controls (interactive only)

Set `AGENT_MODEL_PROVIDER=deepseek` and fill `DEEPSEEK_API_KEY`, `DEEPSEEK_MODEL`, and `DEEPSEEK_THINKING`. There is deliberately **no DeepSeek model or thinking default**. Enabled thinking also requires `DEEPSEEK_REASONING_EFFORT` (`low`, `high`, `max`, or documented compatibility values). Disabled thinking requires the effort to be unset; any value, including `none`, is rejected and the Chat Completions request omits `reasoning_effort`. Optional settings cover the base URL, image detail, media mode, output tokens, element limit, and prompt logging; see `.env.example` and [`docs/ADAPTERS.md`](docs/ADAPTERS.md).

DeepSeek uses `POST /chat/completions` with bearer auth and SSE. Final `delta.content` is parsed incrementally; `delta.reasoning_content` is separate telemetry and is never executable or yielded as final content. Single-step requests use JSON-object mode, while opt-in multi-step uses strict flat NDJSON. Inline JPEG/WebP vision and one bounded `need_vision` escalation share the existing prompt/target safety logic. HTTP/rate-limit errors are visible and are not retried. The exact selected model's option/vision support, output quality, token usage, and latency still require a live test.

The panel and diagnostics identify the host-selected provider/model, and new action rows carry an explicit provider. The summarizer keeps `deepseekText`/`deepseekVision` separate from Gemini routes and refuses mixed or unknown provider cohorts; provider-less historical artifacts remain legacy Gemini. `benchmark:real` supports both DeepSeek and Gemini; `benchmark:compare` enforces same-provider/model/thinking/endpoint/cohort parity, and `diagnostics:summary` evaluates `deepseekText`, `deepseekVision` and `fastPath` gates without requiring Gemini samples.

For every app, live prompt targets are bounded, ranked `compactId|kind|label` lines intersected with `AGENT_ALLOWED_TARGETS` by their original UIA identity and filtered for enabled state, positive bounds, and generic interactive metadata. Live compact frames omit raw coordinates, center points, bounds, and native IDs from the prompt; legacy/adapter-only scenes without compact IDs can still use their exact legacy IDs. Compact IDs are local to a hashed native snapshot; the trusted host maps them back to the exact original UIA identity, and the native helper independently rechecks the allowlist, hash, foreground, bounds, hit test, and intent fence. Real structural/noninteractive metadata fails closed; the legacy generic-`card` fallback is limited to scenes without real UIA metadata and an exact allowlist. Adapter-only scenes without a live allowlist retain the narrow `button`/`toggle` capability filter. UI Automation—not pixel OCR—resolves the final click target. After a successful click, the engine suppresses another click to that target within the same intent revision and increments `commandsDuplicate`. A fresh semantic frame can dispatch a different local next step; a failed/dropped local attempt wakes one provider fallback instead of looping forever. Distinct accepted final utterance IDs allow an intentional same-text repeat, while repeated IDs/provider segment retries remain suppressed.

These are payload/orchestration changes, **not measured real-world latency or quality results**. Vertex configuration supports the documented global, US/EU `.rep.` multi-region, and standard `REGION-aiplatform.googleapis.com` hosts with publisher-model paths and OAuth bearer auth; Priority PayGo is opt-in and restricted to recognized official Vertex origins. AI Studio regional hostnames are not guessed—use an explicit `GEMINI_BASE_URL` after verifying the provider documentation. Mocked URL/header tests do not prove credentials, regional model support, Priority capacity, exact-target selection, task success, or wrong-click rate; validate those on the Windows PC and use the overrides to raise resolution/thinking if quality regresses.

### Foreground and approval constraint

The native helper intentionally targets only the **foreground** window. On one PC, focusing the browser to approve an action can change the foreground hash and correctly produce a stale drop. Use a second-device browser console for approved control of another app. `AGENT_REQUIRE_APPROVAL=false` is available only for a controlled demo where the operator accepts the risk and keeps the intended target foregrounded.

## Tests and builds

```bash
npm run build                 # TypeScript + Vite production bundle (43 modules at this checkpoint)
npm test                      # 50 engine/real tests
npm run agent:test            # 126 deterministic adapter/config/provider-selection/transport/runtime/benchmark tests
npm run benchmark:compare:test # 8 synthetic comparator/README-marker tests in the follow-up tree
npm run diagnostics:summary:test # 4 native-phase/invalid-evidence/provider-cohort summary tests
npm run agent:test:webrtc     # 1 network-dependent Node WebRTC integration test
npm run test:all              # engine + agent + summarizer + WebRTC; comparator remains separate

# With a .NET 8 SDK (separate from the Node build):
dotnet build native/WindowsAgent/Cuebolt.WindowsAgent.csproj -c Release
```

With the dry-run host and Vite running, the repository also includes an actual Chromium smoke test:

```bash
npx playwright install chromium   # once
npm run smoke:real                # signaling/WebRTC + typed command + mobile layout
npm run smoke:real -- --capture   # additionally uses Chromium fake screen/mic devices
```

It refuses to run unless the host banner says dry-run. Disconnect and close every manual **Real agent** tab before running it: the host allows one console, and a manual browser plus the smoke peer causes a busy/timeout failure. Optional settings include `SMOKE_BASE_URL`, `SMOKE_PAIRING_CODE`, `CHROMIUM_PATH`, `HEADLESS=0`, `SMOKE_ARTIFACT_DIR`, and `SMOKE_RESULT_PATH`. Raw dry-run evidence from this workspace is saved in `benchmarks/smoke-typed.json`, `benchmarks/smoke-capture.json`, `benchmarks/smoke-pairing.json`, and `benchmarks/smoke-pairing-reject.json`; these are functional smoke results, not latency benchmarks. The WebRTC test uses `AGENT_TEST_STUN` (default Google STUN). The default passed in this sandbox; `AGENT_TEST_STUN=off` was also executed and timed out while opening data channels because usable host candidates were unavailable. On a same-machine Windows PC, run the `off` mode to test local host candidates without internet/STUN and report its actual result rather than assuming it passes. Either mode proves only Node data-channel interoperability, not browser or physical-network compliance. Chromium smoke tests exercise the actual Vite proxy and browser client, including fake screen/microphone capture; these are not a substitute for Windows hardware tests.

### Export and summarize real diagnostics

In **Real agent**, select **Export JSON** after each trial for the latency summarizer. Select **Export JSONL** when you need independent records for browser events, capture/audio counters, runtime counters, usage, routes, engine state, action timings, provider requests, and command timings. Save files in a separate directory such as `benchmarks/diagnostics`.

Both formats retain the last **500 browser events** and bounded runtime records: 256 frame-transport, frame-encode, action, provider-request, and route records; 4,096 command-timing identities; and 128 engine latency samples. They are snapshots, not a durable audit log—export before records rotate. Binary JPEG/audio/typed-array payloads and normalized credential keys are omitted recursively, but transcripts and UI text remain; store exports securely. `diagnostics:summary` reads the JSON `cuebolt-diagnostics-v1` format, **not JSONL**.

```powershell
npm run diagnostics:summary -- ./benchmarks/diagnostics --out ./benchmarks/real-concurrent-summary.json
```

The summarizer always excludes dry-run/unknown-mode files, deduplicates repeated action exports, and calculates nearest-rank p50/p95/p99 for successful click acknowledgements. `finalIntentToActionMs` means **host receipt of final intent → explicit executor acknowledgement**, not speech start, a bare executor return, or verified task completion. Frame-transport samples are reported per file because cumulative exports cannot be pooled safely. Input acknowledgement is not task success, and this command does not provide the same-model real sequential baseline.

`nativePhaseAttribution` reports phase-specific sample counts and percentiles for queue/approval/host work, helper snapshot/validation/`SendInput`/total, monotonic host round trip, response-to-callback time, and the newer IPC boundaries. `nativeRequestDeliveryMs = requestReceivedAt − submittedAt` includes host JSON serialization/write, pipe delivery, helper scheduling, and any wait behind an earlier helper request; it excludes idle time before host submission. `nativeHelperDispatchMs` is helper Stopwatch parse/dispatch time. `nativeResponseResidualMs = nativeHostReceivedAt − responseSentAt` includes response JSON serialization, `WriteAsync`, pipe delivery, and host scheduling. `nativeHostWriteMs` is a separate monotonic stdin-write callback measurement. These same-machine wall-clock phases are diagnostic, can overlap, and are **not pure network time or flush proof**; missing, malformed, negative, or reversed-clock evidence remains unknown rather than zero. Wall-clock timestamps never substitute for a missing monotonic round trip.

`nativeRoundTripResidualMs` remains the broad host-round-trip-minus-helper-total residual, not a replacement for the granular phases. Invalid exported latency values are excluded and counted in `invalidTimingCount`; null, strings, and booleans are not numeric evidence. Current-helper `ackSentAt` equals the pre-`WriteAsync` `responseSentAt`; legacy `acknowledgedAt` may mean post-`SendInput`. Neither proves flush or host receipt—`nativeHostReceivedAt`, `nativeCallReturnAt`, and `executorAckAt` are distinct later host boundaries. Protocol version 1 remains compatible: older helpers omit the optional fields and their new phases stay unknown. No fresh phased Windows measurement exists yet, so these fields do not establish the cause of the historical latency, prove a speedup, or justify removing safety fences.

The historical four-click latency summary has been retired and is no longer cited as evidence. Current DeepSeek measurements are the Step 8A/8B artifacts and the README comparison block above.

## Single-step sub-second protocol (Windows, DeepSeek)

The real CLI supports an explicit sequential single-step scenario for both DeepSeek and Gemini. It defaults to `Click 1`, one expected step, and one model round; multiple executable commands are rejected before any native input. Set `AGENT_MULTI_STEP=false` and use a dedicated harmless Calculator desktop. These commands send **real provider requests and real native input** when all safety gates pass:

```powershell
$env:AGENT_MODEL_PROVIDER = "deepseek"
$env:AGENT_MULTI_STEP = "false"
npm run benchmark:real -- --mode=sequential --single-step --warmups=3 --iterations=30 --full-uia --allow-unattended-input --out=.\benchmarks\step8\8b-deepseek-text.json
npm run benchmark:real -- --mode=sequential --single-step --vision --warmups=3 --iterations=30 --full-uia --allow-unattended-input --out=.\benchmarks\step8\8b-deepseek-vision.json
```

Run the text and vision commands separately, with the same model, endpoint/region, allowlist, and target conditions when comparing them. Text single-step forces `mediaMode=never` and does not capture/send a JPEG; vision forces `mediaMode=always` and records media evidence. Actual provider request and command origin/route metadata are checked, so a mixed run cannot be relabeled as a clean cohort. The real CLI does **not** install `LocalCommandRouter`: local-origin latency is unmeasured, and local/unknown commands fail closed rather than entering a model aggregate.

The artifact reports `endpoint.host`/`endpoint.region`, `cohort.plannedTrials`/`completedTrials`, separate `warmupRuns` and `warmupAggregate`, and `coldStartup`. The first executed run is marked cold; with no warm-ups it remains in the measured aggregate and is marked `includedInMeasuredAggregate=true`. Warm-ups are never silently discarded, but each trial creates a fresh provider adapter, so a warm-up does not prove a reused warm provider connection.

Two metrics are deliberately separate:

- `timeToFirstCommandMs`: final intent after the initial capture → first executable parsed command. It is not provider TTFT or the provider-request-scoped `providerRequests[].timeToFirstCommandMs`.
- `finalIntentToActionMs`: final intent after the initial capture → first successful native click acknowledgement. New artifacts retain `firstActionMs` only as a compatibility alias. Acknowledgement is not verified Calculator task success.

For each metric, inspect `aggregate.timeToFirstCommand` and `aggregate.finalIntentToAction`: nearest-rank `p50Ms`/`p95Ms`, `validSamples`/`plannedTrials`, `percentileCoverage`, and `under1sPercentage`. Percentages use all planned measured trials, so failed, missing, and no-action trials are not passes; percentiles use valid samples and never override coverage. `percentileCoverage: "partial"` explicitly labels descriptive statistics over only a subset of planned trials; `"unavailable"` means no valid sample, and `"empty"` is reserved for a genuinely empty plan. `aggregate.subSecondGatePassed` is true only for a **declared, homogeneous, complete cohort** with raw provider/command and successful-model-click evidence when **both** metrics have complete planned coverage and p95 strictly `<1,000 ms`; `cohortGatePassed` exposes that eligibility separately. This does not verify application outcome. Missing/malformed/reversed clocks remain `null`, never zero. Initial capture/helper startup is excluded from these final-intent metrics but included in `totalMs` and the marked cold-start report.

The paired comparator below intentionally remains multi-step-only; do not use it to mix single-step text, vision, or local cohorts. No physical Windows/live-provider result from this new protocol exists yet.

## Real paired Calculator benchmark (Windows, DeepSeek)

The opt-in CLI uses the selected real adapter (DeepSeek or Gemini) and the Windows native driver—never the scripted model, virtual executor, coordinate clicks, or a fake-helper fallback. DeepSeek 8A runs require `AGENT_MODEL_PROVIDER=deepseek` and `AGENT_MULTI_STEP=true`; the comparator enforces strict same-provider/model/thinking/endpoint/cohort parity. Use a dedicated harmless Calculator desktop. Automation sends real input when the gates pass.

Prerequisites:

- Build the current helper on Windows with the .NET 8 SDK and record `git rev-parse HEAD` plus `git status --short`. The performance/diagnostics code was validated at `8172045743bc1a50e1856fa10542a2a9c87f983d`; a later documentation-only HEAD does not replace the required Windows rerun.
- Set `AGENT_DRY_RUN=false` explicitly, a pairing code of at least 16 characters, live provider credentials (`DEEPSEEK_API_KEY` + `DEEPSEEK_MODEL=deepseek-flash`, `DEEPSEEK_THINKING=disabled`, or Gemini credentials), `WINDOWS_AGENT_PATH`, and the exact original UIA identities in `AGENT_ALLOWED_TARGETS`.
- `--full-uia` requires exactly **34 unique allowlisted eligible targets**, a complete non-truncated snapshot, foreground title `Calculator`, and 34 prompted/eligible targets. The fake 34-element fixture does not satisfy this gate.
- Automated input requires both `AGENT_REQUIRE_APPROVAL=false` and `--allow-unattended-input`. Keep approval enabled unless you explicitly accept the risk on a dedicated test desktop.

Run these four commands from the repository root after configuring the environment above. They publish the current helper and then send **real provider requests and real native input**:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\native\WindowsAgent\build.ps1
$env:AGENT_MODEL_PROVIDER = "deepseek"
$env:AGENT_MULTI_STEP = "true"
npm run benchmark:real -- --mode=sequential --multi-step --iterations=30 --full-uia --allow-unattended-input --out=.\benchmarks\step8\8a-deepseek-sequential.json
npm run benchmark:real -- --mode=concurrent --multi-step --iterations=30 --full-uia --allow-unattended-input --out=.\benchmarks\step8\8a-deepseek-concurrent.json
npm run benchmark:compare -- .\benchmarks\step8\8a-deepseek-sequential.json .\benchmarks\step8\8a-deepseek-concurrent.json --readme=README.md --out=.\benchmarks\step8\8a-comparison.json
```

Sequential mode buffers the complete NDJSON response before execution; concurrent mode dispatches complete objects before EOF. After an explicitly acknowledged click, both re-resolve every successor by original UIA identity against a trusted fresh capture. External pre-handoff/post-action frame or intent changes—including input still queued when capture starts—foreground/target-metadata/allowlist mismatches, and missing acknowledgement reject the entire unexecuted remainder. Periodic and post-action captures are serialized; a stale poll cannot overwrite the revalidation epoch. Add `--vision` to **both** benchmark commands only for a matched vision pair. Report `finalIntentToActionMs` and total acknowledged time separately: successor capture/revalidation cost must not be hidden or removed to improve a score.

Each runner writes flushed JSON and a JSONL sidecar; warm-up records are separate JSONL records. Exit `2` means `technicalGatePassed` failed: contract, explicit acknowledgements, applicable native JPEG metadata, artifact/CLI-requested media SHA-256/route parity, artifact/CLI-requested full-UIA metadata, or declared cohort consistency. It does not include the p95 latency gate or Calculator outcome. Inspect `aggregate.latencyGatePassed` and `aggregate.subSecondGatePassed` separately; `taskSuccessVerified` remains `false` until independent labels are analyzed separately. A failed/no-action or unrun planned trial stays in the pass-rate denominator; missing/invalid samples also make the coverage-aware latency gate fail.

The comparator rejects mismatched model/prompt/target/NDJSON/media/capture/full-UIA/iteration/warm-up/cohort/metric-definition/endpoint settings and allowlist/adapter/native contracts. It also rejects duplicate, out-of-range, or extra measured/warm-up trial IDs; missing planned trials remain visible as failed coverage rather than being silently removed. Percentiles use nearest rank and are labeled `partial` with valid/planned counts when coverage is incomplete. Paired savings use only trials with finite explicit `finalIntentToActionMs` acknowledgement in both modes (legacy `firstActionMs` is only a fallback when the new field is absent); a present invalid/null new value never falls back to the alias. The planned acknowledgement and unverified-outcome denominators include unrun planned trials. `latencyGatePassed` covers `finalIntentToActionMs`: `null` only for a genuinely empty plan with no runs, `false` for malformed artifacts or incomplete/invalid planned coverage or p95 ≥1,000 ms, and `true` only with complete coverage and p95 strictly <1,000 ms. `subSecondGatePassed` additionally requires the independent TTFC gate and a declared homogeneous complete cohort with successful-model-click evidence; unbucketed/mixed-route/no-action arithmetic cannot pass it. Both are separate from technical evidence and task success. Usage deltas are marked non-exact when either side omitted usage. Requested vision without provider `mediaIncluded:true`/`route:"vision"` evidence produces a warning, not a pass.

The comparator replaces only the block between these markers. Keep exactly one ordered pair; duplicate or misordered markers fail closed. If both are absent, it appends a new block.

<!-- REAL-BENCHMARK-COMPARISON:START -->
### Real paired Calculator benchmark — DeepSeek deepseek-flash (thinking=disabled)

Generated 2026-12-22T15:12:38.114Z from the raw sequential/concurrent JSON runs.

| Metric | Sequential | Concurrent | Saved / delta |
| --- | ---: | ---: | ---: |
| p50 timeToFirstCommandMs | 604 ms | 584 ms | 20 ms / 3.311258% |
| p95 timeToFirstCommandMs | 974 ms | 929 ms | 45 ms / 4.620123% |
| <1 s timeToFirstCommandMs pass rate | 100% | 96.666667% | -3.333333 percentage points |
| Mean finalIntentToActionMs | 1019.4 ms | 825.766667 ms | 193.633333 ms / 18.994834% |
| p50 finalIntentToActionMs | 957 ms | 801 ms | 156 ms / 16.30094% |
| p95 finalIntentToActionMs | 1349 ms | 1125 ms | 224 ms / 16.604893% |
| <1 s finalIntentToActionMs pass rate | 63.333333% | 86.666667% | 23.333333 percentage points |
| Planned acknowledgements | 30/30 | 30/30 | acknowledgements only; unrun trials remain in the denominator |
| Task outcome | 0 verified / 30 unverified | 0 verified / 30 unverified | not inferred from clicks |
| Total reported tokens | 25320 | 25320 | 0 tokens |

Paired mean latency saved: **193.633333 ms / 18.994834%** across 30 paired trial(s).

> **Evidence note:** Calculator task outcomes are unverified unless independently labeled; planned native acknowledgements are not task success or wrong-click evidence.

Latency is final intent to first native acknowledgement, not verified Calculator task success. Both modes used provider=deepseek, model=deepseek-flash, thinking=disabled, imageDetail=low with the same prompt policy, target, media setting, and allowlist.
<!-- REAL-BENCHMARK-COMPARISON:END -->

## Simulated benchmark result (not real acceptance)

Measured on 2026-12-18 with Node.js 20.20.2 in the Linux workspace, seven paired trials with alternating run order:

| Final intent → first spatial action | Concurrent | Sequential |
| --- | ---: | ---: |
| Median (p50) | **886.5 ms** | **1,162.4 ms** |
| p95 | **888.2 ms** | **1,165.2 ms** |
| Median frames coalesced / trial | 27 | 0 |

**Median latency removed: 275.9 ms / 23.7%.** The scripted concurrent p95 met `< 1 s` in this environment.

Both paths use the same `ScriptedModel` and virtual executor: 600 ms think time, two structured commands with three 80 ms fragments each, 45 ms spatial execution, 30 FPS capture, and a 500 ms minimum inference-start interval. The sequential path waits for the full two-command stream; the concurrent path executes the first complete command and can cancel a stale tail. The primary metric is **final intent → first spatial action**, not task quality or total task time.

Raw runs and aggregates are in `benchmarks/latest.json`; the dashboard copy is `public/benchmark-results.json`. These deterministic timers exclude provider networks, WebRTC, real capture/STT, physical input, and model quality.

## Architecture and invariants

```text
30 FPS browser JPEG ──unordered WebRTC──┐
16 kHz PCM mic ──────ordered WebRTC─────┼──→ trusted host / four loops
typed/approved control ─ordered WebRTC──┘          │
                                                   ├──→ Deepgram streaming STT
                                                   ├──→ Gemini multimodal SSE or DeepSeek Chat Completions SSE
                                                   └──→ fenced Windows helper
```

1. **Frames are replaceable; commands are not.** Capture uses latest-only ingestion; complete commands wait in a bounded action queue.
2. **Fresh pixels do not always justify inference.** The latest frame is retained, while semantic/UI changes wake the model. Natural model completion does not cause idle inference.
3. **One active model stream.** Interim edits immediately invalidate old work; only final non-empty intent starts replacement inference.
4. **Execution is fenced and repeats are suppressed.** Commands carry frame/UI/hash/intent epochs. The host re-fences after approval; the native helper takes a fresh snapshot, hit-tests the target, and fences again before `SendInput`. A successful target cannot be clicked again under the same intent revision.
5. **Failure invalidates the whole stream epoch.** `done` ends command consumption. Stale fences, validation failures, and execution errors remove every pending successor from the same multi-step stream; later parser objects from that epoch also fail closed.
6. **Acknowledgement is explicit.** A bare executor return is not native evidence. Clicks require native `acknowledged:true` and the executor's action callback; input acknowledgement is not task-success verification. First-observed timing fields are preserved when incremental provider/engine snapshots merge, and derived durations are recomputed.
7. **Physical input is not transactional.** A final fence narrows the stale-coordinate window but cannot eliminate a simultaneous human/application change.

## File map

```text
src/engine/                    virtual contracts, four loops, queues, fencing, benchmark
src/real/RealAgentClient.ts    browser signaling, WebRTC, JPEG/PCM capture, clock sync
src/real/diagnosticsExport.ts  complete bounded JSONL records and recursive sensitive-data omission
src/components/RealAgentPanel.tsx
src/shared/realProtocol.ts     channel names, CBF1 framing, limits, control unions
src/engine/telemetry.ts        first-observed command/request timing merges and derived durations
agent/                         host, peer session, runtime, Gemini/DeepSeek/Deepgram, executors, tests
agent/realBenchmark.ts         injectable/real sequential and concurrent drivers and evidence gates
native/WindowsAgent/           .NET 8 UI Automation / SendInput helper and build script
public/pcm-worklet.js          mono 16 kHz PCM16 downsampling
benchmarks/latest.json         raw simulated benchmark runs
docs/ADAPTERS.md               real adapter details and operating constraints
docs/FINDINGS.md               engineering findings and residual risks
docs/VALIDATION.md             condition-by-condition proof status
docs/WINDOWS-RUNBOOK.md        exact Windows verification steps and pass/fail gates
scripts/real-benchmark.ts      Windows-only real CLI; writes flushed JSON + JSONL
scripts/compare-benchmarks.mjs contract validation, paired statistics, README marker replacement
scripts/summarize-diagnostics.mjs  real-only JSON latency percentiles; dry-run/JSONL excluded
```

## Safety and remaining work

Use pairing, a minimal target allowlist, explicit approval, a dedicated test desktop, and harmless targets. Do not use this prototype for credentials, payments, deletion, messaging, security changes, or unattended input. No sensitive-data redaction, human/input arbitration, durable audit log, or post-action task verification is implemented.

Before claiming completion, run the live providers and native helper on the target Windows machine; test race/backpressure/barge-in/idle behavior with real adapters; record capture age, STT endpoints, time to first token/command, queue/approval/native components, p50/p95/p99, task success, stale drops, and wrong-click rate; then compare concurrent and sequential paths using the same real model and workload.
