# Acceptance and validation status

**The original acceptance conditions are not all satisfied.** The current tree contains a tested virtual/router engine, deterministic adapter and transport tests, a browser↔Node dry-run path, and a real sequential/concurrent CLI whose Windows/provider run remains unexecuted. The current Windows helper source compiles with the cached .NET 8 SDK (**0 warnings/errors**) but has not run on a physical Windows desktop. This is not a validated live Windows/Gemini/Deepgram computer-use agent, and the real latency target is not met by the saved evidence.

Validation checkpoint: 2026-12-21 performance/diagnostics code revision `8172045743bc1a50e1856fa10542a2a9c87f983d`. Historical automated environment at that revision: Node 20.20.2, Linux workspace; TypeScript/build, **50/50 engine/real**, **97/97 agent**, **5/5 synthetic comparator**, **2/2 diagnostics-summarizer**, and **1/1 Node WebRTC** tests passed. The Vite build transformed **43 modules**, and the C# Release build passed with **0 warnings/errors**. No new live provider request, physical Windows input test, physical cache-equivalence/paired snapshot or 34-element UIA run, verified `mediaIncluded:true` run, fresh phased native measurement, performance comparison, or new real latency measurement was made. CLI help/dry-run refusal paths were not rerun in that historical pass; the follow-up checks are listed below. Fake-native and injected-driver results are correctness fixtures only; a later documentation HEAD does not change the named code revision.

Published benchmark-hardening code revision `436828ce65afef9bc634fe2e96d2ac24a2dd9bfe` (Linux/mock validation): TypeScript, **50/50 engine/real**, **106/106 agent**, **8/8 comparator**, **2/2 diagnostics-summarizer**, **1/1 Node WebRTC**, the **43-module** production build, and native Release compilation with **0 warnings/errors** passed before the code push. The new tests cover explicit single-step operation, declared warm-ups/cold startup, planned-versus-completed coverage, independent TTFC/final-intent metrics, route/origin/endpoint and no-action cohort rejection, duplicate/extra/out-of-range trial IDs, partial-percentile labeling, planned outcome denominators, and Vertex hostname/location conflicts. These are not physical Windows, live-provider, Vertex/Priority, or paired-performance results; record the actual HEAD/status and rerun on Windows, including after later documentation-only commits.

## Condition checklist

| Original condition | Status | What is actually proven | What remains |
| --- | --- | --- | --- |
| Concurrent observe / listen / infer / execute | **Virtual proven; real path partial** | Engine race/fencing tests, local-route fallback/fresh-frame/multi-step regressions, and the scripted three-click demo | Live provider/native workload and race behavior |
| 30 FPS capture vs ~2 FPS inference | **Configured; hardware unproven** | Browser schedules 30 FPS; engine minimum provider-start interval is 500 ms; fake-device JPEG/PCM smoke passed previously | Sustained physical capture/encode/delivery rates and provider inference rate |
| Latest-frame backpressure | **Engine proven; real network partial** | Latest-only queue/coalescing tests; browser encode/send thresholds and drop counters | Sustained congested WebRTC/provider measurements |
| Stale-coordinate rejection | **Virtual and fake-native proven; Windows unproven** | UI/intent/hash fencing tests; stale approval sends no fake-native click; helper has fresh snapshot/hash/hit-test/final fence. Metadata batching leaves Click/hash/modal/traversal methods structurally unchanged, and deferred polling regressions prove stale-read suppression | Real UI Automation trees, old/new cache/hash/modal/truncation parity, DPI/monitors, foreground changes, physical wrong-click rate |
| Mid-sentence instruction changes / barge-in | **Virtual and mocked STT-state proven; audio unproven** | Intent epoch cancellation tests; Deepgram interim/final/reset/duplicate-endpoint and segment-identity tests | Real microphone hypotheses, endpoint timing, provider cancellation, audible barge-in |
| Idle inference control | **Virtual proven; provider cost unproven** | Static-frame test shows no inference restart after natural completion; post-action UI-only suppression is tested | Live idle token/request count over a representative session |
| Execute complete streamed commands | **Parser/engine and dry-run proven; Gemini unproven** | Fragmented JSON/SSE tests; incremental dispatch, post-`done` termination, acknowledged-click UIA-identity rebasing, pending/capture-time frame/intent invalidation, atomic successor drops/drop telemetry, every-exit settlement, and explicit-acknowledgement regressions; actual Chromium typed dry-run command passed previously | Live Gemini fragmentation, cancellation, multi-step quality, physical revalidation behavior, and real stream-completion/token measurements |
| Generic compact routing, adaptive media, and repeat guards | **Mocked request bodies and virtual engine proven; live unproven** | Exact compact-ID mapping, allowlist/UI/hash/intent fences, UIA metadata normalization, media gating, local fallback, duplicate and distinct-final-utterance regressions | Live provider acceptance, task quality, physical wrong-click rate, dense prompt-token flatness, and real latency effect |
| Sequential baseline with same model | **Real CLI and coverage-aware gates implemented; real runs unexecuted** | Injected sequential/concurrent drivers, single-step/warm-up/coverage/cohort regressions, compact-ID rebasing, capture serialization/races, metadata/foreground/allowlist/atomic-remainder failures, explicit acknowledgement/outcome separation, strict p95 arithmetic, and synthetic comparator fixtures pass; seven older scripted trials remain simulated only | Same real model/workload sequential vs concurrent multi-step Windows/provider runs, plus separate 20–30-trial single-step text/vision cohorts, raw JSON/JSONL, contract/media parity, complete latency coverage, and independent outcome labels |
| Demo / repository / findings | **Present locally** | Virtual lab, Real agent tab, source, tests, README, adapter/findings docs | Perform fresh-clone verification from the final committed revision and retain the real acceptance gates |
| Real p95 < 1,000 ms | **FAIL on saved evidence; new two-metric protocol unmeasured** | Existing saved summary has four acknowledged clicks and nearest-rank p95 **1,723 ms**; runner/comparator expose separate TTFC/final-intent summaries, planned-coverage accounting, and strict-threshold gates | New representative 20–30-trial raw runs on target hardware/network with finite samples for every planned trial, both p95 gates, plus independent task success and wrong-click labels |
| Real screen, microphone, model, and native actions end to end | **Not demonstrated to acceptance standard** | Fake Chromium devices transported JPEG/PCM; Gemini/Deepgram and native contracts are mocked, and the current native source compiles | Credentials, physical devices, live providers, on-device native input, and full-task verification |

## Latest executed automated checks

### Node / TypeScript — published and historical checkpoints

- Published code `436828c…` — `npx tsc -b --pretty false`, `npm test` **50/50**, `npm run agent:test` **106/106**, `npm run benchmark:compare:test` **8/8**, `npm run diagnostics:summary:test` **2/2**, `npm run agent:test:webrtc` **1/1**, `npm run build` (**43 modules**), and native Release compilation (**0 warnings/errors**) passed before the push. These are Linux/mock/cross-compilation correctness results for the benchmark changes, not a new real latency measurement.
- Historical `8172045…` checkpoint — `npx tsc -b --pretty false` passed for validated code revision `8172045743bc1a50e1856fa10542a2a9c87f983d`.
- Historical `8172045…` — `npm run build` passed; TypeScript and the Vite production bundle succeeded with **43 modules transformed**.
- Historical `8172045…` — `npm test` **50/50 passed** (engine, streamed rebasing/invalidation, timing/native attribution, routing/perception, and diagnostic-export suites).
- Historical `8172045…` — `npm run agent:test` **97/97 passed** (adapters, config, routing, HTTP/2, runtime polling/session races, fake-native executor/IPC, telemetry, and injected real-benchmark suites).
- Historical `8172045…` — `npm run benchmark:compare:test` **5/5 passed** using synthetic fixtures for statistics, strict p95 gate boundaries/coverage, contract/media mismatch, failed runs, usage deltas, and README markers.
- Historical `8172045…` — `npm run diagnostics:summary:test` **2/2 passed** for native-phase percentiles/coverage, repeated-export deduplication, and rejection of coercible invalid latency evidence.
- Historical `8172045…` — `npm run agent:test:webrtc` **1/1 passed** with default STUN for offer/answer and all three data channels; this is Node interoperability, not physical-network acceptance.
- Published code `436828c…` — real CLI `--help`, comparator `--help`, concurrent `--single-step` rejection (exit 1), and sequential single-step explicit dry-run refusal (exit 1) were rerun successfully with dotenv disabled and `AGENT_DRY_RUN=true`. No native helper, provider request, or OS input was invoked. Earlier CLI refusal evidence at `9992c8880f0eafeed1ec353557f66be0a053835e` remains historical.
- Published code `436828c…` — the explicit-acknowledgement sequential/concurrent regression passed five focused repetitions. The earlier intermittent `deferredCommands` failure did not reproduce, but its cause is not established and is not claimed to be a proven flake.
- Historical `8172045…` — `/home/user/.cache/dotnet/dotnet build native/WindowsAgent/Cuebolt.WindowsAgent.csproj -c Release --no-restore` **passed with 0 warnings and 0 errors**.

Earlier checkpoints—not current validation—included `npm run test:all` **64/64 passed** at older test counts. The earlier `AGENT_TEST_STUN=off` check failed while waiting for data channels because usable host candidates were unavailable; it was not rerun for this follow-up and is not claimed fixed. Run both STUN modes on the Windows PC and record actual outcomes.

These current tests use mocked provider responses, injected drivers, and a fake native process. They do not prove provider credentials, model/region support, Priority PayGo capacity, physical input, or task quality. Native compilation is reported separately above and is not physical Windows execution.

Clock and evidence handling is fail-closed in the tested paths: negative/non-finite latency deltas remain unknown instead of becoming zero; missing, duplicate, extra, out-of-range, or unrun planned trials cannot pass coverage; a present invalid `finalIntentToActionMs` never falls back to the legacy alias in either summaries or paired savings; and the diagnostics summarizer rejects null/string/boolean coercion while reporting invalid samples. `timeToFirstCommandMs` and `finalIntentToActionMs` have separate nearest-rank summaries and planned-trial under-1-second denominators. `percentileCoverage` distinguishes `empty`, `unavailable`, `partial`, and `complete`; partial percentiles are descriptive only. Planned acknowledgement and unverified-outcome reporting include unrun trials. These are correctness checks on synthetic/fake evidence, not fresh Windows timing measurements.

### Actual Chromium dry-run smoke (earlier checkpoint)

The checked-in `scripts/smoke-real.mjs` refuses to run unless the host banner says dry-run. Browser peers were run serially.

- Typed mode connected, performed one inference and one executed dry-run command, with zero stale commands and no browser errors.
- Latest capture mode recorded **26 captured / 25 encoded / 6 dropped**, **17 audio packets / 0 dropped**, one executed dry-run command, zero stale/duplicate commands, and no browser errors.
- Typed, capture, and correct-pairing exports passed recursive omission checks for ICE/TURN credential, username, pairing-code, and API-key fields. Capture also passed JPEG-byte omission.
- Pairing mode accepted the correct code and rejected a wrong code through the Vite proxy.
- Raw results remain in `benchmarks/smoke-*.json`. These are functional dry-run checks, not latency or provider-quality benchmarks; fake media devices are not physical hardware.

### Windows helper

- `/home/user/.cache/dotnet/dotnet build native/WindowsAgent/Cuebolt.WindowsAgent.csproj -c Release --no-restore` — **0 warnings, 0 errors** for validated code revision `8172045743bc1a50e1856fa10542a2a9c87f983d`.
- Direct source audit compared the pre-optimization and optimized methods: `Click`, `EnqueueChildren`, `IsSelfOrAncestor`, `ComputeHash`, `SupportedPatterns`, `IsModal`, `Deduplicate`, and `PreferredDuplicate` were unchanged, as were the traversal constants. This is a structural check, not physical provider equivalence. Fake-native contract tests cover numeric `protocol: 1`, compact-ID mapping, coordinate-click rejection, explicit `acknowledged:true`, fresh-snapshot/hash/allowlist/unique-target/bounds/foreground/hit-test/final-input fences, granular IPC parsing, and input-settlement callbacks. Deferred runtime tests cover non-overlapping polls, stale action-time reads, and stop/barrier resume behavior.
- **Not executed on Windows.** No claim is made about UI Automation provider compatibility, `GetUpdatedCache` behavior on real providers, cached/live or old/new semantic-hash parity, actual coordinates, permissions, native latency or speedup, modal ancestry, physical 34-element traversal/truncation, or click success. The source is compiled but has not been published to or physically tested on a Windows desktop.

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
| `nativeHostWriteMs` | Host monotonic stdin-write callback duration | Starts after host JSON serialization; not helper receipt, flush, or pure network time. |
| `nativeRequestDeliveryMs` | `requestReceivedAt − submittedAt` | Same-machine wall-clock host-submit → helper-read interval; includes host serialization/write, pipe delivery, helper scheduling, and preceding-request queue wait, but excludes pre-submission idle. |
| `nativeHelperDispatchMs` | Helper `Stopwatch` parse/dispatch duration | Excludes response diagnostic insertion, JSON serialization, and `WriteAsync`. |
| `nativeResponseResidualMs` | `nativeHostReceivedAt − responseSentAt` | Same-machine wall-clock prewrite → complete-line host receipt; includes response serialization/write, pipe delivery, and host scheduling. Not flush proof or pure network time. |
| `nativeRoundTripMs` | Host monotonic request/response duration | Wall-clock `nativeCallStartAt`/`nativeCallReturnAt` remain correlation timestamps only; merges preserve a real monotonic duration and leave it unknown when older/incomplete snapshots omit it—never a wall-clock substitute. |
| `nativeRoundTripResidualMs` | `nativeRoundTripMs − nativeTotalMs` | Broad approximate IPC/serialization/write/scheduling residual—not pure network time. Do not sum it with granular/overlapping phases. Missing or negative intervals stay unknown. |
| `hostResponseToAckMs` | `executorAckAt − nativeCallReturnAt` | Host response processing and explicit callback scheduling after helper response receipt; `nativeHostReceivedAt` records the earlier complete-line boundary. |
| `ackSentAt` | Helper-reported diagnostic | Current source sets it equal to pre-serialization/pre-write `responseSentAt`; older helpers may substitute post-`SendInput` `acknowledgedAt`. It does not prove flush or host receipt. |

The fake-native **1.25/0.5/0.25/2 ms** phase values and **1.25 ms** dispatch fixture are synthetic contract fixtures, not physical measurements. Protocol version 1 remains compatible: older helpers omit the optional IPC fields and their derived phases stay unknown; malformed or reversed clocks also remain unknown. No fresh phased Windows export exists. Larger UIA traversal bounds, mixed helper binaries, sequential stdin/polling, and IPC are profiling hypotheses only; the current evidence does not attribute the historical additional latency to any of them, prove a metadata-cache or polling speedup, and no fence was removed as a performance fix.

For the real paired CLI/comparator, `latencyGatePassed` covers `finalIntentToActionMs`: **`null`** only for a genuinely empty plan with no runs, **`false`** for malformed artifacts or incomplete/invalid planned coverage or nearest-rank p95 **≥1,000 ms**, and **`true`** only with complete planned coverage and p95 strictly **<1,000 ms**. `subSecondGatePassed` additionally requires the independent `timeToFirstCommandMs` gate (final intent after initial capture → first executable parsed command) and `cohortGatePassed`, which requires a declared homogeneous complete cohort with raw provider/command and successful-model-click evidence; unbucketed/mixed-route/no-action evidence cannot pass the combined gate. This still does not verify application outcome. Provider TTFT/request-scoped TTFC is not substituted. The comparator requires matching endpoint host/region metadata, rejects duplicate/extra/out-of-range trial IDs, labels partial percentiles with valid/planned counts, and includes unrun trials in planned acknowledgement/outcome denominators. Both gates are separate from technical/evidence status and independent task-success/wrong-click labels. First-action and total acknowledged time must both be reported so post-action capture/revalidation cost is visible.

The single-step Windows protocol is implemented but unrun: use 2–3 declared warm-ups followed by 20–30 sequential measured trials, with `GEMINI_MULTI_STEP=false`. Report text (`origin:"model"`, `route:"text"`) and vision (`origin:"model"`, `route:"vision"`) artifacts separately, including endpoint/region, planned/completed sample counts, `percentileCoverage`, and planned acknowledgement/outcome denominators that retain unrun trials. The real CLI does not exercise `LocalCommandRouter`; no local cohort or local <100 ms claim is available. Warm-ups and the marked cold-start run remain in the artifact, and unrun planned trials fail coverage.

### Vision Tests 2B/2C — reporting boundary

No new live Tests 2B or 2C run was available in this Linux workspace. When the Windows/provider runs are executed, report them as separate artifacts and do not pool their latency with text or local commands. For each run retain `providerRequests[].attempts[].httpStatus` (HTTP 200 is transport evidence, **not application accuracy**), `providerRequests[].mediaBytes` and `captures[].mediaBytes`, the exact media SHA-256 parity evidence, and the separate TTFC/final-intent latency summaries. Application accuracy still requires an independent visible-outcome label; `taskComplete:null` and `taskSuccessVerified:false` must remain unless that label exists. A provider `thoughtsTokenCount:null` means unknown and must never be rendered or summarized as zero.

## Required path to close the remaining gates

Follow [`docs/WINDOWS-RUNBOOK.md`](WINDOWS-RUNBOOK.md) for exact commands, evidence, and pass/fail gates.

1. On a dedicated Windows 10/11 test desktop, build/publish the current helper, require numeric `protocol: 1` from `ping`, inspect a harmless foreground-window snapshot, and run the opt-in cached/live check plus the old/new paired `semanticHash`/element/modal/truncation/traversal comparison from runbook section 5. Then prove stale/allowlist rejection without input, and only after all no-input gates pass run a manually authorized valid-hash harmless click with visible-outcome verification. Record paired timings separately before claiming any performance improvement.
2. Configure a strong pairing code, minimal exact target allowlist, Gemini and Deepgram credentials, and the published helper path. Keep approval enabled; use a second-device console when controlling another foreground app.
3. Run live screen/microphone/provider/native tests manually at first. Verify that input acknowledgement corresponds to the intended harmless action and record any mismatch as a wrong click.
4. Exercise static idle, continuous UI changes, capture/provider congestion, interim barge-in, final replacement, identical repeated final utterances, stale target movement, foreground changes, approval delay/rejection, disconnect during startup, duplicate/drop/queue-full paths, and multi-step commands.
5. Run the section 8A real CLI concurrent and sequential paths against the **same live model, prompt, frame, intent, workload, and contract**. Save raw JSON/JSONL frame ages, STT endpoints, network/model/command/queue/approval/native timings, provider stream completion and token usage, media hashes, drops, independent task success, and wrong clicks. Scripted benchmarks and injected fixtures cannot close this gate.
6. Calculate nearest-rank p50/p95/p99 from those raw runs. Only mark the latency condition satisfied when every planned trial has finite samples and real p95 is strictly below 1,000 ms under the agreed workload (`latencyGatePassed === true` for final-intent/action and `subSecondGatePassed === true` for a declared homogeneous cohort with successful-model-click evidence plus both requested metrics). Report text/vision cohorts separately; do not substitute provider TTFT for TTFC. Also close the remaining measured gates: sustained FPS, dense prompt-token flatness, local actions <80 ms (currently unmeasured by the real CLI), Gemini-routed p95 <1,000 ms, provider thoughts explicitly reported as `0` (omitted/`null` remains unknown), candidates `<=30`, duplicates `0`, manual task outcomes, and fresh-clone verification.

Until those steps are executed, the accurate status is **implemented prototype with substantial mocked/virtual coverage, not a completed real computer-use agent**.
