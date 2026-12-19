# Cuebolt — Operation Theater

A concurrent computer-use agent prototype with four independent async loops—**observe, listen, infer, execute**—plus latest-frame backpressure, intent/UI fencing, a virtual demo, and a real-adapter path using a browser console, trusted local WebRTC host, Gemini, Deepgram, and a Windows UI Automation helper.

> **Current boundary:** the virtual/router orchestration, deterministic adapters, HTTP/2 transport tests, and browser↔Node dry-run transport are executable and tested. The Windows helper cross-compiles, but has not run on a Windows desktop. Live provider acceptance, physical devices, native input, and task quality remain unvalidated. The saved real-evidence summary has p95 **1,723 ms**, so the real p95 < 1,000 ms gate is **failing**, not merely unmeasured; the current refactor has no new real latency measurement. The simulated benchmark is not evidence of real-world latency.
>
> See [`docs/VALIDATION.md`](docs/VALIDATION.md) for the condition-by-condition acceptance checklist and [`docs/WINDOWS-RUNBOOK.md`](docs/WINDOWS-RUNBOOK.md) for the step-by-step PC verification procedure.

## Validation matrix

| Path | State | Evidence |
| --- | --- | --- |
| Four-loop engine, local routing, and perception | Working in virtual/mocked tests | **22/22** engine/routing/perception tests, including fencing, asynchronous and queue-drop fallback, fresh-frame multi-step, duplicate, and repeated-final-utterance cases |
| Sequential vs concurrent harness | Working, simulated | 7 paired raw trials in `benchmarks/latest.json` |
| Protocol/provider/executor adapters | Implemented; deterministic tests pass | **41/41** agent tests, including mocked Gemini/Vertex request bodies, successful-stream timestamp semantics, early-body cancellation, Deepgram segment identity, HTTP/2 races, config boundaries, direct executor fencing, and runtime snapshot/session races |
| Node↔Node WebRTC | Default STUN works in the sandbox; host-candidate-only mode failed here | **1/1** offer/answer plus JPEG, PCM, and control channels with STUN; `AGENT_TEST_STUN=off` timed out |
| Chromium→Vite proxy→Node host | Working in dry-run at the earlier smoke checkpoint | Real browser signaling, WebRTC, typed instruction, complete command, dry-run action receipt |
| Chromium screen/microphone capture | Transport tested with Chromium fake devices | JPEG and 16 kHz PCM observed; drop counters exercised; no browser errors |
| Windows UI Automation / `SendInput` helper | Source builds; **unrun on Windows** | Latest .NET Release build succeeded with 0 warnings/errors; no physical input claim |
| Live Gemini + Deepgram + physical hardware + native click | **Not validated to acceptance standard** | Mocked/cross-compiled checks only in this continuation; manual Windows/provider gates remain |
| Real p50/p95/p99 and wrong-click rate | **Saved latency evidence fails; quality unlabeled** | Four earlier acknowledged clicks: p50 928 ms, p95/p99 1,723 ms; new representative runs and manual outcome labels required |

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
   GEMINI_API_KEY=...
   GEMINI_MODEL=choose-a-current-fast-multimodal-model
   DEEPGRAM_API_KEY=...
   WINDOWS_AGENT_PATH=C:\cuebolt\native\WindowsAgent\publish\win-x64\Cuebolt.WindowsAgent.exe
   AGENT_ALLOWED_TARGETS=harmless-button
   AGENT_REQUIRE_APPROVAL=true
   ```

   Target ids are exact and case-sensitive: UI Automation `AutomationId`, or `name:<Name>` when no AutomationId exists. Inspect a snapshot before allowlisting. Live startup refuses weak/missing pairing, missing provider configuration, a helper protocol failure, an empty allowlist, or missing real capture. It then waits for a stable snapshot of the actual target foreground window; spatial input remains disabled while the snapshot is missing, incomplete, or failing.

4. Run `npm run build` and `npm run agent:host`, then open `http://127.0.0.1:8787` and select **Real agent**. Alternatively use the Vite proxy during development. After **Share screen + mic**, switch to the harmless target window and wait until the console shows **Native: ready** before speaking. The helper is pinged at startup, but frames and spatial input are held until that target snapshot is stable. Early audio/typed intent is dropped rather than queued, and a late snapshot from a disconnected session cannot unlock its replacement.

The current live executor accepts only **allowlisted id-based click, wait, and screenshot** commands. Typing, keys, hotkeys, scrolling, double-click, right-click, shell execution, and arbitrary/coordinate clicks are rejected at execution even if the diagnostic parser can represent them. Gemini calls use streaming HTTP/SSE with a persistent HTTP/2 pool by default (fetch is configurable); Deepgram uses a persistent streaming WebSocket. Optional Gemini `cachedContent` must already exist—the host does not create or manage a cache.

### Gemini 3 prompt/latency controls

When an image is actually attached, Gemini 3 requests default to `generationConfig.mediaResolution: "MEDIA_RESOLUTION_LOW"`; dense UIA-first requests can remain text-only, while sparse scenes, generic visual cues, or `need_vision` can select the downscaled image route. Thinking uses `thinkingLevel`, never `thinkingBudget`: supported models default to `MINIMAL`, documented models without `MINIMAL` use `LOW`, and unknown Gemini 3 aliases receive no automatic thinking field. Older models retain optional `thinkingBudget`. `GEMINI_THINKING_LEVEL` and `GEMINI_MEDIA_RESOLUTION` provide explicit overrides; the thinking-level override is accepted only for Gemini 3.x models. Exact `gemini-3.5-flash-lite` (including an optional `models/` prefix, case-insensitively) defaults to **48** output tokens and is capped at **64**; other models retain **512** default/maximum. Unset or blank `GEMINI_MAX_OUTPUT_TOKENS` defers to those adapter defaults. See [`docs/ADAPTERS.md`](docs/ADAPTERS.md) for the capability table and Vertex configuration.

For every app, live prompt targets are bounded, ranked `compactId|kind|label` lines intersected with `AGENT_ALLOWED_TARGETS` by their original UIA identity and filtered for enabled state, positive bounds, and generic interactive metadata. Live compact frames omit raw coordinates, center points, bounds, and native IDs from the prompt; legacy/adapter-only scenes without compact IDs can still use their exact legacy IDs. Compact IDs are local to a hashed native snapshot; the trusted host maps them back to the exact original UIA identity, and the native helper independently rechecks the allowlist, hash, foreground, bounds, hit test, and intent fence. Real structural/noninteractive metadata fails closed; the legacy generic-`card` fallback is limited to scenes without real UIA metadata and an exact allowlist. Adapter-only scenes without a live allowlist retain the narrow `button`/`toggle` capability filter. UI Automation—not pixel OCR—resolves the final click target. After a successful click, the engine suppresses another click to that target within the same intent revision and increments `commandsDuplicate`. A fresh semantic frame can dispatch a different local next step; a failed/dropped local attempt wakes one provider fallback instead of looping forever. Distinct accepted final utterance IDs allow an intentional same-text repeat, while repeated IDs/provider segment retries remain suppressed.

These are payload/orchestration changes, **not measured real-world latency or quality results**. Vertex configuration supports the documented global, US/EU `.rep.` multi-region, and standard `REGION-aiplatform.googleapis.com` hosts with publisher-model paths and OAuth bearer auth; Priority PayGo is opt-in and restricted to recognized official Vertex origins. AI Studio regional hostnames are not guessed—use an explicit `GEMINI_BASE_URL` after verifying the provider documentation. Mocked URL/header tests do not prove credentials, regional model support, Priority capacity, exact-target selection, task success, or wrong-click rate; validate those on the Windows PC and use the overrides to raise resolution/thinking if quality regresses.

### Foreground and approval constraint

The native helper intentionally targets only the **foreground** window. On one PC, focusing the browser to approve an action can change the foreground hash and correctly produce a stale drop. Use a second-device browser console for approved control of another app. `AGENT_REQUIRE_APPROVAL=false` is available only for a controlled demo where the operator accepts the risk and keeps the intended target foregrounded.

## Tests and builds

```bash
npm run build                 # TypeScript + Vite production bundle
npm test                      # 22 engine/live-routing/perception tests
npm run agent:test            # 41 deterministic adapter/config/transport/runtime tests
npm run agent:test:webrtc     # 1 network-dependent Node WebRTC integration test
npm run test:all              # 64 tests with the default STUN configuration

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

In **Real agent**, select **Export diagnostics** after each trial. Save the files in a separate directory such as `benchmarks/diagnostics`. Exports omit JPEG bytes, pairing/API keys, and ICE/TURN credentials, but can contain transcripts/UI text—store them securely.

```powershell
npm run diagnostics:summary -- ./benchmarks/diagnostics --out ./benchmarks/real-concurrent-summary.json
```

The summarizer always excludes dry-run/unknown-mode files, deduplicates repeated action exports, and calculates nearest-rank p50/p95/p99 for successful click acknowledgements. `finalIntentToActionMs` means **host receipt of final intent → executor acknowledgement**, not speech start or verified task completion. Frame-transport samples are reported per file because cumulative exports cannot be pooled safely. Input acknowledgement is not task success, and this command does not provide the still-required same-model real sequential baseline.

The existing ignored `.cache/latency-check-summary.json` is earlier live-mode evidence, not a new run of this refactor: four acknowledged clicks `[799, 928, 1370, 1723]` produce p50 **928 ms**, p95/p99 **1,723 ms**, mean **1,205 ms**, and `targetUnder1000Ms: false`; per-file frame transport p95 is **22.5 ms**. Application outcomes and wrong-click labels are unverified, so this is both a failing latency gate and an insufficient quality sample.

## Simulated benchmark result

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
                                                   ├──→ Gemini multimodal SSE
                                                   └──→ fenced Windows helper
```

1. **Frames are replaceable; commands are not.** Capture uses latest-only ingestion; complete commands wait in a bounded action queue.
2. **Fresh pixels do not always justify inference.** The latest frame is retained, while semantic/UI changes wake the model. Natural model completion does not cause idle inference.
3. **One active model stream.** Interim edits immediately invalidate old work; only final non-empty intent starts replacement inference.
4. **Execution is fenced and repeats are suppressed.** Commands carry frame/UI/hash/intent epochs. The host re-fences after approval; the native helper takes a fresh snapshot, hit-tests the target, and fences again before `SendInput`. A successful target cannot be clicked again under the same intent revision.
5. **Failure is explicit.** Capture/audio drops, stale/duplicate/invalid commands, provider errors, and native acknowledgements are observable. Input acknowledgement is not task-success verification.
6. **Physical input is not transactional.** A final fence narrows the stale-coordinate window but cannot eliminate a simultaneous human/application change.

## File map

```text
src/engine/                    virtual contracts, four loops, queues, fencing, benchmark
src/real/RealAgentClient.ts    browser signaling, WebRTC, JPEG/PCM capture, clock sync
src/components/RealAgentPanel.tsx
src/shared/realProtocol.ts     channel names, CBF1 framing, limits, control unions
agent/                         host, peer session, runtime, Gemini/Deepgram, executors, tests
native/WindowsAgent/           .NET 8 UI Automation / SendInput helper and build script
public/pcm-worklet.js          mono 16 kHz PCM16 downsampling
benchmarks/latest.json         raw simulated benchmark runs
docs/ADAPTERS.md               real adapter details and operating constraints
docs/FINDINGS.md               engineering findings and residual risks
docs/VALIDATION.md             condition-by-condition proof status
docs/WINDOWS-RUNBOOK.md        exact Windows verification steps and pass/fail gates
scripts/summarize-diagnostics.mjs  real-only latency percentiles; dry-run excluded
```

## Safety and remaining work

Use pairing, a minimal target allowlist, explicit approval, a dedicated test desktop, and harmless targets. Do not use this prototype for credentials, payments, deletion, messaging, security changes, or unattended input. No sensitive-data redaction, human/input arbitration, durable audit log, or post-action task verification is implemented.

Before claiming completion, run the live providers and native helper on the target Windows machine; test race/backpressure/barge-in/idle behavior with real adapters; record capture age, STT endpoints, time to first token/command, queue/approval/native components, p50/p95/p99, task success, stale drops, and wrong-click rate; then compare concurrent and sequential paths using the same real model and workload.
