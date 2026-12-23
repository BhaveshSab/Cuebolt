# Cuebolt.WindowsAgent

Trusted same-user Windows helper for the Node agent host. It exposes a bounded JSON-lines protocol over stdin/stdout, captures the **foreground** window with UI Automation, and injects an allowlisted mouse click with `SendInput`.

## Status

- Source targets `.NET 8`, Windows 10 (17763+) / Windows 11, with Per-Monitor V2 DPI awareness.
- At validated code revision `8172045743bc1a50e1856fa10542a2a9c87f983d`, the project cross-compiled in the Linux workspace with **0 warnings / 0 errors**. A later documentation HEAD does not change that code result. The source has not been re-published or run on a Windows desktop in this environment.
- It has **not run on a Windows desktop** here. UI Automation provider compatibility, cache equivalence, semantic-hash parity, DPI/multi-monitor coordinates, integrity levels, real input latency, and any performance improvement still require on-device tests.
- Only `snapshot`, `ping`, `capture`, and allowlisted `click` requests exist. Typing, keyboard, scrolling, shell execution, and arbitrary coordinates are intentionally not implemented.

## Build on Windows

Install the .NET 8 SDK, then run in PowerShell:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ./native/WindowsAgent/build.ps1
# Optional on ARM64:
powershell -NoProfile -ExecutionPolicy Bypass -File ./native/WindowsAgent/build.ps1 -RuntimeIdentifier win-arm64
```

The output is framework-dependent. Keep the entire publish directory together and install the .NET 8 **Windows Desktop Runtime** (`Microsoft.WindowsDesktop.App` 8.x) on the target PC. Point `WINDOWS_AGENT_PATH` at the published `Cuebolt.WindowsAgent.exe`, not a copied standalone exe without its companion files.

## Inspect a snapshot before allowing input

Run the published exe with an exact, case-sensitive JSON allowlist. Target ids are the element's `AutomationId`, or `name:<Name>` when no AutomationId exists. Use a harmless test window:

```powershell
$exe = "C:\cuebolt\native\WindowsAgent\publish\win-x64\Cuebolt.WindowsAgent.exe"
'{"id":"ping-1","type":"ping"}' | & $exe --allowed-targets '["harmless-button"]'
'{"id":"1","type":"snapshot"}' | & $exe --allowed-targets '["harmless-button"]'
```

The ping response must contain `"ok":true` and numeric `"protocol":1`. The snapshot response contains `semanticHash`, `foregroundWindow`, `foregroundHwnd`, `truncated`, normalized `elements[].rect`, physical `bounds`, UIA metadata, and a per-snapshot `compactId`. The original `id` remains the exact allowlist identity; `compactId` is only a local mapping and is never an allowlist identity. Traversal is bounded at 2,048 elements / 8,192 visited / 8,192 queued / depth 12. Do not allowlist a target until its original id is unique and its role is understood. A truncated/unstable snapshot disables click input.

### Snapshot cache equivalence — required on Windows

The optimized snapshot calls `GetUpdatedCache` once for the current element at its original dequeue boundary and reads cached `AutomationId`, `Name`, `BoundingRectangle`, `IsEnabled`, `IsOffscreen`, `ControlType`, and `HasKeyboardFocus`. It does **not** use `FindAll`, cache descendants, or move metadata reads into sibling enumeration. Full element references still supply live supported patterns, runtime IDs, ancestor-modal walks, hit-tests, and click fences. `Click()`, `ComputeHash()`, `SupportedPatterns()`, `IsModal()`, deduplication, child enqueueing, and traversal limits are unchanged from the pre-optimization source; this structural fact is not a provider-equivalence test.

For an opt-in cached/live metadata check on a harmless foreground window:

```powershell
$env:CUEBOLT_VALIDATE_UIA_CACHE = '1'
'{"id":"cache-1","type":"snapshot","fullUia":true}' | & $exe --allowed-targets '["inspect-only"]' |
  Tee-Object -FilePath C:\cuebolt\benchmarks\windows-native-cache-validation.json
Remove-Item Env:CUEBOLT_VALIDATE_UIA_CACHE
```

Require `ok: true`; any cached/live mismatch returns an error and must stop acceptance. Also build the pre-optimization revision `dff0699958ec56a1180bc2af3477b4a0d24ecdb3` and the validated revision `8172045743bc1a50e1856fa10542a2a9c87f983d` into separate publish directories. On the same unchanged UI, compare `semanticHash`, ordered elements/compact IDs, `visitedCount`, and `truncated` in the same full-UIA mode. Include ordinary controls, a modal dialog with descendants, and a dense tree that exercises truncation/queue limits. Ignore only the intentionally added timing fields and capture timestamps. No such physical paired run exists yet; do not claim identical provider behavior or reduced latency without it.

## Click safety sequence

The Node host also checks target allowlist, unique target identity, UI version, semantic hash, and intent revision. After any approval await it fences again. The native helper then independently:

1. Requires a nonempty allowlist at startup and an exact target match.
2. Takes a fresh bounded foreground-window snapshot and requires a complete/stable traversal.
3. Compares the request's expected SHA-256 semantic hash with the fresh tree, including window identity, original/compact element identity, metadata, enabled state, runtime ids, and physical bounds.
4. Rejects missing or duplicate targets, changed compact mappings, disabled/offscreen elements, foreground changes, and bounds changes.
5. Hit-tests the fresh center and requires the hit element to be the target or its descendant. When a provider's `AutomationElement.FromPoint` returns an opaque ancestor container instead of the leaf control (observed on WinUI 3 / XAML apps such as Windows 11 Paint, where `FromPoint` returns the content `Pane` for every control), the helper accepts the point only if that hit element is an ancestor covering the target and the fresh snapshot shows the target (or a descendant) is the unique smallest interactive element containing the click point. Ties, overlays enumerated by the provider, unrelated hit elements, and non-covering ancestors still fail closed.
6. Repeats the bounds/enabled/foreground fence immediately before a three-event `SendInput` move/down/up sequence.

A response means **input was injected**, not that the application completed the task. Physical input is not transactional: a user or application can still change the UI in the small interval between the final fence and `SendInput`. Human/input arbitration and post-action verification remain necessary.

## Foreground-window constraint

The helper deliberately does not click a background window. On one PC, focusing the browser to approve an action can change the foreground hash and correctly cause a stale drop. Use a browser console on a second device for approved control of another Windows app. A controlled same-machine demo can set `AGENT_REQUIRE_APPROVAL=false` only if the operator accepts that risk and keeps the intended target in the foreground.

UI Automation cannot automate across different users or integrity levels. Run the host and target in the same user session without elevation. Remote desktop, secure desktop prompts, and applications with custom/nonstandard accessibility providers need separate testing.

## Protocol

Requests are one JSON object per line, at most 32 KiB:

```json
{"id":"req-1","type":"snapshot","submittedAt":1766000000000}
{"id":"req-2","type":"click","targetId":"harmless-button","compactId":"12","expectedHash":"<64 lowercase hex characters>","submittedAt":1766000000001}
{"id":"req-3","type":"ping"}
```

Responses contain the same `id` and `ok`. `compactId` is optional for legacy/direct requests but must be a JSON string when supplied; the Node host sends the original `targetId` separately and the helper validates both against the fresh hashed snapshot. Errors include `error` and `stale: true` when the input fence rejected the action. Diagnostics go to stderr; stdout is reserved for protocol responses. The Node executor kills and disables the native transport after a timeout or process failure so a late response cannot be confused with a new session.

Protocol version **1** is unchanged. The host adds an optional same-machine wall-clock `submittedAt`; it is diagnostic only and never participates in freshness or input fences. Current responses add `requestReceivedAt`, Stopwatch `dispatchMs` (parse/dispatch only), and pre-serialization/pre-write `responseSentAt`. Successful clicks set `ackSentAt` to that same boundary. The host derives:

- `nativeRequestDeliveryMs = requestReceivedAt − submittedAt`: host JSON serialization/write, pipe delivery, helper scheduling, and any wait behind an earlier request; pre-submission idle time is excluded.
- `nativeResponseResidualMs = nativeHostReceivedAt − responseSentAt`: response JSON serialization, `WriteAsync`, pipe delivery, and host scheduling.
- `nativeHostWriteMs`: separate monotonic host stdin-write callback duration, not helper receipt or flush proof.

These optional fields can overlap and are not pure network measurements. Older helpers omit them and the host leaves the new phases `undefined`; malformed or reversed-clock evidence also remains unknown. `responseSentAt`/`ackSentAt` does not prove flush or host receipt.

## Privacy

Accessibility names, window titles, bounds, screen pixels, and microphone audio can be sensitive. This helper does not redact them. Use a dedicated test desktop and allowlist only harmless targets. Provider transmission is configured in the Node host, not in this executable.
