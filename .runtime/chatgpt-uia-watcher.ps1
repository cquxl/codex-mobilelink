param(
  [Parameter(Mandatory = $true)]
  [string]$OutputFile,
  [int]$IntervalMs = 350
)

$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
# This file is launched by Windows PowerShell 5.1, which may decode a UTF-8
# script without a BOM as the system ANSI code page.  Build the Chinese UI
# labels from code points so matching remains byte/encoding independent.
$taskActionName = [string]::Concat([char]20219,[char]21153,[char]25805,[char]20316)
$pinnedSectionName = [string]::Concat([char]32622,[char]39030)

$sha256 = [Security.Cryptography.SHA256]::Create()
try {
  $mutexHash = [BitConverter]::ToString(
    $sha256.ComputeHash([Text.Encoding]::UTF8.GetBytes($OutputFile))
  ).Replace('-', '')
} finally {
  $sha256.Dispose()
}
$mutexName = 'Local\CodexAssistantChatGptUiaWatcher-' + $mutexHash.Substring(0, 20)
$mutex = [Threading.Mutex]::new($false, $mutexName)
$mutexAcquired = $false
try { $mutexAcquired = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mutexAcquired = $true }
if (-not $mutexAcquired) { exit 0 }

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
    $snapshot | ConvertTo-Json -Depth 8 -Compress | Set-Content -LiteralPath $tmp -Encoding UTF8
    Move-Item -LiteralPath $tmp -Destination $OutputFile -Force
  } catch {}
}

try {
  $lastGoodTitle = ''
  while ($true) {
    $now = [DateTimeOffset]::UtcNow.ToString('o')
    try {
      $process = Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne 0 } |
        Sort-Object StartTime -Descending |
        Select-Object -First 1
      if (-not $process) {
        Write-Snapshot ([ordered]@{ ok = $false; available = $false; currentTitle = ''; pinnedTitles = @(); updatedAt = $now; reason = 'window_not_found' })
        Start-Sleep -Milliseconds $IntervalMs
        continue
      }

      $root = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
      $all = $root.FindAll(
        [Windows.Automation.TreeScope]::Descendants,
        [Windows.Automation.Condition]::TrueCondition
      )
      $items = [Collections.Generic.List[object]]::new()
      for ($i = 0; $i -lt $all.Count; $i++) {
        $el = $all.Item($i)
        try {
          $name = [string]$el.Current.Name
          $type = [string]$el.Current.ControlType.ProgrammaticName
          $rect = Get-RectValue $el
          if ($rect.width -le 0 -or $rect.height -le 0) { continue }
          $items.Add([pscustomobject]@{ Element = $el; Name = $name.Trim(); Type = $type; Rect = $rect; Index = $i })
        } catch {}
      }
      # Materialize the generic list before piping it through Where-Object;
      # Windows PowerShell can otherwise treat the List itself as one object
      # and silently skip every header candidate.
      $items = @($items.ToArray())

      # The selected task title is the text immediately left of the top
      # "任务操作" button.  This relationship is stable across the new
      # ChatGPT/Codex shell even when the sidebar is scrolled or resized.
      $taskActions = @($items |
        Where-Object { $_.Type -eq 'ControlType.Button' -and $_.Name -eq $taskActionName -and $_.Rect.y -ge 20 -and $_.Rect.y -lt 120 } |
        Sort-Object { $_.Rect.y }, { $_.Rect.x })
      $taskAction = $taskActions | Select-Object -First 1
      $title = ''
      $titleSource = ''
      if ($taskAction) {
        # In the current ChatGPT shell the selected task title is the UIA
        # text node immediately preceding the task-action button.  Using
        # document order avoids confusing transient tool labels such as
        # "已运行命令" with the task title.
        $titleCandidates = @($items |
          Where-Object {
            $_.Type -eq 'ControlType.Text' -and $_.Name -and
            $_.Index -lt $taskAction.Index -and
            ($taskAction.Index - $_.Index) -le 8 -and
            $_.Rect.y -ge 35 -and $_.Rect.y -le 105 -and
            $_.Name -notmatch '^(ChatGPT|Codex|ChatGPT 工作|已运行命令|正在运行命令|已编辑文件|编辑了文件|上下文已自动压缩)$'
          } |
          Sort-Object { $taskAction.Index - $_.Index })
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
            $_.Rect.x -ge 240 -and $_.Rect.x -lt 900 -and
            $_.Rect.y -ge 56 -and $_.Rect.y -le 82 -and
            $_.Rect.height -le 32 -and $_.Name.Length -le 100 -and
            $_.Name -notmatch '^(ChatGPT|Codex|ChatGPT 工作|工作)$' -and
            $_.Name -notmatch '^(已运行命令|正在运行命令|已编辑文件|编辑了文件|上下文已自动压缩|正在思考|正在处理.*)$'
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
      $windowRect = Get-RectValue $root
      $composerTop = $windowRect.y + $windowRect.height - 105
      $composerCandidates = @($items | Where-Object {
        $_.Type -eq 'ControlType.Group' -and $_.Rect.x -ge ($windowRect.x + 230) -and
        $_.Rect.width -ge 300 -and $_.Rect.height -ge 35 -and $_.Rect.height -le 190 -and
        $_.Rect.y -ge ($windowRect.y + ($windowRect.height * 0.45)) -and $_.Element.Current.IsKeyboardFocusable
      } | Sort-Object { $_.Rect.y } -Descending)
      if ($composerCandidates.Count) { $composerTop = $composerCandidates[0].Rect.y }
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
        desktopRunning = $desktopRunning
        updatedAt = $now
      })
    } catch {
      Write-Snapshot ([ordered]@{ ok = $false; available = $false; currentTitle = ''; pinnedTitles = @(); updatedAt = $now; reason = $_.Exception.Message })
    }
    Start-Sleep -Milliseconds $IntervalMs
  }
} finally {
  try { $mutex.ReleaseMutex() } catch {}
  $mutex.Dispose()
}
