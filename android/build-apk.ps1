$ErrorActionPreference = "Stop"

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $here

$androidBuildRoot = "D:\Applications\AndroidBuild"
$androidSdk = Join-Path $androidBuildRoot "android-sdk"
$gradleBin = Join-Path $androidBuildRoot "gradle\bin\gradle.bat"
$versionedGradleBin = Get-ChildItem -LiteralPath (Join-Path $androidBuildRoot "gradle") -Directory -Filter "gradle-*" -ErrorAction SilentlyContinue |
  Sort-Object Name -Descending |
  ForEach-Object { Join-Path $_.FullName "bin\gradle.bat" } |
  Where-Object { Test-Path -LiteralPath $_ } |
  Select-Object -First 1
$jdkBin = Join-Path $androidBuildRoot "jdk\bin"
if (Test-Path -LiteralPath $androidSdk) {
  $env:ANDROID_HOME = $androidSdk
  $env:ANDROID_SDK_ROOT = $androidSdk
}
if (Test-Path -LiteralPath $jdkBin) {
  $env:PATH = "$jdkBin;$env:PATH"
}

if (-not (Get-Command java -ErrorAction SilentlyContinue)) {
  throw "Java was not found. Install JDK 17+ or place it under D:\Applications\AndroidBuild."
}

if (-not $env:ANDROID_HOME -and -not $env:ANDROID_SDK_ROOT) {
  throw "ANDROID_HOME/ANDROID_SDK_ROOT was not found."
}

if (Test-Path ".\gradlew.bat") {
  .\gradlew.bat assembleDebug
} elseif (Test-Path -LiteralPath $gradleBin) {
  & $gradleBin assembleDebug
} elseif ($versionedGradleBin) {
  & $versionedGradleBin assembleDebug
} elseif (Get-Command gradle -ErrorAction SilentlyContinue) {
  gradle assembleDebug
} else {
  throw "Gradle was not found."
}

$apk = Get-ChildItem -Recurse -Path ".\app\build\outputs\apk\debug" -Filter "*.apk" -ErrorAction SilentlyContinue | Select-Object -First 1
if ($apk) {
  Write-Host "APK generated: $($apk.FullName)"
} else {
  Write-Host "Build finished, but no APK was found in the default debug output directory."
}
