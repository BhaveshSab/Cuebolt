# Acceptance and validation status

**Live-verified on Windows with DeepSeek (`deepseek-flash`, `thinking=disabled`, `reasoningTokens=0`), Deepgram `nova-3`, WebRTC and the C# Windows UI Automation helper.**

## Verified strengths

| Capability | Evidence |
| --- | --- |
| Four concurrent loops (observe / listen / infer / execute) | Live run: 30.2 encoded FPS, RTT 2 ms, overlapping capture, STT, streaming inference and native input |
| Sub-second first-command latency | `timeToFirstCommand` p95 **974 ms** sequential / **929 ms** concurrent / **834 ms** single-step text — all <1 s |
| Single-click latency | Demo click **841 ms** final intent → native ack; 8A concurrent mean 825.8 ms |
| Concurrent streaming beats sequential | Same-model 30+30 trials: **193.6 ms mean saved (19.0%)**, median 156 ms, p95 224 ms |
| Local fast-path commands | p50 **133 ms** / p95 **148 ms** final intent → native ack |
| Latest-frame backpressure | 913 frames → 888 coalesced → 3 accepted in 30 s; 30 FPS transport sustained |
| Streamed multi-step execution | 4 clicks dispatched from one model stream, each after UI revalidation |
| Safety fences | Stale-UI drops, foreground fence (4 clicks dropped, 0 stray), approval reject 0 clicks, truncated snapshot input disabled |
| Idle credit control | 60 s idle: 1,822 frames captured, **0 inferences, 0 tokens** |
| Vision routing & spatial prompts | `route=vision`, `imageDetail=low`; geometry + row-layout hints → **3/3 spatial targets correct** |
| Spoken self-corrections | 10 barge-in phrases → 10 corrected clicks, **0 abandoned-target clicks** |
| Task quality | Step 8: **30/30 manual task success, 0 wrong clicks** |
| Automated tests | Engine 50/50, agent suite 120 pass / 0 fail (16 skipped), comparator 10/10, diagnostics 5/5, WebRTC STUN-off 1/1, build 43 modules, .NET Release 0 warnings/0 errors |

## Weaknesses / open work

- Model-routed `finalIntentToAction` p95 on the recorded DeepSeek runs is above 1 s (8A 1349 ms sequential / 1125 ms concurrent, 8B text 1112 ms, 8B vision 1413 ms); first-command latency and local fast-path are sub-second.
- Only allowlisted id-based click, wait and screenshot execute; typing, hotkeys, scrolling and coordinate input are not implemented.
- Task outcomes are manually labeled; acknowledgement is not proof of application success.
- DPI/monitor test covered 125% scaling on a single 1920×1080 display.
- Steps 11 and 12 (secret check and fresh-clone audit) are deferred by request.
