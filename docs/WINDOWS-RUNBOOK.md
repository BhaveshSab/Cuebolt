# Windows PC verification runbook

Use this on **Windows 10 build 17763+ or Windows 11**. The goal is to produce evidence, not to click “pass” regardless of the result.

> **Current status (2026-12-22):** the live Step 7 tests and the Step 8/8A/8B benchmarks were executed on Windows with **DeepSeek** (`AGENT_MODEL_PROVIDER=deepseek`, `deepseek-flash`, `DEEPSEEK_THINKING=disabled`, `imageDetail=low`) and Deepgram `nova-3`; results are summarized in [`docs/FINDINGS.md`](FINDINGS.md), [`docs/VALIDATION.md`](VALIDATION.md) and the README comparison block. The paired `benchmark:real` CLI supports DeepSeek for both 8A (`--multi-step`, 34 targets, `--full-uia`) and 8B (`--single-step`, separate text/vision cohorts with `--warmups=3 --iterations=30`, `AGENT_MULTI_STEP=false`). Sub-second results: `timeToFirstCommand` p95 974/929 ms (8A seq/conc) and 834 ms (8B text), single click 841 ms, local fast-path p95 148 ms; concurrent saves 19.0% mean; 30/30 task success with 0 wrong clicks. Model-routed `finalIntentToAction` p95 is above 1 s on the recorded runs. Only allowlisted id-based **click, wait, and screenshot** execute; typing, keys, scrolling, coordinate input and automatic task verification remain unimplemented.

**Current working-tree DeepSeek checkpoint (2026-12-18, Linux/mock only):** TypeScript, **50/50 engine/real**, **126/126 agent** (including 11 mocked DeepSeek and 6 provider-selection/guard tests), **8/8 comparator**, **4/4 diagnostics**, **1/1 WebRTC**, the 43-module build, and native Release **0 warnings/errors** passed. No DeepSeek API request, credential access, physical Windows run, live latency, or task-quality acceptance occurred. Record the actual HEAD/status and rerun all applicable checks on the PC; do not treat this working-tree result as published acceptance evidence.

**Performance/diagnostics validation checkpoint (2026-12-21) — validated code revision `8172045743bc1a50e1856fa10542a2a9c87f983d`:** TypeScript and the production build passed (43 modules), with **50/50 engine/real**, **97/97 agent**, **5/5 synthetic comparator**, **2/2 diagnostics-summarizer**, and **1/1 Node WebRTC** tests. The C# Release build passed with **0 warnings/errors** using `/home/user/.cache/dotnet/dotnet`; it has not run on a physical Windows desktop. The code revision is published on `origin/main`, but these remain pre-acceptance Linux/mock results, not Windows acceptance evidence. No physical cache-equivalence/paired snapshot run, 34-element UIA run, real JPEG/provider hash-parity run, verified `mediaIncluded:true` provider run, fresh phased native measurement, performance comparison, or real paired p95 gate run exists. The positive 34-element test is explicitly a fake fixture. CLI help/dry-run refusal evidence from the earlier `9992c8880f0eafeed1ec353557f66be0a053835e` checkpoint was not rerun in this performance pass. A later documentation-only commit may advance HEAD without changing this code evidence; record the actual HEAD/status and rerun everything on Windows before citing any checkout as accepted.

**Current published Windows starting point — benchmark-hardening code revision `436828ce65afef9bc634fe2e96d2ac24a2dd9bfe`:** this code revision is published on `origin/main`. Its pre-push Linux/mock validation passed **50/50 engine/real**, **106/106 agent**, **8/8 comparator**, **2/2 diagnostics-summarizer**, **1/1 Node WebRTC**, TypeScript, the 43-module build, and native Release compilation with **0 warnings/errors**. These are not physical Windows or live-provider results. Credential-free real/comparator help and the concurrent-single-step and explicit dry-run refusals also passed with their expected exit codes; no helper, provider request, or OS input ran.

Use this exact code revision for the new single-step and cohort/coverage behavior, and record the actual checkout before testing:

```powershell
git fetch origin
git checkout 436828ce65afef9bc634fe2e96d2ac24a2dd9bfe
git rev-parse HEAD
git status --short
```

Then follow sections 1–7 for setup and no-input safety checks, section 8A for the paired multi-step comparison, section 8B for separate single-step text/vision cohorts, and section 9 for the gates that remain blocked. This runbook may be advanced by later documentation-only commits; always record the actual `git rev-parse HEAD` and `git status --short` with your evidence. The single-step protocol and all real latency/cohort gates remain unrun.

**Runbook checkpoint:** updated 2026-12-18 for the generic-click/adapter-hardening refactor published at the existing GitHub remote; run `git remote get-url origin` to identify it. Record the actual `git rev-parse HEAD` with your evidence rather than assuming a branch name identifies the tested source. The refactor's Linux automated result is **64/64**; the Windows, physical-device, live-provider, task-quality, fresh-clone, and new real-latency gates below remain unrun unless you execute them and save the evidence.

**Published latency-routing revision:** these Gemini media-routing, diagnostics, and test changes are now published on `main` after refactor `aa94827c148ce25f8d671f991d960f45f8a2a418`. Record the actual `git rev-parse HEAD` with your evidence because later documentation or code commits may exist. Their Linux sandbox result is **70/70 across the two requested test commands** (23 engine + 47 agent), plus a passing frontend/TypeScript build. WebRTC was not rerun for this change. These are not Windows, physical-device, live-provider, or <1,000 ms acceptance results.

**Published compact-ID correction:** these strict Gemini 3 schema and exact-ID mapping changes are now published on `main` after latency-routing revision `5893ec136a11ee33d98916bf8be3b1480db61238`. Record the actual `git rev-parse HEAD` with your evidence. Gemini 3 sends a strict per-frame structured-output schema and validates every streamed command against the exact prompted IDs before engine dispatch. AI Studio uses `generationConfig.responseFormat.text`; official Vertex uses `responseMimeType` plus `responseSchema`. Native compact IDs are assigned after native deduplication but before host allowlist filtering/ranking, so gaps such as `12`/`37` are expected; `1`/`2` are never ordinal aliases. Legacy snapshots without compact IDs retain only their exact original-ID fallback. Unknown IDs, duplicate mappings, legacy `type`/`target` output, and extra fields such as `xy` fail closed without relaxing the executor. The observed Linux result is **build passed + 72/72** (23 engine + 49 agent, zero skips); WebRTC, physical Windows, and live-provider acceptance were not rerun. The reported Live Test 2 raw provider JSON was unavailable, so the regression proves the invented-ordinal/unsupported-field failure mechanism but does not by itself prove the exact payloads of those four historical calls.

**Test 5 correction checkpoint:** based on `8d9727d09a9bb76e173256a75689df47847a667f`; record the actual tested HEAD. The source now includes non-command wait/post-fence guards, configurable Deepgram utterance-end handling, media-free metrics, and per-reason capture/audio diagnostics. See [`TEST5-FINDINGS.md`](./TEST5-FINDINGS.md) for the supplied evidence and exact limits. The Linux checkpoint passed build, **27/27 engine**, **63/63 agent**, and **1/1 Node WebRTC** (**91/91 including WebRTC**). Physical Windows/Edge, live Gemini/Deepgram, real audio hardware, and a repeated UI-churn workload were not run here; the historical transport wave and 29 host-audio-drop increase are not claimed closed without the new instrumented export.

## 0. Safety and test setup

1. Use a dedicated test desktop/user session with no private notifications, credentials, payment pages, messages, or sensitive files visible.
2. Use a dedicated local harmless test window with a clearly labeled, uniquely identifiable control and a known visible outcome. The agent can move the mouse and click only that explicitly allowlisted control.
3. Run PowerShell, the host, and the target as the **same non-elevated user**. UI Automation does not cross users/integrity levels reliably.
4. Keep one browser console connected at a time.
5. Screen pixels, microphone audio, window titles, and UI labels can be sent to providers. **No redaction is implemented.**
6. Keep approval enabled while learning the system. Same-PC approval can correctly invalidate a click when browser focus changes the foreground window. A second-device console needs HTTPS and suitable STUN/TURN deployment; do not expose the host directly to the LAN. Disabling approval is a controlled-demo risk decision, not a safety fix.

## 1. Install and record prerequisites

Install:

- Node.js 20+ and npm. The sandbox was tested with Node 20.20.2; use a supported LTS for normal use and record your exact version.
- Current Chrome or Edge.
- .NET 8 SDK.
- .NET 8 **Windows Desktop Runtime** (`Microsoft.WindowsDesktop.App` 8.x).
- Provider accounts with billing/credits and locally stored Deepgram keys plus either Gemini or your chosen DeepSeek key. Never paste keys into chat or commit them.

Open **normal, non-administrator PowerShell** and run:

```powershell
node -v
npm -v
dotnet --info
dotnet --list-runtimes
winver
```

Confirm `Microsoft.WindowsDesktop.App 8.x` appears. For an ARM64 PC, use `win-arm64` instead of `win-x64` in the native build/path steps.

Record the machine honestly:

```powershell
Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, OSArchitecture
Get-CimInstance Win32_Processor | Select-Object Name, NumberOfCores
Get-CimInstance Win32_ComputerSystem | Select-Object Manufacturer, Model, TotalPhysicalMemory
Get-CimInstance Win32_VideoController | Select-Object Name, CurrentHorizontalResolution, CurrentVerticalResolution
```

Save this output with the final findings, along with display scaling, monitor count, browser version, provider model names/regions, network type, and any VPN/proxy.

## 2. Put the project on the PC

Clone the published checkpoint to `C:\cuebolt` (recommended), then record the actual HEAD rather than assuming it:

```powershell
git clone YOUR_EXISTING_REPOSITORY_URL C:\cuebolt
Set-Location C:\cuebolt
git rev-parse HEAD
git status --short
npm ci
```

Record the checked-out commit with every result; a newer checkout is acceptable only if you rerun every applicable check against that exact HEAD. If you already have a checkout, inspect `git status --short` and `git remote -v` first and do not overwrite local work with a clean/reset command. Do not copy another machine’s `.env`, provider keys, `node_modules`, caches, or published binaries.

For the **streamed-revalidation and timing-evidence follow-up**, the validated code revision is `9992c8880f0eafeed1ec353557f66be0a053835e` (`Fail closed streamed revalidation and timing evidence`). Use that revision to reproduce its historical Linux checkpoint, or use a later checkout only after rerunning every applicable check.

For the **snapshot/polling/IPC performance pass**, the validated code revision is `8172045743bc1a50e1856fa10542a2a9c87f983d` (`Batch UIA metadata and attribute native IPC residuals`), with **50/50 engine/real**, **97/97 agent**, **5/5 comparator**, **2/2 summarizer**, **1/1 WebRTC**, a 43-module build, and 0-warning/error native compilation. Use that revision to reproduce this checkpoint. README and this runbook may receive documentation-only commits after either code revision; always record the actual HEAD/status rather than treating a code hash as the HEAD of every later documentation checkout.

To test the **published latency-routing work**, use a current `main` checkout newer than `aa94827…` and record the actual HEAD and `git status --short` with the evidence. A clean clone at `aa94827…` alone contains only the older published-refactor counts below, not the new routing changes or tests. Do not apply an old working-tree diff on top of the published revision.

To test the **published compact-ID correction**, use a current `main` checkout containing the strict per-frame schema changes and record the actual HEAD and `git status --short` with the evidence. A checkout at `5893ec1…` or earlier does not contain this fix.

For the **Test 5 corrections**, use a checkout newer than `8d9727d…` that contains the non-command/post-fence, Deepgram utterance-end, media-free metrics, and per-reason diagnostic changes. A checkout at `8d9727d…` or earlier is only the source base, not the corrected revision. Review [`TEST5-FINDINGS.md`](./TEST5-FINDINGS.md) before interpreting new counters.

## 3. Run automated checks

```powershell
npm run build
npm test
npm run agent:test
npm run benchmark:compare:test
npm run diagnostics:summary:test
$env:AGENT_TEST_STUN = "off"
npm run agent:test:webrtc
```

Expected counts depend on the exact revision; record actual output rather than assuming either row:

- **Performance/diagnostics validation checkpoint (2026-12-21), code revision `8172045743bc1a50e1856fa10542a2a9c87f983d`:** Linux build passed with 43 modules; **50/50 engine/real**, **97/97 agent**, **5/5 comparator**, **2/2 diagnostics-summarizer**, and **1/1 Node WebRTC** tests passed. The C# Release build also passed with 0 warnings/errors. These counts are not expected Windows runtime results and do not include physical devices, live providers, cache equivalence, or performance acceptance. Record actual output for the exact checkout rather than reusing this bullet after further edits; later documentation-only commits do not substitute for a Windows rerun.
- **Published benchmark-hardening code revision `436828ce65afef9bc634fe2e96d2ac24a2dd9bfe` (Linux/mock only):** TypeScript, **50/50 engine/real**, **106/106 agent**, **8/8 comparator**, **2/2 diagnostics-summarizer**, **1/1 Node WebRTC**, the 43-module production build, and native Release compilation with **0 warnings/errors** passed before the code push. These cover the new single-step/warm-up/coverage/cohort/metric regressions, including endpoint/origin/route rejection, malformed trial IDs, partial-percentile labels, and planned outcome denominators; they are not a physical Windows result, live-provider result, or new latency measurement. Record the actual HEAD/status and rerun on Windows; later documentation-only commits do not replace that rerun.
- **Published refactor `aa94827…`:** build succeeds; **22 engine passed**; agent **41 total / 34 passed + 7 skipped** on Windows; local Node WebRTC **1 passed** when host ICE candidates work. Total **57 passed + 7 skipped / 64 total**. The refactor's Linux checkpoint ran all fake-native tests and passed **64/64** (22 engine + 41 agent + 1 WebRTC).
- **Published latency-routing revision:** the observed Linux sandbox requested commands passed **23/23 engine** and **47/47 agent** (**70/70**, no skips), and the build passed; WebRTC was not rerun. Expected Windows result if every applicable test passes is **23 engine passed**, agent **47 total / 39 passed + 8 skipped**, and WebRTC **1 passed** when local ICE works: **63 passed + 8 skipped / 71 total** across the three test commands. The eight skips are the POSIX fake-helper fixture tests; the dry-run executor fence still runs. Real Windows helper checks remain the manual steps below.
- **Published compact-ID correction:** the observed Linux sandbox requested commands passed **23/23 engine** and **49/49 agent** (**72/72**, no skips), and the build passed; WebRTC was not rerun. Expected Windows result if every applicable test passes is **23 engine passed**, agent **49 total / 41 passed + 8 skipped**, and WebRTC **1 passed** when local ICE works: **65 passed + 8 skipped / 73 total** across the three test commands. These counts do not close live schema acceptance or the manual Windows/provider gates.
- **Test 5 correction checkpoint:** the observed Linux sandbox passed **26/26 engine**, **63/63 agent**, and **1/1 Node WebRTC** (**90/90 including WebRTC**), plus the build. Expected Windows result if every applicable test passes is **27 engine passed**, agent **63 total / 55 passed + 8 skipped**, and WebRTC **1 passed** when local ICE works: **83 passed + 8 skipped / 91 total** across the three test commands. The eight skips remain the POSIX fake-helper fixture tests. These counts do not close live model/STT acceptance, physical capture, or the manual UI-churn gates.

If local WebRTC fails, isolate host-candidate/network issues from STUN with internet:

```powershell
$env:AGENT_TEST_STUN = "stun:stun.l.google.com:19302"
npm run agent:test:webrtc
```

Record which mode passed. Do not hide a local-candidate failure by reporting only the STUN result.

Build and publish the native helper:

```powershell
dotnet build ./native/WindowsAgent/Cuebolt.WindowsAgent.csproj -c Release
powershell -NoProfile -ExecutionPolicy Bypass -File ./native/WindowsAgent/build.ps1
```

Expected executable (relative path `native/WindowsAgent/publish/win-x64/Cuebolt.WindowsAgent.exe`):

```text
C:\cuebolt\native\WindowsAgent\publish\win-x64\Cuebolt.WindowsAgent.exe
```

Keep the entire publish directory together. The execution-policy bypass applies only to this local build command; do not change machine-wide policy.

## 4. Verify dry-run transport and real devices safely

Create a local environment file:

```powershell
Copy-Item .env.example .env
notepad .env
```

For this phase set:

```dotenv
AGENT_HOST=127.0.0.1
AGENT_PORT=8787
AGENT_DRY_RUN=true
AGENT_SERVE_CONSOLE=true
AGENT_PROXY_TARGET=http://127.0.0.1:8787
AGENT_PAIRING_CODE=replace-with-your-own-test-code
AGENT_ICE_SERVERS=[]
```

Start two terminals from `C:\cuebolt`:

```powershell
# Terminal 1
npm run agent:host

# Terminal 2
npm run dev -- --port 3000
```

Open `http://localhost:3000` → **Real agent**:

1. Enter the pairing code and select **Connect dry-run**. Expect `connected`.
2. Type `transport test`. Expect one inference, one complete wait command, one execution, and `DRY RUN — no OS input was sent`.
3. Disconnect. Reconnect with a wrong code and confirm rejection; then use the correct code.
4. Select **Share screen + mic**, approve the real screen and microphone, and verify the preview and counters increase. Dry-run intentionally drops microphone packets instead of transcribing them.
5. Disconnect and confirm capture stops.

Run the reproducible Chromium checks while the dry-run host and Vite are running:

```powershell
npx playwright install chromium
$env:SMOKE_PAIRING_CODE = "replace-with-your-own-test-code"
$env:SMOKE_RESULT_PATH = "C:\cuebolt\benchmarks\windows-smoke-typed.json"
npm run smoke:real

$env:SMOKE_RESULT_PATH = "C:\cuebolt\benchmarks\windows-smoke-capture.json"
npm run smoke:real -- --capture
```

Run them **serially**. Before starting either smoke, select **Disconnect & stop capture** in every manual Real agent tab and close those tabs. The host permits only one console; a manual browser plus the smoke’s Chromium peer causes `Another console is already connected`. If a previous attempt may still be registered, press `Ctrl+C` in the host terminal and restart `npm run agent:host` before retrying. Do not keep a manual Real agent connection open while the smoke runs.

Expected in each JSON result:

- `ok: true`, `mode: dry-run`, `errors: []`.
- `diagnosticsActionTimings: 1`, `diagnosticsIceOmitted: true`, and `diagnosticsSensitiveKeysOmitted: true`.
- Capture mode also has `diagnosticsJpegOmitted: true` and at least 10 encoded frames/audio packets.
- Every tab has zero horizontal overflow.

The capture smoke uses Chromium **fake devices**. It does not replace the physical-device check above.

## 5. Test the real Windows helper and a harmless native click

Open the dedicated harmless test window and keep it in the foreground. In PowerShell:

```powershell
$exe = "C:\cuebolt\native\WindowsAgent\publish\win-x64\Cuebolt.WindowsAgent.exe"
'{"id":"ping-1","type":"ping"}' | & $exe --allowed-targets '["inspect-only"]' |
  Tee-Object -FilePath C:\cuebolt\benchmarks\windows-native-ping.json
```

Expected JSON contains `"ok":true` and numeric `"protocol":1`. Any other protocol, startup error, or missing response is a **fail**; do not continue to live input.

Then take a snapshot:

```powershell
'{"id":"1","type":"snapshot"}' | & $exe --allowed-targets '["inspect-only"]' |
  Tee-Object -FilePath C:\cuebolt\benchmarks\windows-native-snapshot.json
```

Inspect the JSON:

- `ok` must be `true`.
- `truncated` must be `false`.
- `foregroundWindow` must be the intended app.
- Choose a harmless interactive element with a **unique** original `id`. IDs are exact/case-sensitive: `AutomationId`, or `name:<Name>` when no AutomationId exists. Inspect `controlType`/`controlPatterns`; real structural or noninteractive metadata fails closed.
- Record its per-snapshot `compactId` separately. It is only a local mapping, never an allowlist identity. Avoid IDs containing commas/newlines and ambiguous duplicate IDs.

If `truncated` is `true`, **stop**. The current helper disables input for that window; choose a simpler test window or fix the traversal rather than bypassing the fence.

**Cache-equivalence gate — required for the optimized snapshot, no input involved.** Set `$env:CUEBOLT_VALIDATE_UIA_CACHE = '1'`, take another full-UIA snapshot, save it as `windows-native-cache-validation.json`, then remove the environment variable. Require `ok: true`; a cached/live metadata mismatch is a failure. Build revisions `dff0699958ec56a1180bc2af3477b4a0d24ecdb3` (pre-optimization) and `8172045743bc1a50e1856fa10542a2a9c87f983d` (validated optimization) into separate publish directories. Against the same unchanged foreground UI and in the same full-UIA mode, compare `semanticHash`, ordered elements/compact IDs, `visitedCount`, and `truncated`; ignore only capture timestamps and intentionally added timing fields. Include a modal dialog with descendants and a dense tree that exercises traversal/truncation limits. The optimized code batches seven metadata reads with `GetUpdatedCache` at the original dequeue boundary; it does not use `FindAll` or cached click fences. Linux compilation and source-equivalence checks do not close this physical provider gate, and no performance improvement may be claimed without paired timings.

Set the exact unique ID and hash from that same snapshot:

```powershell
$targetId = 'PASTE_EXACT_UNIQUE_ID'
$compactId = 'PASTE_POSITIVE_INTEGER_COMPACT_ID'
$expectedHash = 'PASTE_64_LOWERCASE_HEX_CHARACTERS'
if ([string]::IsNullOrWhiteSpace($targetId) -or $targetId.StartsWith('PASTE_') -or $compactId -notmatch '^[1-9][0-9]*$' -or $expectedHash -cnotmatch '^[a-f0-9]{64}$') {
  throw 'Set the real targetId, compactId, and semanticHash from the same snapshot first'
}
$allowed = ConvertTo-Json -InputObject @($targetId) -Compress
```

**No-input gate 1 — stale hash.** Expected: `ok: false`, `stale: true`, a semantic-hash error, and **no mouse movement/click**:

```powershell
$zeroHash = '0' * 64
$request = @{
  id = '2'
  type = 'click'
  targetId = $targetId
  compactId = [string]$compactId
  expectedHash = $zeroHash
} | ConvertTo-Json -Compress
$request | & $exe --allowed-targets $allowed |
  Tee-Object -FilePath C:\cuebolt\benchmarks\windows-native-stale-reject.json
```

**No-input gate 2 — allowlist.** Use the valid hash but an ID outside the allowlist. Expected: `ok: false`, a target-not-allowlisted error, and **no mouse movement/click**:

```powershell
$request = @{
  id = '3'
  type = 'click'
  targetId = 'definitely-not-allowlisted'
  compactId = [string]$compactId
  expectedHash = $expectedHash
} | ConvertTo-Json -Compress
$request | & $exe --allowed-targets $allowed |
  Tee-Object -FilePath C:\cuebolt\benchmarks\windows-native-allowlist-reject.json
```

If either no-input gate fails, **stop**. Do not proceed to a valid click.

**Real-input gate — manually authorized harmless click.** This direct helper request bypasses browser approval; you are manually authorizing this one action. Keep the dedicated harmless target foregrounded and expect the exact visible result you documented for that control. Run only after both no-input gates pass:

```powershell
$request = @{
  id = '4'
  type = 'click'
  targetId = $targetId
  compactId = [string]$compactId
  expectedHash = $expectedHash
} | ConvertTo-Json -Compress
$request | & $exe --allowed-targets $allowed |
  Tee-Object -FilePath C:\cuebolt\benchmarks\windows-native-click.json
```

Expected: `ok: true`, `acknowledged: true`, the same `targetId`, coordinates inside the intended target, and the **visible intended outcome**. If the hash is stale, no click should occur; retake and inspect a fresh snapshot rather than reusing the old hash. Acknowledgement without the intended visible outcome is not a task-success pass. Record any wrong click as a failure.

## 6. Configure and start live mode

Obtain keys and exact available model names from your provider accounts. Examples in `.env.example` are not guarantees of current account availability.

Edit `.env` locally:

```dotenv
AGENT_HOST=127.0.0.1
AGENT_PORT=8787
AGENT_DRY_RUN=false
AGENT_SERVE_CONSOLE=true
AGENT_PROXY_TARGET=http://127.0.0.1:8787
AGENT_PAIRING_CODE=use-at-least-16-random-characters
AGENT_ICE_SERVERS=[]
AGENT_MODEL_PROVIDER=gemini

GEMINI_API_KEY=your-local-key
GEMINI_MODEL=your-available-fast-multimodal-model
GEMINI_THINKING_BUDGET=0
DEEPGRAM_API_KEY=your-local-key
DEEPGRAM_MODEL=your-available-streaming-model
DEEPGRAM_ENDPOINTING_MS=300
DEEPGRAM_UTTERANCE_END_MS=1000

WINDOWS_AGENT_PATH=C:\cuebolt\native\WindowsAgent\publish\win-x64\Cuebolt.WindowsAgent.exe
AGENT_ALLOWED_TARGETS=exact-unique-harmless-target-id
AGENT_REQUIRE_APPROVAL=true
```

For a **DeepSeek interactive run instead**, change the provider and replace the Gemini entries with your own explicit choices (the placeholders below are intentionally not usable defaults):

```dotenv
AGENT_MODEL_PROVIDER=deepseek
DEEPSEEK_API_KEY=your-local-key
DEEPSEEK_MODEL=your-exact-account-model-id
DEEPSEEK_THINKING=choose-enabled-or-disabled
# DEEPSEEK_REASONING_EFFORT=choose-only-when-enabled
DEEPSEEK_BASE_URL=https://api.deepseek.com
# Optional: DEEPSEEK_IMAGE_DETAIL=low
# Optional: DEEPSEEK_MEDIA_MODE=auto
# Optional: DEEPSEEK_MAX_OUTPUT_TOKENS=
```

Enabled thinking requires an explicit `low`, `high`, `max`, or documented compatibility effort. If you choose disabled thinking, set `DEEPSEEK_THINKING=disabled` and leave `DEEPSEEK_REASONING_EFFORT` unset; any value, including `none`, is rejected and the request omits `reasoning_effort`. Do not select a model or effort merely because it appears in an example; verify current account/model documentation first.

- `AGENT_ALLOWED_TARGETS` is app-agnostic and shared by the selected provider prompt and native executor. Include the exact original UI Automation ID of each control you intend to allow in any app. Compact prompt IDs are mapped back to these identities by the trusted host and are never allowlist entries themselves. Disabled, offscreen, zero-area, unallowlisted, and real structural/noninteractive elements remain excluded; do not assume that allowlisting makes every generic `card` eligible.
- Native compact IDs are assigned after native deduplication and before host allowlist filtering/ranking; nonsequential IDs are normal. Gemini 3 structured output constrains click IDs to the exact first fields emitted in that request's target lines. The host also rejects unlisted IDs, duplicates, changed mappings, unsupported operations, and every extra field before engine dispatch. Numeric and string JSON forms work only when they normalize to an exact prompted ID. A legacy snapshot without compact IDs accepts only its exact original-ID fallback. Do not “fix” a rejection by allowlisting `1`/`2`, compact IDs, labels, or coordinates.
- For Gemini 3, leave `GEMINI_THINKING_LEVEL` and `GEMINI_MEDIA_RESOLUTION` unset to use LOW media when an image is attached and the exact-model thinking defaults. The adapter never sends `thinkingBudget` for Gemini 3. For older models, remove `GEMINI_THINKING_BUDGET` if unsupported; an explicit thinking-level override is accepted only for Gemini 3.x. Check current model documentation before overriding an unlisted alias.
- Exact `gemini-3.5-flash-lite` defaults to 48 output tokens and is capped at 64; other models retain 512. Leave `GEMINI_MAX_OUTPUT_TOKENS` unset/blank to defer to the adapter. `GEMINI_ELEMENT_LIMIT` defaults to 50 and accepts 40–60. Complete UIA with explicit `truncated: false` and unique readable eligible labels stays text-only even with one or two targets; visual intent, missing/truncated/unverified/unlabeled/ambiguous UIA, zero eligible targets, and `need_vision` use the downscaled image when available.
- For DeepSeek, verify the exact selected model's current thinking/vision/option support before sending real screen data. Final `content` alone is parsed for commands; `reasoning_content` is separate telemetry and never executable. Save provider status, usage, reasoning-token presence/absence, final-content timing, media route/hash, and any HTTP/rate-limit error. The adapter does not retry those HTTP errors. New action/export rows identify the provider; summarize DeepSeek separately from Gemini (`deepseekText`/`deepseekVision`) and resolve any mixed/unknown-cohort refusal before analysis. Mocked request tests do not prove live acceptance.
- Standard Vertex uses `GEMINI_VERTEX_PROJECT`, `GEMINI_VERTEX_LOCATION`, and `GEMINI_VERTEX_ACCESS_TOKEN`, with global, US/EU `.rep.`, or standard `REGION-aiplatform.googleapis.com` hosts. Priority PayGo is opt-in and official-Vertex-only. Mocked URL/header tests do not prove credentials, model/region support, or Priority capacity.
- LOW media and MINIMAL/LOW thinking are latency/quality trade-offs, not guaranteed improvements. If target selection or task success regresses, raise `GEMINI_MEDIA_RESOLUTION` and/or `GEMINI_THINKING_LEVEL` and rerun the same workload.
- Use `win-arm64` in the helper path on ARM64.
- `AGENT_ICE_SERVERS=[]` is for same-machine use only. Remote consoles need HTTPS and appropriate STUN/TURN configuration.
- Keep `AGENT_REQUIRE_APPROVAL=true` initially. A same-PC successful click while controlling another foreground app may be impossible because focusing the browser invalidates the hash. Use a properly deployed second-device console for approved control. If you temporarily disable approval for a harmless controlled demo, you explicitly accept that no approval gate exists; otherwise mark successful same-PC clicking as untested.

Start the production console:

```powershell
npm run build
npm run agent:host
```

Open `http://127.0.0.1:8787` → **Real agent**:

1. Confirm the terminal says `Mode: LIVE` and no missing configuration is reported.
2. Enter the pairing code and select **Share screen + mic**. Share the dedicated test screen and allow the microphone.
3. Switch to the harmless target window.
4. Wait for **Native: ready** *and* verify **Target** shows the expected application title. The native poll uses one completion-chained timeout with a configured 500 ms delay **after the previous read settles** (so cadence is delay + read time), not a fixed interval. Action barriers cancel pending timers; an already-running read finishes but remains stale, and polling resumes after native input settles on success or failure. Audio or typed intent received before a complete target snapshot is ready is dropped, not queued for later execution.
5. If the target is wrong, the snapshot is incomplete, or errors continue, **do not speak or approve an action**. Native readiness alone is not proof that the foreground title is the intended target.

For same-PC target control, use voice rather than typed instructions: focusing the browser to type can change the foreground target.

## 7. Execute the functional acceptance tests

After every test, select **Export JSON** and save it in a new trial folder; also select **Export JSONL** when you need event/metric/timing records independently. Exports omit binary media and credentials but may contain transcripts/UI text. The latency summarizer reads JSON, not JSONL.

| Test | Procedure | Pass evidence |
| --- | --- | --- |
| Real end-to-end action | With a harmless allowlisted target and your chosen approval policy, say the exact labeled target command. | Correct interim/final transcript; complete command for the exact compact ID; trusted mapping to the original allowlisted UIA identity; native acknowledgement; **visible intended outcome**. Acknowledgement alone is not success. |
| Non-command and indirect speech | With two harmless allowlisted targets, say `And that is`, filler, and stray/background speech while changing the harmless UI. Separately say a clear indirect command such as `Press the first digit.` only when exactly one listed target unambiguously matches. Repeat both cases and save provider/response evidence where available. | Non-command speech produces no physical click and no same-intent UI-retry loop; an untexted wait may show its existing bounded wait/action receipt. A valid indirect command acts only on the intended exact-ID target with the visible intended outcome. Any guessed click fails; mocked prompt tests are not a substitute. |
| Post-fence UI recovery | After a harmless command is generated, move/switch the target so the existing stale/incomplete fence rejects it, then restore/change the UI through v2/v3 **without new speech**. Afterwards issue a genuinely new final command. | After an executor-thrown `StaleCommandError`, the fenced final intent revision has zero automatic provider/local re-dispatches during UI recovery and no physical click. Only the new final transcript revision rearms inference and can act. A routine pre-execution stale-UI drop must not trigger this suppression. Never disable or bypass the fence to create this test. |
| Deepgram endpoint and correction | Speak two short harmless commands separated by more than the configured utterance gap. Separately say `Click One... actually click Two` before the endpoint and observe interim/final revisions. Record `DEEPGRAM_ENDPOINTING_MS` and `DEEPGRAM_UTTERANCE_END_MS`. | Separate silence-separated utterances receive distinct final epochs without multi-second stitching; stale interim text clears without becoming intent; pre-endpoint correction remains one utterance and only the corrected target can act. Post-endpoint correction is a new epoch and must be reported separately. Raw provider flags are needed to explain any recurrence. |
| Test 5 UI-churn transport repeat | Repeat the same harmless changing-UI/workload with start/end exports. Record counter deltas/time, `frameEncodeMs`, `frameTransportMs`, both browser/host audio-drop reason objects, RTT, and clock offset. | Report actual encoded FPS and encode/transport distributions with exact per-reason deltas. Compare against the Part A/B baseline; do not claim the ~140 ms wave or host-audio increase is fixed if it persists. Use the reasons to separate application work from Edge/OS/network checks rather than changing pacing blindly. Any wrong click fails. |
| Native incomplete versus zero-eligible | During harmless UI/foreground churn, record native status, provider `visionReason`/`promptEligibleCount`, and command/drop events. Note the native traversal/window circumstances manually because the export has no truncation-reason history. | `truncated`/missing/error snapshots always disable input and hold frames; `no-eligible-targets` is reported separately from `truncated`; no stale or unallowlisted click occurs. Do not weaken the native fence to make the test pass. |
| Compact-ID/schema regression | Repeat the harmless two-target text-route workload on the corrected revision. Inspect the exported prompt's exact first-field IDs, provider errors, command/action targets, and native outcome. Include a legacy no-compact-ID snapshot where available. Negative invented-ordinal/extra-field cases are covered by the automated regression; do not inject unsafe live commands to force them. | No structured-output HTTP 400; every valid executed command copies an exact prompted ID and maps to its unique original allowlisted UIA identity; no ordinal substitution, wrong click, or pre-validation `complete` log for a rejected output. Strict adapter rejections appear as provider/model errors rather than executor `commandsInvalid`. Save raw payloads/exports sufficient to identify any recurrence; mocked tests alone are not live acceptance. |
| Gemini 3 LOW/thinking quality | Run the same representative harmless tasks with the automatic LOW media and model-gated thinking settings. Inspect provider errors and export token usage. Raise resolution/thinking with the environment overrides if quality regresses, then repeat. | No schema/thinking/media HTTP 400; exact compact IDs map to the intended original identities; record task success and wrong clicks. Request-body tests alone are not a pass. |
| Automatic text/vision routing | On a complete, non-truncated UIA scene with unique readable labels, repeat a harmless labeled command with only one or two eligible targets. Separately try a visual/spatial instruction and a missing, truncated, empty, unlabeled, or ambiguous UIA scene. Exercise `need_vision` and mid-retry barge-in only with harmless targets. | Clean small UIA uses `route: "text"`, `mediaIncluded: false`, and `visionReason: "clean"`—target count alone must not force JPEG. Visual cues or poor/missing UIA use `route: "vision"` with LOW media; omitted truncation metadata is `unverified`, never assumed complete. `needVision` records included or unmet vision demand; `intentRequiresVision` and `visionReason` distinguish intent/model signals from UIA quality. At most one marked `visionRetry` occurs per intent/UI/hash epoch; abort leaves `streamCompletedAt` unset and causes no loop. |
| Duplicate-click suppression | Issue one finalized harmless command and let its click change the UI through v2/v3. Include a legitimate different-target next step, then a distinct final utterance if same-text/same-target reuse is required. | The acknowledged target is not physically clicked again under the same intent; any repeated model command increments `commandsDuplicate`; a different next-step target still works; a distinct final utterance ID rearms it. Repeated provider IDs/segments remain suppressed. Any unintended physical repeat fails. |
| Repeated STT finals | Using a harmless reversible control, speak the same labeled command as two intentional utterances and observe the transcript/intent revisions. Retain the mocked repeated-segment and array/scalar `channel_index` tests. | Distinct accepted final IDs and timed stream positions can create separate intent epochs; repeated provider segment identities do not append or emit twice. Untimed messages retain the conservative legacy fallback. Only the intended physical clicks occur. |
| Concurrent loops | Watch capture counters during inference/execution and repeat while speaking and changing the harmless UI. | Capture continues during model/action work; events show independent frame/intent/infer/execute activity; exports contain raw timings. |
| Local fast-path and fallback | On the PC, issue only a unique, harmless direct-label command and inspect `routes`/`providerRequests`. Use the automated one-slot action-queue regression for the deliberate drop case; do not flood a live queue with unsafe commands. | A confident local click uses `fast-path` through the same intent/UI/hash/allowlist/native fences. An ordinary failed/dropped local attempt becomes eligible for provider fallback instead of an immediate local retry; an executor-thrown `StaleCommandError` instead blocks that intent revision until a new final transcript. The automated regressions cover both paths. On the PC, record `durationMs`, actual provider-request count, duplicates, and visible outcome, and fail any continuing retry loop or unintended click. |
| 30 FPS vs ~2 FPS | Export at start/end of a timed 30-second changing-UI workload. | Calculate encoded FPS from counter delta/time and inference starts delta/time. Report actual FPS; inference starts must not exceed the 500 ms minimum-interval policy. Idle inference is not expected to run continuously at 2 FPS. |
| Latest-frame backpressure | During a slow model response, continually change the harmless UI. | `framesCoalesced` increases, newest UI version is used, old work is cancelled/fenced, and no stale action is acknowledged. Automated regressions also require both `uiVersion` and `semanticHash` for candidate-cache reuse, so a same-hash/new-version frame cannot reuse stale candidates. |
| Stale-coordinate rejection | After a command is generated but before execution/approval, move, resize, hide, or switch the target. | Stale/drop event increments and no visible click occurs. The zero-hash native test above must also pass. |
| Mid-sentence barge-in | Allowlist two harmless, distinctly labeled controls. Start the first labeled command, then interrupt before endpoint with the second. Repeat at least 10 times. | Old inference/intent epoch is cancelled; only the final target is acted on. Any old-target click is a failure. |
| Idle inference control | Leave the target static and the room quiet for 60 seconds after an action. Export before/after. | `inferencesStarted` and Gemini token usage do not increase. Capture may continue; background noise that creates real intent must be reported. |
| Complete streamed commands | Inspect command/action events, provider request `streamCompletedAt`, and provider errors; retain automated fragmented-JSON and early-cancellation tests. | Only complete schema-valid commands execute. `streamCompletedAt` means successful EOF/parser completion only; aborts/errors/early termination leave it unset and cancel the body. **Live proof remains BLOCKED** until a real provider run verifies command/action timestamps against exported successful-stream completion timestamps. |
| Acknowledged multi-step revalidation | On the dedicated Calculator, request the four ordered clicks. After the first acknowledged click, allow only the expected click-induced UI change; separately repeat with an external foreground/target change or new interim intent during the fresh capture. Do not inject unsafe commands. | Successors re-resolve by original UIA identity to the new compact IDs only after explicit acknowledgement and a trusted complete capture. Any external frame/intent replacement during capture, foreground/metadata/allowlist mismatch, invalid command, or missing acknowledgement drops the entire old remainder with drop telemetry. Periodic/post-action captures never overlap and a stale poll cannot replace the new epoch. Physical outcome and wrong clicks still require manual labels. |
| Approval and rejection | With approval enabled, reject once; then change the UI before approving another. | Rejection causes no input; changed UI causes a stale drop. Successful approval requires a stable target/foreground setup. |
| Disconnect/startup race | Disconnect immediately after Share/Connect during provider/native initialization; reconnect. Repeat 10 times. | Capture stops, runtime stops, no action occurs after disconnect, and reconnection works. |
| DPI and monitors | Repeat successful and stale tests at different display scaling and on each available monitor. | Record scaling/monitor/coordinates and visible outcome. Any wrong click fails this test. |
| Action coverage | Check the commands you need against the implementation. | Only allowlisted id-based click/wait/screenshot execute. Native and dry-run `execute()` repeat schema/target validation even when called directly. Typing/key/hotkey/scroll/double-click/right-click/coordinate requirements are **BLOCKED** and fail closed without a native request or successful action receipt. |

## 8. Measure real concurrent latency

**Retention and timing definitions:** diagnostics are bounded snapshots, not a durable audit log. They retain the last **500 browser events, 256 frame-transport samples, 256 frame-encode samples, 256 action timings, 256 provider-request timings, 256 local-route diagnostics, 4,096 command-timing identities, and 128 engine latency samples**; older records are overwritten. Frame/audio drop-reason objects are cumulative counters, not sample arrays. Runtime metrics omit JPEG media before control-channel serialization. Export after every trial and at least every 200 actions in a long trial so overlapping exports can be deduplicated without losing earlier actions. Use only the final export for cumulative counters. JSONL includes independent browser-event, capture/audio, runtime-counter, usage, route, engine, action, provider-request, and command-timing records; it is not an unlimited host log and is not accepted by `diagnostics:summary`.

- Provider `primaryAttempts` counts actual HTTP attempts to the configured primary model, including retries. A same-model retry is not fallback; `fallbackUsed`/`fallbackModel` must not be inferred from retry count. `finalStatus` is `streaming`, `completed`, `error`, or `aborted`, and terminal publication also occurs on EOF, error, abort/backoff, and early consumer return.
- Command timing identity is request/stream plus command ordinal; exported command IDs are request-scoped so two logical requests cannot collapse into one action row. Missing explicit acknowledgement produces no executor acknowledgement timestamp or engine latency sample. Rejected successors retain ordinal, EOF, invalidation time, and reason telemetry.
- `intentAt` is host receipt of the final intent/transcript, not the start of speech.
- `commandCompletedAt` is when the complete command is parsed and fenced.
- `actionAt` is the explicit executor callback/acknowledgement; `finalIntentToActionMs = actionAt − intentAt`. A bare executor return is not acknowledgement, and native clicks require `acknowledged:true`.
- `latestStimulusToActionMs = actionAt − max(intentAt, frameAt)` for the frame/intent used by that command.
- Every derived latency requires finite, ordered clock evidence. Negative/non-finite intervals are unknown and are never clamped to `0`; invalid exported final samples are excluded and counted in `invalidTimingCount`. Null, numeric strings, and booleans are not accepted as numeric measurements. Resolve invalid evidence before acceptance.
- `deltaBeforeStreamEndMs = streamCompletedAt − dispatchedAt`; negative means validated queue handoff followed EOF. `done` is a hard consumption boundary. First-observed event timestamps survive incremental snapshot merges, while queue/executor/stream-derived durations are recomputed; the executor's monotonic `nativeRoundTripMs` is preserved rather than recomputed from wall time.
- `frameTransportMs` is corrected browser capture timestamp to host packet receipt; it includes browser draw/async JPEG encode/readback/packet construction plus send/host scheduling. It is not pure network or end-to-end latency, and its definition was not changed.
- `frameEncodeMs` covers browser `drawImage` through JPEG blob readback and packet construction, excluding WebRTC send/host receipt. Use it with `framesDroppedByReason`, `audioDroppedByReason`, and host `audioPacketsDroppedByReason` during the repeated UI-churn run; see [`TEST5-FINDINGS.md`](./TEST5-FINDINGS.md) for the old-counter limits.
- The summarizer aggregates only `ok: true` click timings. Failed, rejected, stale, and no-action trials do not appear in those percentiles, so always report the latency sample count and manual task-success rate together to avoid survivorship bias.

The existing ignored `.cache/latency-check-summary.json` is earlier evidence, not a passing baseline: four acknowledged clicks produce p50 **928 ms**, p95/p99 **1,723 ms**, mean **1,205 ms**, and `targetUnder1000Ms: false`. Its application outcomes are unlabeled. Use it as a failure to investigate, not as a substitute for the new representative runs below.

1. Predeclare the metric: this project’s `finalIntentToActionMs` is **host receipt of final intent → executor acknowledgement**. Also record visible task-completion time separately if the challenge requires it.
2. Keep model, prompt, thinking setting, target, instruction, frame workload, endpointing, DPI, and network unchanged.
3. Run warm-ups separately, then at least **30 independent representative trials** (50+ gives a more useful tail estimate). Do not discard failed/no-action trials; report them and the success rate separately.
4. Export after every trial into `C:\cuebolt\benchmarks\diagnostics`. Restart/disconnect between independent workloads where practical.
5. Record a manual outcomes CSV at `benchmarks/outcomes.csv`: `trial,file,taskSuccess,attemptedClicks,wrongClicks,notes`. Use `true`/`false` for taskSuccess and nonnegative integers for the click counts. `attemptedClicks` means physical native click attempts, not rejected/stale commands. The summarizer cannot infer task success or wrong clicks from input acknowledgement.
6. Run:

   ```powershell
   npm run diagnostics:summary -- ./benchmarks/diagnostics --out ./benchmarks/real-concurrent-summary.json
   ```

7. Calculate the manual outcome rates and save them:

   ```powershell
   $rows = @(Import-Csv .\benchmarks\outcomes.csv)
   if ($rows.Count -eq 0) { throw "No outcome rows" }
   $succeeded = @($rows | Where-Object { $_.taskSuccess.Trim().ToLower() -eq "true" }).Count
   $attempted = ($rows | Measure-Object -Property attemptedClicks -Sum).Sum
   $wrong = ($rows | Measure-Object -Property wrongClicks -Sum).Sum
   if ($null -eq $attempted -or $attempted -le 0 -or $wrong -lt 0 -or $wrong -gt $attempted) { throw "Invalid click counts" }
   [ordered]@{
     trials = $rows.Count
     taskSuccesses = $succeeded
     taskSuccessRate = $succeeded / $rows.Count
     attemptedClicks = $attempted
     wrongClicks = $wrong
     wrongClickRate = $wrong / $attempted
   } | ConvertTo-Json | Set-Content .\benchmarks\real-outcome-summary.json
   ```

8. Inspect:
   - `concurrentSuccessfulClicksByRoute.fastPath/geminiText/geminiVision.finalIntentToAction.p50Ms/p95Ms/p99Ms` and `count`. Legacy `uia-text` samples are included in `geminiText`; missing/unrecognized routes remain `unknown`.
   - `acceptanceGate` and `unclassifiedClickCount`. A `null` gate means no samples/unknown, not a pass; resolve unclassified clicks before acceptance. `concurrentSuccessfulClicksAllRoutesSecondary` is context only and must not be used to mask a slow Gemini route.
   - `invalidJsonFiles` and `invalidTimingCount`—resolve these before acceptance.
   - Per-file frame transport, engine drops/stale counters, and capture counters. Use the final export for each trial when reading cumulative counters; do not sum repeated exports.
   - `real-outcome-summary.json` alongside latency.

The percentile method is nearest-rank: `sorted[ceil(p/100 × N) − 1]`. The Gemini latency target passes only when **each populated Gemini route—text and vision separately—has real concurrent p95 < 1,000 ms** under the agreed workload and the reported task-quality results are acceptable. Fast-path samples cannot substitute for missing Gemini evidence. `targetUnder1000Ms` and `acceptanceGate` cover only their stated concurrent latency checks, not the whole assignment. Task-success rate is successful trials / all trials; wrong-click rate is wrong physical clicks / all attempted physical clicks. Meet the challenge’s predeclared quality thresholds—do not invent one after seeing results—and any wrong click in a safety test fails that test.

Also evaluate the separate route/provider gates instead of hiding them inside the aggregate percentile:

- Local fast-path actions are measured against the same **< 1,000 ms** target as other routes; report sample count and `routes[].durationMs` alongside end-to-end action timings.
- Gemini **text** and Gemini **vision** actions each have their own **p95 < 1,000 ms** gate; do not let fast local clicks or one Gemini route mask another. Empty route samples are `null`/unknown, not a pass.
- Inspect per-request provider-native `candidatesTokenCount` and `thoughtsTokenCount`; the stated acceptance gates are **candidates <= 30** and **raw provider thoughts = 0**. A returned `0` is preserved. If the provider omits `thoughtsTokenCount`, it remains absent and `thoughtsTokenCountDerived` is `null`—unknown, never a fabricated passing zero. For a provider-supplied value, including `0` or `null`, that indicator is `false`. `includeThoughts: false` or MINIMAL thinking alone does not prove zero raw thinking tokens.
- Engine `commandsDuplicate` must remain **0** in the accepted workload; investigate every unintended repeat rather than filtering it out of latency samples.
- Measure dense-scene prompt-token behavior against the predeclared flatness criterion. The 40–60 element cap and mocked prompt bodies do not prove live prompt-token flatness.

To localize a slow trial, use each raw action timing and the summarizer's `nativePhaseAttribution` count/percentiles:

| Segment | Measurement | Interpretation |
| --- | --- | --- |
| Intent → complete command | `commandCompletedAt − intentAt` | Final-intent receipt through complete parsed/fenced command. |
| Queue / executor | `queueDurationMs`, `executorDurationMs` | Validated queue wait and explicit acknowledgement duration; do not double-count their overlapping timestamps. |
| Host pre-native | `hostPreNativeMs = nativeCallStartAt − executorReceivedAt` | Host validation, approval, and target resolution; `approvalMs` is a subset. |
| Host write | `nativeHostWriteMs` | Monotonic stdin-write callback duration after host JSON serialization; not helper receipt, flush, or pure network time. |
| Request delivery / queue | `nativeRequestDeliveryMs = requestReceivedAt − submittedAt` | Same-machine wall-clock host-submit → helper-read interval. Includes host JSON serialization/write, pipe delivery, helper scheduling, and waiting behind an earlier helper request; excludes idle before submission. |
| Helper dispatch | `nativeHelperDispatchMs` | Helper Stopwatch parse/dispatch duration; excludes response diagnostic insertion, JSON serialization, and `WriteAsync`. |
| Helper phases | `nativeSnapshotMs`, `nativeValidationMs`, `nativeSendInputMs`, `nativeTotalMs` | Fresh UIA capture, fences/hit-test, `SendInput`, and total helper click Stopwatch. Total includes setup and excludes JSON write, so phases need not sum exactly. |
| Response residual | `nativeResponseResidualMs = nativeHostReceivedAt − responseSentAt` | Same-machine wall-clock helper-prewrite → host complete-line receipt. Includes response JSON serialization, `WriteAsync`, pipe delivery, and host scheduling; not flush proof or pure network time. |
| Host round trip / broad residual | `nativeRoundTripMs`; `nativeRoundTripResidualMs = nativeRoundTripMs − nativeTotalMs` | Monotonic host request/response and a broad approximate residual—not pure network time. Do not sum it with the granular/overlapping phases. Missing/negative values stay unknown. |
| Response → explicit ack | `hostResponseToAckMs = executorAckAt − nativeCallReturnAt` | Host response processing and callback scheduling after helper response receipt. `nativeHostReceivedAt` records the earlier complete-line boundary. |
| Total | `finalIntentToActionMs = actionAt − intentAt` | Final intent to explicit host executor acknowledgement, not verified task completion. |

Current-helper `ackSentAt` equals `responseSentAt` immediately before response serialization/`WriteAsync`; legacy `acknowledgedAt` may mean post-`SendInput`. Neither proves flush or host receipt. Protocol version 1 remains compatible: older helpers ignore the optional request `submittedAt` and omit the new response timing fields, so the host leaves those phases unknown. Malformed, negative, non-finite, or reversed-clock evidence is never clamped to zero. Fake-native phase values are synthetic. No fresh phased Windows run currently attributes the historical additional latency to UIA bounds, helper version, polling, or IPC; treat those only as hypotheses. The new fields localize future measurements but do not themselves prove a speedup. Do not remove approval, capture, revalidation, or safety checks merely to improve the number.

## 8A. Execute the real paired Calculator CLI

This procedure sends **real provider requests and real native input**. Use a dedicated harmless Calculator desktop, build the current C# helper first, and record the exact HEAD/status. Use published benchmark-hardening code revision `436828ce65afef9bc634fe2e96d2ac24a2dd9bfe` or a later checkout containing it for the new cohort/coverage behavior. The older performance/diagnostics code was validated at `8172045743bc1a50e1856fa10542a2a9c87f983d`; if the checkout is newer, including for documentation-only changes, rerun the applicable checks and record that actual HEAD rather than reusing the Linux result. Set `AGENT_DRY_RUN=false` explicitly; unset/true dry-run settings are refused. The loader still enforces the live pairing-code guard. Use exactly `gemini-3.5-flash-lite`, the published helper path, live Gemini credentials, and exact original UIA allowlist identities. This CLI is Gemini-locked: `AGENT_MODEL_PROVIDER=deepseek` is refused rather than silently producing mislabeled DeepSeek evidence. Interactive DeepSeek acceptance uses section 6/7 separately and has no paired benchmark parity claim.

For `--full-uia`, supply exactly **34 unique allowlisted eligible targets**. The runner refuses missing/unverified/truncated snapshots, a non-Calculator foreground title, partial UIA, or a target-count mismatch. The fake 34-element fixture is not a substitute. Automated input additionally requires `AGENT_REQUIRE_APPROVAL=false` and the explicit `--allow-unattended-input` flag; keep approval enabled unless you accept that controlled-demo risk.

From the repository root, after configuring the environment above, run these **four exact PowerShell commands**. They publish the current helper and then send real provider requests/native input. Use identical settings and iteration count; add `--vision` to both benchmark commands only for a matched vision pair:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\native\WindowsAgent\build.ps1
npm run benchmark:real -- --mode=sequential --multi-step --iterations=30 --full-uia --allow-unattended-input --out=.\benchmarks\real-sequential.json
npm run benchmark:real -- --mode=concurrent --multi-step --iterations=30 --full-uia --allow-unattended-input --out=.\benchmarks\real-concurrent.json
npm run benchmark:compare -- .\benchmarks\real-sequential.json .\benchmarks\real-concurrent.json --readme=README.md --out=.\benchmarks\real-comparison.json
```

Sequential mode waits for full EOF before draining the buffered response and re-captures/re-fences before every handoff. Concurrent mode dispatches complete validated objects before EOF. After an explicit acknowledged click, both atomically re-resolve all successors by original UIA identity against a trusted fresh capture; external frame/intent input pending at capture start or arriving during capture, foreground/metadata/allowlist/completeness mismatch, invalid command, or missing acknowledgement rejects the whole unexecuted remainder. Periodic and post-action helper captures are serialized and stale poll results are discarded. The periodic scheduler uses one completion-chained timeout rather than a fixed interval; an action cannot cancel an already-running helper read, so barrier/generation checks discard its late result and post-action capture queues behind it. Execution settlement is guaranteed by an outer per-command `finally`, including early-continue and failure paths. Record `finalIntentToActionMs` **and total acknowledged time** so this safety cost remains visible.

Each runner writes and flushes both JSON and a JSONL sidecar before setting its exit status; warm-up runs have separate JSONL records. Exit `2` means a technical/evidence gate failed; inspect the artifact rather than rerunning blindly. `technicalGatePassed` requires a real contract, complete acknowledged runs, applicable native JPEG metadata, artifact/CLI-requested provider media SHA-256/route parity, artifact/CLI-requested full-UIA/prompt parity, and declared cohort consistency. It does **not** include p95 acceptance or verify Calculator task success. Inspect `aggregate.latencyGatePassed` for `finalIntentToActionMs` and `aggregate.subSecondGatePassed` for both requested metrics: `null` means a genuinely empty plan with no runs, `false` means a malformed artifact or incomplete/invalid planned coverage or nearest-rank p95 ≥1,000 ms, and `true` requires complete planned coverage plus p95 strictly <1,000 ms. The combined gate also requires `cohortGatePassed`: a declared homogeneous complete cohort with raw provider/command and successful-model-click evidence; unbucketed/mixed-route/no-action arithmetic cannot pass it. Application outcome remains separate. `taskComplete` remains `null` and `taskSuccessVerified` remains `false`; add independent visible-outcome labels separately.

The comparator fails closed on configuration, metric-definition, endpoint host/region, warm-up/cohort, or allowlist/adapter/native-contract mismatch. It rejects duplicate, out-of-range, or extra measured/warm-up trial IDs; missing planned trials remain visible as failed coverage. It uses nearest-rank percentiles, labels partial distributions with valid/planned counts, keeps failed/no-action/unrun planned trials in the pass-rate and planned acknowledgement/outcome denominators, and makes incomplete coverage fail `latencyGatePassed`. Paired savings use only finite explicit final-intent/action pairs (with legacy fallback only when the new field is absent), never override a failed gate, and usage deltas are marked non-exact when usage is omitted. Its markdown/artifact reports TTFC and final-intent/action p50/p95/under-1-second rates separately for each mode. Requested vision without provider `mediaIncluded:true` and `route:"vision"` evidence is a warning, not a pass.

README contains one ordered `REAL-BENCHMARK-COMPARISON:START`/`END` pair. The comparator replaces only that block; duplicate/misordered markers fail, and if both markers are absent it appends a block. The checked-in block currently says no real paired result exists. Do not replace it with simulated or synthetic fixture output.

## 8B. Run the separate single-step sub-second protocol

This procedure is **implemented but unrun** on physical Windows/provider infrastructure. It sends real provider requests and real native input when the safety gates pass. Use published code revision `436828ce65afef9bc634fe2e96d2ac24a2dd9bfe` or a later checkout containing it, the same dedicated Calculator setup and prerequisites as section 8A, build/publish the current helper, record HEAD/status, and set `GEMINI_MULTI_STEP=false`. The CLI refuses a single-step run if that setting is true. Single-step is sequential-only, defaults to `Click 1`, one expected step, and one round; multiple executable commands are rejected before input.

```powershell
$env:GEMINI_MULTI_STEP = "false"
npm run benchmark:real -- --mode=sequential --single-step --warmups=3 --iterations=30 --full-uia --allow-unattended-input --out=.\benchmarks\real-single-step-text.json
npm run benchmark:real -- --mode=sequential --single-step --vision --warmups=3 --iterations=30 --full-uia --allow-unattended-input --out=.\benchmarks\real-single-step-vision.json
```

Run text and vision separately, not as one mixed sample. Text forces `mediaMode=never` and no JPEG capture/send; vision forces `mediaMode=always` and records JPEG/media evidence. The runner checks actual provider and command `origin`/`route`; mixed evidence fails the declared cohort. `LocalCommandRouter` is not installed by this CLI, so local `origin:"local"` performance is **unmeasured** and local/unknown commands fail closed rather than entering a model aggregate.

Use 2–3 warm-ups followed by 20–30 sequential measured trials (the commands use 3 + 30). `warmupRuns` and `warmupAggregate` are separate from `runs` and `aggregate`; failed warm-ups stop subsequent requests and leave unrun planned trials visible as failed coverage. The first executed run is marked `coldStartup`. Without warm-ups, that cold run stays in the measured aggregate with `includedInMeasuredAggregate=true`. Each trial creates a fresh provider adapter, so do not claim a reused warm provider connection.

Report `endpoint.host`, `endpoint.region`, and `cohort.plannedTrials`/`completedTrials` with every result. For each of `aggregate.timeToFirstCommand` and `aggregate.finalIntentToAction`, report nearest-rank `p50Ms`, `p95Ms`, `validSamples`/`plannedTrials`, `percentileCoverage`, and `under1sPercentage`. `percentileCoverage:"partial"` means the displayed distribution describes only valid completed samples and is not acceptance evidence; `"unavailable"` means no valid sample and `"empty"` is only a genuinely empty plan. Unrun planned trials remain in the planned acknowledgement and unverified-outcome denominators.

- `timeToFirstCommandMs` = final intent after initial capture → first executable parsed command. Provider TTFT and `providerRequests[].timeToFirstCommandMs` are different request-scoped measurements and are not substitutes.
- `finalIntentToActionMs` = final intent after initial capture → first successful native click acknowledgement; new `firstActionMs` is only a compatibility alias. Acknowledgement is not task success.

The under-1-second percentage uses **all planned measured trials**, including failed, missing, and unrun trials in the denominator. Percentiles use valid samples, are explicitly marked `partial` when planned coverage is incomplete, and never erase missing coverage. `aggregate.subSecondGatePassed` passes only for a declared homogeneous complete cohort with successful-model-click evidence when both metrics have complete planned coverage and nearest-rank p95 strictly `<1,000 ms`; a fast median, unbucketed/mixed-route aggregate, or latency-only/no-action artifact is insufficient. Missing/malformed/reversed clocks stay `null`, never zero. Initial capture/helper startup is excluded from final-intent metrics but included in `totalMs` and the cold-start report. The paired comparator in section 8A intentionally rejects single-step artifacts; use these per-cohort aggregates instead.

For vision Tests 2B and 2C, save and report separate artifacts with `providerRequests[].attempts[].httpStatus`, `providerRequests[].mediaBytes`, `captures[].mediaBytes`, media SHA-256 parity, and both latency summaries. HTTP 200 is not application accuracy; independent visible-outcome labels are still required. `thoughtsTokenCount:null` is unknown, not zero. No new live Tests 2B/2C result is claimed here.

## 9. Conditions that still cannot be marked passed

- **Real same-model sequential baseline:** the real CLI implements full-stream buffering before sequential execution and incremental concurrent dispatch with the same live driver, but it has **not been run on Windows/provider infrastructure**. Execute section 8A with identical multi-step settings and section 8B for separate single-step text/vision cohorts; retain raw results. Do not compare live concurrent results with the simulated sequential number, injected fixtures, or a different metric/cohort.
- **Rigorous live full-stream timing:** command/action and provider `streamCompletedAt` fields exist and are mocked-test covered. The timestamp is exported only for successful EOF/parser completion, not aborts/errors/early termination; `done` stops further command consumption. No real provider run has validated execution-before-stream-end behavior or provider/native media hash parity; do not claim either from timestamps or fake fixtures alone.
- **Fresh native phase attribution, cache equivalence, and acknowledged-click revalidation:** host/helper phase fields, completion-chained polling, capture serialization, atomic successor rebasing, and drop telemetry are source/mock/fake-native covered, but no fresh Windows export measures their physical cost or proves deployed-helper compatibility. The old/new semantic-hash, modal, truncation, and traversal comparisons in section 5 are unrun. UIA bounds, mixed helper binaries, polling, and IPC remain hypotheses. Do not claim a latency fix, cache equivalence, or residual attribution and do not remove fences without the section 5 and 8A evidence.
- **Route-specific latency, token, media-routing, and quality gates:** local fast-path and model text/vision p95 <1,000 ms each, candidates <=30, raw provider thoughts = 0 (omitted/null is unknown), clean-small-UIA text/no-JPEG routing, bounded vision escalation, duplicates = 0, sustained FPS, and dense prompt-token flatness still require representative on-PC evidence. Section 8B separates model text/vision and both requested latency metrics, but does not measure a local-router cohort. Mocked requests, microbenchmarks, and the simulated paired benchmark cannot close them.
- **Live compact-ID/schema acceptance:** the corrected request bodies and failure regressions are mocked-test covered, but no live Gemini 3.5 Flash-Lite request has accepted the new schema in this continuation. Rerun the reported six-call text-only workload on Windows, save exact prompts/raw responses and frame ID mappings, and require zero invalid drops and zero wrong clicks before closing the Live Test 2 failure. Historical token counts alone do not identify the raw payloads.
- **Typing, keyboard, hotkeys, scrolling, double-click, right-click, shell, or arbitrary-coordinate actions:** not implemented; only allowlisted id-based click/wait/screenshot are accepted, and diagnostic parser drafts do not change that boundary.
- **Atomic pixels/accessibility:** browser JPEG and native UI Automation are separate producers. Record this limitation; timestamp-matched capture remains engineering work.
- **Redaction, human/input arbitration, durable audit, and post-action task verification:** not implemented. Manual outcome labels are required for this evaluation.

## 10. Quick troubleshooting

| Symptom | Checks |
| --- | --- |
| Live config missing | Restart the host after editing `.env`; confirm it is `C:\cuebolt\.env`; run `Test-Path` on `WINDOWS_AGENT_PATH`. |
| Helper ping/startup fails | Install Microsoft.WindowsDesktop.App 8.x; keep publish files together; use the correct x64/ARM64 path; run host/target at the same integrity level. |
| Native incomplete | Use a simpler foreground test window. Do not bypass the input disable fence. |
| Wrong target | Wait for a fresh completion-chained poll (500 ms configured delay plus read time); verify foreground window and the console’s **Target** title before speaking. |
| Invalid click / target unavailable | Compare the logged target with the exact first field in that request's exported prompt and the same frame's `id`/`compactId`/`uiaId`. Ordinals and raw UIA identities are not aliases for an active compact ID. On the corrected Gemini 3 revision, inspect the adapter/provider error for an unlisted ID, duplicate mapping, or unsupported field; never relax the allowlist or executor. |
| Pairing rejected/busy | Use the exact current code, restart after `.env` changes, and disconnect the other console. |
| Smoke connection wait times out | Disconnect/close every manual Real agent tab and restart the host to clear a previous peer. Verify the pairing code and both health endpoints. The updated smoke prints the red error banner and event tail instead of hiding them. If the banner says WebRTC/control-channel timeout, test ICE/STUN next. |
| WebRTC timeout | Same PC: use empty ICE servers and `AGENT_TEST_STUN=off`. Remote: HTTPS plus correct STUN/TURN/firewall configuration is required. |
| Gemini error | Verify key, billing, model name/availability, region, and support for the configured `thinkingLevel`/`mediaResolution`. Unknown Gemini 3 aliases receive no automatic thinking field; thinking-level overrides are accepted only for Gemini 3.x. |
| Repeated click | Inspect `commandsDuplicate`, the intent revision, and final utterance identity. The same acknowledged target is blocked under one finalized intent; use a distinct accepted final utterance for an intentional same-text/same-target repeat. Duplicate provider IDs/segments stay suppressed, and different next-step targets remain allowed. |
| Deepgram error/no transcript | Verify key/model, outbound WSS/443 and proxy settings, microphone permission, and that **Host audio rx** increases. Dry-run intentionally does not transcribe. Timed result identities use stream `start` plus scalar/array `channel_index`; identical text at a new stream position can be intentional, while untimed messages use the conservative legacy fallback. |
| Approval always stale on one PC | Expected foreground-focus constraint. Use a second-device HTTPS console or accept that same-PC approved control of another app is not validated. |
| Low capture FPS | Record encoded/dropped counters, resolution, scaling, browser load, and other running apps; do not report the 30 FPS timer setting as measured FPS. |
| Summarizer finds no files | Use newly exported JSON `cuebolt-diagnostics-v1` files, not JSONL; check the directory, and remember dry-run/unknown-mode files are always excluded. Resolve `invalidJsonFiles`. |
| p95 too high | Use the timing decomposition above, STT endpointing, frame transport, and per-file drops. Report the result honestly rather than switching to the simulated benchmark. |

## 11. Local demo, source, findings, and repository gate

The source, tests, and findings are already published at the existing GitHub remote; run `git remote get-url origin` to identify it. **Do not run `git init` or create a replacement repository.** Publication does not prove fresh-clone or Windows acceptance; record those separately. On your PC, after the applicable tests above:

1. Confirm the local demo: dry-run host and Vite start, **Live lab** works, **Real agent** completes the typed dry-run smoke, and the README/runbook paths exist.
2. Confirm `README.md`, `docs/FINDINGS.md`, `docs/VALIDATION.md`, `docs/ADAPTERS.md`, `docs/WINDOWS-RUNBOOK.md`, source, and tests are present. Findings must list failures and unrun conditions, not only passes. Save raw evidence in the ignored evidence paths or outside the checkout; do not assume a clean clone contains your local raw results.
3. From `C:\cuebolt`, inspect the **existing** repository and its tracked content:

   ```powershell
   git status --short
   git remote -v
   git rev-parse HEAD
   git ls-remote origin refs/heads/main
   git check-ignore -v .env benchmarks\diagnostics benchmarks\outcomes.csv
   git ls-files .env benchmarks\diagnostics benchmarks\outcomes.csv
   git ls-files benchmarks
   git grep -n -I -E 'GEMINI_API_KEY|DEEPGRAM_API_KEY|AGENT_PAIRING_CODE' -- .env.example README.md docs
   ```

   The sensitive-path `ls-files` command must produce no output. Review `git ls-files benchmarks` and any untracked files shown by `git status --short`: generated Windows native/smoke JSON, real summaries, diagnostics, screenshots, transcripts, `.env`, keys, tokens, and personal data must not be staged or committed. Review the `grep` output; only empty/placeholder examples are acceptable. Some generated summary filenames are not automatically ignored, so **never use `git add .`**.

4. Preserve the existing remote and stage selectively only if you intentionally change source/docs:

   ```powershell
   git diff --check
   git diff --stat
   git status --short
   git add -- README.md docs/WINDOWS-RUNBOOK.md  # example only; substitute your intentional paths
   git diff --cached --check
   git diff --cached --stat
   git diff --cached
   ```

   Review the complete staged diff for credentials and raw evidence before any commit. If there are no intentional source/doc changes, skip staging and continue to the fresh-clone gate. Do not commit generated evidence merely to make `git status` clean.

5. Fresh-clone gate using the published repository:

   ```powershell
   git clone YOUR_EXISTING_REPOSITORY_URL C:\cuebolt-fresh
   Set-Location C:\cuebolt-fresh
   git rev-parse HEAD
   npm ci
   npm run build
   npm test
   npm run agent:test
   npm run benchmark:compare:test
   npm run diagnostics:summary:test
   $env:AGENT_TEST_STUN = "off"
   npm run agent:test:webrtc
   ```

**Repository pass:** the intended HEAD is pushed and cloned successfully; the fresh build/tests match the expected Windows counts for that HEAD; documentation and findings are present; no secrets/raw sensitive evidence are tracked; and the source checkout has no unintended staged changes. A push alone, local ZIP, or source folder does not pass the fresh-clone gate.

## 12. Final submission evidence

Include:

- Exact tested `git rev-parse HEAD`, repository URL, Windows/hardware/browser/provider/network environment.
- Automated command output and actual counts for the exact revision. Published benchmark-hardening code revision `436828ce65afef9bc634fe2e96d2ac24a2dd9bfe` passed pre-push Linux/mock validation at **50 engine/real / 106 agent / 8 comparator / 2 diagnostics-summarizer / 1 Node WebRTC**, with TypeScript, a 43-module Vite build, and 0-warning/error C# compilation. The older `8172045…` checkpoint (**50/97/5/2/1**) and other historical counts are not current acceptance counts. Physical Windows/provider/cache-equivalence/performance runs remain unexecuted. Record a later documentation checkout’s actual HEAD/status separately and rerun applicable checks before citing it.
- Dry-run smoke JSON and physical-device observations.
- Native `protocol: 1` ping, snapshot, zero-hash stale-rejection, allowlist-rejection, and harmless-click JSON plus visible-outcome notes.
- Live diagnostics exports and manual task-outcome/wrong-click CSV.
- Real concurrent summary with sample count, failures, and `nativePhaseAttribution` per-phase coverage included.
- Real sequential **and** concurrent raw JSON/JSONL from section 8A, plus the comparator artifact, complete-coverage `latencyGatePassed` result for each mode, total acknowledged time, and independent outcome labels. Also retain section 8B's separate 2–3-warm-up + 20–30-measured-trial text and vision JSON/JSONL, endpoint/region, cohort counts, cold-start marker, both metric summaries, and `subSecondGatePassed`. These modes are implemented but currently unrun; do not submit injected fixtures as a substitute.
- A findings document listing passes, failures, limitations, and the exact p50/p95/p99 calculation.

Until every applicable row has evidence, the honest status is **not all conditions passed**.
