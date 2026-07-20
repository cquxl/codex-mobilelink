param(
  [string]$Title = '',
  [int64]$WindowHandle = 0,
  [string]$PayloadFile = '',
  [switch]$ConfirmOnly
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CodexAssistantUiaMouse {
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION input; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mouse; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT {
    public int dx; public int dy; public uint mouseData; public uint flags; public uint time; public UIntPtr extraInfo;
  }
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  public static bool ClickLeft() {
    var inputs = new INPUT[2];
    inputs[0].type = 0; inputs[0].input.mouse.flags = 0x0002;
    inputs[1].type = 0; inputs[1].input.mouse.flags = 0x0004;
    return SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT))) == 2;
  }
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

function Test-CurrentTitle($root, [string]$title) {
  $wanted = Normalize-TaskTitle $title
  $condition = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ControlTypeProperty,
    [Windows.Automation.ControlType]::Text
  )
  $texts = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
  for ($i = 0; $i -lt $texts.Count; $i++) {
    try {
      $text = $texts.Item($i)
      $rect = $text.Current.BoundingRectangle
      if ($rect.Width -le 0 -or $rect.Height -le 0 -or $rect.X -lt 230 -or $rect.Y -lt 35 -or $rect.Y -gt 110) { continue }
      if ((Normalize-TaskTitle ([string]$text.Current.Name)) -eq $wanted) { return $true }
    } catch {}
  }
  return $false
}

function Find-TaskItem($root, [string]$wanted) {
  $condition = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ControlTypeProperty,
    [Windows.Automation.ControlType]::ListItem
  )
  $all = $root.FindAll(
    [Windows.Automation.TreeScope]::Descendants,
    $condition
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

function Dismiss-TransientOverlay($window) {
  try {
    [CodexAssistantUiaMouse]::ShowWindow($window.Handle, 9) | Out-Null
    [CodexAssistantUiaMouse]::BringWindowToTop($window.Handle) | Out-Null
    [CodexAssistantUiaMouse]::SetForegroundWindow($window.Handle) | Out-Null
    $shell = New-Object -ComObject WScript.Shell
    $activated = $shell.AppActivate('ChatGPT')
    if (-not $activated) { $activated = $shell.AppActivate('Codex') }
    Start-Sleep -Milliseconds 120
    $shell.SendKeys('{ESC}')
    Start-Sleep -Milliseconds 260
    return $true
  } catch {
    return $false
  }
}

if ($ConfirmOnly) {
  $confirmed = $false
  for ($attempt = 0; $attempt -lt 50; $attempt++) {
    $window = Find-ChatGptWindow
    if (Test-CurrentTitle $window.Root $Title) { $confirmed = $true; break }
    # Connection/settings popovers can consume a codex://threads deep link
    # without changing the task header. Close one transient overlay once and
    # let Electron finish the already queued navigation.
    if ($attempt -eq 7) { Dismiss-TransientOverlay $window | Out-Null }
    Start-Sleep -Milliseconds 200
  }
  if (-not $confirmed) { throw "Desktop deep link did not change the header: $Title" }
  [ordered]@{
    ok = $true
    title = $Title
    confirmed = $true
    deepLink = $true
    windowHandle = [int64]$window.Handle
  } | ConvertTo-Json -Compress
  exit 0
}

$window = Find-ChatGptWindow
$item = Find-TaskItem $window.Root $Title
if (-not $item) { throw "Task not found in ChatGPT sidebar: $Title" }

if ($item.Offscreen) {
  # Electron updates virtualized sidebar geometry asynchronously. Keep
  # asking the matching row to scroll into view until a fresh query reports
  # a visible instance; one short sleep is not enough on a long sidebar.
  for ($attempt = 0; $attempt -lt 8 -and $item -and $item.Offscreen; $attempt++) {
    $scrollPattern = $null
    if ($item.Element.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scrollPattern)) {
      try { $scrollPattern.ScrollIntoView() } catch {}
    }
    Start-Sleep -Milliseconds 280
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
[CodexAssistantUiaMouse]::AttachThreadInput($currentThreadId, $targetThreadId, $false) | Out-Null
Start-Sleep -Milliseconds 180
# Activating the window can move it from the partially off-screen position
# used by the desktop shell. Re-read the row after activation so the click
# coordinates are in the current screen coordinate space.
$window = Find-ChatGptWindow
$item = Find-TaskItem $window.Root $Title
if (-not $item) { throw "Task disappeared after activation: $Title" }
$rect = $item.Element.Current.BoundingRectangle
# Chromium exposes a full-width action button inside the task row, but its
# InvokePattern only opens the hover-action layer in current Windows builds;
# invoking it before the real click can consume that click. Use SendInput on
# the row's routable point directly.
$rowInvoked = $false
# The new ChatGPT sidebar can be partially off-screen (the window is often
# positioned at x=-140).  Its action buttons occupy the right side of each
# row, so the old 70% click point could hit pin/archive instead of the title.
# Chromium exposes the actual routable point through UIA. Use it instead of
# estimating 35% of a partially off-screen row: some builds only route the
# center portion while the rest belongs to nested hover actions.
try {
  $clickablePoint = $item.Element.GetClickablePoint()
  $x = [int][Math]::Round($clickablePoint.X)
  $y = [int][Math]::Round($clickablePoint.Y)
} catch {
  $left = [Math]::Max($rect.X + 20, 0)
  $right = [Math]::Min($rect.X + $rect.Width - 20, [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width - 1)
  $x = [int][Math]::Round([Math]::Min($right, [Math]::Max($left, $rect.X + ($rect.Width * 0.5))))
  $y = [int][Math]::Round($rect.Y + ($rect.Height / 2))
}
[CodexAssistantUiaMouse]::SetCursorPos($x, $y) | Out-Null
if (-not [CodexAssistantUiaMouse]::ClickLeft()) { throw 'Unable to submit a real desktop click' }

$confirmed = $false
for ($attempt = 0; $attempt -lt 50; $attempt++) {
  Start-Sleep -Milliseconds 200
  $window = Find-ChatGptWindow
  if (Test-CurrentTitle $window.Root $Title) { $confirmed = $true; break }
}
if (-not $confirmed) { throw "Task click did not change the desktop header: $Title (x=$x y=$y invoked=$rowInvoked)" }

[ordered]@{
  ok = $true
  title = $Title
  x = $x
  y = $y
  invoked = $rowInvoked
  confirmed = $confirmed
  windowHandle = [int64]$window.Handle
} | ConvertTo-Json -Compress
