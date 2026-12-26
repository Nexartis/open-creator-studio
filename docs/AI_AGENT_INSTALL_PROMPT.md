<!-- SPDX-License-Identifier: MIT -->
# Install Human Creativity Studio with an agent

Choose one prompt. A Creator Cubi account is optional. Keep your password, email sign-in link and private keys out of the prompt.

## Install a published desktop build

```text
Install Human Creativity Studio from the official release page.
https://github.com/Nexartis/open-creator-studio/releases/latest

Check my OS and CPU and identify the release tag. Use the matching asset.
- macOS Apple Silicon uses open-creator-studio-macos-arm64.dmg
- Linux ARM64 uses open-creator-studio-linux-arm64.tar.gz
- Linux x86_64 uses open-creator-studio-linux-x64.tar.gz
- Windows 11 x64 uses open-creator-studio-win32-x64.zip

Download SHA256SUMS.txt from the same release. Match the exact filename and
verify its SHA-256 before opening it. Stop on an absent or mismatched digest.
Respect publisher and OS checks. Preserve my projects, settings and prior
installation. Check for an existing profile before installing.

On Linux extract into an empty directory and run ./install.sh inside the
extracted folder. On macOS keep Open Creator Studio.app in /Applications.
On Windows extract into a new folder and run Open-Creator-Studio.cmd from
inside the versioned directory. Check for FFmpeg and FFprobe.
Tell me the version, how to launch it and which features require newer source.
Leave paired accounts, agents and publishing settings unchanged.
```

## Run current source

```text
Run Human Creativity Studio locally from the prod branch of
https://github.com/Nexartis/open-creator-studio.git in a separate checkout.
Record the commit. Use Node.js 22.17 or later, pnpm 10, FFmpeg and FFprobe.
Deno 2 is required for desktop checks. Run pnpm install --frozen-lockfile,
pnpm run doctor and pnpm run validate. Report any failed checks.
Launch pnpm run dev on loopback. Tell me the address and how to stop it.
Do not register an MCP server, connect an account or change a shared
configuration unless I ask for that step.
```

For an existing site, open **Connect Cubi** and complete sign-in in the browser. Preserve existing configuration entries when changing the site URL. Use the [compatibility guide](COMPATIBILITY.md) for profile and command names and the [MCP guide](MCP_AND_AGENTS.md) for optional integration.
