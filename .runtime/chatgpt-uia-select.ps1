param(
  [string]$Title = '',
  [int64]$WindowHandle = 0,
  [string]$PayloadFile = ''
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CodexAssistantUiaMouse {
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

if ($PayloadFile) {
  $payload = [IO.File]::ReadAllText($PayloadFile, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
  $Title = [string]$payload.title
  $WindowHandle = [int64]$payload.windowHandle
}
if ([string]::IsNullOrWhiteSpace($Title)) { throw 'Task title is required' }

function Find-ChatGptWindow {
  if ($WindowHandle -gt 0) {
    try {
      $element = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]$WindowHandle)
      if ($element) { return [pscustomobject]@{ Handle = [IntPtr]$WindowHandle; Root = $element } }
    } catch {}
  }
  $process = Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } |
    Sort-Object StartTime -Descending |
    Select-Object -First 1
  if (-not $process) { throw 'ChatGPT window not found' }
  return [pscustomobject]@{
    Handle = [IntPtr]$process.MainWindowHandle
    Root = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
  }
}

function Normalize-TaskTitle([string]$value) {
  $norm = ([string]$value).Trim().ToLowerInvariant()
  return ($norm -replace '\s+', ' ')
}

function Score-TaskTitleMatch([string]$wanted, [string]$candidate) {
  $wantedNorm = Normalize-TaskTitle $wanted
  $candidateNorm = Normalize-TaskTitle $candidate
  if ([string]::IsNullOrWhiteSpace($wantedNorm) -or [string]::IsNullOrWhiteSpace($candidateNorm)) { return 0 }
  if ($wantedNorm -eq $candidateNorm) { return 100 }
  $wantedCompact = ($wantedNorm -replace '\s+', '')
  $candidateCompact = ($candidateNorm -replace '\s+', '')
  if ($wantedCompact -eq $candidateCompact) { return 98 }
  if ($wantedNorm.Contains($candidateNorm) -or $candidateNorm.Contains($wantedNorm)) { return 92 }
  if ($wantedCompact.Contains($candidateCompact) -or $candidateCompact.Contains($wantedCompact)) { return 90 }
  $wantedTokens = $wantedNorm -split '[^\p{L}\p{N}_-]+' | Where-Object { $_ }
  $candidateTokens = $candidateNorm -split '[^\p{L}\p{N}_-]+' | Where-Object { $_ }
  $overlap = 0
  foreach ($token in $candidateTokens) {
    if ($token.Length -ge 2 -and ($wantedTokens -contains $token)) { $overlap++ }
  }
  if ($overlap -gt 0) { return 60 + [Math]::Min($overlap * 8, 24) }
  return 0
}

function Find-TaskItem($root, [string]$wanted) {
  $all = $root.FindAll(
    [Windows.Automation.TreeScope]::Descendants,
    [Windows.Automation.Condition]::TrueCondition
  )
  $matches = @()
  for ($i = 0; $i -lt $all.Count; $i++) {
    $element = $all.Item($i)
    try {
      if ($element.Current.ControlType -ne [Windows.Automation.ControlType]::ListItem) { continue }
      $rect = $element.Current.BoundingRectangle
      if ($rect.Width -le 0 -or $rect.Height -le 0 -or $rect.X -gt 420) { continue }
      $score = Score-TaskTitleMatch $wanted ([string]$element.Current.Name)
      if ($score -le 0) { continue }
      $matches += [pscustomobject]@{ Element = $element; Offscreen = [bool]$element.Current.IsOffscreen; Rect = $rect; Score = $score }
    } catch {}
  }
  return $matches |
    Sort-Object @{ Expression = { $_.Score }; Descending = $true }, @{ Expression = { if ($_.Offscreen) { 1 } else { 0 } } }, @{ Expression = { $_.Rect.Y } } |
    Select-Object -First 1
}

$window = Find-ChatGptWindow
$item = Find-TaskItem $window.Root $Title
if (-not $item) { throw "Task not found in ChatGPT sidebar: $Title" }

if ($item.Offscreen) {
  $scrollPattern = $null
  if ($item.Element.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scrollPattern)) {
    $scrollPattern.ScrollIntoView()
    Start-Sleep -Milliseconds 180
    $window = Find-ChatGptWindow
    $item = Find-TaskItem $window.Root $Title
  }
}
if (-not $item) { throw "Task disappeared after scrolling: $Title" }

$rect = $item.Element.Current.BoundingRectangle
if ($item.Element.Current.IsOffscreen -or $rect.Width -le 0 -or $rect.Height -le 0) {
  throw "Task is not visible after scrolling: $Title"
}

# Prefer the native UIA selection pattern when the sidebar exposes it.  The
# mouse fallback remains necessary for some ChatGPT builds, but invoking the
# row first avoids false clicks when the window is partially off-screen.
$selectionPattern = $null
try {
  if ($item.Element.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selectionPattern)) {
    $selectionPattern.Select()
    Start-Sleep -Milliseconds 240
  }
} catch {}

$targetProcessId = [uint32]0
$targetThreadId = [CodexAssistantUiaMouse]::GetWindowThreadProcessId($window.Handle, [ref]$targetProcessId)
$currentThreadId = [CodexAssistantUiaMouse]::GetCurrentThreadId()
[CodexAssistantUiaMouse]::ShowWindow($window.Handle, 9) | Out-Null
[CodexAssistantUiaMouse]::AttachThreadInput($currentThreadId, $targetThreadId, $true) | Out-Null
[CodexAssistantUiaMouse]::BringWindowToTop($window.Handle) | Out-Null
[CodexAssistantUiaMouse]::SetForegroundWindow($window.Handle) | Out-Null
Start-Sleep -Milliseconds 180
# Activating the window can move it from the partially off-screen position
# used by the desktop shell. Re-read the row after activation so the click
# coordinates are in the current screen coordinate space.
$window = Find-ChatGptWindow
$item = Find-TaskItem $window.Root $Title
if (-not $item) { throw "Task disappeared after activation: $Title" }
$rect = $item.Element.Current.BoundingRectangle
# Electron exposes the clickable task row as a full-width Button nested under
# the ListItem.  Invoking that control is more reliable than a synthetic mouse
# event and avoids the pin/archive buttons at the right edge.
$rowInvoked = $false
try {
  $descendants = $item.Element.FindAll(
    [Windows.Automation.TreeScope]::Descendants,
    [Windows.Automation.Condition]::TrueCondition
  )
  for ($i = 0; $i -lt $descendants.Count; $i++) {
    $candidate = $descendants.Item($i)
    if ($candidate.Current.ControlType -ne [Windows.Automation.ControlType]::Button) { continue }
    $candidateRect = $candidate.Current.BoundingRectangle
    if ($candidateRect.Width -lt ($rect.Width * 0.75) -or $candidateRect.Height -lt ($rect.Height * 0.75)) { continue }
    $invokePattern = $null
    if ($candidate.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$invokePattern)) {
      $invokePattern.Invoke()
      $rowInvoked = $true
      Start-Sleep -Milliseconds 260
      break
    }
  }
} catch {}
# The new ChatGPT sidebar can be partially off-screen (the window is often
# positioned at x=-140).  Its action buttons occupy the right side of each
# row, so the old 70% click point could hit pin/archive instead of the title.
# Click inside the title text region at 35% of the row width.
$left = [Math]::Max($rect.X + 20, 0)
$right = [Math]::Min($rect.X + $rect.Width - 20, [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width - 1)
$x = [int][Math]::Round([Math]::Min($right, [Math]::Max($left, $rect.X + ($rect.Width * 0.35))))
$y = [int][Math]::Round($rect.Y + ($rect.Height / 2))
[CodexAssistantUiaMouse]::SetCursorPos($x, $y) | Out-Null
[CodexAssistantUiaMouse]::mouse_event([CodexAssistantUiaMouse]::LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 35
[CodexAssistantUiaMouse]::mouse_event([CodexAssistantUiaMouse]::LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
[CodexAssistantUiaMouse]::AttachThreadInput($currentThreadId, $targetThreadId, $false) | Out-Null
Start-Sleep -Milliseconds 180

[ordered]@{
  ok = $true
  title = $Title
  x = $x
  y = $y
  invoked = $rowInvoked
  windowHandle = [int64]$window.Handle
} | ConvertTo-Json -Compress
