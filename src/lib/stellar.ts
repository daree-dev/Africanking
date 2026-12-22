import { Networks, TransactionBuilder, Transaction, Keypair, Horizon, Contract, Address, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';

export type StellarNetworkConfig = {
  networkPassphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  contractId: string;
};

export type WalletNetworkCheck = {
  ok: boolean;
  expected: string;
  actual: string | null;
  reason?: string;
};

export type TransactionIntent = {
  cooperativeId: string;
  cooperativeName: string;
  operationType: 'assign_credits' | 'transfer_credits' | 'retire_credits' | string;
  energyAmount: string;
  targetContract: string;
  networkPassphrase: string;
  rpcUrl: string;
};

export type IntentConfirmation = {
  confirmed: boolean;
  intent: TransactionIntent;
  account: string;
  networkPassphrase: string;
};

export type SubmissionState = 'submitted' | 'confirmed' | 'failed' | 'timeout';

export type SubmissionResult = {
  state: SubmissionState;
  hash: string;
  ledger?: number;
  error?: string;
};

export const STELLAR_NETWORKS: Record<string, StellarNetworkConfig> = {
  testnet: {
    networkPassphrase: Networks.TESTNET,
    rpcUrl: 'https://soroban-testnet.stellar.org',
    horizonUrl: 'https://horizon-testnet.stellar.org',
    contractId: process.env.NEXT_PUBLIC_STELLAR_CONTRACT_ID ?? '',
  },
  mainnet: {
    networkPassphrase: Networks.PUBLIC,
    rpcUrl: 'https://soroban.stellar.org',
    horizonUrl: 'https://horizon.stellar.org',
    contractId: process.env.NEXT_PUBLIC_STELLAR_CONTRACT_ID ?? '',
  },
};

export function getConfiguredNetwork(): StellarNetworkConfig {
  const name = (process.env.NEXT_PUBLIC_STELLAR_NETWORK ?? 'testnet').toLowerCase();
  const config = STELLAR_NETWORKS[name];
  if (!config) {
    throw new Error(`Unsupported Stellar network: ${name}`);
  }
  return config;
}

export function checkWalletNetwork(
  walletNetworkPassphrase: string | null | undefined,
  config: StellarNetworkConfig = getConfiguredNetwork(),
): WalletNetworkCheck {
  if (!walletNetworkPassphrase) {
    return {
      ok: false,
      expected: config.networkPassphrase,
      actual: null,
      reason: 'Wallet did not report a network passphrase.',
    };
  }
  if (walletNetworkPassphrase !== config.networkPassphrase) {
    return {
      ok: false,
      expected: config.networkPassphrase,
      actual: walletNetworkPassphrase,
      reason: 'Connected wallet is on a different Stellar network than the application configuration.',
    };
  }
  return { ok: true, expected: config.networkPassphrase, actual: walletNetworkPassphrase };
}

export function buildIntentConfirmation(
  intent: TransactionIntent,
  account: string,
  walletNetworkPassphrase: string | null | undefined,
): IntentConfirmation {
  const networkCheck = checkWalletNetwork(walletNetworkPassphrase, {
    networkPassphrase: intent.networkPassphrase,
    rpcUrl: intent.rpcUrl,
    horizonUrl: '',
    contractId: intent.targetContract,
  });
  return {
    confirmed: networkCheck.ok && Boolean(account) && Boolean(intent.targetContract),
    intent,
    account,
    networkPassphrase: walletNetworkPassphrase ?? '',
  };
}

export function describeIntent(intent: TransactionIntent): string {
  return [
    `Cooperative: ${intent.cooperativeName} (${intent.cooperativeId})`,
    `Operation: ${intent.operationType}`,
    `Energy amount: ${intent.energyAmount}`,
    `Target contract: ${intent.targetContract}`,
    `Network: ${intent.networkPassphrase}`,
    `RPC: ${intent.rpcUrl}`,
  ].join('\n');
}

export function revalidateAfterWalletInteraction(
  expectedAccount: string,
  currentAccount: string | null | undefined,
  expectedNetworkPassphrase: string,
  currentNetworkPassphrase: string | null | undefined,
): { ok: boolean; reason?: string } {
  if (!currentAccount || currentAccount !== expectedAccount) {
    return { ok: false, reason: 'Wallet account changed during signing.' };
  }
  if (currentNetworkPassphrase !== expectedNetworkPassphrase) {
    return { ok: false, reason: 'Wallet network changed during signing.' };
  }
  return { ok: true };
}

export async function simulateAndSubmit(
  server: Horizon.Server,
  transaction: Transaction,
  config: StellarNetworkConfig,
  options: { timeoutMs?: number; pollIntervalMs?: number } = {},
): Promise<SubmissionResult> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const hash = transaction.hash().toString('hex');

  try {
    const submitted = await server.submitTransaction(transaction);
    if (submitted.successful) {
      return { state: 'confirmed', hash, ledger: submitted.ledger };
    }
    return { state: 'failed', hash, error: 'Transaction was not successful.' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const tx = await server.transactions().transaction(hash).call();
        if (tx.successful) {
          return { state: 'confirmed', hash, ledger: tx.ledger };
        }
        return { state: 'failed', hash, error: 'Transaction failed on ledger.' };
      } catch {
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }
    }
    return { state: 'timeout', hash, error: message };
  }
}

export function buildContractInvocation(
  sourceAccount: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  networkPassphrase: string,
  fee = '100000',
): Transaction {
  const contract = new Contract(contractId);
  const operation = contract.call(method, ...args);
  return new TransactionBuilder(sourceAccount, {
    fee,
    networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(30)
    .build();
}

export function encodeAddress(address: string): xdr.ScVal {
  return Address.fromString(address).toScVal();
}

export function encodeAmount(amount: string): xdr.ScVal {
  return nativeToScVal(amount, { type: 'i128' });
}

export function decodeResult(value: xdr.ScVal): unknown {
  return scValToNative(value);
}

export function keypairFromSecret(secret: string): Keypair {
  return Keypair.fromSecret(secret);
}
