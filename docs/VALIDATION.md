# Acceptance and validation status

**The original acceptance conditions are not all satisfied.** The current tree contains a tested virtual/router engine, deterministic adapter and transport tests, a browser↔Node dry-run path, and a real sequential/concurrent CLI whose Windows/provider run remains unexecuted. The current Windows helper source compiles with the cached .NET 8 SDK (**0 warnings/errors**) but has not run on a physical Windows desktop. This is not a validated live Windows/Gemini/Deepgram computer-use agent, and the real latency target is not met by the saved evidence.

Validation checkpoint: 2026-12-18 follow-up checkout. Latest automated environment: Node 20.20.2, Linux workspace; TypeScript/build, **49/49 engine/real**, **93/93 agent**, **5/5 synthetic comparator**, **2/2 diagnostics-summarizer**, and **1/1 Node WebRTC** tests passed. The Vite build transformed **43 modules**, and the current C# Release build passed with **0 warnings/errors**. No new live provider request, physical Windows input test, physical 34-element UIA run, verified `mediaIncluded:true` run, fresh phased native measurement, or new real latency measurement was made. Fake-native and injected-driver results are correctness fixtures only.

## Condition checklist

| Original condition | Status | What is actually proven | What remains |
| --- | --- | --- | --- |
| Concurrent observe / listen / infer / execute | **Virtual proven; real path partial** | Engine race/fencing tests, local-route fallback/fresh-frame/multi-step regressions, and the scripted three-click demo | Live provider/native workload and race behavior |
| 30 FPS capture vs ~2 FPS inference | **Configured; hardware unproven** | Browser schedules 30 FPS; engine minimum provider-start interval is 500 ms; fake-device JPEG/PCM smoke passed previously | Sustained physical capture/encode/delivery rates and provider inference rate |
| Latest-frame backpressure | **Engine proven; real network partial** | Latest-only queue/coalescing tests; browser encode/send thresholds and drop counters | Sustained congested WebRTC/provider measurements |
| Stale-coordinate rejection | **Virtual and fake-native proven; Windows unproven** | UI/intent/hash fencing tests; stale approval sends no fake-native click; helper has fresh snapshot/hash/hit-test/final fence | Real UI Automation trees, DPI/monitors, foreground changes, physical wrong-click rate |
| Mid-sentence instruction changes / barge-in | **Virtual and mocked STT-state proven; audio unproven** | Intent epoch cancellation tests; Deepgram interim/final/reset/duplicate-endpoint and segment-identity tests | Real microphone hypotheses, endpoint timing, provider cancellation, audible barge-in |
| Idle inference control | **Virtual proven; provider cost unproven** | Static-frame test shows no inference restart after natural completion; post-action UI-only suppression is tested | Live idle token/request count over a representative session |
| Execute complete streamed commands | **Parser/engine and dry-run proven; Gemini unproven** | Fragmented JSON/SSE tests; incremental dispatch, post-`done` termination, acknowledged-click UIA-identity rebasing, pending/capture-time frame/intent invalidation, atomic successor drops/drop telemetry, every-exit settlement, and explicit-acknowledgement regressions; actual Chromium typed dry-run command passed previously | Live Gemini fragmentation, cancellation, multi-step quality, physical revalidation behavior, and real stream-completion/token measurements |
| Generic compact routing, adaptive media, and repeat guards | **Mocked request bodies and virtual engine proven; live unproven** | Exact compact-ID mapping, allowlist/UI/hash/intent fences, UIA metadata normalization, media gating, local fallback, duplicate and distinct-final-utterance regressions | Live provider acceptance, task quality, physical wrong-click rate, dense prompt-token flatness, and real latency effect |
| Sequential baseline with same model | **Real CLI and coverage-aware p95 gate implemented; real run unexecuted** | Injected sequential/concurrent drivers, compact-ID rebasing, capture serialization/races, metadata/foreground/allowlist/atomic-remainder failures, explicit acknowledgement/outcome separation, strict p95 <1,000 ms gate arithmetic, and synthetic comparator fixtures pass; seven older scripted trials remain simulated only | Same real model/workload sequential vs concurrent Windows/provider runs with raw JSON/JSONL, contract/media parity, complete latency coverage, and independent outcome labels |
| Demo / repository / findings | **Present locally** | Virtual lab, Real agent tab, source, tests, README, adapter/findings docs | Perform fresh-clone verification from the final committed revision and retain the real acceptance gates |
| Real p95 < 1,000 ms | **FAIL on saved evidence; new coverage-aware gate unmeasured** | Existing saved summary has four acknowledged clicks and nearest-rank p95 **1,723 ms**; runner/comparator now expose `latencyGatePassed` with complete-coverage and strict-threshold arithmetic | New representative raw runs on target hardware/network with finite first-action samples for every trial, plus task success and wrong-click labels |
| Real screen, microphone, model, and native actions end to end | **Not demonstrated to acceptance standard** | Fake Chromium devices transported JPEG/PCM; Gemini/Deepgram and native contracts are mocked, and the current native source compiles | Credentials, physical devices, live providers, on-device native input, and full-task verification |

## Latest executed automated checks

### Node / TypeScript

- `npx tsc --noEmit --pretty false` — passed for the current working tree.
- `npm run build` — passed; TypeScript and the Vite production bundle succeeded with **43 modules transformed**.
- `npm test` — **49/49 passed** (engine, streamed rebasing/invalidation, timing/native attribution, routing/perception, and diagnostic-export suites).
- `npm run agent:test` — **93/93 passed** (adapters, config, routing, HTTP/2, runtime, fake-native executor, telemetry, and injected real-benchmark suites).
- `npm run benchmark:compare:test` — **5/5 passed** using synthetic fixtures for statistics, strict p95 gate boundaries/coverage, contract/media mismatch, failed runs, usage deltas, and README markers.
- `npm run diagnostics:summary:test` — **2/2 passed** for native-phase percentiles/coverage, repeated-export deduplication, and rejection of coercible invalid latency evidence.
- `npm run agent:test:webrtc` — **1/1 passed** with default STUN for offer/answer and all three data channels; this is Node interoperability, not physical-network acceptance.
- Real CLI `--help`, comparator `--help`, and explicit dry-run refusal paths were exercised successfully.
- `/home/user/.cache/dotnet/dotnet build native/WindowsAgent/Cuebolt.WindowsAgent.csproj -c Release --nologo` — **passed with 0 warnings and 0 errors** for the current source.

Earlier checkpoints—not current validation—included `npm run test:all` **64/64 passed** at older test counts. The earlier `AGENT_TEST_STUN=off` check failed while waiting for data channels because usable host candidates were unavailable; it was not rerun for this follow-up and is not claimed fixed. Run both STUN modes on the Windows PC and record actual outcomes.

These current tests use mocked provider responses, injected drivers, and a fake native process. They do not prove provider credentials, model/region support, Priority PayGo capacity, physical input, or task quality. Native compilation is reported separately above and is not physical Windows execution.

Clock and evidence handling is fail-closed in the tested paths: negative/non-finite latency deltas remain unknown instead of becoming zero; a nonempty real-benchmark run set with any missing/invalid first-action sample fails `latencyGatePassed`; and the diagnostics summarizer rejects null/string/boolean coercion while reporting invalid samples. These are correctness checks on synthetic/fake evidence, not fresh Windows timing measurements.

### Actual Chromium dry-run smoke (earlier checkpoint)

The checked-in `scripts/smoke-real.mjs` refuses to run unless the host banner says dry-run. Browser peers were run serially.

- Typed mode connected, performed one inference and one executed dry-run command, with zero stale commands and no browser errors.
- Latest capture mode recorded **26 captured / 25 encoded / 6 dropped**, **17 audio packets / 0 dropped**, one executed dry-run command, zero stale/duplicate commands, and no browser errors.
- Typed, capture, and correct-pairing exports passed recursive omission checks for ICE/TURN credential, username, pairing-code, and API-key fields. Capture also passed JPEG-byte omission.
- Pairing mode accepted the correct code and rejected a wrong code through the Vite proxy.
- Raw results remain in `benchmarks/smoke-*.json`. These are functional dry-run checks, not latency or provider-quality benchmarks; fake media devices are not physical hardware.

### Windows helper

- `/home/user/.cache/dotnet/dotnet build native/WindowsAgent/Cuebolt.WindowsAgent.csproj -c Release --nologo` — **0 warnings, 0 errors** for the current source. The first attempt exposed a missing `System.IO` import in `ScreenCapture.cs`; that was fixed and the build was rerun successfully.
- Direct source audit and fake-native contract tests cover numeric `protocol: 1`, compact-ID-to-original-UIA mapping, string `compactId` wire format, coordinate-click rejection, explicit `acknowledged:true`, and fresh-snapshot/hash/allowlist/unique-target/bounds/foreground/hit-test/final-input fences.
- **Not executed on Windows.** No claim is made about UI Automation provider compatibility, actual coordinates, permissions, native latency, modal ancestry, physical 34-element traversal, or click success. The current source is compiled but has not been published to or physically tested on a Windows desktop.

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

## Native latency attribution — instrumented, not yet measured on Windows

Fresh action rows and `npm run diagnostics:summary -- ./benchmarks/diagnostics --out ./benchmarks/real-concurrent-summary.json` now retain/report these phases with per-phase sample counts and nearest-rank percentiles:

| Field | Meaning | Boundary / caveat |
| --- | --- | --- |
| `hostPreNativeMs` | `nativeCallStartAt − executorReceivedAt` | Host validation, approval wait, and target resolution; `approvalMs` is a subset, not an extra term to add again. |
| `nativeSnapshotMs` / `nativeValidationMs` / `nativeSendInputMs` | Helper `Stopwatch` phases | Fresh UIA snapshot, hit-test/fences, and `SendInput`; all safety checks remain enabled. |
| `nativeTotalMs` | Helper click `Stopwatch` total | Includes setup beyond the three named phases and stops before JSON serialization/`WriteAsync`; do not expect it to equal their sum. |
| `nativeRoundTripMs` | Host monotonic request/response duration | Wall-clock `nativeCallStartAt`/`nativeCallReturnAt` remain correlation timestamps only; merges preserve a real monotonic duration and leave it unknown when older/incomplete snapshots omit it—never a wall-clock substitute. |
| `nativeRoundTripResidualMs` | `nativeRoundTripMs − nativeTotalMs` | Approximate IPC, JSON serialization/write, and scheduling residual—not pure network time. Missing or negative intervals stay unknown. |
| `hostResponseToAckMs` | `executorAckAt − nativeCallReturnAt` | Host response processing and explicit callback scheduling after helper response receipt. |
| `ackSentAt` | Helper-reported diagnostic | Current source timestamps immediately before `WriteAsync`; older helpers may substitute post-`SendInput` `acknowledgedAt`. It does not prove flush or host receipt. |

The fake-native **1.25/0.5/0.25/2 ms** phase values are synthetic contract fixtures, not physical measurements. No fresh phased Windows export exists. Larger UIA traversal bounds, mixed helper binaries, and sequential stdin/polling are profiling hypotheses only; the current evidence does not attribute the historical additional latency to any of them, and no fence was removed as a performance fix.

For the real paired CLI/comparator, `latencyGatePassed` is **`null`** only for zero trials, **`false`** when any trial lacks a finite nonnegative first-action sample or nearest-rank p95 is **≥1,000 ms**, and **`true`** only when every trial has a finite first-action acknowledgement and p95 is strictly **<1,000 ms**. This gate is separate from technical/evidence status and independent task-success/wrong-click labels. First-action and total acknowledged time must both be reported so post-action capture/revalidation cost is visible.

## Required path to close the remaining gates

Follow [`docs/WINDOWS-RUNBOOK.md`](WINDOWS-RUNBOOK.md) for exact commands, evidence, and pass/fail gates.

1. On a dedicated Windows 10/11 test desktop, build/publish the current helper, require numeric `protocol: 1` from `ping`, inspect a harmless foreground-window snapshot, prove stale/allowlist rejection without input, and only then run a manually authorized valid-hash harmless click with visible-outcome verification.
2. Configure a strong pairing code, minimal exact target allowlist, Gemini and Deepgram credentials, and the published helper path. Keep approval enabled; use a second-device console when controlling another foreground app.
3. Run live screen/microphone/provider/native tests manually at first. Verify that input acknowledgement corresponds to the intended harmless action and record any mismatch as a wrong click.
4. Exercise static idle, continuous UI changes, capture/provider congestion, interim barge-in, final replacement, identical repeated final utterances, stale target movement, foreground changes, approval delay/rejection, disconnect during startup, duplicate/drop/queue-full paths, and multi-step commands.
5. Run the section 8A real CLI concurrent and sequential paths against the **same live model, prompt, frame, intent, workload, and contract**. Save raw JSON/JSONL frame ages, STT endpoints, network/model/command/queue/approval/native timings, provider stream completion and token usage, media hashes, drops, independent task success, and wrong clicks. Scripted benchmarks and injected fixtures cannot close this gate.
6. Calculate p50/p95/p99 from those raw runs. Only mark the latency condition satisfied when every trial has a finite first-action sample and real nearest-rank p95 is strictly below 1,000 ms under the agreed workload (`latencyGatePassed === true`). Also close the remaining measured gates: sustained FPS, dense prompt-token flatness, local actions <80 ms, Gemini-routed p95 <1,000 ms, thoughts `0`, candidates `<=30`, duplicates `0`, manual task outcomes, and fresh-clone verification.

Until those steps are executed, the accurate status is **implemented prototype with substantial mocked/virtual coverage, not a completed real computer-use agent**.
