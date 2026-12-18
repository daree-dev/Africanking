import {
  pgTable,
  uuid,
  varchar,
  integer,
  bigint,
  timestamp,
  jsonb,
  boolean,
  index,
  uniqueIndex,
  primaryKey,
} from 'drizzle-orm/pg-core';

/**
 * Durable cursor for the Soroban event indexer.
 *
 * One row per (network, contract) stream. The cursor is advanced only after
 * the corresponding ledger range has been persisted, so ingestion is
 * restartable and idempotent. `lastLedger` is the highest ledger fully
 * ingested; `lastEventId` disambiguates multiple events within a ledger.
 */
export const eventIndexerCursors = pgTable(
  'event_indexer_cursors',
  {
    network: varchar('network', { length: 64 }).notNull(),
    contractId: varchar('contract_id', { length: 128 }).notNull(),
    lastLedger: bigint('last_ledger', { mode: 'number' }).notNull().default(0),
    lastEventId: varchar('last_event_id', { length: 256 }),
    lastCursor: varchar('last_cursor', { length: 512 }),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.network, table.contractId] }),
  }),
);

/**
 * Persisted Soroban contract events.
 *
 * Identity is (network, contractId, ledger, txHash, eventIndex) which makes
 * replay idempotent: re-ingesting the same range cannot create duplicates.
 * `confirmed` distinguishes submitted from confirmed operations; only
 * confirmed events are exposed through the read-only cooperative history API.
 */
export const indexedContractEvents = pgTable(
  'indexed_contract_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    network: varchar('network', { length: 64 }).notNull(),
    contractId: varchar('contract_id', { length: 128 }).notNull(),
    ledger: bigint('ledger', { mode: 'number' }).notNull(),
    txHash: varchar('tx_hash', { length: 128 }).notNull(),
    eventIndex: integer('event_index').notNull(),
    eventType: varchar('event_type', { length: 128 }).notNull(),
    cooperativeId: uuid('cooperative_id'),
    memberId: uuid('member_id'),
    payload: jsonb('payload').notNull().default({}),
    confirmed: boolean('confirmed').notNull().default(false),
    ledgerClosedAt: timestamp('ledger_closed_at', { withTimezone: true }),
    ingestedAt: timestamp('ingested_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    eventIdentity: uniqueIndex('indexed_contract_events_identity_idx').on(
      table.network,
      table.contractId,
      table.ledger,
      table.txHash,
      table.eventIndex,
    ),
    cooperativeHistory: index('indexed_contract_events_coop_idx').on(
      table.cooperativeId,
      table.ledger,
    ),
    contractLedger: index('indexed_contract_events_contract_ledger_idx').on(
      table.network,
      table.contractId,
      table.ledger,
    ),
  }),
);

/**
 * Records detected cursor gaps so bounded backfill can be tracked and
 * recovered without silently skipping ledgers.
 */
export const eventIndexerGaps = pgTable(
  'event_indexer_gaps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    network: varchar('network', { length: 64 }).notNull(),
    contractId: varchar('contract_id', { length: 128 }).notNull(),
    fromLedger: bigint('from_ledger', { mode: 'number' }).notNull(),
    toLedger: bigint('to_ledger', { mode: 'number' }).notNull(),
    resolved: boolean('resolved').notNull().default(false),
    detectedAt: timestamp('detected_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (table) => ({
    gapRange: index('event_indexer_gaps_range_idx').on(
      table.network,
      table.contractId,
      table.fromLedger,
      table.toLedger,
    ),
  }),
);

export type EventIndexerCursor = typeof eventIndexerCursors.$inferSelect;
export type NewEventIndexerCursor = typeof eventIndexerCursors.$inferInsert;
export type IndexedContractEvent = typeof indexedContractEvents.$inferSelect;
export type NewIndexedContractEvent = typeof indexedContractEvents.$inferInsert;
export type EventIndexerGap = typeof eventIndexerGaps.$inferSelect;
export type NewEventIndexerGap = typeof eventIndexerGaps.$inferInsert;
