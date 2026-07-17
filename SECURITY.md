# Security

Codex MobileLink exposes controls for a desktop Codex session. Treat its access token like a password.

- Do not commit `.runtime/mobile-token.txt`, `.env`, cookies, logs, Codex session files, or tunnel credentials.
- Prefer a private LAN, Tailscale, or an authenticated HTTPS tunnel.
- Do not expose the local HTTP port directly to the public internet.
- Rotate the token immediately if a phone link is leaked.
- Report security issues privately to the repository owner instead of opening a public issue with secrets or logs.
