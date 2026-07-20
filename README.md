# Codex MobileLink

Codex MobileLink turns a Windows Codex desktop session into a responsive phone companion. It provides a mobile web interface plus a small Android WebView app, while keeping Codex sessions and project data on your own computer.

## Highlights

- Bidirectional active-task switching between phone/web and the Windows desktop app.
- Synchronized messages, replies, project conversations, pinned items and new-task creation.
- Text, images and file attachments with scoped local-file previews.
- Fast polling for near-real-time updates, plus queued follow-up messages and stop controls.
- Duplicate-send protection at three levels: mobile submit lock, client request IDs and server-side idempotency.
- Windows UI Automation fallback for current-task detection when desktop CDP is unavailable.
- Optional Android wrapper with a distinct phone/terminal visual identity.

## Quick start on Windows

Requirements:

- Windows 10/11 with the Codex or ChatGPT desktop app installed and signed in.
- Node.js 18 or newer.
- The phone and PC on the same LAN or private VPN (for example Tailscale).

Run:

```powershell
git clone https://github.com/cquxl/codex-mobilelink.git
cd codex-mobilelink
powershell -ExecutionPolicy Bypass -File .\scripts\start-windows.ps1
```

The script generates a private access token and prints a phone URL such as:

```text
http://192.168.1.20:8788/?token=YOUR_PRIVATE_TOKEN
```

Open that URL on the phone. The token is saved only in `.runtime/mobile-token.txt`, which is ignored by Git.

If your Codex data is not under `%USERPROFILE%\.codex`, pass it explicitly:

```powershell
.\scripts\start-windows.ps1 -CodexHome "D:\path\to\your\.codex"
```

## Remote access

For access outside your home network, use Tailscale or an authenticated HTTPS tunnel. Point the tunnel to `http://localhost:8788`. Do not publish port 8788 directly to the internet, and never put a real token in source code or screenshots.

## Android

Source is under [`android/`](android/README.md). Configure your own HTTPS URL through `CODEX_MOBILELINK_NOTEBOOK_URL` before building. A maintainer debug build is included only for testing; build and sign your own release for regular use.

## Verification

```powershell
npm run check
```

The 1.1.64 build was also checked for:

- bidirectional task switching by immutable session ID, including two tasks with the same display title;
- low-latency bidirectional draft mirroring, including Unicode text and explicit draft clearing;
- desktop variants whose empty composer is exposed as the Chinese `随心输入` placeholder;
- global and project-scoped new-task creation followed by first-message delivery;
- direct desktop delivery after switching tasks, including exact target-session verification in the Windows UI Automation fallback;
- one user message and one matching assistant reply after a real web-to-desktop send;
- idempotent replay of the same request without a second desktop submission;
- queued native sends while the desktop task is busy, without a CLI fallback duplicate;
- a single stable background UI Automation watcher with atomic UTF-8 state updates;
- stable text and attachment deduplication;
- a single attachment record for duplicate slash variants of the same Windows path;
- successful authenticated image preview responses;
- Android package `top.xionglang.codexassistant`, version code 64, and APK Signature Scheme v2 verification;
- a generic APK resource scan confirming that no personal domain or access token is embedded.

## License and attribution

This is a non-commercial derivative of **Codex Mini** by **CoimgRain**. Original project: [coimgrain/codex-mini](https://github.com/coimgrain/codex-mini).

Use and redistribution are governed by the included [Codex Mini Source-Available Non-Commercial License 1.0](LICENSE). Commercial use requires separate permission from the copyright holder.
