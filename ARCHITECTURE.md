# Architecture & Implementation Approach

## Overview
Cuebolt is a concurrent computer-use agent with four independent async loops — **observe, listen, infer, execute** — connected over WebRTC, with a trusted local host that owns all provider credentials and all native Windows input.

```
Browser (Chrome)                         Local host (Node/TypeScript)                    Windows helper (C#)
  screen 30 FPS --WebRTC-->  latest-frame slot --> CueboltEngine --SSE--> DeepSeek deepseek-flash
  mic PCM 16 kHz --WebRTC-->  Deepgram nova-3 (WebSocket) --> final intent          |
  console UI <--control-----  executor <-- allowlist / hash / intent fence <-- UIA snapshot + SendInput
```

## Components
- **Browser console (`src/`, React/Vite):** captures screen at 30 FPS and microphone PCM, streams over WebRTC data channels, renders live transcript, event feed, metrics and diagnostics export.
- **Host (`agent/`):** `AgentRuntime` manages one live session, WebRTC peer, Deepgram STT, model adapter, executor and native helper pipe. `CueboltEngine` implements the four concurrent loops, latest-only frame slot, intent epochs and command queue. `CommandPlanner` ranks allowlisted UIA targets, decides text vs vision, builds compact prompts and resolves prompted IDs back to unique UIA identities. `DeepSeekModelAdapter` streams OpenAI-compatible SSE with `thinking=disabled` (`reasoningTokens=0`), persistent connections and prompt caching. `LocalCommandRouter` handles simple direct commands in ~133 ms.
- **Shared contracts (`src/engine/`, `src/shared/`):** perception/ranking, streaming NDJSON parser, fencing state machine, telemetry types, protocol schemas.
- **Windows helper (`native/WindowsAgent/`, C# .NET 8):** UIA snapshot with cached properties, hash, allowlist/foreground/bounds/hit-test fences, `SendInput` with explicit acknowledgement and per-phase timing.

## Key design decisions
1. **Backpressure:** capture 30 FPS, model ~2 FPS. Frames enter an atomic capacity-one slot (`pushLatest`); semantic hash/UI version changes wake inference; a minimum 500 ms start interval prevents inference storms. Measured: 913 frames → 888 coalesced → 3 accepted in 30 s.
2. **Safety fences:** every command carries frame/intent/UI-version/hash; host re-validates before dispatch and after every acknowledged click; helper takes a fresh snapshot and re-checks allowlist, unique identity, enabled state, bounds, foreground and hit-test immediately before `SendInput`. Focus loss mid-stream drops the whole unexecuted remainder.
3. **Barge-in and spoken corrections:** interim text never executes; final epochs invalidate old intents. A single final containing a correction ("Click one. Actually, click two.") is narrowed to the corrected clause before routing (`SpokenCorrection.ts`), giving 10/10 corrected clicks and 0 abandoned-target clicks.
4. **Vision routing:** clean small UIA scenes stay text-only (`mediaIncluded=false`); spatial/visual prompts attach a low-detail JPEG. Vision prompts include `geometry=id|label|x,y` and row-grouped `layout=` hints, giving 3/3 correct spatial targets.
5. **Credit control:** inference only on semantic change, new intent, or explicit retry; post-action UI-only changes are suppressed. 60 s idle = 0 inferences, 0 tokens.
6. **Streaming execution:** complete NDJSON commands execute as soon as parsed; after an acknowledged click, successors are re-resolved by original UIA identity against a fresh capture. One model stream produced 4 clicks.

## Providers and configuration
- `AGENT_MODEL_PROVIDER=deepseek` (used for all live evidence): `DEEPSEEK_MODEL=deepseek-flash`, `DEEPSEEK_THINKING=disabled`, `DEEPSEEK_IMAGE_DETAIL=low`, endpoint `api.deepseek.com`.
- Deepgram `nova-3` streaming STT; `AGENT_ALLOWED_TARGETS` exact UIA allowlist (34 Calculator targets for benchmarks); `AGENT_REQUIRE_APPROVAL` gate; `.env` ignored, never committed.
- Gemini adapter remains available as an optional provider (`docs/ADAPTERS.md`), but no live Gemini results are claimed.

## Setup
See README.md: `npm install`, configure `.env` from `.env.example`, `npm run dev`, `npm run agent:host` (or `npm run agent:host:live`), build the helper with `native/WindowsAgent/build.ps1`, open the Operation Theater console and connect.
