param(
  [Parameter(Mandatory = $true)]
  [string]$CommandFile,
  [Parameter(Mandatory = $true)]
  [string]$WatcherStateFile,
  [Parameter(Mandatory = $true)]
  [string]$DraftStateFile,
  [int]$IntervalMs = 120
)

$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CodexMobileLinkDraftWorker {
  [StructLayout(LayoutKind.Sequential)] public struct INPUT {
    public uint type;
    public INPUTUNION data;
  }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mouse;
    [FieldOffset(0)] public KEYBDINPUT keyboard;
  }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint flags;
    public uint time;
    public UIntPtr extraInfo;
  }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT {
    public ushort virtualKey;
    public ushort scanCode;
    public uint flags;
    public uint time;
    public UIntPtr extraInfo;
  }
  [DllImport("user32.dll", SetLastError=true)]
  public static extern uint SendInput(uint inputCount, INPUT[] inputs, int inputSize);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint message, UIntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", EntryPoint="SendMessageW", CharSet=CharSet.Unicode)]
  public static extern IntPtr SendMessage(IntPtr hWnd, uint message, UIntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hWnd, ref POINT point);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int command);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint source, uint target, bool attach);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);
  public static void ClickLeft() {
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
  }
  public static void SendBackspaces(IntPtr hWnd, int count) {
    for (int i = 0; i < count; i++) {
      SendMessage(hWnd, 0x0100, new UIntPtr(0x08), IntPtr.Zero);
      SendMessage(hWnd, 0x0101, new UIntPtr(0x08), IntPtr.Zero);
    }
  }
  public static void SendUnicodeText(string text) {
    const uint INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_UNICODE = 0x0004;
    foreach (char codeUnit in text) {
      INPUT[] inputs = new INPUT[2];
      inputs[0].type = INPUT_KEYBOARD;
      inputs[0].data.keyboard.scanCode = codeUnit;
      inputs[0].data.keyboard.flags = KEYEVENTF_UNICODE;
      inputs[1].type = INPUT_KEYBOARD;
      inputs[1].data.keyboard.scanCode = codeUnit;
      inputs[1].data.keyboard.flags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
      if (SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT))) != 2) {
        throw new InvalidOperationException("unicode_input_failed");
      }
    }
  }
}
'@

$createdMutex = $false
$workerMutex = New-Object Threading.Mutex($true, 'Local\CodexMobileLinkDraftWorker', [ref]$createdMutex)
if (-not $createdMutex) { exit 0 }

function Read-JsonFile([string]$path) {
  try {
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    return [IO.File]::ReadAllText($path, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
  } catch { return $null }
}

function Write-JsonFile([string]$path, $value) {
  try {
    $parent = Split-Path -Parent $path
    if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $tmp = "$path.$PID.tmp"
    [IO.File]::WriteAllText($tmp, ($value | ConvertTo-Json -Depth 6 -Compress), [Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $tmp -Destination $path -Force
  } catch {}
}

function Set-ClipboardText([string]$text) {
  for ($i = 0; $i -lt 8; $i++) {
    try {
      if ($text) { [Windows.Forms.Clipboard]::SetText($text) } else { [Windows.Forms.Clipboard]::Clear() }
      return $true
    } catch { Start-Sleep -Milliseconds 40 }
  }
  return $false
}

function Copy-ClipboardData {
  try {
    $source = [Windows.Forms.Clipboard]::GetDataObject()
    if ($null -eq $source) { return $null }
    $copy = [Windows.Forms.DataObject]::new()
    foreach ($format in $source.GetFormats($false)) {
      try {
        $data = $source.GetData($format, $false)
        if ($null -ne $data) { $copy.SetData($format, $false, $data) }
      } catch {}
    }
    return $copy
  } catch { return $null }
}

function Restore-ClipboardData($dataObject, [bool]$hadDataObject) {
  for ($i = 0; $i -lt 8; $i++) {
    try {
      if ($hadDataObject -and $null -ne $dataObject) {
        [Windows.Forms.Clipboard]::SetDataObject($dataObject, $true)
      } else {
        [Windows.Forms.Clipboard]::Clear()
      }
      return
    } catch { Start-Sleep -Milliseconds 40 }
  }
}

function Get-ComposerText($watcherState) {
  try {
    $rect = $watcherState.composerRect
    if (-not $rect -or [double]$rect.width -lt 300 -or [double]$rect.height -lt 30) { return $null }
    $windowHandle = [IntPtr]([int64]$watcherState.windowHandle)
    $root = [Windows.Automation.AutomationElement]::FromHandle($windowHandle)
    $condition = [Windows.Automation.PropertyCondition]::new(
      [Windows.Automation.AutomationElement]::ControlTypeProperty,
      [Windows.Automation.ControlType]::Group
    )
    $groups = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
    for ($i = 0; $i -lt $groups.Count; $i++) {
      $element = $groups.Item($i)
      $candidate = $element.Current.BoundingRectangle
      if ([math]::Abs($candidate.X - [double]$rect.x) -gt 6 -or
          [math]::Abs($candidate.Y - [double]$rect.y) -gt 6 -or
          [math]::Abs($candidate.Width - [double]$rect.width) -gt 12) { continue }
      $pattern = $null
      if ($element.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
        return [string]$pattern.DocumentRange.GetText(-1)
      }
    }
  } catch {}
  return $null
}

function Get-ComposerElement($watcherState) {
  try {
    $rect = $watcherState.composerRect
    $windowHandle = [IntPtr]([int64]$watcherState.windowHandle)
    $root = [Windows.Automation.AutomationElement]::FromHandle($windowHandle)
    $condition = [Windows.Automation.PropertyCondition]::new(
      [Windows.Automation.AutomationElement]::ControlTypeProperty,
      [Windows.Automation.ControlType]::Group
    )
    $groups = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
    for ($i = 0; $i -lt $groups.Count; $i++) {
      $element = $groups.Item($i)
      $candidate = $element.Current.BoundingRectangle
      if ([math]::Abs($candidate.X - [double]$rect.x) -le 6 -and
          [math]::Abs($candidate.Y - [double]$rect.y) -le 6 -and
          [math]::Abs($candidate.Width - [double]$rect.width) -le 12 -and
          $element.Current.IsKeyboardFocusable) { return $element }
    }
  } catch {}
  return $null
}

function Get-CachedComposerElement($watcherState) {
  try {
    $windowHandleValue = [int64]$watcherState.windowHandle
    $rect = $watcherState.composerRect
    if ($script:cachedComposerElement -and $script:cachedComposerWindowHandle -eq $windowHandleValue) {
      $candidate = $script:cachedComposerElement.Current.BoundingRectangle
      if ([math]::Abs($candidate.X - [double]$rect.x) -le 6 -and
          [math]::Abs($candidate.Y - [double]$rect.y) -le 6 -and
          [math]::Abs($candidate.Width - [double]$rect.width) -le 12) {
        return $script:cachedComposerElement
      }
    }
  } catch {}
  $script:cachedComposerElement = Get-ComposerElement $watcherState
  $script:cachedComposerWindowHandle = if ($script:cachedComposerElement) { [int64]$watcherState.windowHandle } else { 0 }
  return $script:cachedComposerElement
}

function Get-ComposerElementText($element) {
  try {
    if (-not $element) { return $null }
    $pattern = $null
    if ($element.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
      return [string]$pattern.DocumentRange.GetText(-1)
    }
  } catch {}
  return $null
}

function Normalize-ComposerText([string]$value) {
  $normalized = ([string]$value).Trim()
  $casualInputPlaceholder = -join @([char]0x968F, [char]0x5FC3, [char]0x8F93, [char]0x5165)
  if ($normalized -eq $casualInputPlaceholder -or $normalized -match '^(?:Work with ChatGPT|Ask anything|Message(?: ChatGPT)?|要求后续变更|发送消息给.*)$') { return '' }
  return $normalized -replace "`r`n", "`n"
}

$shell = New-Object -ComObject WScript.Shell
$lastCommandId = ''
$lastAppliedThreadId = ''
$lastAppliedCommandId = ''
$lastError = ''
$cachedComposerElement = $null
$cachedComposerWindowHandle = 0
$lastObservedText = ''
$lastObservedAt = ''
$nextObservationAt = [DateTimeOffset]::MinValue

while ($true) {
  $watcher = Read-JsonFile $WatcherStateFile
  $command = Read-JsonFile $CommandFile
  if ($watcher -and $command -and [string]$command.id -and [string]$command.id -ne $lastCommandId) {
    $lastCommandId = [string]$command.id
    $lastError = ''
    try {
      $age = [DateTimeOffset]::Now - [DateTimeOffset]::Parse([string]$command.createdAt)
      if ($age.TotalSeconds -gt 10) { throw 'expired_command' }
      if ([int64]$command.windowHandle -ne [int64]$watcher.windowHandle) { throw 'window_changed' }
      $rect = $watcher.composerRect
      if (-not $rect -or [double]$rect.width -lt 300 -or [double]$rect.height -lt 30) { throw 'composer_unavailable' }
      $windowHandle = [IntPtr]([int64]$watcher.windowHandle)
      $text = ([string]$command.text) -replace "`r`n", "`n"
      # A Chromium contenteditable element may keep a readable UIA proxy after
      # React replaces the real DOM node. Such a proxy still exposes bounds
      # and TextPattern but silently ignores focus/paste. Always reacquire the
      # live element for writes; the cache is read-only observation state.
      $composerElement = Get-ComposerElement $watcher
      if (-not $composerElement) { throw 'composer_element_unavailable' }
      $cachedComposerElement = $composerElement
      $cachedComposerWindowHandle = [int64]$watcher.windowHandle
      $existingText = Normalize-ComposerText ([string](Get-ComposerElementText $composerElement))
      $previousForeground = [CodexMobileLinkDraftWorker]::GetForegroundWindow()
      $clipboardData = $null
      $clipboardCaptured = $false
      try {
        try {
          $clipboardData = Copy-ClipboardData
          $clipboardCaptured = $true
        } catch {}
        [void][CodexMobileLinkDraftWorker]::ShowWindow($windowHandle, 9)
        [void][CodexMobileLinkDraftWorker]::SetForegroundWindow($windowHandle)
        [void][CodexMobileLinkDraftWorker]::BringWindowToTop($windowHandle)
        $composerElement.SetFocus()
        # Send keystrokes to the focused Chromium contenteditable. Posting
        # Backspace to the top-level Electron window can be ignored, especially
        # when the requested draft is empty. Ctrl+A + Backspace clears both a
        # normal draft and surrogate-pair/emoji text deterministically.
        Start-Sleep -Milliseconds 35
        $shell.SendKeys('^a')
        Start-Sleep -Milliseconds 35
        $shell.SendKeys('{BACKSPACE}')
        Start-Sleep -Milliseconds 70
        if ($text) {
          if (-not (Set-ClipboardText $text)) { throw 'clipboard_unavailable' }
          $shell.SendKeys('^v')
          Start-Sleep -Milliseconds 90
        }
      } finally {
        Restore-ClipboardData $clipboardData $clipboardCaptured
        if ($previousForeground -ne [IntPtr]::Zero -and $previousForeground -ne $windowHandle) {
          [void][CodexMobileLinkDraftWorker]::ShowWindow($previousForeground, 9)
          [void][CodexMobileLinkDraftWorker]::SetForegroundWindow($previousForeground)
        }
      }
      $confirmDeadline = [DateTimeOffset]::Now.AddSeconds(4)
      $observed = ''
      do {
        Start-Sleep -Milliseconds 120
        # React may replace the contenteditable after clearing it. Reacquire
        # the live accessibility element instead of confirming against the
        # readable but stale proxy used for the write.
        $freshComposerElement = Get-ComposerElement $watcher
        if ($freshComposerElement) {
          $composerElement = $freshComposerElement
          $cachedComposerElement = $freshComposerElement
          $cachedComposerWindowHandle = [int64]$watcher.windowHandle
        }
        $observed = Normalize-ComposerText ([string](Get-ComposerElementText $composerElement))
        if ($observed -eq $text.Trim()) { break }
      } while ([DateTimeOffset]::Now -lt $confirmDeadline)
      if ($observed -ne $text.Trim()) { throw 'draft_not_observed' }
      $lastAppliedThreadId = [string]$command.threadId
      $lastAppliedCommandId = [string]$command.id
      $lastObservedText = $observed
      $lastObservedAt = [DateTimeOffset]::UtcNow.ToString('o')
      try { Remove-Item -LiteralPath $CommandFile -Force } catch {}
    } catch {
      $lastError = [string]$_.Exception.Message
    }
  }

  if ($watcher -and [DateTimeOffset]::Now -ge $nextObservationAt) {
    $nextObservationAt = [DateTimeOffset]::Now.AddMilliseconds(180)
    try {
      $observerElement = Get-CachedComposerElement $watcher
      if ($observerElement) {
        $lastObservedText = Normalize-ComposerText ([string](Get-ComposerElementText $observerElement))
        $lastObservedAt = [DateTimeOffset]::UtcNow.ToString('o')
      }
    } catch {
      $cachedComposerElement = $null
      $cachedComposerWindowHandle = 0
    }
  }

  if ($watcher) {
    Write-JsonFile $DraftStateFile ([ordered]@{
      ok = $true
      windowHandle = [int64]$watcher.windowHandle
      appliedThreadId = $lastAppliedThreadId
      appliedCommandId = $lastAppliedCommandId
      processedCommandId = $lastCommandId
      error = $lastError
      composerText = $lastObservedText
      composerObservedAt = $lastObservedAt
      updatedAt = [DateTimeOffset]::UtcNow.ToString('o')
    })
  }
  Start-Sleep -Milliseconds $IntervalMs
}
