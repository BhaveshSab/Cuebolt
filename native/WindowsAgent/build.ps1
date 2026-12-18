param(
  [string]$RuntimeIdentifier = "win-x64",
  [string]$Output = (Join-Path $PSScriptRoot "publish/$RuntimeIdentifier")
)

$ErrorActionPreference = "Stop"
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
  throw ".NET 8 SDK is required. Install it from https://dotnet.microsoft.com/download/dotnet/8.0"
}

& dotnet publish (Join-Path $PSScriptRoot "Skydive.WindowsAgent.csproj") `
  -c Release `
  -r $RuntimeIdentifier `
  --self-contained false `
  -o $Output
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "Published framework-dependent $RuntimeIdentifier helper to $Output"
Write-Host "Keep all published files together. The target PC needs Microsoft.WindowsDesktop.App 8.x."
Write-Host "Point WINDOWS_AGENT_PATH at $Output\Skydive.WindowsAgent.exe"
