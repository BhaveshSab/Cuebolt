# Acceptance and validation status

**Not all original conditions are satisfied yet.** The repository now contains a tested virtual system, a tested browser↔Node dry-run path, and a cross-compiled Windows helper. It does not yet contain a validated live Windows/Gemini/Deepgram end-to-end run or evidence of real p95 < 1,000 ms.

Validation date: 2026-12-18. Environment: Node 20.20.2, Chromium 155.0.8059.12, .NET SDK 8.0.428, Linux workspace. No provider credentials or Windows desktop access were available.

## Condition checklist

| Original condition | Status | What is actually proven | What remains |
| --- | --- | --- | --- |
| Concurrent observe / listen / infer / execute | **Virtual proven; real path partial** | Eight engine tests, including fresh-UI duplicate suppression and the three-click multi-step demo; the dry-run browser command used the same engine | Live provider/native workload and race behavior |
| 30 FPS capture vs ~2 FPS inference | **Configured; hardware unproven** | Browser schedules 30 FPS; engine minimum start interval is 500 ms; fake-device JPEG/PCM smoke passed | Sustained physical capture/encode/delivery rates and provider inference rate |
| Latest-frame backpressure | **Engine proven; real network partial** | Atomic latest-only queue/coalescing tests; browser encode/send thresholds and drop counters exercised | Sustained congested WebRTC/provider measurements |
| Stale-coordinate rejection | **Virtual and fake-native proven; Windows unproven** | UI/intent/hash fencing tests; stale approval sends no fake-native click; helper has fresh snapshot/hash/hit-test/final fence | Real UI Automation trees, DPI/monitors, foreground changes, physical wrong-click rate |
| Mid-sentence instruction changes / barge-in | **Virtual and STT-state proven; audio unproven** | Intent epoch cancellation tests; Deepgram interim/final/reset/duplicate-endpoint tests | Real microphone hypotheses, endpoint timing, provider cancellation, audible barge-in |
| Idle inference control | **Virtual proven; provider cost unproven** | Static-frame test shows no inference restart after natural completion | Live idle token/request count over a representative session |
| Execute complete streamed commands | **Parser and dry-run proven; Gemini unproven** | Fragmented JSON/SSE tests; actual Chromium typed command produced one complete dry-run action | Live Gemini stream fragmentation, cancellation, multi-step quality, and exported provider stream-completion timestamps for rigorous before/after-full-stream proof |
| Gemini 3 LOW media/thinking, actionable prompt, and repeat-click guard | **Mocked request bodies and virtual engine proven; live unproven** | Exact REST field/enum tests; app-agnostic allowlist/generic-`card`, disabled/bounds filtering; fresh-UI duplicate, failed-retry, revised-intent, and multi-step regressions | Live provider acceptance, LOW/MINIMAL task quality, physical wrong-click rate, and real latency effect |
| Sequential baseline with same model | **Simulated only** | Seven paired scripted trials with alternating order and raw JSON | Same real model/workload sequential vs concurrent runs with raw per-trial components |
| Demo / repository / findings | **Present locally** | Virtual lab, Real agent tab, source, tests, README, adapter/findings docs | Record repository publication and fresh-clone verification using the repository gate |
| Real p95 < 1,000 ms | **Not demonstrated** | Only scripted concurrent p95 888.2 ms | Real p50/p95/p99 on target hardware/network, plus task success and wrong-click rate |
| Real screen, microphone, model, and native actions end to end | **Not demonstrated** | Fake Chromium devices transported JPEG/PCM; Gemini/Deepgram mocked; Windows helper cross-compiled | Credentials, physical devices, live providers, on-device native input, full-task verification |

## Final executed checks

### Node / TypeScript

- `npm run build` — passed; TypeScript and the Vite production bundle succeeded.
- `npm test` — **8/8 passed**.
- `npm run agent:test` — **18/18 passed**.
- `npm run agent:test:webrtc` with default Google STUN — **1/1 passed**; Node offer/answer and all three data channels.
- `npm run test:all` — **27/27 passed** with that default STUN configuration.
- `AGENT_TEST_STUN=off npm run agent:test:webrtc` — **failed** with the 10-second timeout while waiting for data channels to open. Usable host candidates were unavailable in this sandbox. This is a separate failed check, not included in the 27/27 default-STUN result; run it on the Windows PC and record its actual outcome.

### Actual Chromium dry-run smoke

The checked-in `scripts/smoke-real.mjs` refuses to run unless the host banner says dry-run. Browser peers were run serially.

- Typed mode: connected, one inference, one executed command, zero stale commands, one raw action timing, no browser errors.
- Latest capture mode: **26 captured / 25 encoded / 6 dropped**, **17 audio packets / 0 dropped**, one executed dry-run command, zero stale/duplicate commands, and no browser errors.
- Typed, capture, and correct-pairing exports passed recursive omission checks for ICE/TURN credential, username, pairing-code, and API-key fields. Capture also passed JPEG-byte omission.
- Pairing mode: correct code completed the browser flow; a wrong-code Node WebSocket client through Vite received `Pairing code rejected` and close code **1008**.
- All four tabs had zero horizontal overflow at 390 px in the final smoke modes.
- Raw results: `benchmarks/smoke-typed.json`, `benchmarks/smoke-capture.json`, `benchmarks/smoke-pairing.json`, `benchmarks/smoke-pairing-reject.json`, and the separate failed host-candidate check in `benchmarks/webrtc-stun-off.json`. Latest screenshots/diagnostics are in `.cache/windows-runbook-smoke-final/` in this workspace; that cache is not included in the clean source package.

These are functional dry-run checks, not latency or provider-quality benchmarks. Fake media devices are not physical hardware, and dry-run action timings are not real latency evidence.

### Windows helper

- `dotnet build native/WindowsAgent/Skydive.WindowsAgent.csproj -c Release` — **0 warnings, 0 errors** using local .NET SDK 8.0.428.
- `dotnet publish ... -r win-x64 --self-contained false` — succeeded at `native/WindowsAgent/publish/win-x64/Skydive.WindowsAgent.exe`; output inspected as a **149 KiB PE32+ x86-64** Windows executable.
- Direct source audit confirmed numeric `protocol: 1` for `ping` and the fresh-snapshot/hash/allowlist/unique-target/bounds/foreground/hit-test/final-input fences.
- **Not executed on Windows.** No claim is made about UI Automation provider compatibility, actual coordinates, permissions, native latency, or click success.

## Required path to close the remaining gates

Follow [`docs/WINDOWS-RUNBOOK.md`](WINDOWS-RUNBOOK.md) for exact commands, evidence, and pass/fail gates.

1. On a dedicated Windows 10/11 test desktop, build/publish the helper, require numeric `protocol: 1` from `ping`, inspect a harmless foreground-window snapshot, prove stale/allowlist rejection without input, and only then run a manually authorized valid-hash harmless click with visible-outcome verification.
2. Configure a strong pairing code, minimal exact target allowlist, Gemini and Deepgram credentials, and the published helper path. Keep approval enabled; use a second-device console when controlling another foreground app.
3. Run live screen/microphone/provider/native tests manually at first. Verify that input acknowledgement corresponds to the intended harmless action and record any mismatch as a wrong click.
4. Exercise static idle, continuous UI changes, capture/provider congestion, interim barge-in, final replacement, stale target movement, foreground changes, approval delay/rejection, disconnect during startup, and multi-step commands.
5. **After implementing the missing real sequential mode and provider stream-completion timestamps**, run concurrent and sequential paths against the **same live model, prompt, frame, intent, and workload**. Save raw frame ages, STT endpoints, network/model/command/queue/approval/native timings, token usage, drops, task success, and wrong clicks. The current scripted sequential benchmark cannot close this gate.
6. Calculate p50/p95/p99 from those raw runs. Only mark the latency condition satisfied if real p95 is below 1,000 ms under the agreed workload; do not substitute the scripted 888.2 ms result.

Until those steps are executed, the accurate status is **promising implemented prototype with real dry-run transport, not a completed real computer-use agent**.
