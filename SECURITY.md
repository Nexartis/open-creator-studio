<!-- SPDX-License-Identifier: MIT -->
# Security Policy

## Supported Versions

| Version | Supported | Notes |
|---|---|---|
| `0.2.x` | Yes | Active maintenance & security updates |
| `< 0.2.0` | No | Upgrade to the latest `0.2.x` release |

## Reporting a Vulnerability

If you discover a security vulnerability in **Human Creativity Studio**, please report it privately rather than opening a public GitHub issue or discussion:

- **GitHub:** Use [**Security Advisories → Report a vulnerability**](https://github.com/Nexartis/open-creator-studio/security/advisories/new) on this repository.
- **Email:** `security@nexartis.com`

Please include reproduction steps, affected version, platform details (macOS / Linux / Omarchy / Windows), and any proof-of-concept notes. We aim to acknowledge reports within **48 hours** and coordinate a fix before public disclosure.

## Local-First Security Architecture

- **Loopback-Only Surface:** Both the Deno desktop gateway and SvelteKit hooks bind strictly to `127.0.0.1` and reject DNS-rebinding `Host` headers, cross-port `Origin` headers, and cross-site mutations (`403`).
- **OS Keyring Storage:** API keys and Creator Cubi / Sentinel tokens are stored via stdin in the OS Keyring (`macOS Keychain`, `Linux secret-tool / libsecret`, or `Windows DPAPI`), never in CLI `argv`, SQLite, or logs.
- **SSRF & Path Confinement:** Outbound fetches pass `assertSafeOutboundUrl()` (blocking link-local, metadata, and private RFC 1918 hosts, plus bounded redirect re-validation), and media operations pass `assertPathWithinMediaRoots()` after symlink resolution.
- **Human-in-the-Loop (HITL) Governance:** Destructive or external publishing actions require single-use argument-bound operator confirmation (`alwaysConfirm`).
