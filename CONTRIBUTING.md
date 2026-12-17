# Contributing

## Local validation

Run the focused test suites from the repository root before opening a pull request:

```bash
# Install dependencies exactly as CI does (lockfile-frozen)
pnpm install --frozen-lockfile

# API tests
pnpm --filter api test

# Web unit/component tests
pnpm --filter web test

# All workspace tests
pnpm test
```

## CI

Pull requests run a deterministic GitHub Actions workflow that:

- Installs dependencies with `pnpm install --frozen-lockfile` and caches the pnpm store safely (no secrets are printed or cached).
- Runs the API test suite and the web unit/component test suite.
- Publishes test results/artifacts so failures can be reproduced locally.
- Fails the pull request on any test regression.

If a required configuration value is missing, the workflow fails closed rather than skipping checks. Reproduce failures locally with the commands above; no production data is required.
