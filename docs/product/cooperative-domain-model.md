# Cooperative Domain Model & Tenancy Boundaries

## Canonical Terminology
- **Gross Generation**: Total metered kWh produced by a cooperative asset before local load.
- **Net Surplus**: Exportable kWh credited to cooperative members after self-consumption.
- **Internal Credit**: Non-transferable cooperative unit offset against member energy billing.

## Operating-Model Configuration & Tenancy
- Cooperative configuration (`tariffModel`, `settlementCadence`, `creditExpiryDays`) is versioned per cooperative tenant (`cooperativeId`).
- Member records preserve `joinedAt`, `exitedAt`, and historical share snapshots without destructive deletion.
