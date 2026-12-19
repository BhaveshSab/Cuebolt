# Acceptance and validation status

**The original acceptance conditions are not all satisfied.** The current tree contains a tested virtual/router engine, deterministic adapter and transport tests, a browser↔Node dry-run path, and a cross-compiled Windows helper. It is not a validated live Windows/Gemini/Deepgram computer-use agent, and the real latency target is not met by the saved evidence.

Validation checkpoint: 2026-12-18. Environment for the latest automated run: Node 20.20.2, Linux workspace, .NET SDK 8.0.428. No new live provider request, physical Windows input test, or new real latency measurement was made in this continuation.

## Condition checklist

| Original condition | Status | What is actually proven | What remains |
| --- | --- | --- | --- |
| Concurrent observe / listen / infer / execute | **Virtual proven; real path partial** | Engine race/fencing tests, local-route fallback/fresh-frame/multi-step regressions, and the scripted three-click demo | Live provider/native workload and race behavior |
| 30 FPS capture vs ~2 FPS inference | **Configured; hardware unproven** | Browser schedules 30 FPS; engine minimum provider-start interval is 500 ms; fake-device JPEG/PCM smoke passed previously | Sustained physical capture/encode/delivery rates and provider inference rate |
| Latest-frame backpressure | **Engine proven; real network partial** | Latest-only queue/coalescing tests; browser encode/send thresholds and drop counters | Sustained congested WebRTC/provider measurements |
| Stale-coordinate rejection | **Virtual and fake-native proven; Windows unproven** | UI/intent/hash fencing tests; stale approval sends no fake-native click; helper has fresh snapshot/hash/hit-test/final fence | Real UI Automation trees, DPI/monitors, foreground changes, physical wrong-click rate |
| Mid-sentence instruction changes / barge-in | **Virtual and mocked STT-state proven; audio unproven** | Intent epoch cancellation tests; Deepgram interim/final/reset/duplicate-endpoint and segment-identity tests | Real microphone hypotheses, endpoint timing, provider cancellation, audible barge-in |
| Idle inference control | **Virtual proven; provider cost unproven** | Static-frame test shows no inference restart after natural completion; post-action UI-only suppression is tested | Live idle token/request count over a representative session |
| Execute complete streamed commands | **Parser and dry-run proven; Gemini unproven** | Fragmented JSON/SSE tests; complete commands are dispatched before stream EOF; actual Chromium typed dry-run command passed previously | Live Gemini fragmentation, cancellation, multi-step quality, and real stream-completion/token measurements |
| Generic compact routing, adaptive media, and repeat guards | **Mocked request bodies and virtual engine proven; live unproven** | Exact compact-ID mapping, allowlist/UI/hash/intent fences, UIA metadata normalization, media gating, local fallback, duplicate and distinct-final-utterance regressions | Live provider acceptance, task quality, physical wrong-click rate, dense prompt-token flatness, and real latency effect |
| Sequential baseline with same model | **Simulated only** | Seven paired scripted trials with alternating order and raw JSON | Same real model/workload sequential vs concurrent runs with raw per-trial components |
| Demo / repository / findings | **Present locally** | Virtual lab, Real agent tab, source, tests, README, adapter/findings docs | Perform fresh-clone verification from the final committed revision and retain the real acceptance gates |
| Real p95 < 1,000 ms | **FAIL on saved evidence; new refactor unmeasured** | Existing saved summary has four acknowledged clicks and nearest-rank p95 **1,723 ms** | New representative raw runs on target hardware/network, plus task success and wrong-click labels |
| Real screen, microphone, model, and native actions end to end | **Not demonstrated to acceptance standard** | Fake Chromium devices transported JPEG/PCM; Gemini/Deepgram and native contracts are mocked or cross-compiled | Credentials, physical devices, live providers, on-device native input, and full-task verification |

## Latest executed automated checks

### Node / TypeScript

- `npm run build` — passed; TypeScript and the Vite production bundle succeeded.
- `npm test` — **22/22 passed** (engine, live routing, and perception suites).
- `npm run agent:test` — **41/41 passed** (adapters, config, routing, HTTP/2, runtime, and fake-native executor suites).
- `npm run agent:test:webrtc` with default Google STUN — **1/1 passed**; Node offer/answer and all three data channels.
- `npm run test:all` — **64/64 passed** with that default STUN configuration: 22 engine + 41 agent + 1 WebRTC.
- `git diff --check` — passed.

The earlier `AGENT_TEST_STUN=off` check failed while waiting for data channels because usable host candidates were unavailable in this sandbox. That is a separate failed environmental check, not included in the 64/64 default-STUN result; run it on the Windows PC and record its actual outcome.

These tests use mocked provider responses and a fake native process except for the Node WebRTC integration test. They do not prove provider credentials, model/region support, Priority PayGo capacity, physical input, or task quality.

### Actual Chromium dry-run smoke (earlier checkpoint)

The checked-in `scripts/smoke-real.mjs` refuses to run unless the host banner says dry-run. Browser peers were run serially.

- Typed mode connected, performed one inference and one executed dry-run command, with zero stale commands and no browser errors.
- Latest capture mode recorded **26 captured / 25 encoded / 6 dropped**, **17 audio packets / 0 dropped**, one executed dry-run command, zero stale/duplicate commands, and no browser errors.
- Typed, capture, and correct-pairing exports passed recursive omission checks for ICE/TURN credential, username, pairing-code, and API-key fields. Capture also passed JPEG-byte omission.
- Pairing mode accepted the correct code and rejected a wrong code through the Vite proxy.
- Raw results remain in `benchmarks/smoke-*.json`. These are functional dry-run checks, not latency or provider-quality benchmarks; fake media devices are not physical hardware.

### Windows helper

- `/home/user/.cache/dotnet/dotnet build native/WindowsAgent/Skydive.WindowsAgent.csproj -c Release` — **0 warnings, 0 errors** at the latest checkpoint.
- Direct source audit and fake-native contract tests cover numeric `protocol: 1`, compact-ID-to-original-UIA mapping, string `compactId` wire format, coordinate-click rejection, and fresh-snapshot/hash/allowlist/unique-target/bounds/foreground/hit-test/final-input fences.
- **Not executed on Windows.** No claim is made about UI Automation provider compatibility, actual coordinates, permissions, native latency, modal ancestry, or click success. The latest source has not been re-published or physically tested after these edits.

## Saved real-latency evidence — target fails

The existing ignored summary at `.cache/latency-check-summary.json` analyzes one earlier live-mode export. It is not a new measurement of the current refactor.

| Metric | Result |
| --- | ---: |
| Acknowledged click samples | 4 |
| Samples (ms) | 799, 928, 1370, 1723 |
| Nearest-rank p50 | 928 ms |
| Nearest-rank p95 / p99 / max | 1,723 ms |
| Mean | 1,205 ms |
| Frame transport p95 (per-file) | 22.5 ms |
| p95 < 1,000 ms | **false** |

The saved total/intent→command/command→ack decomposition is **928/859/69**, **799/737/62**, **1723/1665/58**, and **1370/1313/57 ms**. Only four acknowledged clicks are present; application outcomes are unverified and require manual labeling. Input acknowledgement is not task success, and four same-target acknowledgements are not a representative quality sample. The summary does not provide the required same-model sequential baseline.

## Required path to close the remaining gates

Follow [`docs/WINDOWS-RUNBOOK.md`](WINDOWS-RUNBOOK.md) for exact commands, evidence, and pass/fail gates.

1. On a dedicated Windows 10/11 test desktop, build/publish the current helper, require numeric `protocol: 1` from `ping`, inspect a harmless foreground-window snapshot, prove stale/allowlist rejection without input, and only then run a manually authorized valid-hash harmless click with visible-outcome verification.
2. Configure a strong pairing code, minimal exact target allowlist, Gemini and Deepgram credentials, and the published helper path. Keep approval enabled; use a second-device console when controlling another foreground app.
3. Run live screen/microphone/provider/native tests manually at first. Verify that input acknowledgement corresponds to the intended harmless action and record any mismatch as a wrong click.
4. Exercise static idle, continuous UI changes, capture/provider congestion, interim barge-in, final replacement, identical repeated final utterances, stale target movement, foreground changes, approval delay/rejection, disconnect during startup, duplicate/drop/queue-full paths, and multi-step commands.
5. Run concurrent and sequential paths against the **same live model, prompt, frame, intent, and workload**. Save raw frame ages, STT endpoints, network/model/command/queue/approval/native timings, provider stream completion and token usage, drops, task success, and wrong clicks. The scripted sequential benchmark cannot close this gate.
6. Calculate p50/p95/p99 from those raw runs. Only mark the latency condition satisfied if real p95 is below 1,000 ms under the agreed workload. Also close the remaining measured gates: sustained FPS, dense prompt-token flatness, local actions <80 ms, Gemini-routed p95 <1,000 ms, thoughts `0`, candidates `<=30`, duplicates `0`, manual task outcomes, and fresh-clone verification.

Until those steps are executed, the accurate status is **implemented prototype with substantial mocked/virtual coverage, not a completed real computer-use agent**.
