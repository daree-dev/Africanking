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

> **What BeEnergy records are not:** A BeEnergy token is not an I-REC, not an ESG certificate, and not a Scope 2 claim. I-REC certificates in Argentina are issued by IRAM and registered in Evident — a separate system. BeEnergy records are also not a monetary settlement instrument: they document generation and allocation, not payment. See `docs/domain-model.md`.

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
|-------|-----------|
| Blockchain | Stellar Testnet (Soroban smart contracts) |
| Smart Contracts | Rust + OpenZeppelin Stellar v0.5.1 |
| Token Standard | SEP-41 fungible token |
| Frontend | Next.js 16 + React 19 + TypeScript |
| Styling | Tailwind CSS v4 + shadcn/ui |
| Auth | JWT + Stellar wallet signature challenge |
| Wallet Support | Freighter, xBull, Lobstr (via Stellar Wallets Kit) |
| Backend | Standalone Next.js API service + Supabase |
| Deployment | Vercel |
| Monorepo | Turborepo + pnpm |

---

## Monorepo Structure

```
Africanking/
├── apps/
│   ├── contracts/           # Soroban smart contracts (Rust)
│   │   ├── energy_token/         # SEP-41 generation credit token
│   │   ├── energy_distribution/  # Member allocation logic
│   │   ├── community_governance/ # Cooperative proposals (voting WIP)
│   │   └── cooperative_factory/  # Factory for per-coop deployments (implemented, not deployed)
│   ├── api/                 # Standalone Next.js API service (port 3001)
│   └── web/                 # Next.js dashboard (port 3000)
│       ├── app/             # App Router pages
│       ├── components/      # UI components
│       └── lib/             # Auth, wallet, Stellar utils
├── packages/
│   └── stellar/             # Shared wallet & config utilities
├── scripts/
│   ├── generate-manifest.ts # Build provenance manifest
│   ├── smart-meter-mock.ts  # Meter simulator (testnet)
│   └── simulate-testnet.ts  # Testnet simulation (legacy)
├── docs/
│   ├── domain-model.md          # Legal/regulatory model for Argentina GD
│   ├── architecture-map.md      # Service boundaries, routes, responsibility map
│   └── releases/
│       ├── api-rollout-policy.md    # Expand-migrate-contract, deprecation policy
│       └── build-provenance.md      # Release manifest and /api/health
└── tooling/
```

For a detailed service map, routes, and data ownership, see [`docs/architecture-map.md`](docs/architecture-map.md).

---

## Architecture & Responsibility Map

This section is the quick-reference companion to [`docs/architecture-map.md`](docs/architecture-map.md). Cross-checked against `apps/api/package.json`, `apps/web/package.json`, `package.json`, and the route directories under `apps/api/app/api` and `apps/web/app`.

### Service boundaries, ports, and ownership

| Service | Runtime | Port | Owns | Depends on |
|---------|---------|------|------|------------|
| `apps/web` | Next.js App Router (dashboard) | `3000` | UI, session cookies, wallet connect flow | `apps/api` (HTTP), `packages/stellar` |
| `apps/api` | Standalone Next.js API service | `3001` | Auth (OTP + wallet challenge), meters, readings, credits, members, cooperatives, health | Supabase (Postgres), Stellar RPC, `packages/stellar` |
| `apps/contracts` | Soroban (Rust) | n/a | On-chain generation credits, member allocation, governance | Stellar Testnet |
| `packages/stellar` | Shared TS library | n/a | Wallet kit config, network/contract IDs, signing helpers | Stellar Wallets Kit |
| `scripts/` | Node/TS CLIs | n/a | Build manifest, meter simulator, testnet simulation | `apps/api`, Stellar |

**Dependency direction:** `apps/web → apps/api → (Supabase, Stellar RPC)`; `apps/web` and `apps/api` both consume `packages/stellar`; `apps/contracts` is invoked only through `apps/api` (never directly from the browser). The web app never talks to Supabase or Stellar RPC directly for writes.

### Request flow (generation credit)

```
Smart meter / simulator
        │  POST /api/meters/readings  (Bearer meter token)
        ▼
apps/api  ── validate meter + cooperative ownership (tenant isolation)
        │  ── persist reading in Supabase
        │  ── invoke energy_token.mint + energy_distribution.allocate on Stellar
        ▼
apps/web  ── GET /api/credits, /api/members  (JWT from OTP or wallet auth)
        ▼
Member dashboard  ── verifies balance on-chain via Stellar explorer
```

### Active routes (from route directories)

**`apps/api/app/api`** — standalone API (port 3001):

| Route | Purpose |
|-------|---------|
| `/api/health` | Liveness + build provenance (see `docs/releases/build-provenance.md`) |
| `/api/auth/*` | OTP request/verify, wallet challenge/verify, JWT issuance |
| `/api/cooperatives/*` | Cooperative registration and profile |
| `/api/members/*` | Member CRUD and participation % |
| `/api/meters/*` | Meter registration and `POST /api/meters/readings` |
| `/api/credits/*` | Generation credit listing, allocation, burn/retire |

**`apps/web/app`** — dashboard (port 3000):

| Route | Purpose |
|-------|---------|
| `/` | Landing |
| `/login` | Email + OTP and wallet auth entry |
| `/dashboard` | Cooperative overview |
| `/dashboard/members` | Member management |
| `/dashboard/meters` | Meter management |
| `/dashboard/credits` | Credit history and verification |

> Route tables are derived from the current `app/api` and `app` directories. If a route is added or removed, update this table and `docs/architecture-map.md` in the same PR.

### Shared packages, contracts, and data stores

| Kind | Location | Notes |
|------|----------|-------|
| Shared package | `packages/stellar` | Wallet kit, network config, contract IDs, signing helpers |
| Contracts | `apps/contracts/energy_token` | SEP-41 generation credit token (deployed) |
| Contracts | `apps/contracts/energy_distribution` | Proportional member allocation (deployed) |
| Contracts | `apps/contracts/community_governance` | Cooperative proposals; voting WIP (deployed) |
| Contracts | `apps/contracts/cooperative_factory` | Per-coop deployment factory (implemented, not deployed) |
| Data store | Supabase Postgres | Cooperatives, members, meters, readings, credit records, auth sessions |
| Data store | Stellar Testnet ledger | Token balances, allocations, governance state |

### Component status labels

| Label | Meaning | Components |
|-------|---------|------------|
| **Deployed** | Running in the live demo / Testnet | `apps/web`, `apps/api`, `energy_token`, `energy_distribution`, `community_governance` |
| **Implemented, not deployed** | Code and tests exist; not wired into production | `cooperative_factory`, `scripts/simulate-testnet.ts` (legacy) |
| **Planned** | Scoped but not yet implemented | Governance voting UI, automated billing reconciliation |

---

## Quick Start

```bash
git clone https://github.com/daree-dev/Africanking.git
cd Africanking
pnpm install
# Copy and fill required values
cp apps/api/.env.example apps/api/.env.local
pnpm dev
```

Frontend: `http://localhost:3000`  
API: `http://localhost:3001`

**Build and test contracts:**
```bash
cd apps/contracts
stellar contract build
cargo test
```

**Deploy the cooperative contracts to Testnet:** see
[`apps/contracts/DEPLOYMENT.md`](apps/contracts/DEPLOYMENT.md) for secure key
setup, dry-run previews, deployment, and generated manifests. The deployment
flow supports cooperative member generation-credit allocation; it is not an
external certificate marketplace or I-REC/ESG certification.

API and web tests run in CI on every pull request (`.github/workflows/ci.yml`).
The workflow installs with a frozen lockfile (`pnpm install --frozen-lockfile`),
caches the pnpm store, and fails the PR on any regression.

## Service Verification from a Clean Checkout

Prerequisites: Node 20+, pnpm 9+, Rust + `stellar` CLI (for contracts), and a filled `apps/api/.env.local` (Supabase URL/key, Stellar network + contract IDs).

```bash
# 1. Install and start both services
pnpm install --frozen-lockfile
pnpm dev

# 2. Verify API liveness and provenance
curl -s http://localhost:3001/api/health
# Expected: 200 JSON with status "ok" and build manifest fields

# 3. Verify web dashboard responds
curl -sI http://localhost:3000/login
# Expected: 200 OK

# 4. Verify contracts build and pass tests
cd apps/contracts && stellar contract build && cargo test
# Expected: all contract tests pass
```

If `/api/health` fails, check `apps/api/.env.local` and Supabase connectivity first; see `docs/releases/build-provenance.md` for manifest fields and `docs/releases/api-rollout-policy.md` for rollout and rollback guidance.
