import { pgTable, text, timestamp, uuid, jsonb, uniqueIndex, index } from "drizzle-orm/pg-core";

// Existing tables are defined elsewhere in this file; the mint operation
// persistence table below is appended to support idempotent mint/allocation
// requests across transaction retries (issue #188).

export const mintOperations = pgTable(
  "mint_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Stable client-supplied or server-derived operation ID used for retries.
    operationId: text("operation_id").notNull(),
    // Cooperative-level authorization boundary.
    cooperativeId: uuid("cooperative_id").notNull(),
    // Authenticated actor that initiated the operation.
    actorId: text("actor_id").notNull(),
    // Request payload hash to detect payload/key conflicts on retry.
    payloadHash: text("payload_hash").notNull(),
    // Canonical request payload for replay/audit.
    payload: jsonb("payload").notNull(),
    // Lifecycle state: pending | submitted | confirmed | failed.
    status: text("status").notNull().default("pending"),
    // Stellar transaction hash persisted before returning ambiguous results.
    transactionHash: text("transaction_hash"),
    // Original operation result returned on retries.
    result: jsonb("result"),
    // Stable error envelope for failed/conflicting operations.
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    operationIdIdx: uniqueIndex("mint_operations_operation_id_idx").on(table.operationId),
    cooperativeIdx: index("mint_operations_cooperative_id_idx").on(table.cooperativeId),
    transactionHashIdx: index("mint_operations_transaction_hash_idx").on(table.transactionHash),
  }),
);

export type MintOperation = typeof mintOperations.$inferSelect;
export type NewMintOperation = typeof mintOperations.$inferInsert;
