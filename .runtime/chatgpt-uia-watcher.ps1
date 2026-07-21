param(
  [Parameter(Mandatory = $true)]
  [string]$OutputFile,
  [int]$IntervalMs = 350,
  [switch]$Once
)

$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CodexMobileLinkWatcherCapture {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
}
'@
$createdMutex = $false
$watcherMutex = New-Object Threading.Mutex($true, 'Local\CodexMobileLinkUiaWatcher', [ref]$createdMutex)
if (-not $createdMutex) { exit 0 }
# This file is launched by Windows PowerShell 5.1, which may decode a UTF-8
# script without a BOM as the system ANSI code page.  Build the Chinese UI
# labels from code points so matching remains byte/encoding independent.
$taskActionName = [string]::Concat([char]20219,[char]21153,[char]25805,[char]20316)
$pinnedSectionName = [string]::Concat([char]32622,[char]39030)

function Get-RectValue($element) {
  try {
    $rect = $element.Current.BoundingRectangle
    # Use a PSCustomObject rather than an OrderedDictionary.  Windows
    # PowerShell does not reliably expose OrderedDictionary keys through
    # property syntax (Rect.y/Rect.width), which made every header filter miss
    # the real title and left the watcher permanently unavailable.
    return [pscustomobject]@{ x = [double]$rect.X; y = [double]$rect.Y; width = [double]$rect.Width; height = [double]$rect.Height }
  } catch {
    return [pscustomobject]@{ x = 0; y = 0; width = 0; height = 0 }
  }
}

function Write-Snapshot($snapshot) {
  try {
    $parent = Split-Path -Parent $OutputFile
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
      New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $tmp = "$OutputFile.$PID.tmp"
    $json = $snapshot | ConvertTo-Json -Depth 8 -Compress
    [IO.File]::WriteAllText($tmp, $json, [Text.UTF8Encoding]::new($false))
    # Move only a fully written UTF-8 file into place. File.Replace is not
    # reliable for this app-managed directory on Windows 11 and was silently
    # leaving the previous snapshot untouched.
    Move-Item -LiteralPath $tmp -Destination $OutputFile -Force
  } catch {}
}

function Get-AttachmentLabel($element, [int]$index) {
  try {
    $parent = [Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($element)
    if ($parent) {
      $rows = $parent.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
      for ($i = 0; $i -lt $rows.Count; $i++) {
        $name = ([string]$rows.Item($i).Current.Name).Trim()
        if (-not $name -or $name -eq [string]$element.Current.Name) { continue }
        if ($name -match '(?i)(?:remove|delete|移除|删除)\s*(.+)$' -and $Matches[1].Trim()) { return $Matches[1].Trim() }
        if ($name -match '(?i)\.(?:png|jpe?g|gif|bmp|webp|tiff?)$') { return $name }
      }
    }
  } catch {}
  return "desktop-image-$index.png"
}

function Get-ElementPreviewDataUrl([IntPtr]$windowHandle, $windowRect, $rect) {
  $bitmap = $null
  $graphics = $null
  $crop = $null
  $thumb = $null
  $thumbGraphics = $null
  $stream = $null
  try {
    $windowWidth = [Math]::Max(1, [int][Math]::Ceiling($windowRect.width))
    $windowHeight = [Math]::Max(1, [int][Math]::Ceiling($windowRect.height))
    $bitmap = New-Object Drawing.Bitmap($windowWidth, $windowHeight, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $hdc = $graphics.GetHdc()
    try {
      if (-not [CodexMobileLinkWatcherCapture]::PrintWindow($windowHandle, $hdc, 2)) { return '' }
    } finally {
      $graphics.ReleaseHdc($hdc)
    }
    $left = [Math]::Max(0, [int][Math]::Floor([double]$rect.x - [double]$windowRect.x))
    $top = [Math]::Max(0, [int][Math]::Floor([double]$rect.y - [double]$windowRect.y))
    $width = [Math]::Min($windowWidth - $left, [Math]::Max(1, [int][Math]::Ceiling([double]$rect.width)))
    $height = [Math]::Min($windowHeight - $top, [Math]::Max(1, [int][Math]::Ceiling([double]$rect.height)))
    if ($width -lt 8 -or $height -lt 8) { return '' }
    $crop = $bitmap.Clone((New-Object Drawing.Rectangle($left, $top, $width, $height)), [Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $scale = [Math]::Min(1.0, 160.0 / [Math]::Max($width, $height))
    $thumbWidth = [Math]::Max(1, [int][Math]::Round($width * $scale))
    $thumbHeight = [Math]::Max(1, [int][Math]::Round($height * $scale))
    $thumb = New-Object Drawing.Bitmap($thumbWidth, $thumbHeight, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $thumbGraphics = [Drawing.Graphics]::FromImage($thumb)
    $thumbGraphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $thumbGraphics.DrawImage($crop, 0, 0, $thumbWidth, $thumbHeight)
    $stream = New-Object IO.MemoryStream
    $thumb.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
    return 'data:image/png;base64,' + [Convert]::ToBase64String($stream.ToArray())
  } catch {
    return ''
  } finally {
    if ($stream) { $stream.Dispose() }
    if ($thumbGraphics) { $thumbGraphics.Dispose() }
    if ($thumb) { $thumb.Dispose() }
    if ($crop) { $crop.Dispose() }
    if ($graphics) { $graphics.Dispose() }
    if ($bitmap) { $bitmap.Dispose() }
  }
}

$lastGoodTitle = ''
$lastAttachmentSignature = ''
$lastComposerAttachments = @()
while ($true) {
    $now = [DateTimeOffset]::UtcNow.ToString('o')
    try {
      $process = Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne 0 } |
        Sort-Object StartTime -Descending |
        Select-Object -First 1
      if (-not $process) {
        Write-Snapshot ([ordered]@{ ok = $false; available = $false; currentTitle = ''; pinnedTitles = @(); updatedAt = $now; reason = 'window_not_found' })
        if ($Once) { break }
        Start-Sleep -Milliseconds $IntervalMs
        continue
      }

      $root = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
      $items = [Collections.Generic.List[object]]::new()
      # Query only control types used by the bridge. Reading Current.* for
      # every node in the Electron accessibility tree can take 15+ seconds
      # once a long task is open and starves the sender/selector scripts.
      foreach ($wantedType in @(
        [Windows.Automation.ControlType]::Text,
        [Windows.Automation.ControlType]::Button,
        [Windows.Automation.ControlType]::Group,
        [Windows.Automation.ControlType]::List,
        [Windows.Automation.ControlType]::Image
      )) {
        $condition = [Windows.Automation.PropertyCondition]::new(
          [Windows.Automation.AutomationElement]::ControlTypeProperty,
          $wantedType
        )
        $typed = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
        for ($i = 0; $i -lt $typed.Count; $i++) {
          $el = $typed.Item($i)
          try {
            $name = [string]$el.Current.Name
            $type = [string]$el.Current.ControlType.ProgrammaticName
            $rect = Get-RectValue $el
            if ($rect.width -le 0 -or $rect.height -le 0) { continue }
            $items.Add([pscustomobject]@{ Element = $el; Name = $name.Trim(); Type = $type; Rect = $rect })
          } catch {}
        }
      }
      # Materialize the generic list before piping it through Where-Object;
      # Windows PowerShell can otherwise treat the List itself as one object
      # and silently skip every header candidate.
      $items = @($items.ToArray())
      $windowRect = Get-RectValue $root

      # The selected task title is the text immediately left of the top
      # "任务操作" button.  This relationship is stable across the new
      # ChatGPT/Codex shell even when the sidebar is scrolled or resized.
      $taskActions = @($items |
        Where-Object {
          $_.Type -eq 'ControlType.Button' -and $_.Name -eq $taskActionName -and
          $_.Rect.y -ge ($windowRect.y + 40) -and $_.Rect.y -lt ($windowRect.y + 110)
        } |
        Sort-Object { $_.Rect.y }, { $_.Rect.x })
      $taskAction = $taskActions | Select-Object -First 1
      $title = ''
      $titleSource = ''
      if ($taskAction) {
        # The selected task title sits immediately to the left of the
        # task-action button. Geometry is more reliable than document order
        # because the filtered UIA queries above return each control type in
        # a separate collection.
        $titleCandidates = @($items |
          Where-Object {
            $_.Type -eq 'ControlType.Text' -and $_.Name -and
            $_.Rect.height -le 32 -and $_.Name.Length -le 100 -and
            [math]::Abs(($_.Rect.y + ($_.Rect.height / 2)) - ($taskAction.Rect.y + ($taskAction.Rect.height / 2))) -le 18 -and
            ($taskAction.Rect.x - ($_.Rect.x + $_.Rect.width)) -ge -8 -and
            ($taskAction.Rect.x - ($_.Rect.x + $_.Rect.width)) -le 260 -and
            $_.Name -notmatch '^(ChatGPT|Codex|ChatGPT 工作|已运行命令|正在运行命令|已编辑文件|编辑了文件|上下文已自动压缩)$'
          } |
          Sort-Object { [math]::Abs(($_.Rect.y + ($_.Rect.height / 2)) - ($taskAction.Rect.y + ($taskAction.Rect.height / 2))) }, { $taskAction.Rect.x - ($_.Rect.x + $_.Rect.width) })
        $titleItem = $titleCandidates | Select-Object -First 1
        if ($titleItem) {
          $title = $titleItem.Name
          $titleSource = 'task-action-neighbor'
        }
      }

      # UI Automation occasionally omits the task-action button for a single
      # snapshot while a toast/tool-status overlay is animating.  Only accept
      # a compact title in the real header band; never fall back to content
      # text at y=37/53 (for example "上下文已自动压缩" or "已运行命令").
      if (-not $title) {
        $titleCandidates = @($items |
          Where-Object {
            $_.Type -eq 'ControlType.Text' -and $_.Name -and
            # The title begins around x=275 when the desktop window is
            # partially off-screen; do not require the wider 360px layout.
            $_.Rect.x -ge ($windowRect.x + 285) -and $_.Rect.x -lt ($windowRect.x + 1000) -and
            $_.Rect.y -ge ($windowRect.y + 48) -and $_.Rect.y -le ($windowRect.y + 90) -and
            $_.Rect.height -le 32 -and $_.Name.Length -le 100 -and
            $_.Name -notmatch '^(ChatGPT|Codex|ChatGPT 工作|工作)$' -and
            $_.Name -notmatch '^(已运行命令|正在运行命令|已编辑|已编辑文件|编辑了文件|上下文已自动压缩|正在思考|正在处理.*)$' -and
            $_.Name -notmatch '^(Ran command|Edited|Read|Viewed image|Context compacted|\d{1,2}:\d{2}|\u661f\u671f[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929]\s*\d{1,2}:\d{2})$'
          } |
          Sort-Object { [math]::Abs($_.Rect.y - 61) }, { $_.Rect.x })
        $titleItem = $titleCandidates | Select-Object -First 1
        if ($titleItem) {
          $title = $titleItem.Name
          $titleSource = 'strict-header-band'
        }
      }

      if ($title) {
        $lastGoodTitle = $title
      } elseif ($lastGoodTitle) {
        # A transient UIA gap is not evidence that the desktop is still on the
        # previous task.  Do not publish the cached title as the current task:
        # doing so makes the web client jump back while the desktop is being
        # switched.  Keep the last title only in memory for diagnostics.
        $titleSource = 'stale-unavailable'
      }

      $pinnedTitles = @()
      $pinnedList = $items |
        Where-Object { $_.Type -eq 'ControlType.List' -and $_.Name -eq $pinnedSectionName } |
        Select-Object -First 1
      if ($pinnedList) {
        try {
          $rows = $pinnedList.Element.FindAll(
            [Windows.Automation.TreeScope]::Descendants,
            [Windows.Automation.Condition]::TrueCondition
          )
          $seen = @{}
          for ($i = 0; $i -lt $rows.Count; $i++) {
            $row = $rows.Item($i)
            if ($row.Current.ControlType -ne [Windows.Automation.ControlType]::ListItem) { continue }
            $name = ([string]$row.Current.Name).Trim()
            if ($name -and -not $seen.ContainsKey($name)) { $seen[$name] = $true; $pinnedTitles += $name }
          }
        } catch {}
      }

      # Capture the visible assistant lane as a CDP-free live reply source.
      # User bubbles are right-aligned; assistant text stays in the left side
      # of the conversation pane.  Keeping only visible text rows also avoids
      # walking or modifying the user's on-disk session history.
      $composerTop = $windowRect.y + $windowRect.height - 105
      $composerCandidates = @($items | Where-Object {
        $_.Type -eq 'ControlType.Group' -and $_.Rect.x -ge ($windowRect.x + 230) -and
        $_.Rect.width -ge 300 -and $_.Rect.height -ge 35 -and $_.Rect.height -le 190 -and
        $_.Rect.y -ge ($windowRect.y + ($windowRect.height * 0.45)) -and $_.Element.Current.IsKeyboardFocusable
      } | Sort-Object { $_.Rect.y } -Descending)
      $composerDiagnostics = @($items | Where-Object {
        $_.Type -eq 'ControlType.Group' -and $_.Rect.x -ge ($windowRect.x + 180) -and
        $_.Rect.width -ge 240 -and $_.Rect.y -ge ($windowRect.y + ($windowRect.height * 0.40))
      } | Sort-Object { $_.Rect.y } -Descending | Select-Object -First 16 | ForEach-Object {
        [ordered]@{
          name = $_.Name.Substring(0, [Math]::Min(160, $_.Name.Length))
          focusable = [bool]$_.Element.Current.IsKeyboardFocusable
          x = [int]$_.Rect.x
          y = [int]$_.Rect.y
          width = [int]$_.Rect.width
          height = [int]$_.Rect.height
        }
      })
      if ($composerCandidates.Count) { $composerTop = $composerCandidates[0].Rect.y }
      $composerRect = if ($composerCandidates.Count) {
        $candidateRect = $composerCandidates[0].Rect
        [ordered]@{
          x = [int]$candidateRect.x
          y = [int]$candidateRect.y
          width = [int]$candidateRect.width
          height = [int]$candidateRect.height
        }
      } else { $null }
      $composerAttachments = @()
      if ($composerRect) {
        $attachmentRows = @()
        $attachmentControlNames = @(
          (-join @([char]29992,[char]25143,[char]38468,[char]20214)),
          'User attachment'
        )
        foreach ($candidate in @($items)) {
          if ($null -eq $candidate -or $null -eq $candidate.Rect) { continue }
          $rect = $candidate.Rect
          if ([string]$candidate.Type -eq 'ControlType.Image' -and
              $attachmentControlNames -contains ([string]$candidate.Name) -and
              [double]$rect.width -ge 36 -and [double]$rect.height -ge 36 -and
              [double]$rect.x -ge ([double]$composerRect.x - 12) -and [double]$rect.x -lt ([double]$composerRect.x + [double]$composerRect.width) -and
              [double]$rect.y -ge ([Math]::Max([double]$windowRect.y + 120, [double]$composerRect.y - 220)) -and
              [double]$rect.y -lt ([double]$windowRect.y + [double]$windowRect.height - 35)) {
            $attachmentRows += $candidate
          }
        }
        $attachmentRows = @($attachmentRows | Sort-Object { $_.Rect.x }, { $_.Rect.y })
        $attachmentSignature = ($attachmentRows | ForEach-Object {
          '{0},{1},{2},{3}' -f [int]$_.Rect.x,[int]$_.Rect.y,[int]$_.Rect.width,[int]$_.Rect.height
        }) -join '|'
        if ($attachmentSignature -eq $lastAttachmentSignature) {
          $composerAttachments = @($lastComposerAttachments)
        } else {
          $captured = @()
          for ($i = 0; $i -lt $attachmentRows.Count; $i++) {
            $row = $attachmentRows[$i]
            $name = Get-AttachmentLabel $row.Element ($i + 1)
            $dataUrl = Get-ElementPreviewDataUrl ([IntPtr]$process.MainWindowHandle) $windowRect $row.Rect
            $captured += [ordered]@{
              id = "desktop-$attachmentSignature-$i"
              name = $name
              type = 'image/png'
              dataUrl = $dataUrl
              origin = 'desktop'
            }
          }
          $composerAttachments = @($captured)
          $lastAttachmentSignature = $attachmentSignature
          $lastComposerAttachments = @($captured)
        }
      }
      $composerText = ''
      if ($composerCandidates.Count) {
        try {
          $composerTextPattern = $null
          if ($composerCandidates[0].Element.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern, [ref]$composerTextPattern)) {
            $composerText = [string]$composerTextPattern.DocumentRange.GetText(-1)
          }
        } catch {}
      }
      # Codex exposes attachment references through TextPattern as literal
      # <image ...> markup. Attachments are synchronized separately, so never
      # publish that implementation detail as composer text.
      $composerText = [regex]::Replace(
        [string]$composerText,
        '(?is)(?:\\n|\r?\n)*<image\s+name=\[Image\s+#\d+\]\s+path="[^"]*"\s*>(?:\\n|\r?\n)*</image>(?:\\n|\r?\n)*',
        ''
      ).Trim()
      # Keep this newer Chinese placeholder ASCII-safe for Windows PowerShell
      # 5, which can decode UTF-8-without-BOM source using the system codepage.
      $casualInputPlaceholder = -join @([char]0x968F, [char]0x5FC3, [char]0x8F93, [char]0x5165)
      if ($composerText -eq $casualInputPlaceholder -or $composerText -match '^(?:Work with ChatGPT|Ask anything|Message(?: ChatGPT)?|要求后续变更|发送消息给.*)$') {
        $composerText = ''
      }
      $assistantLaneRight = $windowRect.x + ($windowRect.width * 0.58)
      $visibleAssistantTexts = @($items |
        Where-Object {
          $_.Type -eq 'ControlType.Text' -and $_.Name -and
          $_.Rect.x -ge ($windowRect.x + 260) -and $_.Rect.x -lt $assistantLaneRight -and
          $_.Rect.y -ge ($windowRect.y + 105) -and $_.Rect.y -lt ($composerTop - 8) -and
          $_.Name -notmatch '^\s*(?:\S+\s*)?\d{1,2}:\d{2}\s*$'
        } |
        Sort-Object { $_.Rect.y }, { $_.Rect.x } |
        Select-Object -Last 24 |
        ForEach-Object { [ordered]@{ text = $_.Name.Substring(0, [Math]::Min(1200, $_.Name.Length)); x = [int]$_.Rect.x; y = [int]$_.Rect.y } })
      $desktopRunning = [bool]($items | Where-Object {
        $_.Type -eq 'ControlType.Button' -and $_.Name -match '^(?:stop|\u505c\u6b62)' -and
        $_.Rect.x -ge ($windowRect.x + 230) -and $_.Rect.y -ge ($composerTop - 80)
      } | Select-Object -First 1)

      Write-Snapshot ([ordered]@{
        ok = [bool]$title
        available = [bool]$title
        processId = $process.Id
        windowHandle = [int64]$process.MainWindowHandle
        currentTitle = $title
        titleSource = $titleSource
        pinnedTitles = @($pinnedTitles)
        visibleAssistantTexts = @($visibleAssistantTexts)
        composerRect = $composerRect
        composerText = $composerText
        composerAttachments = @($composerAttachments)
        composerDiagnostics = @($composerDiagnostics)
        desktopRunning = $desktopRunning
        updatedAt = $now
      })
      if ($Once) { break }
    } catch {
      Write-Snapshot ([ordered]@{ ok = $false; available = $false; currentTitle = ''; pinnedTitles = @(); updatedAt = $now; reason = $_.Exception.Message; errorLocation = [string]$_.InvocationInfo.PositionMessage; errorStack = [string]$_.ScriptStackTrace })
      if ($Once) { break }
    }
  Start-Sleep -Milliseconds $IntervalMs
}
