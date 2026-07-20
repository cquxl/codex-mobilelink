param(
  [Parameter(Mandatory = $true)]
  [string]$PayloadFile
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$payload = [IO.File]::ReadAllText($PayloadFile, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
$scope = [string]$payload.scope
$projectName = ([string]$payload.projectName).Trim()
$controlNames = @($payload.controlNames | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })

$process = Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowHandle -ne 0 } |
  Sort-Object StartTime -Descending |
  Select-Object -First 1
if (-not $process) { throw 'Codex desktop window not found' }

$root = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
$condition = [Windows.Automation.PropertyCondition]::new(
  [Windows.Automation.AutomationElement]::ControlTypeProperty,
  [Windows.Automation.ControlType]::Button
)
$buttons = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
$candidates = @()
for ($i = 0; $i -lt $buttons.Count; $i++) {
  $button = $buttons.Item($i)
  try {
    $name = ([string]$button.Current.Name).Trim()
    $matches = $controlNames -contains $name
    if (-not $matches -or -not $button.Current.IsEnabled) { continue }
    $rect = $button.Current.BoundingRectangle
    if ($scope -ne 'project' -and ($button.Current.IsOffscreen -or $rect.Width -lt 8 -or $rect.Height -lt 8)) { continue }
    $candidates += [pscustomobject]@{ Element = $button; Name = $name; Rect = $rect; Offscreen = $button.Current.IsOffscreen }
  } catch {}
}

if (-not $candidates.Count) {
  if ($scope -eq 'project') { throw "Visible new-task button not found for project: $projectName" }
  throw 'Visible global new-task button not found'
}

# The global control is the top-most matching button. Project buttons are
# unique by their accessible name after the anchor task has been selected.
$target = $candidates | Sort-Object { $_.Rect.Y } | Select-Object -First 1
if ($target.Offscreen) {
  $scrollItem = $null
  if ($target.Element.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scrollItem)) {
    $scrollItem.ScrollIntoView()
    Start-Sleep -Milliseconds 350
  }
  # Scrolling virtualized Chromium sidebars can replace the button node.
  # Reacquire the visible control before invoking it.
  $buttons = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
  $visibleTarget = $null
  for ($i = 0; $i -lt $buttons.Count; $i++) {
    try {
      $button = $buttons.Item($i)
      $name = ([string]$button.Current.Name).Trim()
      $rect = $button.Current.BoundingRectangle
      if (($controlNames -contains $name) -and $button.Current.IsEnabled -and -not $button.Current.IsOffscreen -and $rect.Width -ge 8 -and $rect.Height -ge 8) {
        $visibleTarget = [pscustomobject]@{ Element = $button; Name = $name; Rect = $rect; Offscreen = $false }
        break
      }
    } catch {}
  }
  if (-not $visibleTarget) { throw "New-task button stayed offscreen for project: $projectName" }
  $target = $visibleTarget
}
$invoke = $null
if (-not $target.Element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
  throw "New-task button does not support InvokePattern: $($target.Name)"
}
$invoke.Invoke()
Start-Sleep -Milliseconds 900

[ordered]@{
  ok = $true
  method = 'windows-uia-new-thread'
  scope = $scope
  projectName = $projectName
  controlName = $target.Name
} | ConvertTo-Json -Compress
