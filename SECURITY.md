# Security Policy

## Security Model

- **Loopback-Only Binding**: `src/bg-bridge-hub.mjs` binds strictly to `127.0.0.1:17321` (never `0.0.0.0`).
- **256-Bit Per-User Secret**: Generated outside git at `%LOCALAPPDATA%\cua-fast-win11\bridge-secret.json` (`extension/bridge-config.json` is git-ignored) and verified on HTTP `Authorization: Bearer` and WebSocket `?token=` handshakes using constant-time comparison.
- **Origin Spoof Protection**: HTTP API endpoints reject requests carrying browser `Origin` headers with `403 origin_forbidden`.
- **Zero `debugger` Permission**: The MV3 extension requests only `scripting`, `tabs`, and `alarms`.

## Supported Versions

| Version | Supported |
|---|---|
| `1.0.x` | Yes |

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on the repository:

https://github.com/4444wjt/cua-fast-win11/security/advisories/new
