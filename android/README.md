# Android app

The Android project is a lightweight WebView companion. The default build uses only the placeholder URL and does not embed a personal token.

## Configure and build

Set the HTTPS entry URL before building:

```powershell
$env:CODEX_MOBILELINK_NOTEBOOK_URL = "https://your-domain.example/"
$env:CODEX_MOBILELINK_DESKTOP_URL = "https://your-other-pc.example/" # optional
.\build-apk.ps1
```

Requirements: JDK 17+, Android SDK 35 and Gradle 8.10+ (or Android Studio). The debug APK is generated under `app/build/outputs/apk/debug/`.

For a distributable release, create your own signing key and configure a release signing block. Never publish a private signing key.
