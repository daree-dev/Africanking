# Africanking

> **BeEnergy — cooperative generation credit management on Stellar.**

[![Live Demo](https://img.shields.io/badge/🌐_Live_Demo-be--energy--six.vercel.app-00537A?style=for-the-badge)](https://be-energy-six.vercel.app)
[![Network](https://img.shields.io/badge/Stellar-Testnet-FFD500?style=for-the-badge&logo=stellar)](https://stellar.org)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue?style=for-the-badge)](LICENSE)

---

## Recognition

| Award | Event |
|-------|-------|
| 🥇 **Featured Project** | [Stellar Buenos Aires Hackathon 2025](https://dorahacks.io/buidl/36793) |
| 🏅 **Innovation Certificate** | Stellar Jury — Buenos Aires 2025 |
| 🌍 **Selected** | [ClimateLaunchpad 2026](https://climatelaunchpad.org/) — world's largest green startup competition, powered by Climate-KIC & Chrysalis LEAP |

---

## The Problem

Electricity cooperatives in Argentina generate renewable energy and share it among members under Ley 27.424. Splitting that generation fairly and verifiably is still a manual, spreadsheet-driven process:

- No standardized way to record per-member generation credits
- No verifiable, auditable record that members can inspect independently
- Paper-based billing reconciliation that is slow and error-prone
- No digital tooling equivalent to what the Brazilian market already has (Exa Energia, Nex Energy)

BeEnergy closes that gap.

---

## The Solution

BeEnergy is a cooperative management dashboard combined with on-chain generation credit infrastructure on **Stellar**.

Each kWh recorded by a cooperative becomes a **generation credit**: a verifiable, on-chain record tied to a real meter, a real cooperative, and a real time period — assigned proportionally to the cooperative's members.

```
Smart meter sends reading → POST /api/meters/readings
         ↓
BeEnergy validates & mints a generation credit on Stellar (1 token = 1 kWh)
         ↓
Credit is distributed to cooperative members by participation %
         ↓
Each member can verify their balance on-chain
         ↓
Credit backs the member's billing adjustment — auditable, immutable
```

The credit stays inside the cooperative. It is a record of generation and allocation, not a product sold to an external buyer.

> **What BeEnergy records are not:** A BeEnergy token is not an I-REC, not an ESG certificate, and not a Scope 2 claim. I-REC certificates in Argentina are issued by IRAM and registered in Evident — a separate system. See `docs/domain-model.md`.

---

## How It Works

### For Cooperatives

```
1. Register the cooperative on BeEnergy
2. Add smart meters (or use the testnet meter simulator)
3. Meters send generation readings automatically via API
4. BeEnergy records generation credits on Stellar and distributes them to members
5. Manage members, view generation stats, track credit history
```

### Authentication

BeEnergy supports two access methods:

**Email + OTP** (for cooperative admins and members)
```
/login → OTP sent → verified → JWT issued → /dashboard
```
> Demo: `demo@beenergy.coop` / `Demo2026!`

**Stellar Wallet** (for members with Freighter / xBull / Lobstr)
```
Connect wallet → Server issues challenge → User signs with private key
→ Signature verified on-chain → JWT issued → /dashboard
```

Both methods issue the same JWT and give full platform access.

#### API Authentication, Authorization & Error Semantics

API consumers authenticate with the JWT issued by either login flow. Send it as
`Authorization: Bearer <token>` on every protected request.

**Login flows**

- **Email + OTP:** `POST /api/auth/otp/request` sends a one-time code; `POST /api/auth/otp/verify` exchanges it for a JWT.
- **Stellar wallet:** `POST /api/auth/wallet/challenge` returns a nonce; the client signs it with Freighter/xBull/Lobstr and submits the signature to `POST /api/auth/wallet/verify` to receive a JWT.

**Session expiration & revocation**

- JWTs are short-lived (see `JWT_EXPIRES_IN` in `apps/api/.env.example`); clients should refresh by re-running the login flow before expiry.
- Logging out (`POST /api/auth/logout`) revokes the session server-side; revoked or expired tokens return `401` and must not be retried with the same token.
- Wallet challenges are single-use and expire after a short window; re-request a challenge if verification fails with `CHALLENGE_EXPIRED`.

**Role / action matrix**

| Action | `member` | `coop_admin` | `platform_admin` |
|--------|:--------:|:------------:|:----------------:|
| View own credits & readings | ✅ | ✅ | ✅ |
| Submit meter readings | ✅ | ✅ | ✅ |
| Manage cooperative members | ❌ | ✅ | ✅ |
| Register / manage meters | ❌ | ✅ | ✅ |
| Mint / distribute generation credits | ❌ | ✅ | ✅ |
| Manage cooperatives & platform config | ❌ | ❌ | ✅ |

Roles are scoped to the caller's cooperative; cross-tenant access is denied with `403`.

**Common error responses**

All errors return JSON with a stable `code` and a human-readable `message`:

```json
{ "error": { "code": "UNAUTHORIZED", "message": "Missing or invalid bearer token" } }
```

| HTTP | `code` | Meaning / recovery |
|------|--------|--------------------|
| 400 | `VALIDATION_ERROR` | Malformed payload — fix fields and retry |
| 401 | `UNAUTHORIZED` | Missing/expired/revoked token — re-authenticate |
| 401 | `CHALLENGE_EXPIRED` | Wallet nonce expired — request a new challenge |
| 403 | `FORBIDDEN` | Role lacks permission or wrong tenant — check the matrix above |
| 404 | `NOT_FOUND` | Resource does not exist in your cooperative |
| 409 | `CONFLICT` | Duplicate or state conflict — reconcile before retrying |
| 429 | `RATE_LIMITED` | Too many requests — back off and retry |
| 500 | `INTERNAL_ERROR` | Server fault — retry with backoff; report if persistent |

**Configuration: public vs. server-only**

- **Public client config** (safe to expose in the browser, prefix `NEXT_PUBLIC_`): `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_STELLAR_NETWORK`, `NEXT_PUBLIC_*_CONTRACT_ID`.
- **Server-only secrets** (never commit or ship to the client): `SUPABASE_SERVICE_ROLE_KEY`, `JWT_SECRET`, `OTP_*` provider keys, and any signing keys. Keep these in `apps/api/.env.local` only.

See [`apps/api/.env.example`](apps/api/.env.example) and [`apps/web/.env.example`](apps/web/.env.example) for the full list, and the OpenAPI spec for request/response schemas.

---

## Contributing

Thanks for helping improve BeEnergy. This guide covers the branch policy, commit and PR expectations, focused test commands, and how to claim work without duplicating effort. For local setup, see [`docs/local-development.md`](docs/local-development.md).

### Prerequisites

- Node.js 20+ and npm (or pnpm, matching the lockfile in the repo)
- Rust toolchain with the `wasm32-unknown-unknown` target and `stellar` CLI (for contracts)
- A clean checkout of the repository

Verify your checkout from scratch:

```bash
git clone <repo-url> && cd <repo>
git checkout main && git pull --ff-only
npm install
```

### Base branch and branch naming

- **Base branch:** `main` is the repository default branch and the base for all pull requests. Branch from an up-to-date `main`.
- **Branch policy:** see [`branch-policy.yml`](branch-policy.yml) for the authoritative rules. If this guide and `branch-policy.yml` ever disagree, `branch-policy.yml` wins — please open an issue so we can fix the docs.
- **Branch naming:** `<type>/<issue-number>-<short-slug>`, e.g. `feat/281-contributor-guide`, `fix/142-meter-reading-validation`, `docs/281-contributor-guide`. Allowed types: `feat`, `fix`, `docs`, `chore`, `test`, `refactor`.

```bash
git checkout main && git pull --ff-only
git checkout -b docs/281-contributor-guide
```

### Commit expectations

- Use [Conventional Commits](https://www.conventionalcommits.org/): `type(scope): summary` (e.g. `docs(readme): add contributor workflow`).
- Keep commits focused and reviewable; avoid mixing unrelated refactors with a fix.
- Reference the issue in the commit body or PR description (`Refs #281`).
- Never commit secrets or `.env.local` files.

### Pull request review requirements

- Open PRs against `main` and link the issue (`Closes #<n>`).
- Fill in the PR template: what changed, why, and the exact validation commands you ran with their results.
- Keep the diff scoped to the issue; call out any migration, deployment, or recovery steps.
- At least one maintainer review and approval is required before merge; CI checks must be green.
- Do not claim production readiness based only on local happy-path testing.

### Focused test commands

Run only what your change touches, plus the relevant integration coverage. Expected outcome: all listed commands exit `0` with no failing tests.

| Area | Command | Notes |
|------|---------|-------|
| Web | `npm run test --workspace apps/web` | Component/unit tests for the Next.js app |
| API | `npm run test --workspace apps/api` | Route, service, and auth unit tests |
| Contracts | `cargo test --manifest-path contracts/Cargo.toml` | Soroban contract unit tests |
| Integration | `npm run test:integration` | End-to-end API + contract flows against local/testnet config |

If a workspace script name differs in your checkout, check the root `package.json` scripts and use the closest equivalent; report any mismatch in your PR.

### Claiming an issue and reporting blockers

1. **Claim before you start:** comment on the issue that you intend to work on it and wait for a maintainer to assign it (or confirm no one else is assigned). Do not open a PR for an issue already assigned to someone else.
2. **Check for existing work:** search open PRs and branches referencing the issue number before branching, to avoid duplicate effort.
3. **Report blockers early:** if you are blocked (missing access, unclear requirements, failing environment), comment on the issue with what you tried and the exact error. If you must pause, say so on the issue so the assignment can be released.
4. **Keep the issue updated:** link your draft PR as soon as it is open so others can see progress.

### Product scope reminder

BeEnergy generation credits are assigned to cooperative members and back their billing adjustments. They are **not** an external certificate marketplace and **not** an I-REC/ESG certification claim. Keep contributions aligned with this cooperative-credit model.

---

## Stellar Integration

Stellar is load-bearing infrastructure, not a wrapper:

| What | How |
|------|-----|
| **Credit issuance** | Mint SEP-41 tokens on Stellar Testnet |
| **On-chain burn** | Retire a credit (permanently auditable) |
| **Member allocation** | `energy_distribution` contract splits tokens by participation % |
| **Governance** | `community_governance` contract for cooperative proposals |
| **Wallet auth** | Challenge-response signature verification |
| **Token standard** | SEP-41 (fungible) with OpenZeppelin Stellar Pausable + Upgradeable |

### Deployed Contracts — Stellar Testnet

| Contract | Address | Purpose |
|----------|---------|---------|
| `energy_token` | [`CCYOVOFD...MRPBA6`](https://stellar.expert/explorer/testnet/contract/CCYOVOFDJ5BVBSI6HADLWETTUF3BU423MEAWBSBWV2X5UVNKSJMRPBA6) | SEP-41 token — 1 token = 1 kWh generation credit |
| `energy_distribution` | [`CBTDPLFN...NX2UDZ`](https://stellar.expert/explorer/testnet/contract/CBTDPLFNFGWVOD4HXDKW4EH5L3D2YGOY5CWTFCJM5TEWFL4VQTNX2UDZ) | Distributes credits to members proportionally |
| `community_governance` | [`CCH2EXXN...BJD6YI`](https://stellar.expert/explorer/testnet/contract/CCH2EXXNSDW2BAKBIPFAG6CCZS6LV4VJFUP2CZZCW5LEY4JOAXBJD6YI) | Cooperative on-chain governance (proposals; voting WIP) |

Built with **OpenZeppelin Stellar Contracts v0.5.1** + **Soroban SDK 23.1.0** — 65 tests passing.

---

## Live Demo

**Platform:** https://be-energy-six.vercel.app  
**Network:** Stellar Testnet  
**Demo login:** `demo@beenergy.coop` / `Demo2026!`

**[Watch Demo Video →](https://www.youtube.com/watch?v=c5avxNUI18Y)**

---

## Tech Stack

| Layer | Technology |
|-------|------------|
| Frontend | Next.js 14, TypeScript, Tailwind CSS |
| Backend | Node.js API, Supabase (Postgres) |
| Contracts | Rust, Soroban SDK, OpenZeppelin Stellar |
| Chain | Stellar Testnet (SEP-41) |
