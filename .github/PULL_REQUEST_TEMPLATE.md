<!-- SPDX-License-Identifier: MIT -->
## Summary

<!-- Describe what this PR changes and why. -->

## Verification Checklist

- [ ] `pnpm run audit:oss` passes (MIT SPDX headers on all new source/shader/script files)
- [ ] `pnpm run lint` and `pnpm run check:boundaries` pass cleanly
- [ ] `pnpm run check` reports 0 errors and 0 warnings
- [ ] `pnpm run test:unit` and `pnpm run test:desktop` pass
- [ ] `pnpm run desktop:runtime && pnpm run test:e2e` pass (if UI, runtime, or API changed)
- [ ] New Drizzle schema changes include generated SQL migrations in `drizzle/`
