param(
  [Parameter(Mandatory = $true)]
  [string]$PayloadFile
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CodexMobileLinkUiaSend {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);
  public const uint LEFTDOWN = 0x0002;
  public const uint LEFTUP = 0x0004;
}
'@

function Normalize-Text([string]$value) {
  return (([string]$value).Trim() -replace '\s+', ' ')
}

function Get-CodexWindow {
  $process = Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } |
    Sort-Object StartTime -Descending |
    Select-Object -First 1
  if (-not $process) { throw 'Codex desktop window not found' }
  return [pscustomobject]@{
    Handle = [IntPtr]$process.MainWindowHandle
    Root = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
  }
}

function Get-AllElements($root) {
  return $root.FindAll(
    [Windows.Automation.TreeScope]::Descendants,
    [Windows.Automation.Condition]::TrueCondition
  )
}

function Test-CurrentTitle($root, [string]$title, $all = $null) {
  $wanted = Normalize-Text $title
  if (-not $wanted) { return $true }
  if ($null -eq $all) { $all = Get-AllElements $root }
  for ($i = 0; $i -lt $all.Count; $i++) {
    try {
      $element = $all.Item($i)
      if ($element.Current.ControlType -ne [Windows.Automation.ControlType]::Text) { continue }
      $rect = $element.Current.BoundingRectangle
      if ($rect.Width -le 0 -or $rect.Height -le 0 -or $rect.X -lt 230 -or $rect.Y -lt 35 -or $rect.Y -gt 110) { continue }
      if ((Normalize-Text ([string]$element.Current.Name)) -eq $wanted) { return $true }
    } catch {}
  }
  return $false
}

function Find-Composer($root, $all = $null) {
  if ($null -eq $all) { $all = Get-AllElements $root }
  $candidates = @()
  for ($i = 0; $i -lt $all.Count; $i++) {
    try {
      $element = $all.Item($i)
      if ($element.Current.ControlType -ne [Windows.Automation.ControlType]::Group) { continue }
      if (-not $element.Current.IsKeyboardFocusable) { continue }
      $rect = $element.Current.BoundingRectangle
      if ($rect.Width -lt 300 -or $rect.Height -lt 35 -or $rect.Height -gt 190 -or $rect.X -lt 230 -or $rect.Y -lt 480) { continue }
      $candidates += [pscustomobject]@{ Element = $element; Rect = $rect; Score = ($rect.Y * 10000) + $rect.Width }
    } catch {}
  }
  return $candidates | Sort-Object Score -Descending | Select-Object -First 1
}

function Count-VisibleKey($root, [string]$key, $all = $null) {
  $needle = Normalize-Text $key
  if (-not $needle) { return 0 }
  if ($needle.Length -gt 72) { $needle = $needle.Substring(0, 72) }
  $count = 0
  if ($null -eq $all) { $all = Get-AllElements $root }
  for ($i = 0; $i -lt $all.Count; $i++) {
    try {
      $element = $all.Item($i)
      $rect = $element.Current.BoundingRectangle
      if ($rect.Width -le 0 -or $rect.Height -le 0 -or $rect.X -lt 230) { continue }
      $name = Normalize-Text ([string]$element.Current.Name)
      if ($name -and $name.Contains($needle)) { $count++ }
    } catch {}
  }
  return $count
}

function Get-VisibleAssistantTexts($root, $composerRect, $all = $null) {
  if ($null -eq $all) { $all = Get-AllElements $root }
  $windowRect = $root.Current.BoundingRectangle
  $assistantLaneRight = $windowRect.X + ($windowRect.Width * 0.58)
  $rows = @()
  for ($i = 0; $i -lt $all.Count; $i++) {
    try {
      $element = $all.Item($i)
      if ($element.Current.ControlType -ne [Windows.Automation.ControlType]::Text) { continue }
      $rect = $element.Current.BoundingRectangle
      $name = Normalize-Text ([string]$element.Current.Name)
      if (-not $name -or $rect.Width -le 0 -or $rect.Height -le 0) { continue }
      if ($rect.X -lt ($windowRect.X + 260) -or $rect.X -ge $assistantLaneRight) { continue }
      if ($rect.Y -lt ($windowRect.Y + 105) -or $rect.Y -ge ($composerRect.Y - 8)) { continue }
      if ($name -match '^\s*(?:\S+\s*)?\d{1,2}:\d{2}\s*$') { continue }
      $rows += [pscustomobject]@{ Text = $name; X = $rect.X; Y = $rect.Y }
    } catch {}
  }
  return @($rows | Sort-Object Y,X | Select-Object -Last 24 | ForEach-Object { $_.Text })
}

function Set-ClipboardTextWithRetry([string]$text) {
  for ($i = 0; $i -lt 8; $i++) {
    try { [Windows.Forms.Clipboard]::SetText($text); return } catch { Start-Sleep -Milliseconds 80 }
  }
  throw 'Unable to set clipboard text'
}

function Set-ClipboardFilesWithRetry([string[]]$paths) {
  $files = [Collections.Specialized.StringCollection]::new()
  foreach ($path in $paths) { if (Test-Path -LiteralPath $path) { [void]$files.Add($path) } }
  if ($files.Count -eq 0) { return $false }
  for ($i = 0; $i -lt 8; $i++) {
    try { [Windows.Forms.Clipboard]::SetFileDropList($files); return $true } catch { Start-Sleep -Milliseconds 80 }
  }
  throw 'Unable to set clipboard files'
}

$payload = [IO.File]::ReadAllText($PayloadFile, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
$title = [string]$payload.title
$text = [string]$payload.text
$attachmentPaths = @($payload.attachmentPaths | ForEach-Object { [string]$_ } | Where-Object { $_ })
$key = if ((Normalize-Text $text)) { $text } elseif ($attachmentPaths.Count) { [IO.Path]::GetFileName($attachmentPaths[0]) } else { '' }
if (-not (Normalize-Text $key)) { throw 'Nothing to send' }

$window = Get-CodexWindow
$initialElements = Get-AllElements $window.Root
if (-not (Test-CurrentTitle $window.Root $title $initialElements)) { throw "Desktop task title mismatch: $title" }
$composer = Find-Composer $window.Root $initialElements
if (-not $composer) { throw 'Codex composer not found' }
$beforeCount = Count-VisibleKey $window.Root $key $initialElements
$baselineAssistantTexts = @(Get-VisibleAssistantTexts $window.Root $composer.Rect $initialElements)

$targetProcessId = [uint32]0
$targetThreadId = [CodexMobileLinkUiaSend]::GetWindowThreadProcessId($window.Handle, [ref]$targetProcessId)
$currentThreadId = [CodexMobileLinkUiaSend]::GetCurrentThreadId()
[CodexMobileLinkUiaSend]::ShowWindow($window.Handle, 9) | Out-Null
[CodexMobileLinkUiaSend]::AttachThreadInput($currentThreadId, $targetThreadId, $true) | Out-Null
[CodexMobileLinkUiaSend]::BringWindowToTop($window.Handle) | Out-Null
[CodexMobileLinkUiaSend]::SetForegroundWindow($window.Handle) | Out-Null
Start-Sleep -Milliseconds 160

$originalClipboard = $null
try { $originalClipboard = [Windows.Forms.Clipboard]::GetDataObject() } catch {}
try {
  $rect = $composer.Rect
  $x = [int][Math]::Round($rect.X + [Math]::Min(150, $rect.Width * 0.28))
  $y = [int][Math]::Round($rect.Y + [Math]::Min(30, $rect.Height / 2))
  [CodexMobileLinkUiaSend]::SetCursorPos($x, $y) | Out-Null
  [CodexMobileLinkUiaSend]::mouse_event([CodexMobileLinkUiaSend]::LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 30
  [CodexMobileLinkUiaSend]::mouse_event([CodexMobileLinkUiaSend]::LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 140
  [Windows.Forms.SendKeys]::SendWait('^a')
  Start-Sleep -Milliseconds 60

  if ($attachmentPaths.Count -and (Set-ClipboardFilesWithRetry $attachmentPaths)) {
    [Windows.Forms.SendKeys]::SendWait('^v')
    Start-Sleep -Milliseconds 700
  }
  if ($text) {
    Set-ClipboardTextWithRetry $text
    [Windows.Forms.SendKeys]::SendWait('^v')
    Start-Sleep -Milliseconds 140
  }
  [Windows.Forms.SendKeys]::SendWait('{ENTER}')
  Start-Sleep -Milliseconds 900
} finally {
  if ($originalClipboard) {
    try { [Windows.Forms.Clipboard]::SetDataObject($originalClipboard, $true) } catch {}
  }
  [CodexMobileLinkUiaSend]::AttachThreadInput($currentThreadId, $targetThreadId, $false) | Out-Null
}

$confirmed = $false
$afterCount = $beforeCount
for ($attempt = 0; $attempt -lt 5; $attempt++) {
  Start-Sleep -Milliseconds 260
  $window = Get-CodexWindow
  $afterElements = Get-AllElements $window.Root
  $afterCount = Count-VisibleKey $window.Root $key $afterElements
  if ($afterCount -gt $beforeCount) { $confirmed = $true; break }
}
if (-not $confirmed) { throw 'Desktop composer did not confirm the submitted message' }

[ordered]@{
  ok = $true
  confirmed = $true
  method = 'windows-uia'
  title = $title
  beforeCount = $beforeCount
  afterCount = $afterCount
  baselineAssistantTexts = @($baselineAssistantTexts)
} | ConvertTo-Json -Compress
