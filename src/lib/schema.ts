import { z } from "zod";

export const OPERATING_MODEL_VERSION = "2024-01";

export const operatingModelIdSchema = z.enum([
  "individual",
  "community",
  "virtual_community",
]);

export type OperatingModelId = z.infer<typeof operatingModelIdSchema>;

export const meteringInputSchema = z.object({
  meterId: z.string().min(1),
  unit: z.enum(["kWh", "MWh"]),
  intervalMinutes: z.number().int().positive(),
});

export const allocationInputSchema = z.object({
  method: z.enum(["equal", "proportional", "custom"]),
  memberIds: z.array(z.string().min(1)).min(1),
});

export const operatingModelConfigSchema = z.discriminatedUnion("model", [
  z.object({
    model: z.literal("individual"),
    version: z.literal(OPERATING_MODEL_VERSION),
    metering: meteringInputSchema,
    allocation: allocationInputSchema,
  }),
  z.object({
    model: z.literal("community"),
    version: z.literal(OPERATING_MODEL_VERSION),
    metering: meteringInputSchema,
    allocation: allocationInputSchema,
  }),
  z.object({
    model: z.literal("virtual_community"),
    version: z.literal(OPERATING_MODEL_VERSION),
    metering: meteringInputSchema,
    allocation: allocationInputSchema,
  }),
]);

export type OperatingModelConfig = z.infer<typeof operatingModelConfigSchema>;

export const cooperativeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  operatingModel: operatingModelConfigSchema,
});

export type Cooperative = z.infer<typeof cooperativeSchema>;

export function parseOperatingModelConfig(input: unknown): OperatingModelConfig {
  return operatingModelConfigSchema.parse(input);
}

// ---------------------------------------------------------------------------
// #204 Mint log referential integrity
// ---------------------------------------------------------------------------

export const mintLogStatusSchema = z.enum(["confirmed", "failed"]);

export type MintLogStatus = z.infer<typeof mintLogStatusSchema>;

/**
 * A mint record must reference the logical source operation (reading,
 * allocation, or credit) and, once confirmed, the Stellar transaction hash
 * that confirms it. Failed attempts are preserved separately from confirmed
 * mint history via `status` and may omit the transaction hash.
 */
export const mintLogSchema = z
  .object({
    id: z.string().min(1),
    cooperativeId: z.string().min(1),
    sourceOperationType: z.enum(["reading", "allocation", "credit"]),
    sourceOperationId: z.string().min(1),
    status: mintLogStatusSchema,
    transactionHash: z.string().min(1).nullable(),
    failureReason: z.string().min(1).nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.status === "confirmed" && !value.transactionHash) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["transactionHash"],
        message: "Confirmed mint records require a transaction hash",
      });
    }
    if (value.status === "failed" && value.transactionHash) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["transactionHash"],
        message: "Failed mint attempts must not carry a confirmed transaction hash",
      });
    }
  });

export type MintLog = z.infer<typeof mintLogSchema>;

// ---------------------------------------------------------------------------
// #205 Canonical member identity and cooperative membership
// ---------------------------------------------------------------------------

/**
 * Canonical member record. Authentication identities are separated from
 * cooperative membership so a single member can hold multiple memberships
 * and legacy prosumer rows can be migrated with explicit conflict reporting.
 */
export const memberSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  walletAddress: z.string().min(1).nullable(),
});

export type Member = z.infer<typeof memberSchema>;

export const memberIdentitySchema = z.object({
  id: z.string().min(1),
  memberId: z.string().min(1),
  provider: z.enum(["wallet", "email", "oauth"]),
  subject: z.string().min(1),
});

export type MemberIdentity = z.infer<typeof memberIdentitySchema>;

export const cooperativeMembershipSchema = z.object({
  id: z.string().min(1),
  memberId: z.string().min(1),
  cooperativeId: z.string().min(1),
  role: z.enum(["member", "admin"]),
  status: z.enum(["active", "inactive"]),
});

export type CooperativeMembership = z.infer<typeof cooperativeMembershipSchema>;

// ---------------------------------------------------------------------------
// #206 RLS policy inventory used by deployment checks
// ---------------------------------------------------------------------------

export const rlsAccessPathSchema = z.enum([
  "anon",
  "authenticated_member",
  "cooperative_admin",
  "service_role",
]);

export type RlsAccessPath = z.infer<typeof rlsAccessPathSchema>;

export const rlsPolicySchema = z.object({
  accessPath: rlsAccessPathSchema,
  command: z.enum(["select", "insert", "update", "delete"]),
  expression: z.string().min(1),
});

export type RlsPolicy = z.infer<typeof rlsPolicySchema>;

export const rlsTableInventorySchema = z.object({
  table: z.string().min(1),
  tenantScoped: z.boolean(),
  rlsEnabled: z.boolean(),
  policies: z.array(rlsPolicySchema),
});

export type RlsTableInventory = z.infer<typeof rlsTableInventorySchema>;

export const rlsInventorySchema = z.array(rlsTableInventorySchema);

export type RlsInventory = z.infer<typeof rlsInventorySchema>;
