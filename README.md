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

## Contract Upgrade & Admin-Key Governance Runbook

Operational runbook for the Soroban contracts (`energy_token`,
`energy_distribution`, `community_governance`, `cooperative_factory`).
Generation credits remain assigned to cooperative members; this runbook does
not describe an external certificate marketplace or I-REC/ESG certification.

### Operational roles

| Role | Authority | Held by |
|------|-----------|---------|
| **Admin** | Contract `set_admin`, upgrade authorization, minter grants | Cooperative multisig (see below) |
| **Minter** | Mint generation credits for validated meter readings | API service account, scoped per cooperative |
| **Pauser** | Emergency pause/unpause of token transfers and distribution | Admin multisig + on-call operator |
| **Upgrader** | `upgrade` invocation with new WASM hash | Admin multisig only |
| **Operator** | Routine deploys, monitoring, incident response | Named on-call engineer, no standing admin key |

Separation of duties: the API minter key must never be the admin key, and the
operator role must not hold upgrade authority.

### Multisig expectations

- Admin authority is held by a cooperative-controlled multisig (minimum 2-of-3
  for testnet rehearsals, 3-of-5 for production cooperatives).
- No single person holds a quorum of admin keys.
- Multisig signers are cooperative officers, not contractors or CI systems.
- Every admin action (mint grant, pause, upgrade) is proposed, reviewed, and
  signed with a recorded transaction hash in the cooperative's change log.

### Key rotation

1. Generate the new keypair offline; never commit or paste secrets into issues,
   chat, or the repository.
2. Propose the admin/minter change from the multisig and collect signatures.
3. Execute the rotation transaction and record the hash.
4. Verify on-chain that the old key no longer has authority
   (`cargo test` authorization tests cover fail-closed behavior).
5. Revoke and archive the old key material per cooperative policy.

### Lost-key response

1. Treat a lost admin key as a potential compromise: pause the contracts via
   the remaining multisig signers.
2. Rotate the admin/minter authority to a freshly generated key using the
   surviving quorum.
3. If quorum is lost, recovery requires a coordinated contract migration or
   redeploy; document the incident and member impact before resuming.
4. Never restore service by weakening authorization checks or sharing keys.

### Emergency pause authority

The pauser role (admin multisig plus on-call operator) may pause token transfers
and distribution immediately on suspected key compromise, anomalous minting, or
upgrade failure. Unpause requires admin multisig approval. Pause state is
explicit on-chain and fail-closed: paused contracts reject state transitions.

### Pre-upgrade verification

Before any upgrade:

1. Run `cargo test` in `apps/contracts` — authorization, invariant, invalid-input,
   and upgrade-compatibility tests must pass.
2. Build the WASM with `stellar contract build` and record the WASM hash and
   size; compare against the previous release for resource/WASM-size impact.
3. Verify event and storage compatibility: no removed or renamed storage keys,
   no changed event schemas that break indexers.
4. Confirm migration requirements (if any) and that existing cooperative data
   is preserved.
5. Obtain admin multisig approval with the proposed WASM hash recorded.

### Approval and testnet rehearsal

- Rehearse the upgrade on Stellar Testnet first: deploy the new WASM, invoke
  `upgrade`, and run the authorization and distribution smoke checks.
- Testnet keys and testnet contract addresses are for rehearsal only and must
  never be presented as production deployment guidance.
- Production upgrade proceeds only after a successful rehearsal and recorded
  multisig approval.

### Rollback limitations

Soroban contract upgrades are not automatically reversible. Rolling back means
installing and upgrading to the previous WASM hash, which is only safe if
storage layout and event schemas remained compatible. If a migration mutated
state, rollback may require a forward-fix migration. Always keep the previous
WASM hash and a tested rollback plan before upgrading.

> Never publish secrets, private keys, or seed phrases. Testnet keys are
> rehearsal artifacts only and are not production deployment guidance.

## Service-Level Objectives & Degradation Policy

Operational targets for the cooperative-management platform. Generation credi

## Handsoff notes

<!-- handsoff-issue-225 -->
- #225: [Roadmap] [Stellar] Build a resilient Soroban transaction submission service
