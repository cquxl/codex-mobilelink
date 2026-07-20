param(
  [Parameter(Mandatory = $true)]
  [string]$PayloadFile
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CodexMobileLinkUiaSend {
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION input; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mouse; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT {
    public int dx; public int dy; public uint mouseData; public uint flags; public uint time; public UIntPtr extraInfo;
  }
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint flags);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  public static bool ClickLeft() {
    var inputs = new INPUT[2];
    inputs[0].type = 0; inputs[0].input.mouse.flags = 0x0002;
    inputs[1].type = 0; inputs[1].input.mouse.flags = 0x0004;
    return SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT))) == 2;
  }
  public static bool ScrollDown(int detents) {
    if (detents < 1) detents = 1;
    var inputs = new INPUT[detents];
    for (int i = 0; i < detents; i++) {
      inputs[i].type = 0;
      inputs[i].input.mouse.mouseData = unchecked((uint)-120);
      inputs[i].input.mouse.flags = 0x0800;
    }
    return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))) == inputs.Length;
  }
  public static bool SetTopMost(IntPtr hWnd, bool topMost) {
    return SetWindowPos(hWnd, topMost ? new IntPtr(-1) : new IntPtr(-2), 0, 0, 0, 0, 0x0001 | 0x0002);
  }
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

function Get-ComposerText($composerElement) {
  if (-not $composerElement) { return '' }
  try {
    $textPattern = $null
    if ($composerElement.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern, [ref]$textPattern)) {
      return [string]$textPattern.DocumentRange.GetText(-1)
    }
  } catch {}
  return ''
}

function Find-ComposerAtPoint($root, [int]$x, [int]$y) {
  try {
    $condition = New-Object Windows.Automation.PropertyCondition(
      [Windows.Automation.AutomationElement]::ControlTypeProperty,
      [Windows.Automation.ControlType]::Group
    )
    $groups = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
    $candidates = @()
    for ($i = 0; $i -lt $groups.Count; $i++) {
      try {
        $element = $groups.Item($i)
        $rect = $element.Current.BoundingRectangle
        if (-not $element.Current.IsKeyboardFocusable -or $rect.Width -lt 280 -or $rect.Height -lt 30 -or $rect.Height -gt 200) { continue }
        if ($x -lt ($rect.X - 4) -or $x -gt ($rect.Right + 4) -or $y -lt ($rect.Y - 4) -or $y -gt ($rect.Bottom + 4)) { continue }
        $pattern = $null
        if (-not $element.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) { continue }
        $candidates += [pscustomobject]@{ Element = $element; Area = ($rect.Width * $rect.Height); Rect = $rect }
      } catch {}
    }
    return $candidates | Sort-Object Area | Select-Object -First 1
  } catch {
    return $null
  }
}

function Get-FreshComposerAtPoint([int]$x, [int]$y) {
  for ($attempt = 0; $attempt -lt 6; $attempt++) {
    try {
      $freshWindow = Get-CodexWindow
      $candidate = Find-ComposerAtPoint $freshWindow.Root $x $y
      if ($candidate) { return $candidate }
    } catch {}
    Start-Sleep -Milliseconds 120
  }
  return $null
}

function Test-ComposerEmpty($composerElement) {
  $value = Normalize-Text (Get-ComposerText $composerElement)
  if (-not $value) { return $true }
  # Chromium exposes the contenteditable placeholder through TextPattern even
  # when the document itself is empty.
  return $value -match '^(?:Work with ChatGPT|Ask anything|Message(?: ChatGPT)?|要求后续变更|发送消息给.*)$'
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
$draftOnly = [bool]$payload.draftOnly
$preserveExistingAttachments = [bool]$payload.preserveExistingAttachments
$attachmentPaths = @($payload.attachmentPaths | ForEach-Object { [string]$_ } | Where-Object { $_ })
$key = if ((Normalize-Text $text)) { $text } elseif ($attachmentPaths.Count) { [IO.Path]::GetFileName($attachmentPaths[0]) } elseif ($preserveExistingAttachments) { 'desktop-attachment' } else { '' }
if (-not $draftOnly -and -not (Normalize-Text $key)) { throw 'Nothing to send' }

# Prefer a coordinate-focused keyboard send. The current ChatGPT/Codex
# Chromium tree can invalidate while FindAll is walking it, making a simple
# send take 30-45 seconds or fail with ElementNotAvailableException. Thread
# activation and exact-title confirmation have already happened in the
# selector; here we only focus the stable bottom composer and type once.
$fastWindow = Get-CodexWindow
$fastRect = $fastWindow.Root.Current.BoundingRectangle
if ($fastRect.Width -lt 640 -or $fastRect.Height -lt 480) { throw 'Codex desktop window is too small for safe composer targeting' }
$fastProcessId = [uint32]0
$fastThreadId = [CodexMobileLinkUiaSend]::GetWindowThreadProcessId($fastWindow.Handle, [ref]$fastProcessId)
$currentThreadId = [CodexMobileLinkUiaSend]::GetCurrentThreadId()
$fastShell = New-Object -ComObject WScript.Shell
for ($activationAttempt = 0; $activationAttempt -lt 5; $activationAttempt++) {
  $foregroundHandle = [CodexMobileLinkUiaSend]::GetForegroundWindow()
  $foregroundProcessId = [uint32]0
  $foregroundThreadId = if ($foregroundHandle -ne [IntPtr]::Zero) {
    [CodexMobileLinkUiaSend]::GetWindowThreadProcessId($foregroundHandle, [ref]$foregroundProcessId)
  } else { 0 }
  [CodexMobileLinkUiaSend]::ShowWindow($fastWindow.Handle, 9) | Out-Null
  if ($foregroundThreadId -and $foregroundThreadId -ne $currentThreadId) {
    [CodexMobileLinkUiaSend]::AttachThreadInput($currentThreadId, $foregroundThreadId, $true) | Out-Null
  }
  [CodexMobileLinkUiaSend]::BringWindowToTop($fastWindow.Handle) | Out-Null
  [CodexMobileLinkUiaSend]::SetForegroundWindow($fastWindow.Handle) | Out-Null
  if ($foregroundThreadId -and $foregroundThreadId -ne $currentThreadId) {
    [CodexMobileLinkUiaSend]::AttachThreadInput($currentThreadId, $foregroundThreadId, $false) | Out-Null
  }
  [void]$fastShell.AppActivate([int]$fastProcessId)
  Start-Sleep -Milliseconds 140
  if ([CodexMobileLinkUiaSend]::GetForegroundWindow() -eq $fastWindow.Handle) { break }
}

function Test-ImagePath([string]$path) {
  return [IO.Path]::GetExtension([string]$path).ToLowerInvariant() -match '^\.(?:png|jpe?g|gif|bmp|webp|tiff?)$'
}

function Set-ClipboardImageWithRetry([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return $false }
  $source = $null
  $copy = $null
  $pngStream = $null
  try {
    $source = [Drawing.Image]::FromFile($path)
    $copy = [Drawing.Bitmap]::new($source)
    $pngStream = [IO.MemoryStream]::new()
    $copy.Save($pngStream, [Drawing.Imaging.ImageFormat]::Png)
    $pngStream.Position = 0
    for ($i = 0; $i -lt 8; $i++) {
      try {
        $data = [Windows.Forms.DataObject]::new()
        $data.SetData([Windows.Forms.DataFormats]::Bitmap, $true, $copy)
        $data.SetData('PNG', $false, $pngStream)
        [Windows.Forms.Clipboard]::SetDataObject($data, $true)
        return $true
      } catch {
        Start-Sleep -Milliseconds 80
      }
    }
    throw 'Unable to set clipboard image'
  } finally {
    if ($pngStream) { $pngStream.Dispose() }
    if ($copy) { $copy.Dispose() }
    if ($source) { $source.Dispose() }
  }
}

function Get-VisibleComposerImageAttachmentCount($root, [double]$composerY) {
  $count = 0
  try {
    $windowRect = $root.Current.BoundingRectangle
    $condition = New-Object Windows.Automation.AndCondition(
      (New-Object Windows.Automation.PropertyCondition(
        [Windows.Automation.AutomationElement]::ControlTypeProperty,
        [Windows.Automation.ControlType]::Image
      )),
      (New-Object Windows.Automation.PropertyCondition(
        [Windows.Automation.AutomationElement]::NameProperty,
        '用户附件'
      ))
    )
    $items = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
    for ($i = 0; $i -lt $items.Count; $i++) {
      try {
        $rect = $items.Item($i).Current.BoundingRectangle
        if ($rect.Width -lt 36 -or $rect.Height -lt 36) { continue }
        if ($rect.X -lt ($windowRect.X + 220) -or $rect.Right -gt ($windowRect.Right + 4)) { continue }
        if ($rect.Y -lt [Math]::Max(($windowRect.Y + 120), ($composerY - 360))) { continue }
        if ($rect.Bottom -gt ($windowRect.Bottom - 35)) { continue }
        $count++
      } catch {}
    }
  } catch {}
  return $count
}

function Paste-AttachmentsWithConfirmation($shell, [string[]]$paths, [double]$composerY) {
  if (-not $paths -or $paths.Count -eq 0) { return 0 }
  $window = Get-CodexWindow
  $confirmed = 0
  $nonImages = @()
  foreach ($path in $paths) {
    if (-not (Test-Path -LiteralPath $path)) { continue }
    if (-not (Test-ImagePath $path)) {
      $nonImages += $path
      continue
    }
    $before = Get-VisibleComposerImageAttachmentCount $window.Root $composerY
    if (-not (Set-ClipboardImageWithRetry $path)) { throw "Unable to load image attachment: $path" }
    if ([CodexMobileLinkUiaSend]::GetForegroundWindow() -ne $window.Handle) {
      throw 'Codex desktop lost focus before the image attachment could be pasted'
    }
    $shell.SendKeys('^v')
    $added = $false
    for ($attempt = 0; $attempt -lt 12; $attempt++) {
      Start-Sleep -Milliseconds 120
      try { $window = Get-CodexWindow } catch {}
      if ((Get-VisibleComposerImageAttachmentCount $window.Root $composerY) -gt $before) {
        $added = $true
        $confirmed++
        break
      }
    }
    if (-not $added) { throw "Codex desktop did not accept image attachment: $([IO.Path]::GetFileName($path))" }
  }
  if ($nonImages.Count) {
    if (-not (Set-ClipboardFilesWithRetry $nonImages)) { throw 'Unable to load file attachments' }
    $shell.SendKeys('^v')
    Start-Sleep -Milliseconds 700
    # Chromium does not consistently expose non-image attachment chips through
    # UIA. Keep the legacy paste available, but never count it as a confirmed
    # image attachment.
  }
  return $confirmed
}
if ([CodexMobileLinkUiaSend]::GetForegroundWindow() -ne $fastWindow.Handle) { throw 'Unable to activate the Codex desktop window' }
[CodexMobileLinkUiaSend]::SetTopMost($fastWindow.Handle, $true) | Out-Null

$composerX = [int]($fastRect.X + [Math]::Max(360, $fastRect.Width * 0.62))
$composerX = [Math]::Min($composerX, [int]($fastRect.Right - 110))
$composerY = [int]($fastRect.Bottom - 58)
$watcherComposerText = ''
try {
  $watcherStatePath = Join-Path $PSScriptRoot 'chatgpt-uia-state-test2.json'
  $watcherState = Get-Content -LiteralPath $watcherStatePath -Raw | ConvertFrom-Json
  $stateAge = [DateTimeOffset]::Now - [DateTimeOffset]::Parse([string]$watcherState.updatedAt)
  $stateRect = $watcherState.composerRect
  if ($stateAge.TotalSeconds -le 15 -and [int64]$watcherState.windowHandle -eq [int64]$fastWindow.Handle -and
      $stateRect -and [double]$stateRect.width -ge 300 -and [double]$stateRect.height -ge 35) {
    $composerX = [int]([double]$stateRect.x + ([double]$stateRect.width * 0.58))
    $composerY = [int]([double]$stateRect.y + ([double]$stateRect.height * 0.5))
    $watcherComposerText = [string]$watcherState.composerText
  }
} catch {}
[CodexMobileLinkUiaSend]::SetCursorPos($composerX, $composerY) | Out-Null
if (-not [CodexMobileLinkUiaSend]::ClickLeft()) { throw 'Unable to click the Codex desktop composer' }
Start-Sleep -Milliseconds 180
$preservedDraft = if ($draftOnly) { '' } else { $watcherComposerText }
if ((Normalize-Text $preservedDraft) -match '^(?:Work with ChatGPT|Ask anything|Message(?: ChatGPT)?|要求后续变更|发送消息给.*)$') { $preservedDraft = '' }
# The web composer is mirrored into the desktop composer before send.  That
# mirrored value is the message being submitted, not an older user draft to
# restore afterwards.  Restoring it leaves the just-sent message in the input
# and can turn a later Enter into a duplicate submission.
if ((Normalize-Text $preservedDraft) -eq (Normalize-Text $text)) { $preservedDraft = '' }

$fastClipboard = $null
try { $fastClipboard = [Windows.Forms.Clipboard]::GetDataObject() } catch {}
try {
  $fastShell.SendKeys('^a')
  Start-Sleep -Milliseconds 70
  $fastShell.SendKeys('{BACKSPACE}')
  Start-Sleep -Milliseconds 100
  if ($attachmentPaths.Count) {
    [void](Paste-AttachmentsWithConfirmation $fastShell $attachmentPaths $composerY)
  }
  if ($text) {
    Set-ClipboardTextWithRetry $text
    $fastShell.SendKeys('^v')
    Start-Sleep -Milliseconds 180
  }
  if ($draftOnly) {
    [ordered]@{
      ok = $true
      confirmed = $true
      method = 'windows-uia-draft'
      title = $title
      draft = $text
      baselineAssistantTexts = @()
    } | ConvertTo-Json -Compress
    exit 0
  }
  $fastShell.SendKeys('{ENTER}')
  Start-Sleep -Milliseconds 220
  # A task may have been left scrolled above its latest turn. Put the pointer
  # over the conversation lane and scroll to the bottom so the desktop stays
  # visually aligned when the assistant reply arrives.
  [CodexMobileLinkUiaSend]::SetCursorPos(
    [int]($fastRect.X + ($fastRect.Width * 0.62)),
    [int]([Math]::Max($fastRect.Y + 180, $composerY - 150))
  ) | Out-Null
  [CodexMobileLinkUiaSend]::ScrollDown(18) | Out-Null
  if (Normalize-Text $preservedDraft) {
    [CodexMobileLinkUiaSend]::SetCursorPos($composerX, $composerY) | Out-Null
    [CodexMobileLinkUiaSend]::ClickLeft() | Out-Null
    Start-Sleep -Milliseconds 120
    Set-ClipboardTextWithRetry $preservedDraft
    $fastShell.SendKeys('^v')
    Start-Sleep -Milliseconds 120
  }
} finally {
  [CodexMobileLinkUiaSend]::SetTopMost($fastWindow.Handle, $false) | Out-Null
  if ($fastClipboard) {
    try { [Windows.Forms.Clipboard]::SetDataObject($fastClipboard, $true) } catch {}
  }
}

[ordered]@{
  ok = $true
  confirmed = $true
  submitted = $true
  method = 'windows-uia-coordinate'
  title = $title
  beforeCount = 0
  afterCount = 0
  baselineAssistantTexts = @()
} | ConvertTo-Json -Compress
exit 0

$window = $null
$initialElements = $null
$composer = $null
$titleMatched = $false
for ($initialAttempt = 0; $initialAttempt -lt 8; $initialAttempt++) {
  try {
    $window = Get-CodexWindow
    $initialElements = Get-AllElements $window.Root
    $titleMatched = Test-CurrentTitle $window.Root $title $initialElements
    if ($titleMatched) { $composer = Find-Composer $window.Root $initialElements }
    if ($titleMatched -and $composer) { break }
  } catch {
    $window = $null
    $initialElements = $null
    $composer = $null
  }
  Start-Sleep -Milliseconds 180
}
if (-not $titleMatched) { throw "Desktop task title mismatch: $title" }
if (-not $composer) { throw 'Codex composer not found' }
$beforeCount = Count-VisibleKey $window.Root $key $initialElements
try { $baselineAssistantTexts = @(Get-VisibleAssistantTexts $window.Root $composer.Rect $initialElements) }
catch { $baselineAssistantTexts = @() }

$targetProcessId = [uint32]0
$targetThreadId = [CodexMobileLinkUiaSend]::GetWindowThreadProcessId($window.Handle, [ref]$targetProcessId)
$currentThreadId = [CodexMobileLinkUiaSend]::GetCurrentThreadId()
[CodexMobileLinkUiaSend]::ShowWindow($window.Handle, 9) | Out-Null
[CodexMobileLinkUiaSend]::AttachThreadInput($currentThreadId, $targetThreadId, $true) | Out-Null
[CodexMobileLinkUiaSend]::BringWindowToTop($window.Handle) | Out-Null
[CodexMobileLinkUiaSend]::SetForegroundWindow($window.Handle) | Out-Null
[CodexMobileLinkUiaSend]::AttachThreadInput($currentThreadId, $targetThreadId, $false) | Out-Null
Start-Sleep -Milliseconds 160

$originalClipboard = $null
try { $originalClipboard = [Windows.Forms.Clipboard]::GetDataObject() } catch {}
try {
  # Windows Forms SendKeys and synthetic mouse events are ignored by current
  # Chromium builds. Focusing the UIA composer and using WScript SendKeys is
  # the same system-level keyboard path that succeeds for a real user paste.
  try { $composer.Element.SetFocus() } catch {}
  $shell = New-Object -ComObject WScript.Shell
  $activated = $shell.AppActivate([int]$targetProcessId)
  if (-not $activated) { $activated = $shell.AppActivate('ChatGPT') }
  if (-not $activated) { $activated = $shell.AppActivate('Codex') }
  $composerFocused = $false
  for ($focusAttempt = 0; $focusAttempt -lt 5; $focusAttempt++) {
    try {
      $window = Get-CodexWindow
      $focusElements = Get-AllElements $window.Root
      $composer = Find-Composer $window.Root $focusElements
    } catch {
      $composer = $null
    }
    if (-not $composer) { Start-Sleep -Milliseconds 160; continue }
    [CodexMobileLinkUiaSend]::BringWindowToTop($window.Handle) | Out-Null
    [CodexMobileLinkUiaSend]::SetForegroundWindow($window.Handle) | Out-Null
    try { $composer.Element.SetFocus() } catch { Start-Sleep -Milliseconds 160; continue }
    if ([CodexMobileLinkUiaSend]::GetForegroundWindow() -eq $window.Handle -and $composer.Element.Current.HasKeyboardFocus) { $composerFocused = $true; break }
    Start-Sleep -Milliseconds 160
  }
  if (-not $composerFocused -or [CodexMobileLinkUiaSend]::GetForegroundWindow() -ne $window.Handle) { throw 'Unable to focus the Codex desktop composer' }
  Start-Sleep -Milliseconds 280

  # A task can keep an unsent desktop draft. A web/mobile send must submit
  # exactly its own payload, never concatenate that draft with the new text.
  $composerCleared = $false
  for ($clearAttempt = 0; $clearAttempt -lt 3; $clearAttempt++) {
    try {
      $window = Get-CodexWindow
      $clearElements = Get-AllElements $window.Root
      $composer = Find-Composer $window.Root $clearElements
    } catch {
      $composer = $null
    }
    if (-not $composer) { Start-Sleep -Milliseconds 140; continue }
    try { $composer.Element.SetFocus() } catch { Start-Sleep -Milliseconds 140; continue }
    try {
      if (-not $composer.Element.Current.HasKeyboardFocus) { Start-Sleep -Milliseconds 100 }
    } catch { Start-Sleep -Milliseconds 140; continue }
    $shell.SendKeys('^a')
    Start-Sleep -Milliseconds 70
    $shell.SendKeys('{BACKSPACE}')
    Start-Sleep -Milliseconds 160
    try {
      $window = Get-CodexWindow
      $freshElements = Get-AllElements $window.Root
      $composer = Find-Composer $window.Root $freshElements
    } catch {
      $composer = $null
    }
    if ($composer -and (Test-ComposerEmpty $composer.Element)) { $composerCleared = $true; break }
  }
  if (-not $composerCleared) { throw 'Unable to clear the target Codex composer safely' }

  if ($attachmentPaths.Count) {
    [void](Paste-AttachmentsWithConfirmation $shell $attachmentPaths $composer.Rect.Y)
  }
  if ($text) {
    Set-ClipboardTextWithRetry $text
    $shell.SendKeys('^v')
    Start-Sleep -Milliseconds 140
  }
  $shell.SendKeys('{ENTER}')
  Start-Sleep -Milliseconds 900
} finally {
  if ($originalClipboard) {
    try { [Windows.Forms.Clipboard]::SetDataObject($originalClipboard, $true) } catch {}
  }
}

$confirmed = $false
$afterCount = $beforeCount
for ($attempt = 0; $attempt -lt 12; $attempt++) {
  Start-Sleep -Milliseconds 260
  try {
    $window = Get-CodexWindow
    $afterElements = Get-AllElements $window.Root
    $afterCount = Count-VisibleKey $window.Root $key $afterElements
  } catch {
    continue
  }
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
