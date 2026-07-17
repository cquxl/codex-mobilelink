param(
  [int]$Port = 8788,
  [string]$Token = "",
  [string]$CodexHome = ""
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$RuntimeDir = Join-Path $ProjectRoot ".runtime"
$TokenFile = Join-Path $RuntimeDir "mobile-token.txt"

New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null

if (-not $Token -and (Test-Path -LiteralPath $TokenFile)) {
  $Token = (Get-Content -LiteralPath $TokenFile -Raw).Trim()
}
if (-not $Token) {
  $bytes = New-Object byte[] 24
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  $Token = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  Set-Content -LiteralPath $TokenFile -Value $Token -Encoding ASCII
}

if (-not $CodexHome) {
  $CodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }
}
if (-not (Test-Path -LiteralPath $CodexHome)) {
  throw "Codex data directory was not found: $CodexHome"
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "Node.js 18 or newer is required. Install it from https://nodejs.org/ first."
}

$env:PORT = [string]$Port
$env:HOST = "0.0.0.0"
$env:MOBILE_TYPER_TOKEN = $Token
$env:CODEX_HOME = $CodexHome
$env:CODEX_MINI_LOCAL_ONLY = "1"
$env:CODEX_MINI_DISABLE_A1_TUNNEL = "1"
$env:CODEX_MINI_DISABLE_IMESSAGE_NOTIFY = "1"

$address = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
  Sort-Object InterfaceMetric |
  Select-Object -First 1 -ExpandProperty IPAddress
if (-not $address) { $address = "localhost" }

Write-Host ""
Write-Host "Codex MobileLink is starting..." -ForegroundColor Cyan
Write-Host "Open this address on your phone (same LAN or VPN):" -ForegroundColor Green
Write-Host "http://$address`:$Port/?token=$Token" -ForegroundColor Yellow
Write-Host "Keep this window open. Press Ctrl+C to stop." -ForegroundColor DarkGray
Write-Host ""

Set-Location -LiteralPath $ProjectRoot
node server.js
