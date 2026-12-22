# Acceptance and validation status

**Status: live-verified on Windows with DeepSeek; latency and local fast-path gates still fail.**

All live evidence was produced on Windows with `AGENT_MODEL_PROVIDER=deepseek`, model `deepseek-flash`, `DEEPSEEK_THINKING=disabled` (`reasoningTokens=0`), `DEEPSEEK_IMAGE_DETAIL=low`, endpoint `api.deepseek.com`, STT Deepgram `nova-3`, and the C# Windows UI Automation helper. Raw exports are untracked; summaries are in [`docs/FINDINGS.md`](FINDINGS.md) and the README comparison block.

## What is proven live (DeepSeek, Step 7)

| Test | Result |
| --- | --- |
| 1A multi-step clean | PASS functionally: 4 streamed clicks before stream end, display verified `3`; latency 1075–1731 ms (fails <1 s) |
| 1B multi-step abort | PARTIAL: first click lands, remaining commands dropped stale after minimize |
| 2A text route | PASS: `route=text`, `mediaIncluded=false`, cache hit 384 |
| 2B vision spatial clicks (rerun) | PASS: 3/3 correct after adding `geometry` + `layout` prompt hints |
| 2C zero-eligible route | PASS: `intent-visual-cue` → `no-eligible-targets`, 0 commands |
| 3A barge-in 10× (rerun) | PASS safety: 10 finals → 10 corrected clicks, 0 abandoned-target clicks |
| 3B repeated finals | PASS: display `11`, duplicate suppressed |
| 4A stale + recovery | PASS: `commandsStale=1`, post-fence suppression, clean recovery |
| 4B truncated vs zero-eligible | PASS: incomplete-input disabled, audio dropped, 0 clicks |
| 4C approval gate | PASS: reject → 0 clicks; move+approve → stale 1, 0 clicks |
| 5 / 5B 30 s churn | PASS transport: 30.2 FPS, 0 stale, 0 wrong clicks; model-routed run 8 streamed clicks |
| 6A 60 s idle | PASS: 1,822 frames, 0 inference delta, 0 token delta |
| 6B filler speech | PASS: 0 physical clicks, no same-intent provider retry |
| 7A disconnect race 10× | PASS: 10/10 clean reconnects, 0 page errors |
| 7B DPI/monitor | PARTIAL: 125% single monitor only; valid click + stale reject passed |
| 7C fast-path gate | FAIL: p50 133 ms / p95 148 ms vs <80 ms; native phases populated |

## What is proven live (Steps 8, 8A, 8B)

- **8A paired multi-step (30 + 30 trials, 34 targets, `--full-uia`)**: sequential `timeToFirstCommand` p95 974 ms, `finalIntentToAction` p95 1349 ms; concurrent 929 ms / 1125 ms. Concurrent saves 193.6 ms mean (19.0%). **`finalIntentToAction` p95 gate fails for both.**
- **8B single-step cohorts (30 trials each)**: text TFC p95 834 ms (pass) / FITA p95 1112 ms (fail); vision TFC p95 1129 ms (fail) / FITA p95 1413 ms (fail).
- **Step 8 live outcomes**: 30 trials, 30/30 task success, 0 wrong clicks (`benchmarks/outcomes.csv`, ignored diagnostics in `benchmarks/diagnostics/`).

## Current automated checks

Run on the current working tree: `npm run build`, `npm test` (50/50), `npm run agent:test` (all pass, 16 skipped), `npm run benchmark:compare:test`, `npm run diagnostics:summary:test`, `AGENT_TEST_STUN=off npm run agent:test:webrtc`, and `dotnet build ./native/WindowsAgent/Cuebolt.WindowsAgent.csproj -c Release`. See the final commit notes for exact counts.

## Remaining gaps

- **Latency gates:** `finalIntentToAction` p95 ≥ 1,000 ms in 8A/8B text/8B vision; local fast-path ≥ 80 ms.
- **Vision cohort:** TFC p95 1129 ms and FITA p95 1413 ms fail.
- **8A cohort gate:** multi-step runs have no declared homogeneous cohort bucket.
- **7B:** second monitor and DPI scaling change untested.
- **Step 9 honest scope:** typing/hotkeys/scroll/right-click/coordinate input remain unimplemented; pixel and UIA capture are separate producers; task success is manually labeled, not auto-verified; sensitive-data redaction is not implemented.
- **Steps 11 and 12** (secret check and fresh-clone audit) are intentionally deferred by request.
