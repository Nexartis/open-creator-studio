<!-- SPDX-License-Identifier: MIT -->
# Phase 4 · Vivix read-only access

**Ready for the operator’s first read-only check on macOS.** Both advisors reviewed the implementation and fixes. Tests used synthetic credentials and simulated Vivix responses. No real workspace has been checked. Generation, uploads and spending remain disabled for Vivix, even after a successful check.

## Start the first check

Use a trusted local build and a private session. Avoid screen sharing, network recording or exporting developer-tool traces while entering credentials. Keep the API key out of chat, environment variables, configuration files, Agent Settings and the fal field.

1. Start the normal Studio runtime with the **non-secret switch** `OPEN_CREATOR_VIVIX_READS=1`. It defaults off. The desktop launcher also accepts that single switch in the Studio configuration file at `~/.config/open-creator-studio/env` on macOS with the default config path. Restart after changing it. The disposable cloud demo always refuses real keys.
2. Open **Generate Media → Cloud video → Media providers** or **Model Lab → Cloud video → Media providers**. In **Vivix W1.2 · Read only** choose **Add Vivix key**. Paste the raw API key into the masked field and choose **Save Vivix key**. The expected state is **Saved · unchecked**. This step only accesses the local OS vault.
3. Choose **Check access** once. Studio authenticates with the selected key, reads the [enabled model list](https://docs.vivix.ai/overview/models) and then the [available W balance](https://docs.vivix.ai/billing/balance). If the first read fails, Studio stops. The check never sends a prompt, media, project identifiers or a generation request.
4. Compare the displayed W credits with the correct Vivix API workspace. Confirm **Base model enabled** for the exact untagged `vivix-w1.2` operation. Tagged or speed variants alone do not qualify. The check can succeed with zero spendable W credits. Other ledgers are excluded. The provider already accounts for held credits.
5. Stop after checking access. **Disable Vivix** stops further checks and clears displayed evidence. **Remove from Studio** disables access and removes local vault entries. Revoke at Vivix separately when appropriate. Restart without the switch to turn off key entry and new checks. Local removal remains available.

For a checkout on macOS, the following launches the staged production server from the repository root. Use a free loopback port and close other Studio processes sharing its data directory. This uses the normal Studio database. Follow the [upgrade notes](./implementation.md#upgrade-and-compatibility) if moving from an earlier build.

```sh
pnpm run desktop:runtime
OPEN_CREATOR_VIVIX_READS=1 HOST=127.0.0.1 PORT=5185 ORIGIN=http://127.0.0.1:5185 \
  OPEN_CREATOR_RUNTIME_ROOT="$PWD/desktop/package/runtime" \
  node desktop/package/runtime/build/index.js
```

Open [Studio on loopback](http://127.0.0.1:5185). Stop that server with Ctrl+C. No API key belongs in the command.

## Recovery and data handling

| Situation | Expected behavior |
|---|---|
| Locked or unavailable vault | Unlock it and try again. Plaintext fallback and environment credentials are refused. An uncertain write remains tracked until deletion is verified. |
| Replacement | Save a new vault item separately. **Check and activate replacement** switches only after exact base access and a usable W ledger response, including zero. Discarding a failed replacement retains the original. Cleanup failures are visible and retryable. |
| Denied, invalid or unknown | Check the workspace and endpoint permissions. An unknown balance never becomes zero. An invalid key can be replaced. No provider error body is displayed. |
| Throttled or expired | Observe the displayed retry time. Checks are manual. The UI expires evidence after five minutes. Refreshing local status never contacts Vivix. |
| Interrupted check | Another check is blocked while the 45-second claim remains current. Disable, removal or replacement invalidates previous evidence. Failed generation accounting cannot hide Vivix management. |

The [local operator route](../../src/routes/api/media-providers/vivix/+server.ts) requires loopback and the Studio operator nonce. It accepts bounded, strict requests and returns non-cacheable status. The [connection service](../../src/lib/server/vivix-connection.ts) stores a random vault reference and lifecycle metadata in the existing media tables and Studio metadata. The last normalized result, timestamps and W balance can remain in local SQLite after the display expires. Protect database backups. No key, raw response or workspace ID is stored there. The credential travels from the masked field to the local server at save time and from the server to Vivix only during the requested check.

Only authenticated HTTPS GETs to `https://api.vivix.ai/v1/models` and `https://api.vivix.ai/v1/balance` are allowed. Each has a 12-second timeout, an outbound URL and DNS check, a 256 KiB response limit and redirect refusal. No background probe, automatic retry or MCP credential action exists. The offline job adapter remains isolated.

## Verification and advisor decisions

Repository checks passed on macOS arm64 with 448 unit tests, 5 desktop tests, 24 packaged browser tests and zero Svelte diagnostics. The open-source audit and dependency boundary checks passed.

- **CPO** cleared macOS read-only testing after fixes to validation recovery, replacement guidance and access to local removal during an unrelated ledger failure.
- **CTO** cleared macOS read-only testing after fixes to interrupted writes, verified and repeatable deletion, authorization after vault lookup and bounded requests.
- [Service tests](../../tests/unit/vivix-connection.test.ts) cover synthetic key isolation, stale state, two authorized reads, late disable, blocked DNS, timeouts and failure handling. [Browser tests](../../e2e/vivix-connection.spec.ts) exercise masked entry and status transitions with simulated operator responses and the actual sandbox refusal.
- On macOS arm64, a temporary synthetic Keychain item passed write, readback, deletion and repeat deletion. A separate packaged-runtime check used an isolated database, the native vault and two intercepted provider reads. The synthetic value was absent from the API responses, logs and database checked. Temporary test credentials were removed. Linux Secret Service and Windows DPAPI still require native verification.

**Phase 5 stays closed.** Before the paid pilot, verify the real workspace, current pricing and credit conversion, a separate spend opt-in, budget, output host, retrieval and settlement behavior. The [Phase 3 demo](./phase-3.md) uses example pricing only.
