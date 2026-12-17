# Local Development Guide

This guide walks a contributor from a clean checkout to a running local stack: database, API, web frontend, contract toolchain, and tests. It assumes the current cooperative-management product model — generation credits are assigned to cooperative members; this is **not** an external certificate marketplace and makes **no** I-REC/ESG certification claim.

## Prerequisites

- Node.js 20+ and npm (or pnpm, matching the repo lockfile)
- Rust stable toolchain with `wasm32-unknown-unknown` target
- PostgreSQL 15+ running locally (or via Docker)
- Git

Verify:

```bash
node --version
rustc --version
rustup target list --installed | grep wasm32-unknown-unknown
psql --version
```

## 1. Clone and install

```bash
git clone <repo-url> && cd <repo>
npm install
```

## 2. Environment variables

Copy the example file and fill in local-only values:

```bash
cp .env.example .env
```

**Required** (the API and web app will not start without these):

| Variable | Purpose | Local example |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL connection string | `postgres://postgres:postgres@localhost:5432/coop_dev` |
| `API_PORT` | Port the API listens on | `3001` |
| `WEB_PORT` | Port the frontend dev server listens on | `3000` |
| `API_BASE_URL` | Base URL the frontend proxies to | `http://localhost:3001` |

**Optional** (sensible defaults apply when unset):

| Variable | Purpose | Default |
| --- | --- | --- |
| `LOG_LEVEL` | API log verbosity | `info` |
| `RUST_LOG` | Contract/test log filter | `warn` |
| `WALLET_NETWORK` | Stellar network for local wallet flows | `testnet` |

Never commit `.env` or real secrets. Use throwaway local credentials only.

## 3. Database setup

Create the local database and apply migrations:

```bash
createdb coop_dev
npm run db:migrate
```

Expected outcome: migrations complete with no errors and the `coop_dev` schema is present.

## 4. Start the API and web app

In two terminals:

```bash
# Terminal 1 — API on API_PORT (default 3001)
npm run dev:api

# Terminal 2 — web on WEB_PORT (default 3000)
npm run dev:web
```

**Ports and proxy behavior:**

- API listens on `API_PORT` (default `3001`).
- Web dev server listens on `WEB_PORT` (default `3000`).
- The web dev server proxies `/api/*` requests to `API_BASE_URL` (default `http://localhost:3001`), so the browser talks to the web origin and avoids CORS during local development.

Expected outcome: `http://localhost:3000` loads and API calls to `/api/...` reach the API.

## 5. Safe local test data

Seed only local, non-production data:

```bash
npm run db:seed:local
```

This creates a sample cooperative with member accounts and generation-credit assignments scoped to that cooperative. Do not point `DATABASE_URL` at a shared or production database when seeding. To reset:

```bash
npm run db:reset:local
```

## 6. Contract toolchain

Build and test the Rust contracts targeting WASM:

```bash
rustup target add wasm32-unknown-unknown
npm run contracts:build
npm run contracts:test
```

Expected outcome: contracts compile to `wasm32-unknown-unknown` and tests pass.

## 7. Run tests

```bash
npm test            # unit + integration
npm run test:api    # API integration
npm run test:web    # frontend
```

## Troubleshooting

**Database connection refused / auth failed**
- Confirm PostgreSQL is running and `DATABASE_URL` matches your local user/password/port.
- Verify with `psql "$DATABASE_URL" -c 'select 1;'`.
- If migrations fail on a stale schema, reset the local DB with `npm run db:reset:local` (local only).

**Wallet errors in local flows**
- Ensure `WALLET_NETWORK=testnet` and that you are using a throwaway local/test keypair, never a real secret.
- Clear stale local wallet state and re-run the seed.
- Do not paste private keys or seed phrases into issues or logs.

**Rust / WASM target failures**
- If you see `can't find crate for wasm32-unknown-unknown`, run `rustup target add wasm32-unknown-unknown`.
- If the toolchain is outdated, run `rustup update stable` and rebuild.
- Confirm `rustc --version` and the installed target list before re-running `npm run contracts:build`.

## Clean-checkout verification

From a fresh clone, the following sequence should succeed end to end:

```bash
npm install
cp .env.example .env
createdb coop_dev
npm run db:migrate
npm run db:seed:local
npm run contracts:build
npm run contracts:test
npm test
```

Record the exact commands and their results in your pull request. Local happy-path success is not a claim of production readiness.
