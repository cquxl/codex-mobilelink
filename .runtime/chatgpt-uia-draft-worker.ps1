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

function Find-ElementByNames($root, [string[]]$names) {
  foreach ($name in $names) {
    try {
      $condition = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::NameProperty,
        $name
      )
      $element = $root.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
      if ($element) { return $element }
    } catch {}
  }
  return $null
}

function Invoke-Element($element) {
  if (-not $element) { return $false }
  try {
    $invoke = $null
    if ($element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
      ([Windows.Automation.InvokePattern]$invoke).Invoke()
      return $true
    }
  } catch {}
  try {
    $rect = $element.Current.BoundingRectangle
    [CodexMobileLinkDraftWorker]::SetCursorPos([int]($rect.X + $rect.Width / 2), [int]($rect.Y + $rect.Height / 2)) | Out-Null
    [CodexMobileLinkDraftWorker]::ClickLeft()
    return $true
  } catch {}
  return $false
}

function Get-ComposerAttachmentCount($watcherState) {
  try {
    $rect = $watcherState.composerRect
    $root = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]([int64]$watcherState.windowHandle))
    $count = 0
    # Codex exposes the thumbnail as “用户附件” in Chinese builds and
    # “User attachment” in English builds.  The surrounding attachment
    # surface is a Button, so count either localized Image name in the same
    # composer band and de-duplicate by its bounds.
    $allImages = $root.FindAll(
      [Windows.Automation.TreeScope]::Descendants,
      [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty,
        [Windows.Automation.ControlType]::Image
      )
    )
    $seen = @{}
    for ($i = 0; $i -lt $allImages.Count; $i++) {
      $image = $allImages.Item($i)
      $name = ([string]$image.Current.Name).Trim()
      if ($name -notmatch '^(?:用户附件|User attachment)$') { continue }
      $candidate = $image.Current.BoundingRectangle
      if ($candidate.Width -ge 36 -and $candidate.Height -ge 36 -and
          $candidate.X -ge ([double]$rect.x - 12) -and $candidate.X -lt ([double]$rect.x + [double]$rect.width) -and
          $candidate.Y -ge ([double]$rect.y - 240)) {
        $key = '{0}:{1}:{2}:{3}' -f [int]$candidate.X,[int]$candidate.Y,[int]$candidate.Width,[int]$candidate.Height
        if (-not $seen.ContainsKey($key)) { $seen[$key] = $true; $count++ }
      }
    }
    $removeCount = 0
    $buttons = $root.FindAll(
      [Windows.Automation.TreeScope]::Descendants,
      [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty,
        [Windows.Automation.ControlType]::Button
      )
    )
    for ($i = 0; $i -lt $buttons.Count; $i++) {
      $button = $buttons.Item($i)
      $name = ([string]$button.Current.Name).Trim()
      $candidate = $button.Current.BoundingRectangle
      if ($name -match '^(?i:remove|delete|移除|删除)' -and
          $candidate.X -ge ([double]$rect.x - 20) -and $candidate.X -le ([double]$rect.x + [double]$rect.width + 20) -and
          $candidate.Y -ge ([double]$rect.y - 240)) { $removeCount++ }
    }
    return [Math]::Max($count, $removeCount)
  } catch { return 0 }
}

function Remove-ComposerAttachments($watcherState) {
  try {
    $rect = $watcherState.composerRect
    $root = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]([int64]$watcherState.windowHandle))
    for ($pass = 0; $pass -lt 24; $pass++) {
      $buttons = $root.FindAll(
        [Windows.Automation.TreeScope]::Descendants,
        [Windows.Automation.PropertyCondition]::new(
          [Windows.Automation.AutomationElement]::ControlTypeProperty,
          [Windows.Automation.ControlType]::Button
        )
      )
      $remove = $null
      for ($i = 0; $i -lt $buttons.Count; $i++) {
        $button = $buttons.Item($i)
        $name = ([string]$button.Current.Name).Trim()
        $candidate = $button.Current.BoundingRectangle
        if ($name -notmatch '^(?i:remove|delete|移除|删除)') { continue }
        if ($candidate.X -lt ([double]$rect.x - 20) -or $candidate.X -gt ([double]$rect.x + [double]$rect.width + 20)) { continue }
        if ($candidate.Y -lt ([double]$rect.y - 240)) { continue }
        $remove = $button
        break
      }
      if (-not $remove) { break }
      [void](Invoke-Element $remove)
      Start-Sleep -Milliseconds 120
      $root = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]([int64]$watcherState.windowHandle))
    }
  } catch {}
}

function Find-NativeFileDialog([int]$timeoutMs = 5000) {
  $deadline = [DateTimeOffset]::Now.AddMilliseconds($timeoutMs)
  do {
    try {
      $windows = [Windows.Automation.AutomationElement]::RootElement.FindAll(
        [Windows.Automation.TreeScope]::Children,
        [Windows.Automation.Condition]::TrueCondition
      )
      for ($i = 0; $i -lt $windows.Count; $i++) {
        $window = $windows.Item($i)
        $className = [string]$window.Current.ClassName
        $name = [string]$window.Current.Name
        if ($className -eq '#32770' -or $name -match '^(?:Open|打开|选择文件|Select Files?)$') { return $window }
      }
    } catch {}
    Start-Sleep -Milliseconds 100
  } while ([DateTimeOffset]::Now -lt $deadline)
  return $null
}

function Add-ComposerAttachmentsViaPicker($watcherState, [string[]]$paths) {
  $validPaths = @($paths | Where-Object { $_ -and (Test-Path -LiteralPath $_) })
  if (-not $validPaths.Count) { return }
  $windowHandle = [IntPtr]([int64]$watcherState.windowHandle)
  $root = [Windows.Automation.AutomationElement]::FromHandle($windowHandle)
  $addFilesName = [string]::Concat([char]28155,[char]21152,[char]25991,[char]20214,[char]31561,[char]20869,[char]23481)
  $filesAndFoldersName = [string]::Concat([char]25991,[char]20214,[char]21644,[char]25991,[char]20214,[char]22841)
  $plus = Find-ElementByNames $root @($addFilesName, 'Add files and more')
  if (-not $plus) { throw 'attachment_button_unavailable' }
  $expanded = $false
  try {
    $pattern = $null
    if ($plus.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
      ([Windows.Automation.ExpandCollapsePattern]$pattern).Expand()
      $expanded = $true
    }
  } catch {}
  if (-not $expanded) { [void](Invoke-Element $plus) }
  $menuItem = $null
  for ($attempt = 0; $attempt -lt 15 -and -not $menuItem; $attempt++) {
    Start-Sleep -Milliseconds 80
    $root = [Windows.Automation.AutomationElement]::FromHandle($windowHandle)
    $menuItem = Find-ElementByNames $root @($filesAndFoldersName, 'Files and folders')
  }
  if (-not $menuItem) { throw 'attachment_menu_unavailable' }
  # Chromium only opens a file chooser for a trusted user gesture. UIA's
  # InvokePattern changes the visual menu state but Electron rejects it as a
  # synthetic activation, so click the visible menu row with a real mouse
  # down/up pair while the Codex window is foreground.
  try {
    $menuRect = $menuItem.Current.BoundingRectangle
    [void][CodexMobileLinkDraftWorker]::SetForegroundWindow($windowHandle)
    [void][CodexMobileLinkDraftWorker]::BringWindowToTop($windowHandle)
    [void][CodexMobileLinkDraftWorker]::SetCursorPos(
      [int]($menuRect.X + $menuRect.Width / 2),
      [int]($menuRect.Y + $menuRect.Height / 2)
    )
    [CodexMobileLinkDraftWorker]::ClickLeft()
  } catch { throw 'attachment_menu_invoke_failed' }
  $dialog = Find-NativeFileDialog 6000
  if (-not $dialog) { throw 'attachment_picker_unavailable' }
  $edit = $null
  try {
    # Windows 11's Electron file chooser exposes the filename field as a
    # Pane (class Edit, AutomationId 1148), not ControlType.Edit.  Searching
    # by ControlType therefore finds the search box and silently types into
    # the wrong field.  Match the native class/id first and only use a
    # lower-dialog class fallback.
    $allControls = $dialog.FindAll(
      [Windows.Automation.TreeScope]::Descendants,
      [Windows.Automation.Condition]::TrueCondition
    )
    for ($i = 0; $i -lt $allControls.Count; $i++) {
      $candidate = $allControls.Item($i)
      if ([string]$candidate.Current.AutomationId -eq '1148' -and
          [string]$candidate.Current.ClassName -eq 'Edit') {
        $edit = $candidate
        break
      }
    }
    if (-not $edit) {
      for ($i = 0; $i -lt $allControls.Count; $i++) {
        $candidate = $allControls.Item($i)
        $bounds = $candidate.Current.BoundingRectangle
        if ([string]$candidate.Current.ClassName -eq 'Edit' -and
            $bounds.Y -gt 430 -and $bounds.Width -gt 180) {
          $edit = $candidate
          break
        }
      }
    }
  } catch {}
  if (-not $edit) { throw 'attachment_picker_filename_unavailable' }
  $quoted = ($validPaths | ForEach-Object { '"' + ([string]$_).Replace('"', '') + '"' }) -join ' '
  # The native Edit pane may not expose ValuePattern.  Focus + Unicode input
  # works for both the Pane proxy and a real Edit control.
  try { $edit.SetFocus() } catch {
    $editRect = $edit.Current.BoundingRectangle
    [void][CodexMobileLinkDraftWorker]::SetCursorPos(
      [int]($editRect.X + [Math]::Max(4, $editRect.Width - 12)),
      [int]($editRect.Y + [Math]::Max(4, $editRect.Height / 2))
    )
    [CodexMobileLinkDraftWorker]::ClickLeft()
  }
  Start-Sleep -Milliseconds 80
  $shell.SendKeys('^a')
  [CodexMobileLinkDraftWorker]::SendUnicodeText($quoted)
  Start-Sleep -Milliseconds 80
  $open = $null
  try {
    $allControls = $dialog.FindAll(
      [Windows.Automation.TreeScope]::Descendants,
      [Windows.Automation.Condition]::TrueCondition
    )
    for ($i = 0; $i -lt $allControls.Count; $i++) {
      $candidate = $allControls.Item($i)
      if ([string]$candidate.Current.AutomationId -eq '1' -and
          [string]$candidate.Current.ClassName -eq 'Button') {
        $open = $candidate
        break
      }
    }
  } catch {}
  if ($open) { [void](Invoke-Element $open) } else { $shell.SendKeys('{ENTER}') }
  $deadline = [DateTimeOffset]::Now.AddSeconds(7)
  do {
    Start-Sleep -Milliseconds 140
    if ((Get-ComposerAttachmentCount $watcherState) -ge $validPaths.Count) { return }
  } while ([DateTimeOffset]::Now -lt $deadline)
  throw 'attachment_not_observed'
}

$shell = New-Object -ComObject WScript.Shell
$lastCommandId = ''
$lastAppliedThreadId = ''
$lastAppliedCommandId = ''
$lastError = ''
$cachedComposerElement = $null
$cachedComposerWindowHandle = 0
$lastObservedText = ''
$lastObservedAttachmentCount = 0
$lastAppliedAttachmentSignature = ''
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
      if ($age.TotalSeconds -gt 30) { throw 'expired_command' }
      if ([int64]$command.windowHandle -ne [int64]$watcher.windowHandle) { throw 'window_changed' }
      $rect = $watcher.composerRect
      if (-not $rect -or [double]$rect.width -lt 300 -or [double]$rect.height -lt 30) { throw 'composer_unavailable' }
      $windowHandle = [IntPtr]([int64]$watcher.windowHandle)
      $text = ([string]$command.text) -replace "`r`n", "`n"
      $attachmentPaths = @($command.attachmentPaths | ForEach-Object { [string]$_ } | Where-Object { $_ })
      $attachmentSignature = [string]$command.attachmentSignature
      $preserveExistingAttachmentCount = [Math]::Max(0, [int]$command.preserveExistingAttachmentCount)
      $desiredAttachmentCount = $attachmentPaths.Count + $preserveExistingAttachmentCount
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
        try { $composerElement.SetFocus() } catch {
          $composerRectNow = $composerElement.Current.BoundingRectangle
          [void][CodexMobileLinkDraftWorker]::SetCursorPos(
            [int]($composerRectNow.X + [Math]::Max(8, $composerRectNow.Width / 2)),
            [int]($composerRectNow.Y + [Math]::Max(8, $composerRectNow.Height / 2))
          )
          [CodexMobileLinkDraftWorker]::ClickLeft()
        }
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
        $currentAttachmentCount = Get-ComposerAttachmentCount $watcher
        if ($attachmentSignature -ne $lastAppliedAttachmentSignature -or $currentAttachmentCount -ne $desiredAttachmentCount) {
          if ($preserveExistingAttachmentCount -eq 0 -or $currentAttachmentCount -gt $desiredAttachmentCount) {
            Remove-ComposerAttachments $watcher
            $currentAttachmentCount = 0
          }
          if ($attachmentPaths.Count -and $currentAttachmentCount -lt $desiredAttachmentCount) {
            Add-ComposerAttachmentsViaPicker $watcher $attachmentPaths
          }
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
      if ((Get-ComposerAttachmentCount $watcher) -ne $desiredAttachmentCount) { throw 'attachment_count_not_observed' }
      $lastObservedAttachmentCount = $desiredAttachmentCount
      $lastAppliedThreadId = [string]$command.threadId
      $lastAppliedCommandId = [string]$command.id
      $lastAppliedAttachmentSignature = $attachmentSignature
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
        $lastObservedAttachmentCount = Get-ComposerAttachmentCount $watcher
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
      composerAttachmentCount = $lastObservedAttachmentCount
      composerAttachmentSignature = $lastAppliedAttachmentSignature
      composerObservedAt = $lastObservedAt
      updatedAt = [DateTimeOffset]::UtcNow.ToString('o')
    })
  }
  Start-Sleep -Milliseconds $IntervalMs
}
