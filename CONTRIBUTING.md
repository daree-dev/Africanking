# Contributing Guide

This guide covers the issue, branch, test, and review workflow for contributors to this repository. It is aligned with `branch-policy.yml` and the current repository settings.

## Product context

This project is a cooperative-management platform where generation credits are assigned to cooperative members. It is **not** an external certificate marketplace and does not claim I-REC or ESG certification. Keep contributions aligned with that cooperative-credit model.

## Prerequisites

- Git and a GitHub account with access to the repository.
- Node.js and the package manager used by the workspace (see `README.md` and `docs/local-development.md`).
- A clean checkout of the repository:

```bash
git clone <repository-url>
git checkout main
git pull --ff-only
```

Verify the base branch policy before starting work:

```bash
cat branch-policy.yml
```

The repository's default and base branch is `main`. All pull requests must target `main`.

## Claiming an issue

1. Find or open an issue describing the change. Check for existing issues and open pull requests first to avoid duplicate work.
2. Comment on the issue stating that you intend to work on it, and wait for a maintainer to assign it to you before starting significant work.
3. If you must step away, comment on the issue so it can be reassigned.
4. Report blockers (missing access, unclear requirements, failing dependencies) directly on the issue with the exact command and error output. Do not open a duplicate issue for the same blocker.

## Branch naming

Create a branch from `main` using a descriptive prefix:

```bash
git checkout main
git pull --ff-only
git checkout -b <type>/<issue-number>-<short-description>
```

Use these prefixes:

- `feat/` — new functionality
- `fix/` — bug fixes
- `docs/` — documentation only
- `chore/` — maintenance, tooling, dependencies
- `refactor/` — internal restructuring without behavior change

Example: `docs/281-contributor-guide`.

## Commit expectations

- Keep commits focused and reviewable; one logical change per commit where practical.
- Write clear commit messages in the imperative mood, e.g. `docs: add contributor guide`.
- Reference the issue number in the commit message or pull request body.
- Do not commit secrets, credentials, or local environment files.

## Pull request expectations

- Target `main` and link the related issue in the PR description.
- Keep the PR scoped to the issue; avoid unrelated refactors.
- Report the exact validation commands you ran and their results. Do not claim production readiness based only on local happy-path testing.
- Preserve tenant isolation, authorization, and existing persisted/API compatibility unless a versioned change is explicitly in scope.
- Update directly affected domain, API, operational, or contributor documentation, including migration, deployment, and recovery notes when required.

### Review requirements

- At least one maintainer approval is required before merge.
- All required checks must pass.
- Address review comments or explain why a suggestion is out of scope.
- Resolve merge conflicts by rebasing on `main`.

## Focused test commands

Run the commands relevant to the area you changed. See `docs/local-development.md` for full setup.

### Web

```bash
# from the repository root
npm run test --workspace apps/web
```

Expected outcome: the web unit/component test suite passes.

### API

```bash
npm run test --workspace apps/api
```

Expected outcome: the API test suite passes, including authorization and tenant-isolation coverage where applicable.

For bulk meter-reading ingestion changes, also run the focused contract tests:

```bash
cd apps/api
npx vitest run __tests__/api/meters-readings.test.ts __tests__/api/meters-readings-batch.test.ts
```

Contract and migration notes for that endpoint live in
`docs/measurement/bulk-reading-semantics.md`; update
`docs/measurement/timestamp-integrity.md` and `docs/data-dictionary.md` with
any field, validation, migration, rollout, or recovery changes.

### Contracts

```bash
npm run test --workspace packages/contracts
```

Expected outcome: contract/schema tests pass and generated types remain in sync.

### Integration

```bash
npm run test:integration
```

Expected outcome: integration tests pass against the configured local services. Ensure required services are running per `docs/local-development.md` before running integration tests.

If a command is not defined in your checkout, check the workspace `package.json` scripts and update this guide rather than guessing.

## Verifying the process from a clean checkout

1. Clone the repository and check out `main`.
2. Confirm `branch-policy.yml` lists `main` as the base branch.
3. Create a branch using the naming convention above.
4. Make a small change and run the focused test command for the affected area.
5. Open a pull request targeting `main`, link the issue, and report the validation commands and results.

## Migration and rollout notes

Documentation-only changes require no migration or rollout steps. For changes that affect persisted data or APIs, include migration, deployment, and recovery notes in the PR and update `docs/migrations.md` and `docs/data-dictionary.md` as needed.
