import React, { useMemo, useState } from 'react';

export type TransactionOperationType =
  | 'assign_credits'
  | 'transfer_credits'
  | 'retire_credits'
  | 'mint_credits'
  | 'other';

export interface TransactionIntent {
  cooperativeName: string;
  operationType: TransactionOperationType;
  energyAmount: string;
  targetContract: string;
  networkPassphrase: string;
  rpcEndpoint?: string;
  contractManifest?: string;
  authorization?: string;
  simulationSummary?: string;
  resourceRequirements?: string;
  finality?: string;
}

export interface TransactionConfirmModalProps {
  open: boolean;
  intent: TransactionIntent;
  walletNetworkPassphrase?: string;
  expectedNetworkPassphrase: string;
  onConfirm: () => Promise<void> | void;
  onCancel: () => void;
}

const OPERATION_LABELS: Record<TransactionOperationType, string> = {
  assign_credits: 'Assign generation credits',
  transfer_credits: 'Transfer generation credits',
  retire_credits: 'Retire generation credits',
  mint_credits: 'Mint generation credits',
  other: 'Contract operation',
};

export function TransactionConfirmModal({
  open,
  intent,
  walletNetworkPassphrase,
  expectedNetworkPassphrase,
  onConfirm,
  onCancel,
}: TransactionConfirmModalProps) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const networkMismatch = useMemo(() => {
    if (!walletNetworkPassphrase) return false;
    return walletNetworkPassphrase !== expectedNetworkPassphrase;
  }, [walletNetworkPassphrase, expectedNetworkPassphrase]);

  if (!open) return null;

  const handleConfirm = async () => {
    if (networkMismatch) {
      setError('Connected wallet is on a different Stellar network than the application configuration.');
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      await onConfirm();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Transaction confirmation failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div role="dialog" aria-modal="true" aria-labelledby="tx-confirm-title">
      <h2 id="tx-confirm-title">Confirm transaction intent</h2>

      <dl>
        <dt>Cooperative</dt>
        <dd>{intent.cooperativeName}</dd>

        <dt>Operation</dt>
        <dd>{OPERATION_LABELS[intent.operationType] ?? intent.operationType}</dd>

        <dt>Energy amount</dt>
        <dd>{intent.energyAmount}</dd>

        <dt>Target contract</dt>
        <dd>{intent.targetContract}</dd>

        <dt>Network passphrase</dt>
        <dd>{intent.networkPassphrase}</dd>

        {intent.rpcEndpoint && (
          <>
            <dt>RPC endpoint</dt>
            <dd>{intent.rpcEndpoint}</dd>
          </>
        )}

        {intent.contractManifest && (
          <>
            <dt>Contract manifest</dt>
            <dd>{intent.contractManifest}</dd>
          </>
        )}

        {intent.authorization && (
          <>
            <dt>Authorization</dt>
            <dd>{intent.authorization}</dd>
          </>
        )}

        {intent.simulationSummary && (
          <>
            <dt>Simulation</dt>
            <dd>{intent.simulationSummary}</dd>
          </>
        )}

        {intent.resourceRequirements && (
          <>
            <dt>Resource requirements</dt>
            <dd>{intent.resourceRequirements}</dd>
          </>
        )}

        {intent.finality && (
          <>
            <dt>Finality</dt>
            <dd>{intent.finality}</dd>
          </>
        )}
      </dl>

      {networkMismatch && (
        <p role="alert">
          Wallet network does not match the configured network. Switch networks before signing.
        </p>
      )}

      {error && <p role="alert">{error}</p>}

      <div>
        <button type="button" onClick={onCancel} disabled={submitting}>
          Cancel
        </button>
        <button type="button" onClick={handleConfirm} disabled={submitting || networkMismatch}>
          {submitting ? 'Waiting for wallet…' : 'Confirm and sign'}
        </button>
      </div>
    </div>
  );
}

export default TransactionConfirmModal;
