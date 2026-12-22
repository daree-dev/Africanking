"use client"

import { useCallback } from "react"
import { STELLAR_CONFIG } from "@/lib/contracts-config"
import { useChainRead } from "@/hooks/useChainRead"
import type { FreshnessStatus } from "@/lib/stellar/resilience"

export interface HorizonPayment {
  id: string
  type: string
  created_at: string
  transaction_hash: string
  asset_type: string
  asset_code?: string
  asset_issuer?: string
  from?: string
  to?: string
  amount?: string
  // For create_account operations (e.g. Friendbot funding)
  funder?: string
  account?: string
  starting_balance?: string
  // For path_payment, etc.
  source_amount?: string
  source_asset_code?: string
}

/**
 * A Soroban contract event as returned by the RPC `getEvents` endpoint.
 * Kept distinct from `HorizonPayment` because Horizon payment history does not
 * describe contract events and may be served by a different network.
 */
export interface ContractEvent {
  id: string
  type: string
  ledger: number
  ledgerClosedAt: string
  contractId: string
  topic: string[]
  value: unknown
  txHash?: string
}

/**
 * Shared display model consumed by activity pages. Both payment and
 * contract-event activity normalize into this shape so the UI does not need
 * to know which source produced a row.
 */
export interface ActivityItem {
  id: string
  kind: "payment" | "contract-event"
  source: "horizon" | "rpc"
  timestamp: string
  txHash?: string
  label: string
  amount?: string
  assetCode?: string
  from?: string
  to?: string
  contractId?: string
  raw: HorizonPayment | ContractEvent
}

export type ActivitySource = "horizon" | "rpc"

export interface ActivitySourceInfo {
  source: ActivitySource
  network: string
  networkPassphrase: string
  endpoint: string
}

interface UseHorizonPaymentsResult {
  payments: HorizonPayment[]
  activity: ActivityItem[]
  source: ActivitySourceInfo
  isLoading: boolean
  error: string | null
  refetch: () => void
  freshness: FreshnessStatus
  fetchedAt: number | null
  retry: { attempt: number; maxAttempts: number; nextRetryAt: number } | null
}

class HorizonHttpError extends Error {
  constructor(readonly status: number) {
    super(`Horizon API error: ${status}`)
  }
}

const HORIZON_PAGE_LIMIT = 50
const HORIZON_MAX_PAGES = 5

/**
 * Single validated network configuration used to select both the Horizon and
 * RPC endpoints. The active wallet network must match this configuration so
 * history is never fetched from a different network than the wallet.
 */
export function getActivitySourceInfo(): ActivitySourceInfo {
  return {
    source: "horizon",
    network: STELLAR_CONFIG.NETWORK,
    networkPassphrase: STELLAR_CONFIG.NETWORK_PASSPHRASE,
    endpoint: STELLAR_CONFIG.HORIZON_URL,
  }
}

export function toPaymentActivity(payment: HorizonPayment): ActivityItem {
  const isCreateAccount = payment.type === "create_account"
  return {
    id: payment.id,
    kind: "payment",
    source: "horizon",
    timestamp: payment.created_at,
    txHash: payment.transaction_hash,
    label: payment.type,
    amount: isCreateAccount ? payment.starting_balance : payment.amount,
    assetCode: payment.asset_code,
    from: isCreateAccount ? payment.funder : payment.from,
    to: isCreateAccount ? payment.account : payment.to,
    raw: payment,
  }
}

export function toContractEventActivity(event: ContractEvent): ActivityItem {
  return {
    id: event.id,
    kind: "contract-event",
    source: "rpc",
    timestamp: event.ledgerClosedAt,
    txHash: event.txHash,
    label: event.type,
    contractId: event.contractId,
    raw: event,
  }
}

export async function fetchHorizonPayments(address: string, fetchImpl: typeof fetch = fetch): Promise<HorizonPayment[]> {
  const records: HorizonPayment[] = []
  let url: string | null = `${STELLAR_CONFIG.HORIZON_URL}/accounts/${address}/payments?order=desc&limit=${HORIZON_PAGE_LIMIT}`
  let pages = 0

  while (url && pages < HORIZON_MAX_PAGES) {
    const response = await fetchImpl(url)
    if (!response.ok) {
      // Account not yet funded on testnet — the network positively says "no payments".
      if (response.status === 404) return records
      throw new HorizonHttpError(response.status)
    }
    const data = await response.json()
    const page: HorizonPayment[] = data._embedded?.records ?? []
    records.push(...page)
    pages += 1
    const nextHref: string | undefined = data._links?.next?.href
    // Stop when there is no next page or the next link is not on the configured Horizon.
    url = nextHref && nextHref.startsWith(STELLAR_CONFIG.HORIZON_URL) ? nextHref : null
  }

  return records
}

/**
 * Payments from Horizon. During an outage the last good page is served from
 * cache (flagged via `freshness`) instead of an empty list that would imply
 * the account has no activity.
 */
export function useHorizonPayments(address: string | null): UseHorizonPaymentsResult {
  const fetcher = useCallback(() => fetchHorizonPayments(address!), [address])
  const state = useChainRead(address ? `horizon.payments:${address}` : null, fetcher, "horizon.payments")
  const payments = state.value ?? []

  return {
    payments,
    activity: payments.map(toPaymentActivity),
    source: getActivitySourceInfo(),
    isLoading: !!address && (state.status === "loading" || (state.isRefreshing && state.value === null)),
    // Stale data is surfaced through `freshness`, not as an error that hides it.
    error: state.status === "unavailable" ? state.error : null,
    refetch: state.refetch,
    freshness: state.status,
    fetchedAt: state.fetchedAt,
    retry: state.retry,
  }
}
