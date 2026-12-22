'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

export type ActivityKind = 'payment' | 'contract-event';

export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  timestamp: string;
  amount?: string;
  asset?: string;
  from?: string;
  to?: string;
  contractId?: string;
  eventType?: string;
  status?: 'submitted' | 'confirmed' | 'failed';
  source: 'horizon' | 'rpc';
  networkPassphrase: string;
  raw?: unknown;
}

export interface ActivityDisplayModel {
  id: string;
  kind: ActivityKind;
  title: string;
  subtitle: string;
  timestamp: string;
  status?: ActivityItem['status'];
  source: ActivityItem['source'];
  networkPassphrase: string;
}

export interface NetworkConfig {
  networkPassphrase: string;
  horizonUrl: string;
  rpcUrl: string;
  contractManifest?: Record<string, string>;
}

export interface ActivityPage {
  items: ActivityItem[];
  nextCursor?: string;
  source: 'horizon' | 'rpc';
  unsupported?: boolean;
}

export interface ActivityListProps {
  network: NetworkConfig;
  accountId?: string;
  fetchPayments?: (params: {
    horizonUrl: string;
    accountId: string;
    cursor?: string;
    networkPassphrase: string;
  }) => Promise<ActivityPage>;
  fetchContractEvents?: (params: {
    rpcUrl: string;
    accountId: string;
    cursor?: string;
    networkPassphrase: string;
    contractManifest?: Record<string, string>;
  }) => Promise<ActivityPage>;
}

function toDisplayModel(item: ActivityItem): ActivityDisplayModel {
  if (item.kind === 'payment') {
    const amount = item.amount ? `${item.amount}${item.asset ? ` ${item.asset}` : ''}` : 'Payment';
    return {
      id: item.id,
      kind: item.kind,
      title: amount,
      subtitle: [item.from, item.to].filter(Boolean).join(' → ') || 'Payment activity',
      timestamp: item.timestamp,
      status: item.status,
      source: item.source,
      networkPassphrase: item.networkPassphrase,
    };
  }

  return {
    id: item.id,
    kind: item.kind,
    title: item.eventType || 'Contract event',
    subtitle: item.contractId ? `Contract ${item.contractId}` : 'Contract activity',
    timestamp: item.timestamp,
    status: item.status,
    source: item.source,
    networkPassphrase: item.networkPassphrase,
  };
}

function validateNetwork(network: NetworkConfig): string | null {
  if (!network.networkPassphrase) return 'Missing network passphrase';
  if (!network.horizonUrl) return 'Missing Horizon endpoint';
  if (!network.rpcUrl) return 'Missing RPC endpoint';
  try {
    new URL(network.horizonUrl);
    new URL(network.rpcUrl);
  } catch {
    return 'Invalid network endpoint configuration';
  }
  return null;
}

export default function ActivityList({
  network,
  accountId,
  fetchPayments,
  fetchContractEvents,
}: ActivityListProps) {
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [cursor, setCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [source, setSource] = useState<'horizon' | 'rpc'>('horizon');

  const networkError = useMemo(() => validateNetwork(network), [network]);

  const load = useCallback(
    async (nextCursor?: string, append = false) => {
      if (networkError || !accountId) return;
      setLoading(true);
      setError(null);
      setNotFound(false);
      setUnsupported(false);

      try {
        const paymentPage = fetchPayments
          ? await fetchPayments({
              horizonUrl: network.horizonUrl,
              accountId,
              cursor: nextCursor,
              networkPassphrase: network.networkPassphrase,
            })
          : { items: [], source: 'horizon' as const };

        let contractPage: ActivityPage = { items: [], source: 'rpc' as const };
        if (fetchContractEvents) {
          try {
            contractPage = await fetchContractEvents({
              rpcUrl: network.rpcUrl,
              accountId,
              cursor: nextCursor,
              networkPassphrase: network.networkPassphrase,
              contractManifest: network.contractManifest,
            });
          } catch {
            contractPage = { items: [], source: 'rpc', unsupported: true };
          }
        }

        const combined = [...paymentPage.items, ...contractPage.items].sort(
          (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
        );

        setItems((prev) => (append ? [...prev, ...combined] : combined));
        setCursor(paymentPage.nextCursor || contractPage.nextCursor);
        setSource(paymentPage.items.length >= contractPage.items.length ? 'horizon' : 'rpc');
        setUnsupported(Boolean(contractPage.unsupported));
        if (!combined.length && !paymentPage.nextCursor && !contractPage.nextCursor) {
          setNotFound(true);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to load activity');
      } finally {
        setLoading(false);
      }
    },
    [accountId, fetchContractEvents, fetchPayments, network, networkError],
  );

  useEffect(() => {
    setItems([]);
    setCursor(undefined);
    void load();
  }, [load]);

  const displayItems = useMemo(() => items.map(toDisplayModel), [items]);

  if (networkError) {
    return (
      <section aria-label="Activity">
        <p role="alert">Network configuration error: {networkError}</p>
      </section>
    );
  }

  return (
    <section aria-label="Activity">
      <header>
        <h2>Activity</h2>
        <p>
          Data source: {source === 'horizon' ? 'Horizon payments' : 'Soroban RPC contract events'} · Network:{' '}
          {network.networkPassphrase}
        </p>
      </header>

      {loading && <p>Loading activity…</p>}
      {error && (
        <p role="alert">
          Activity unavailable: {error}{' '}
          <button type="button" onClick={() => void load(cursor, false)}>
            Retry
          </button>
        </p>
      )}
      {notFound && !loading && !error && <p>No activity found for this account.</p>}
      {unsupported && <p>Contract event history is not supported by the configured RPC endpoint.</p>}

      {displayItems.length > 0 && (
        <ul>
          {displayItems.map((item) => (
            <li key={`${item.kind}-${item.id}`}>
              <strong>{item.title}</strong>
              <span>{item.subtitle}</span>
              <time dateTime={item.timestamp}>{new Date(item.timestamp).toLocaleString()}</time>
              <span>{item.kind === 'payment' ? 'Payment' : 'Contract event'}</span>
              <span>{item.source === 'horizon' ? 'Horizon' : 'RPC'}</span>
              {item.status && <span>{item.status}</span>}
            </li>
          ))}
        </ul>
      )}

      {cursor && !loading && (
        <button type="button" onClick={() => void load(cursor, true)}>
          Load more
        </button>
      )}
    </section>
  );
}
