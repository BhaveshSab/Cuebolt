# Skydive.WindowsAgent

Trusted same-user Windows helper for the Node agent host. It exposes a bounded JSON-lines protocol over stdin/stdout, captures the **foreground** window with UI Automation, and injects an allowlisted mouse click with `SendInput`.

## Status

- Source targets `.NET 8`, Windows 10 (17763+) / Windows 11, with Per-Monitor V2 DPI awareness.
- The project cross-compiled in the Linux workspace; the latest Release build completed with **0 warnings / 0 errors**. The latest source has not been re-published or run on a Windows desktop.
- It has **not run on a Windows desktop** in this environment. UI Automation provider compatibility, DPI/multi-monitor coordinates, integrity levels, and real input latency still require on-device tests.
- Only `snapshot`, `ping`, and allowlisted `click` requests exist. Typing, keyboard, scrolling, shell execution, and arbitrary coordinates are intentionally not implemented.

## Build on Windows

Install the .NET 8 SDK, then run in PowerShell:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ./native/WindowsAgent/build.ps1
# Optional on ARM64:
powershell -NoProfile -ExecutionPolicy Bypass -File ./native/WindowsAgent/build.ps1 -RuntimeIdentifier win-arm64
```

The output is framework-dependent. Keep the entire publish directory together and install the .NET 8 **Windows Desktop Runtime** (`Microsoft.WindowsDesktop.App` 8.x) on the target PC. Point `WINDOWS_AGENT_PATH` at the published `Skydive.WindowsAgent.exe`, not a copied standalone exe without its companion files.

## Inspect a snapshot before allowing input

Run the published exe with an exact, case-sensitive JSON allowlist. Target ids are the element's `AutomationId`, or `name:<Name>` when no AutomationId exists. Use a harmless test window:

```powershell
$exe = "C:\skydive\native\WindowsAgent\publish\win-x64\Skydive.WindowsAgent.exe"
'{"id":"ping-1","type":"ping"}' | & $exe --allowed-targets '["harmless-button"]'
'{"id":"1","type":"snapshot"}' | & $exe --allowed-targets '["harmless-button"]'
```

The ping response must contain `"ok":true` and numeric `"protocol":1`. The snapshot response contains `semanticHash`, `foregroundWindow`, `foregroundHwnd`, `truncated`, normalized `elements[].rect`, physical `bounds`, UIA metadata, and a per-snapshot `compactId`. The original `id` remains the exact allowlist identity; `compactId` is only a local mapping and is never an allowlist identity. Traversal is bounded at 2,048 elements / 8,192 visited / depth 12. Do not allowlist a target until its original id is unique and its role is understood. A truncated/unstable snapshot disables click input.

## Click safety sequence

The Node host also checks target allowlist, unique target identity, UI version, semantic hash, and intent revision. After any approval await it fences again. The native helper then independently:

1. Requires a nonempty allowlist at startup and an exact target match.
2. Takes a fresh bounded foreground-window snapshot and requires a complete/stable traversal.
3. Compares the request's expected SHA-256 semantic hash with the fresh tree, including window identity, original/compact element identity, metadata, enabled state, runtime ids, and physical bounds.
4. Rejects missing or duplicate targets, changed compact mappings, disabled/offscreen elements, foreground changes, and bounds changes.
5. Hit-tests the fresh center and requires the hit element to be the target or its descendant.
6. Repeats the bounds/enabled/foreground fence immediately before a three-event `SendInput` move/down/up sequence.

A response means **input was injected**, not that the application completed the task. Physical input is not transactional: a user or application can still change the UI in the small interval between the final fence and `SendInput`. Human/input arbitration and post-action verification remain necessary.

## Foreground-window constraint

The helper deliberately does not click a background window. On one PC, focusing the browser to approve an action can change the foreground hash and correctly cause a stale drop. Use a browser console on a second device for approved control of another Windows app. A controlled same-machine demo can set `AGENT_REQUIRE_APPROVAL=false` only if the operator accepts that risk and keeps the intended target in the foreground.

UI Automation cannot automate across different users or integrity levels. Run the host and target in the same user session without elevation. Remote desktop, secure desktop prompts, and applications with custom/nonstandard accessibility providers need separate testing.

## Protocol

Requests are one JSON object per line, at most 32 KiB:

```json
{"id":"req-1","type":"snapshot"}
{"id":"req-2","type":"click","targetId":"harmless-button","compactId":"12","expectedHash":"<64 lowercase hex characters>"}
{"id":"req-3","type":"ping"}
```

Responses contain the same `id` and `ok`. `compactId` is optional for legacy/direct requests but must be a JSON string when supplied; the Node host sends the original `targetId` separately and the helper validates both against the fresh hashed snapshot. Errors include `error` and `stale: true` when the input fence rejected the action. Diagnostics go to stderr; stdout is reserved for protocol responses. The Node executor kills and disables the native transport after a timeout or process failure so a late response cannot be confused with a new session.

## Privacy

Accessibility names, window titles, bounds, screen pixels, and microphone audio can be sensitive. This helper does not redact them. Use a dedicated test desktop and allowlist only harmless targets. Provider transmission is configured in the Node host, not in this executable.
