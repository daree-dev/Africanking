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

## Environments & Promotion Gates

BeEnergy runs three isolated environments. Each has its own variable set and
data resources so staging can never read or write production data or contract
IDs.

| Environment | Config source | Data resources | Stellar network |
|-------------|---------------|----------------|-----------------|
| **local** | `apps/api/.env.local`, `apps/web/.env.local` | local Supabase / local Postgres | Stellar Testnet (dev keys) |
| **staging** | `apps/api/.env.staging`, `apps/web/.env.staging` | dedicated staging Supabase project + staging bucket | Stellar Testnet (staging keys) |
| **production** | Vercel project env (production scope) | production Supabase project + production bucket | Stellar Mainnet (release keys) |

Required variables per environment (see `apps/web/.env.example` and
`apps/api/.env.example` for the full list):

- `NEXT_PUBLIC_STELLAR_NETWORK` — `testnet` for local/staging, `mainnet` for production
- `NEXT_PUBLIC_ENERGY_TOKEN_CONTRACT_ID`, `NEXT_PUBLIC_ENERGY_DISTRIBUTION_CONTRACT_ID`, `NEXT_PUBLIC_COMMUNITY_GOVERNANCE_CONTRACT_ID` — must match the environment's contract manifest
- `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` — must point at the environment's own Supabase project
- `JWT_SECRET` — unique per environment; never shared between staging and production

### Promotion gates

A change may only be promoted from staging to production after **all** of the
following pass on the exact commit being promoted:

1. **Build** — `pnpm build` succeeds for `apps/api` and `apps/web`.
2. **Tests** — `pnpm test` (API + web) and `cargo test` (contracts) pass.
3. **Migrations** — pending Supabase migrations are applied and verified on the
   staging project; no destructive migration is promoted without a documented
   backup and rollback plan.
4. **Contract manifest** — the deployed contract IDs recorded in the staging
   manifest match the IDs configured in the staging environment, and the
   manifest is committed alongside the release.

Production configuration or contract IDs must not be changed until a staging
rehearsal has succeeded and an explicit approval has been recorded on the
release PR.

### Staging rehearsal

1. Deploy the release commit to staging.
2. Confirm `NEXT_PUBLIC_STELLAR_NETWORK` and the three contract IDs in the
   running staging app match the committed manifest.
3. Run the smoke path: register a cooperative, add a meter, post a reading,
   and verify the generation credit is visible on-chain on the staging network.
4. Record the deployed commit SHA, manifest hash, and smoke-test evidence on
   the release PR.

### Approval, rollback, and post-deployment verification

- **Approval:** a release requires sign-off from a maintainer on the release
  PR after the staging rehearsal evidence is attached. Production promotion is
  a separate, explicit step.
- **Rollback:** redeploy the previous known-good commit and restore the
  previous environment variable set. Contract IDs are immutable once deployed;
  if a contract change must be reverted, deploy a new contract version and
  update the manifest rather than mutating existing IDs.
- **Forward recovery:** if a migration has already been applied, ship a
  forward migration that restores compatibility instead of rolling back data.
- **Post-deployment verification:** after production deploy, confirm
  `/api/health` reports the expected commit and manifest, verify the configured
  network and contract IDs match the release manifest, and run the smoke path
  against production with a read-only check.

## Service-Level Objectives & Degradation Policy

Operational targets for the cooperative-management platform. Generation credi

/* … truncated 2789 chars — edit only what you need near the top … */
