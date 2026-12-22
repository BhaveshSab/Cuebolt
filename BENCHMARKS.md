# Performance Benchmarks & Findings

All live numbers were measured on Windows with **DeepSeek `deepseek-flash`** (`AGENT_MODEL_PROVIDER=deepseek`, `DEEPSEEK_THINKING=disabled`, `reasoningTokens=0`, `DEEPSEEK_IMAGE_DETAIL=low`, endpoint `api.deepseek.com`), Deepgram `nova-3`, WebRTC and the C# UIA helper. Raw exports are kept untracked; summaries are in `docs/FINDINGS.md` and `docs/VALIDATION.md`.

## Headline results

| Benchmark | Result |
| --- | --- |
| 8A sequential multi-step (30 trials, 34 allowlisted targets) | `timeToFirstCommand` p50 604 ms / p95 **974 ms** (100% <1 s); `finalIntentToAction` p50 957 / p95 1349 ms (63.3% <1 s) |
| 8A concurrent multi-step (30 trials) | `timeToFirstCommand` p50 584 / p95 **929 ms** (96.7% <1 s); `finalIntentToAction` p50 801 / mean 826 / p95 1125 ms (86.7% <1 s) |
| Concurrent vs sequential saving | **193.6 ms mean (19.0%)**, median 156 ms (16.3%), p95 224 ms (16.6%) on `finalIntentToActionMs` |
| 8B single-step text (30 trials) | `timeToFirstCommand` p50 592 / p95 **834 ms** (100% <1 s); `finalIntentToAction` p50 871 / p95 1112 ms (66.7% <1 s) |
| 8B single-step vision (30 trials) | `timeToFirstCommand` p50 725 / p95 1129 ms; `finalIntentToAction` p50 1010 / p95 1413 ms |
| Local fast-path commands | p50 **133 ms** / p95 **148 ms** |
| Demo single click (live voice take) | **853 ms** final intent → native ack; multi-step first click **798 ms** |
| Step 8 live trials | **30/30 task success, 0 wrong clicks** (manual labels) |
| 60 s idle | 1,822 frames captured, **0 inferences, 0 tokens** |
| 30 s UI churn (fast-path / model-routed) | 30.2 / 30.25 encoded FPS; 0 stale, 0 wrong clicks; model-routed run 8 streamed clicks |
| Vision spatial prompts (rerun) | **3/3 correct**; `route=vision`, `imageDetail=low` |
| Barge-in corrections (10×) | **10/10 corrected targets, 0 abandoned-target clicks** |
| Native phases | snapshot p50 135.8 ms, validation 3.9 ms, SendInput 1.2 ms, total 142.4 ms; helper delivery p50 1 ms |

## Metric definitions
- `finalIntentToActionMs`: host receipt of the final STT transcript → native `SendInput` acknowledgement. Acknowledgement is not verified application success.
- `timeToFirstCommandMs`: final intent → first executable parsed command.
- Nearest-rank percentiles over 30 planned trials per cohort; no samples were filtered or warmed.

## Key findings
1. **Streaming concurrency works:** dispatching commands before the stream ends cut mean final-intent-to-action latency by 19% on the same model, with identical prompt, target and allowlist.
2. **First command is sub-second; multi-step tail is not always:** p95 first-command latency is 929–974 ms (8A) and 834 ms (text 8B). Waiting for all streamed commands pushes multi-step/vision p95 over 1 s — the main open optimization target (model token streaming + ~136 ms fresh UIA snapshot).
3. **Fresh snapshot dominates native cost:** helper pipe delivery is 1 ms after pausing background polling during an open stream; the mandatory fresh UIA snapshot (~136 ms) is the remaining cost.
4. **Safety guards hold under load:** focus switch dropped 3–4 queued clicks with 0 stray clicks; truncated snapshots disable input; approval rejection executes 0 clicks; 60 s idle spends 0 tokens.
5. **Vision needs geometry:** adding `geometry` + row-layout hints raised spatial accuracy from 1/3 to 3/3 without changing the model.
6. **Prompt caching active:** DeepSeek reported 512–640 cached prompt tokens per request.

## Honest limitations
- Model-routed `finalIntentToAction` p95 is above 1 s on multi-step and vision runs (1125–1413 ms); 63–87% of those actions are under 1 s depending on cohort.
- Only allowlisted id-based click, wait and screenshot execute; typing, hotkeys, scrolling and coordinate input are rejected.
- Task outcomes are manually labeled; no automatic post-action verification.
- DPI/coordinate test covered 125% scaling on a single 1920×1080 monitor.
