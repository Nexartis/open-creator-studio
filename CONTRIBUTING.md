# Contributing to Open Creator Studio

We welcome pull requests, bug reports, packaging improvements, and new visual/audio engines!

## Development Workflow

1. Fork and clone the repository.
2. Install dependencies: `pnpm install`.
3. Make your changes with `// SPDX-License-Identifier: MIT` on new source files.
4. Run all verification gates before opening a PR:
   ```bash
   pnpm run audit:oss
   pnpm run lint
   pnpm run check:boundaries
   pnpm run check
   pnpm run test:unit
   pnpm run test:desktop
   pnpm run desktop:runtime
   ```

## License

By contributing, you agree that your contributions will be licensed under the MIT License in [LICENSE](./LICENSE).
