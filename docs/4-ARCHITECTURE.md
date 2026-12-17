# 4. BeEnergy — Arquitectura

> v0.3.0 · Modelo cooperativo · Stellar Testnet
> Documento técnico (medidor → API → Soroban → dashboard) — no cambia con el Pivot #2 (ver `memory/product-research.md`). Lo que cambió es a quién se le asigna el crédito minteado (a los miembros, no a un comprador externo), no el pipeline de datos en sí.

---

## System Architecture

```
┌──────────────┐
│  Medidor     │  Hardware del usuario-generador
│  inteligente │  Registra kWh generados
└──────┬───────┘
       │ dato de lectura (kWh, timestamp, meter_id)
       │
       │ Testnet: simulador de medidor envía lecturas vía API
       │ Mainnet: medidor inteligente real envía automáticamente
       ▼
┌──────────────┐
│  Cooperativa │  Admin con acceso al dashboard
│  (admin)     │  Valida y gestiona la operación
└──────┬───────┘
       │ POST /api/readings  →  POST /api/mint
       ▼
┌──────────────────────────────────────────────────┐
│  Backend BeEnergy (Next.js API Routes)           │
│                                                  │
│  /api/cooperatives  → Supabase (gestión coops)   │
│  /api/members       → Supabase (miembros)        │
│  /api/meters        → Supabase (medidores)       │
│  /api/readings      → Supabase (INSERT lectura)  │
│  /api/meters/readings → Bulk ingestion           │
│  /api/mint          → Soroban (mint_energy)      │
│  /api/certificates  → Supabase (proto-certs)     │
│  /api/certificates/retire → Soroban (burn)       │
│  /api/certificates/stats  → Estadísticas         │
│                                                  │
│  Supabase: cooperativas, medidores, lecturas,    │
│            certificados, retiros, logs           │
│  Soroban RPC: transacciones on-chain             │
└──────────────────┬───────────────────────────────┘
                   │ simulateTransaction → sendTransaction
                   ▼
┌──────────────────────────────────────────────────┐
│  Stellar Network (Soroban)                       │
│                                                  │
│  energy_token         mint / burn / balance      │
│  energy_distribution  registro + distribución    │
│  community_governance propuestas                 │
│                                                  │
│  Inmutable. Auditable. ~0.00001 XLM por tx.      │
└──────────────────┬───────────────────────────────┘
                   │ balance, historial
                   ▼
┌──────────────────────────────────────────────────┐
│  Dashboard (Next.js + React)                     │
│                                                  │
│  Vista cooperativa: medidores, lecturas,         │
│    miembros, certificados, estadísticas          │
│  Vista miembro: generación, certificados,        │
│    historial                                     │
│                                                  │
│  Wallet: Freighter (SEP-43) para firmar txs      │
│  El usuario no necesita saber qué es blockchain  │
└──────────────────────────────────────────────────┘
```

---

## Integración con medidores

La infraestructura de medición remota ya existe en Argentina. BeEnergy no instala hardware — se conecta a lo que la cooperativa ya tiene o va a tener (plazo regulatorio: diciembre 2028).

### Fuentes de datos

```
Opción A: Inversor solar (API REST del fabricante)
┌──────────────┐     ┌─────────────────────────────┐
│  Inversor    │────▶│  API del fabricante          │
│  Fronius /   │     │                             │
│  Huawei /    │     │  Fronius: Solar API (JSON)   │
│  SMA         │     │  Huawei: OpenAPI             │
└──────────────┘     │  SMA: Sunny Portal API       │
                     │                             │
                     │  Dato: kWh generados,        │
                     │  kWh inyectados, potencia    │
                     │  Frecuencia: cada 1 min      │
                     └──────────────┬──────────────┘
                                    │
                                    ▼
                          POST /api/meters/readings

Opción B: Medidor bidireccional (vía sistema HES de la cooperativa)
┌──────────────┐     ┌─────────────────────────────┐
│  Medidor     │────▶│  HES / MDM cooperativa      │
│  bidireccional│     │                             │
│  (DLMS/COSEM)│     │  Protocolo: IEC 62056       │
│              │     │  Lectura cada 15 min         │
└──────────────┘     │  Energía activa/reactiva     │
                     │  Import + export (OBIS)      │
                     │                             │
                     │  Ej: DISCAR Mr.DiMS          │
                     │  (Justiniano Posse, Vicuña   │
                     │   Mackenna - Córdoba)         │
                     └──────────────┬──────────────┘
                                    │
                                    ▼
                          POST /api/meters/readings
```

### Qué cambia de Testnet a Mainnet

| Componente | Testnet (hoy) | Mainnet |
|------------|--------------|---------|
| Fuente de datos | Simulador de medidor (`smart-meter-mock.ts`) genera lecturas realistas vía API | Medidor real (HES/MDM) o inversor (Fronius/Huawei/SMA) envía datos reales |
| Endpoint | `POST /api/meters/readings` (bulk) | Mismo endpoint, múltiples fuentes |
| Validación | Admin revisa y aprueba | Auto-validación con reglas + revisión por excepción |
| Frecuencia | Cada 15 min (simulada) | Cada 15 min (medidor) o 1 min (inversor) |
| Red | Stellar Testnet | Stellar Mainnet |

> **No hay carga manual ni CSV.** Los datos siempre entran vía API, ya sea desde el simulador (testnet) o desde hardware real (mainnet).

No se necesita hardware nuevo. La cooperativa ya tiene medidores bidireccionales (obligatorios para generación distribuida) y muchas ya tienen lectura remota.

---

## Stack

| Capa | Tecnología |
|------|-----------|
| Blockchain | Stellar Testnet → Mainnet |
| Smart contracts | Soroban (Rust), soroban-sdk 23.1.0, OpenZeppelin v0.5.1 |
| Frontend | Next.js 16, React 19, Tailwind v4, shadcn/ui |
| Wallet | Stellar Wallets Kit (Freighter, SEP-43) |
| Backend | Next.js API Routes |
| Base de datos | Supabase (cooperativas, miembros, medidores, lecturas, certificados, retiros, evidencia de mint) |
| Deploy | Vercel (main branch) |

---

## Modelo de datos y migraciones

### Identidad de miembro canónica (#205)

- `members` es el registro canónico de membresía cooperativa (una fila por miembro por cooperativa, con `cooperative_id` obligatorio).
- Las identidades de autenticación (wallet Stellar, email, sesión) se separan de la membresía en `member_identities`, vinculadas por `member_id`. Una wallet puede autenticar a un miembro, pero no define por sí sola la membresía.
- `prosumers` queda como tabla legacy de solo lectura. La migración `migrations/*_normalize_members.sql` copia filas legacy a `members`/`member_identities` y reporta conflictos explícitos (wallets duplicadas, múltiples membresías, `cooperative_id` faltante) en `member_migration_conflicts` en lugar de descartarlos.
- Las lecturas compatibles con `prosumers` se mantienen hasta el fin del período de sunset documentado en `docs/5-CONTRACTS.md` / notas de migración; luego se retiran en una migración posterior.

### Integridad de evidencia de mint (#204)

- Cada fila de `mint_log` debe referenciar la operación lógica de origen (`reading_id`, `allocation_id` o `credit_id`) mediante FK con `ON DELETE RESTRICT`; no se permiten mints huérfanos.
- `mint_log.transaction_hash` es único (índice único parcial sobre filas confirmadas) para impedir evidencia duplicada de la misma transacción Stellar.
- Los intentos fallidos se registran en `mint_attempts` (estado, error, hash si existe), separados del historial confirmado de `mint_log`.
- La vista `mint_reconciliation` expone filas huérfanas o con estado/hash inconsistente entre `mint_attempts`, `mint_log` y el estado on-chain simulado; se usa en tests y en chequeos operativos.

### Row-Level Security como invariante de despliegue (#206)

- Toda tabla con `tenant_id`/`cooperative_id` tiene RLS habilitado en su migración (`ENABLE ROW LEVEL SECURITY`) y políticas de mínimo privilegio por ruta de acceso: `anon` (sin acceso), miembro autenticado (solo su cooperativa y sus propios registros), admin de cooperativa (su cooperativa), `service_role` (solo código server-side).
- `scripts/setup-rls.ts` mantiene el inventario de tablas y políticas esperadas; el chequeo de despliegue falla si una tabla de tenant no tiene RLS habilitado o le falta una política esperada.
- `SUPABASE_SERVICE_ROLE_KEY` nunca se expone en bundles de navegador; solo se usa en API Routes / server code.

### Estrategia de rollout y rollback

1. Migraciones ordenadas y numeradas en `migrations/` (una por issue: evidencia de mint, normalización de miembros, RLS). Cada migración es aditiva primero (columnas/tablas nuevas), luego backfill, luego constraints.
2. Rollout: aplicar migraciones → ejecutar backfill y revisar `member_migration_conflicts` / `mint_reconciliation` → habilitar constraints y RLS → desplegar código que usa el nuevo modelo. Las lecturas legacy se mantienen durante el sunset.
3. Rollback: cada migración incluye su `down` (drop de constraints/políticas nuevas, restauración de vistas legacy). Los datos migrados no se borran en el rollback; `prosumers` permanece intacto hasta confirmar el sunset.
4. Validación obligatoria antes de promover: tests de referencias inválidas, hashes duplicados, reconciliación con estados de transacción simulados, conflictos de migración (wallets duplicadas, múltiples membresías, cooperativa faltante), y políticas RLS con identidades `anon`, miembro autenticado, admin de cooperativa y `service_role`, incluyendo acceso cross-tenant.

---

## Monorepo

```
be-energy/
├── apps/
│   ├── web/                          # Next.js 16 (@be-energy/web)
│   │   ├── app/
│   │   │   ├── dashboard/            # Dashboard cooperativa + miembro
│   │   │   ├── admin/                # Panel admin cooperativa
│   │   │   └── api/                  # API Routes
│   │   │       ├── cooperatives/     # Gestión cooperativas
│   │   │       ├── members/          # Gestión miembros
│   │   │       ├── meters/           # Medidores + bulk readings
│   │   │       ├── readings/         # Lecturas individuales
│   │   │       ├── mint/             # Mint on-chain
│   │   │       ├── certificates/     # Proto-certificados + retire + stats
│   │   │       └── defindex/         # DeFindex yield (intacto)
│   │   ├── components/ui/            # shadcn/ui
│   │   ├── hooks/                    # Contract hooks
│   │   ├── lib/                      # Contexts, config, supabase, types
│   │   └── __tests__/                # Vitest API tests
│   │
│   └── contracts/                    # Soroban (Rust)
│       ├── energy_token/             # Token SEP-41 por cooperativa
│       ├── energy_distribution/      # Distribución proporcional
│       └── community_governance/     # Propuestas (WIP)
│
├── packages/
│   └── stellar/                      # Shared wallet & config
│
├── scripts/
│   ├── setup-db.ts                   # Schema DB (migration-safe)
│   ├── setup-rls.ts                  # Inventario + aplicación de políticas RLS (invariante de deploy)
│   ├── smart-meter-mock.ts           # Simulador de medidores
│   └── simulate-testnet.ts           # Simulación testnet (legacy)
│
├── migrations/                       # Migraciones SQL ordenadas (mint evidence, members, RLS)
├── docs/                             # Documentación
└── vercel.json                       # Deploy config
```

---

## Contratos Soroban

```
┌─────────────────────────┐
│  Cooperative Factory     │  ← Fase 2
│  Despliega por coop     │
└────────────┬────────────┘
             │ deploy
             ▼
┌─────────────────────────┐     ┌─────────────────────────┐
│  Energy Token            │     │  Cooperative Registry    │  ← Fase 2
│  SEP-41 (1 token = 1kWh)│◄────│  Directorio de coops    │
└────────────▲────────────┘     └─────────────────────────┘
             │
             │ mint_energy()
             │
┌────────────┴────────────┐
│  Energy Distribution     │
│  Distribución + lecturas │
└─────────────────────────┘

┌─────────────────────────┐
│  Community Governance    │  ← Fase 3
│  Votación (WIP)          │
└─────────────────────────┘
```

**Detalle de contratos:** ver `docs/5-CONTRACTS.md`

---

## API Routes

| Route | Method | Descripción |
|-------|--------|-------------|
| `/api/cooperatives` | GET, POST | Listar/registrar cooperativas |
| `/api/members` | GET, POST | Listar/registrar miembros |
| `/api/meters` | GET, POST | Listar/registrar medidores |
| `/api/readings` | POST | Cargar lectura individual (legacy + nuevo) |
| `/api/meters/readings` | POST | Ingesta bulk desde medidor |
| `/api/mint` | POST | Mintear proto-certificado on-chain (lectura o certificado) |
| `/api/certificates` | GET, POST | Listar/crear certificados |
| `/api/certificates/[id]` | GET | Detalle con proveniencia + Stellar Expert link |
| `/api/certificates/retire` | POST | Retirar certificado (burn on-chain) |
| `/api/certificates/stats` | GET | Estadísticas de certificación |
| `/api/prosumers` | GET, POST | Legacy proxy → members |

---

## Client Hooks

| Hook | Contrato | Funciones |
|------|----------|-----------|
| `useEnergyToken` | energy_token | `getBalance`, `transfer`, `mintEnergy`, `burnEnergy`, `checkIsMinter` |
| `useEnergyDistribution` | energy_distribution | `getMemberInfo`, `getTotalGenerated`, `getMemberList`, `recordGeneration` |

---

## Shared Package: @be-energy/stellar

| Módulo | Qué hace |
|--------|----------|
| `stellar-config.ts` | Endpoints RPC/Horizon, network passphrase |
| `wallet.ts` | Conexión wallet (Freighter), balance queries |
| `storage.ts` | localStorage tipado para wallet state |

---

## Environment Variables

### Públicas (client-side)

| Variable | Propósito |
|----------|----------|
| `NEXT_PUBLIC_STELLAR_NETWORK` | TESTNET / PUBLIC |
| `NEXT_PUBLIC_STELLAR_RPC_URL` | Soroban RPC endpoint |
| `NEXT_PUBLIC_STELLAR_HORIZON_URL` | Horizon API endpoint |
| `NEXT_PUBLIC_ENERGY_TOKEN_CONTRACT` | Address del token |
| `NEXT_PUBLIC_ENERGY_DISTRIBUTION_CONTRACT` | Address de distribución |

### Secretas (server-side)

| Variable | Propósito |
|----------|----------|
| `MINTER_SECRET_KEY` | Clave del minter para firmar mints server-side |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service key (solo server-side; nunca en bundles de navegador) |

---

## Deploy

| | |
|---|---|
| **Plataforma** | Vercel |
| **Build** | `pnpm turbo build --filter=@be-energy/web` |
| **Output** | `apps/web/.next` |
| **Branch** | `main` |
| **Workflow** | `develop` → PR → `main` |
