# Engineering findings — DeepSeek live verification

All live evidence in this repository was produced on Windows with **DeepSeek** (`AGENT_MODEL_PROVIDER=deepseek`, model `deepseek-flash`, `DEEPSEEK_THINKING=disabled`, `reasoningTokens=0`, `imageDetail=low`, endpoint `api.deepseek.com`), Deepgram `nova-3` and the C# Windows UI Automation helper. Earlier Gemini live-test records have been removed; the Gemini adapter remains in the codebase as an optional provider, but it is not part of the recorded acceptance evidence.

Raw diagnostics exports, logs, transcripts and media are intentionally untracked (see `.gitignore`). Only redacted summaries are committed.

## 1. Backpressure: 30 FPS producer, ~2 FPS model

Measured in the 30-second UI-churn run (Test 5, Calculator keys mutated at ~6 Hz while capture, STT, inference and execution overlapped):

| Metric | Fast-path run (`05`) | Model-routed run (`05B`) |
| --- | ---: | ---: |
| Encoded FPS | 30.21 | 30.25 |
| Frames captured / encoded | 913 / 913 | 916 / 917 |
| Engine frames seen / accepted / coalesced | 891 / 3 / 888 | 846 / 8 / 838 |
| Model inferences started | 0 | 2 (gap 10,634 ms) |
| Commands executed / stale / duplicate | 3 / 0 / 3 | 8 / 0 / 0 |
| Frame encode p95 | 10.6 ms | 10.0 ms |
| Frame transport p95 | 12 ms | 12 ms |
| Clock offset / RTT | −1 ms / 2 ms | −1 ms / 2 ms |

The engine keeps only the newest frame (latest-only `pushLatest`), so the ~30 FPS stream collapses to a handful of accepted UI versions. `commandsDuplicate` in the fast-path run shows duplicate suppression working when a local command resolves again against a newer UI version. Audio packet drops (`not-running`, `native-unavailable`) only occur before the helper/session is ready; no STT backpressure or packet-too-large drops were observed.

## 2. Fencing and stale-input safety

- **In-flight UI change (Test 4A):** moving Calculator after a final intent produced `commandsStale=1`, post-fence inference suppression, no re-dispatch from manual clicks, and a clean re-armed click after a new utterance.
- **Incomplete vs zero-eligible (Test 4B):** a truncated snapshot sets `incomplete-input-disabled` and drops audio as `native-incomplete`; zero allowlisted targets is logged distinctly as `no-eligible-targets` with zero clicks.
- **Approval gate (Test 4C):** rejecting an approval executed zero clicks; moving the window before approving produced a stale drop with zero clicks. One caveat: local fast-path re-dispatch on the new UI version left a second pending approval row.
- **Mid-stream focus loss:** the video take shows four queued clicks fenced (`execution fence · Stale click rejected: foreground UI semantic hash changed`) with zero stray clicks in the browser.
- **Disconnect race (Test 7A):** 10/10 rapid Share→Disconnect attempts were absorbed (the Disconnect button is disabled during initialization); all 10 clean reconnects reached `capturing`/`Native ready` with zero page errors and a working post-reconnect click.
- **DPI/coordinates (Test 7B):** single 1920×1080 monitor at 125% scaling; valid click landed on the exact button center and a moved-window stale click was rejected. A second monitor and a scaling change were not available.

## 3. Spoken corrections and repeated finals

- **Single-final corrections (Test 3A rerun):** Deepgram returns a whole barge-in phrase as one final ("Click one. Actually, click two."). `applySpokenCorrection()` now narrows a final that contains a correction marker (`actually`, `no`, `wait`, `sorry`, `I mean`) followed by a fresh imperative to the corrected clause before routing. Result: 10 finals → 10 clicks, **10/10 corrected targets, 0 abandoned-target clicks**. Because the correction is applied before inference, no old model stream is opened and `inferencesCancelled` stays 0; the original "old epoch cancels" criterion is therefore satisfied by prevention rather than cancellation.
- **Repeated identical finals (Test 3B):** two finals 7 s apart produced two intentional clicks on One (display `11`); the duplicate guard suppressed the duplicate attempt (`commandsDuplicate=1`).

## 4. Vision routing and spatial prompts

- **Text route (Test 2A):** small clean allowlist → `route=text`, `mediaIncluded=false`, `visionReason=clean`, cache hit 384 tokens.
- **Zero-eligible route (Test 2C):** `intent-visual-cue` then `no-eligible-targets` logged distinctly with media attached and zero commands.
- **Spatial vision (Test 2B rerun):** vision prompts now include `geometry=id|label|x,y;…` and a row-grouped `layout=` line. Re-running the three spatial trials gave **3/3 correct** (`directly above plus` → Minus, `immediately above plus` → Minus, `bottom-right` → Equals) on the vision route. Before the geometry/layout hint the model mis-resolved 2/3 spatial targets. Spatial vision latency is ~1.1–1.5 s final-intent-to-ack, slower than text.

## 5. Idle credit control and non-command speech

- **60 s idle (Test 6A):** capture stayed alive (1,822 frames, 30.29 FPS) while `inferencesStarted` delta was **0**, provider requests delta was **0**, and DeepSeek `totalTokens` delta was **0** (827 → 827).
- **Filler speech (Test 6B):** four filler utterances ("And that is", "Hmm, okay", "So anyway", "Yeah, sure") while the display was manually changed produced **0 physical clicks** (empty `actionTimings`); each final was answered with `wait` once (4 requests, 4 finals) with no same-intent provider retry loop. Filler still costs tokens (3,174 total across 4 requests).

## 6. Native latency attribution and fast-path gate

Native phases are populated on every click row (`hostPreNativeMs`, `nativeSnapshotMs`, `nativeValidationMs`, `nativeSendInputMs`, `nativeTotalMs`, `nativeRoundTripMs`, `hostResponseToAckMs`, `nativeHostWriteMs`, `nativeRequestDeliveryMs`, `nativeHelperDispatchMs`, `nativeResponseResidualMs`).

- `nativeRequestDeliveryMs` is now p50 **1 ms** / p95 **3 ms**; background polling is paused while a final intent has an open inference stream, removing the earlier 36 ms helper-pipe stall.
- `nativeSnapshotMs` dominates: p50 **135.8 ms**, p95 **150.8 ms** (a fresh UIA snapshot per click is required by the fence).
- `nativeValidationMs` p50 3.9 ms, `nativeSendInputMs` p50 1.2 ms / p95 9.7 ms, `nativeTotalMs` p50 142.4 ms / p95 167.0 ms.
- **Local fast-path p50 133 ms / p95 148 ms — the `<80 ms` gate FAILS.** The cost is the mandatory fresh snapshot, not IPC.

## 7. DeepSeek benchmark results (Steps 8A / 8B / 8)

**8A — paired multi-step sequential vs concurrent (30 iterations each, 34 allowlisted targets, `--full-uia`):**

| Metric | Sequential | Concurrent |
| --- | ---: | ---: |
| `timeToFirstCommand` p50 / p95 | 604 / 974 ms | 584 / 929 ms |
| `timeToFirstCommand` <1 s | 100% | 96.7% |
| `finalIntentToAction` p50 / p95 | 957 / 1349 ms | 801 / 1125 ms |
| `finalIntentToAction` <1 s | 63.3% | 86.7% |
| Mean `finalIntentToAction` | 1019.4 ms | 825.8 ms |
| Trials / clicks | 30 / 120 | 30 / 120 |

Concurrent execution saved **193.6 ms mean (19.0%)**, median 156 ms (16.3%), p95 224 ms (16.6%). Both runs **fail the p95 < 1,000 ms gate on `finalIntentToAction`**; `timeToFirstCommand` passes. `cohortGatePassed` is false for 8A because multi-step runs have no declared homogeneous cohort bucket.

**8B — separate single-step cohorts (30 iterations, 3 warm-ups):**

| Cohort | `timeToFirstCommand` p50 / p95 | Gate | `finalIntentToAction` p50 / p95 | Gate |
| --- | ---: | --- | ---: | --- |
| Text (`deepseekText`) | 592 / 834 ms | PASS | 871 / 1112 ms | FAIL |
| Vision (`deepseekVision`) | 725 / 1129 ms | FAIL | 1010 / 1413 ms | FAIL |

**Step 8 — 30 live trials with manual outcome labels:** `benchmarks/outcomes.csv` records 30/30 successful Calculator outcomes and 0 wrong clicks; per-trial exports are under the ignored `benchmarks/diagnostics/` directory. The text/vision single-step cohort failures and the 8A p95 failure are reported as measured; no timing was adjusted or filtered.

## 8. Provider caching and caveats

- DeepSeek reports prompt cache hits in live requests (`promptCacheHitTokens` 512–640, `promptCacheMissTokens` 354–482), with `reasoningTokens=0` and `thoughtsTokenCount=0` (reported, not derived).
- Only allowlisted id-based `click`, `wait`, and `screenshot` execute; typing, hotkeys, scrolling, arbitrary coordinates, double/right click are rejected at execution.
- Pixel frames and UIA snapshots are separate producers, not atomic pairs. Action acknowledgement is not task success; Step 8 outcomes were labeled manually.
- Fast-path `<80 ms` and all `finalIntentToAction` p95 `<1,000 ms` gates fail on the recorded hardware/model; they remain open engineering items.
