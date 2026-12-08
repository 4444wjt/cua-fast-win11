# Contributing

Thank you for contributing to `cua-fast-win11`.

## Scope & Rules

- **Windows 11 Only**: Changes must target Windows 11 (`win32`) desktop UIA and Chromium/Edge MV3 APIs.
- **Zero Runtime Dependencies**: Keep `package.json` free of external npm runtime dependencies (built-in Node.js `>= 20` APIs only).
- **No Secret Leakage**: Never track or commit `extension/bridge-config.json` or `%LOCALAPPDATA%\cua-fast-win11\bridge-secret.json`.

## Required Verification Before Opening a PR

Run all three commands from the repository root and confirm `0` failures and `0` violations:

```powershell
npm test
npm run test:json
npm run audit
```

For architectural and test-case traceability details, see [docs/TEST_SPECIFICATION.md](./docs/TEST_SPECIFICATION.md).
