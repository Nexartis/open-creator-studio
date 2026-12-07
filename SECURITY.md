# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **Open Creator Studio**, please report it privately rather than opening a public GitHub issue:

- **Email:** security@nexartis.com
- **GitHub:** Use **Security Advisories → Report a vulnerability** on this repository.

Please include reproduction steps, platform details (macOS / Linux / Omarchy), and any proof-of-concept notes. We aim to acknowledge reports within 48 hours and coordinate a fix before public disclosure.

## Local-First Security Principles

- All local model generation and FFmpeg mastering run strictly on `127.0.0.1` loopback with bounded cgroup/process guards.
- Creator Cubi / OCME publishing uses explicit user-initiated authentication and never embeds static credentials in the repository.
