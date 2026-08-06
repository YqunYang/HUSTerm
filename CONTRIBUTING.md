# Contributing to HUSTerm

Thank you for improving HUSTerm. Keep changes focused, reviewable, and safe for users who manage production systems.

## Before opening a change

- Use macOS 13 or newer and Node.js 22.12 or newer.
- Open an issue before large UI, protocol, security-boundary, or architecture changes.
- Never include real credentials, private keys, server addresses, exported sessions, terminal logs, or proprietary third-party packages.
- Preserve the renderer sandbox and route privileged operations through narrow, validated IPC methods.

## Development workflow

```bash
npm ci
npm start
npm run check:all
npm audit --omit=dev
```

Behavioral fixes should include a focused test. Shared backend behavior needs unit or integration coverage; user-facing workflows should also include an Electron end-to-end test.

## Pull requests

- Explain the user-visible behavior and the reason for the change.
- List security or compatibility implications.
- Include screenshots for layout changes at both 1440x900 and 980x640.
- Confirm `npm run check:all` passes.
- Do not mix unrelated refactors with a feature or bug fix.

By contributing, you agree that your contribution is licensed under the repository's MIT License.
