import { useCallback, useRef, useState } from 'react';
import { useWallet } from '../context/WalletContext';
import { getNetworkConfig } from '../lib/stellar/network';

export type ContractOperationType =
  | 'assign_credits'
  | 'transfer_credits'
  | 'retire_credits'
  | 'register_member'
  | 'update_cooperative';

export interface ContractWriteIntent {
  cooperativeId: string;
  cooperativeName: string;
  operationType: ContractOperationType;
  energyAmount: string;
  targetContractId: string;
}

export interface ContractWriteResult {
  status: 'confirmed' | 'submitted' | 'rejected' | 'wrong_network' | 'account_changed' | 'intent_changed' | 'failed';
  txHash?: string;
  error?: string;
}

export interface ContractWriteState {
  pendingIntent: ContractWriteIntent | null;
  isSubmitting: boolean;
  lastResult: ContractWriteResult | null;
}

export interface UseContractWriteOptions {
  /**
   * Executes the contract call. Must return the transaction hash once the
   * transaction has been submitted to the network.
   */
  submit: (intent: ContractWriteIntent) => Promise<string>;
  /**
   * Waits for finality of a submitted transaction. Resolves to true when the
   * transaction is confirmed on-chain, false on timeout/failure.
   */
  confirm?: (txHash: string) => Promise<boolean>;
  /**
   * Re-reads the current account state (e.g. balance, membership) so the
   * caller can verify the intent is still valid after wallet interaction.
   */
  revalidateAccount?: (intent: ContractWriteIntent) => Promise<boolean>;
}

function normalizeAmount(value: string): string {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return value.trim();
  }
  return parsed.toFixed(7).replace(/\.?0+$/, '');
}

function intentsMatch(a: ContractWriteIntent, b: ContractWriteIntent): boolean {
  return (
    a.cooperativeId === b.cooperativeId &&
    a.operationType === b.operationType &&
    a.targetContractId === b.targetContractId &&
    normalizeAmount(a.energyAmount) === normalizeAmount(b.energyAmount)
  );
}

export function useContractWrite(options: UseContractWriteOptions) {
  const { address, network, signTransaction } = useWallet();
  const [state, setState] = useState<ContractWriteState>({
    pendingIntent: null,
    isSubmitting: false,
    lastResult: null,
  });
  const inFlightRef = useRef(false);

  const requestWrite = useCallback(
    async (intent: ContractWriteIntent): Promise<ContractWriteResult> => {
      if (inFlightRef.current) {
        return { status: 'failed', error: 'A transaction is already in progress.' };
      }

      const appNetwork = getNetworkConfig();
      if (!address) {
        const result: ContractWriteResult = { status: 'failed', error: 'Wallet is not connected.' };
        setState((prev) => ({ ...prev, lastResult: result }));
        return result;
      }

      if (network !== appNetwork.networkPassphrase) {
        const result: ContractWriteResult = {
          status: 'wrong_network',
          error: `Wallet is connected to a different network. Expected ${appNetwork.networkPassphrase}.`,
        };
        setState((prev) => ({ ...prev, lastResult: result }));
        return result;
      }

      if (intent.targetContractId !== appNetwork.contractId) {
        const result: ContractWriteResult = {
          status: 'failed',
          error: 'Target contract does not match the configured contract manifest.',
        };
        setState((prev) => ({ ...prev, lastResult: result }));
        return result;
      }

      inFlightRef.current = true;
      setState((prev) => ({ ...prev, pendingIntent: intent, isSubmitting: true, lastResult: null }));

      try {
        const txHash = await options.submit(intent);

        // Revalidate account and intent after wallet interaction before reporting success.
        if (options.revalidateAccount) {
          const stillValid = await options.revalidateAccount(intent);
          if (!stillValid) {
            const result: ContractWriteResult = {
              status: 'intent_changed',
              txHash,
              error: 'Account or intent state changed during signing. Please review and retry.',
            };
            setState((prev) => ({ ...prev, pendingIntent: null, isSubmitting: false, lastResult: result }));
            return result;
          }
        }

        if (options.confirm) {
          const confirmed = await options.confirm(txHash);
          const result: ContractWriteResult = confirmed
            ? { status: 'confirmed', txHash }
            : { status: 'submitted', txHash, error: 'Transaction submitted but not yet confirmed.' };
          setState((prev) => ({ ...prev, pendingIntent: null, isSubmitting: false, lastResult: result }));
          return result;
        }

        const result: ContractWriteResult = { status: 'submitted', txHash };
        setState((prev) => ({ ...prev, pendingIntent: null, isSubmitting: false, lastResult: result }));
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Transaction failed.';
        const isRejected = /reject|denied|cancel/i.test(message);
        const result: ContractWriteResult = {
          status: isRejected ? 'rejected' : 'failed',
          error: message,
        };
        setState((prev) => ({ ...prev, pendingIntent: null, isSubmitting: false, lastResult: result }));
        return result;
      } finally {
        inFlightRef.current = false;
      }
    },
    [address, network, options, signTransaction],
  );

  const clearPendingIntent = useCallback(() => {
    setState((prev) => ({ ...prev, pendingIntent: null }));
  }, []);

  return {
    ...state,
    requestWrite,
    clearPendingIntent,
    intentsMatch,
  };
}
