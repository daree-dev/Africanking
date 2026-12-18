import { useEffect, useMemo, useState } from 'react';

export type ChainSource = 'soroban-rpc' | 'horizon';

export type ChainReadState = 'fresh' | 'stale' | 'unavailable';

export type ChainWriteState =
  | 'idle'
  | 'pending'
  | 'submitted'
  | 'confirmed'
  | 'failed-closed';

export interface ChainStatus {
  source: ChainSource;
  readState: ChainReadState;
  writeState: ChainWriteState;
  lastSuccessAt?: number;
  lastAttemptAt?: number;
  retryAttempt: number;
  nextRetryAt?: number;
  errorMessage?: string;
  networkPassphrase?: string;
  rpcEndpoint?: string;
  contractManifest?: string;
  authorization?: string;
  simulationRequired?: boolean;
  resourceRequirements?: string;
  finality?: 'submitted' | 'confirmed';
}

interface ChainStatusBannerProps {
  status: ChainStatus;
  onRetry?: () => void;
  onRefresh?: () => void;
}

const MAX_BACKOFF_MS = 30_000;
const BASE_BACKOFF_MS = 1_000;

/**
 * Bounded exponential backoff for chain reads. Non-idempotent writes are never
 * retried automatically; they remain pending or fail closed until reconciled.
 */
export function getRetryDelayMs(attempt: number): number {
  const safeAttempt = Math.max(0, Math.min(attempt, 10));
  return Math.min(BASE_BACKOFF_MS * 2 ** safeAttempt, MAX_BACKOFF_MS);
}

function formatAge(timestamp?: number, now = Date.now()): string {
  if (!timestamp) return 'never';
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

function formatCountdown(nextRetryAt?: number, now = Date.now()): string | null {
  if (!nextRetryAt) return null;
  const remaining = Math.max(0, Math.ceil((nextRetryAt - now) / 1000));
  return remaining > 0 ? `${remaining}s` : 'now';
}

export default function ChainStatusBanner({
  status,
  onRetry,
  onRefresh,
}: ChainStatusBannerProps) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!status.nextRetryAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [status.nextRetryAt]);

  const degraded = status.readState !== 'fresh' || status.writeState === 'failed-closed';
  const countdown = formatCountdown(status.nextRetryAt, now);

  const readLabel = useMemo(() => {
    switch (status.readState) {
      case 'fresh':
        return 'Chain data fresh';
      case 'stale':
        return 'Showing cached chain data';
      case 'unavailable':
        return 'Chain data unavailable';
    }
  }, [status.readState]);

  const writeLabel = useMemo(() => {
    switch (status.writeState) {
      case 'idle':
        return null;
      case 'pending':
        return 'Credit operation pending — not yet submitted';
      case 'submitted':
        return 'Credit operation submitted — awaiting confirmation';
      case 'confirmed':
        return 'Credit operation confirmed';
      case 'failed-closed':
        return 'Credit operation failed closed — no duplicate retry';
    }
  }, [status.writeState]);

  const canRetryRead = status.readState !== 'fresh' && status.writeState !== 'pending';

  return (
    <section
      role="status"
      aria-live="polite"
      data-degraded={degraded ? 'true' : 'false'}
      className={`chain-status-banner ${degraded ? 'chain-status-banner--degraded' : ''}`}
    >
      <header>
        <strong>{readLabel}</strong>
        <span>
          {status.source === 'soroban-rpc' ? 'Soroban RPC' : 'Horizon'} · last success{' '}
          {formatAge(status.lastSuccessAt, now)}
        </span>
      </header>

      {status.readState === 'stale' && (
        <p>
          Cached data is shown for read-only views. Writes require a fresh chain
          connection and will fail closed until connectivity is restored.
        </p>
      )}

      {status.readState === 'unavailable' && (
        <p>
          No cached chain data is available. Credit operations cannot be submitted
          while the network is unavailable.
        </p>
      )}

      {writeLabel && <p>{writeLabel}</p>}

      {status.errorMessage && <p className="chain-status-banner__error">{status.errorMessage}</p>}

      <dl className="chain-status-banner__details">
        {status.networkPassphrase && (
          <div>
            <dt>Network passphrase</dt>
            <dd>{status.networkPassphrase}</dd>
          </div>
        )}
        {status.rpcEndpoint && (
          <div>
            <dt>RPC endpoint</dt>
            <dd>{status.rpcEndpoint}</dd>
          </div>
        )}
        {status.contractManifest && (
          <div>
            <dt>Contract manifest</dt>
            <dd>{status.contractManifest}</dd>
          </div>
        )}
        {status.authorization && (
          <div>
            <dt>Authorization</dt>
            <dd>{status.authorization}</dd>
          </div>
        )}
        {status.simulationRequired !== undefined && (
          <div>
            <dt>Simulation</dt>
            <dd>{status.simulationRequired ? 'Required before submit' : 'Not required'}</dd>
          </div>
        )}
        {status.resourceRequirements && (
          <div>
            <dt>Resource requirements</dt>
            <dd>{status.resourceRequirements}</dd>
          </div>
        )}
        {status.finality && (
          <div>
            <dt>Finality</dt>
            <dd>{status.finality === 'confirmed' ? 'Confirmed' : 'Submitted only'}</dd>
          </div>
        )}
      </dl>

      {status.retryAttempt > 0 && (
        <p>
          Retry attempt {status.retryAttempt}
          {countdown ? ` · next retry in ${countdown}` : ''}
        </p>
      )}

      <div className="chain-status-banner__actions">
        {canRetryRead && onRetry && (
          <button type="button" onClick={onRetry}>
            Retry read
          </button>
        )}
        {onRefresh && (
          <button type="button" onClick={onRefresh}>
            Refresh status
          </button>
        )}
      </div>
    </section>
  );
}
