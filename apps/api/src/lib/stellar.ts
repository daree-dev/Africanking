import { Keypair, TransactionBuilder, Networks, BASE_FEE, Account, Transaction } from '@stellar/stellar-sdk';

export interface WalletChallenge {
  /** Intended application / origin the signature is bound to. */
  audience: string;
  /** Stellar network passphrase the signature is bound to. */
  network: string;
  /** ISO-8601 timestamp when the challenge was issued. */
  issuedAt: string;
  /** ISO-8601 timestamp after which the challenge is no longer valid. */
  expiresAt: string;
  /** One-time nonce that must be consumed atomically on verification. */
  nonce: string;
  /** Stellar public key (G...) of the wallet being authenticated. */
  publicKey: string;
}

export interface WalletChallengeOptions {
  audience: string;
  network?: string;
  publicKey: string;
  ttlSeconds?: number;
  nonce?: string;
}

export const DEFAULT_CHALLENGE_TTL_SECONDS = 300;

export const SUPPORTED_NETWORKS: Record<string, string> = {
  public: Networks.PUBLIC,
  testnet: Networks.TESTNET,
  futurenet: Networks.FUTURENET,
};

/**
 * Build an unambiguous, domain-bound challenge message. Each field is emitted on
 * its own line with a fixed key so the signed payload cannot be reinterpreted
 * across environments or replayed.
 */
export function buildChallengeMessage(challenge: WalletChallenge): string {
  return [
    'Stellar Wallet Authentication',
    `audience: ${challenge.audience}`,
    `network: ${challenge.network}`,
    `publicKey: ${challenge.publicKey}`,
    `issuedAt: ${challenge.issuedAt}`,
    `expiresAt: ${challenge.expiresAt}`,
    `nonce: ${challenge.nonce}`,
  ].join('\n');
}

export function createWalletChallenge(options: WalletChallengeOptions): WalletChallenge {
  const network = options.network ?? Networks.TESTNET;
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_CHALLENGE_TTL_SECONDS;
  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + ttlSeconds * 1000);

  return {
    audience: options.audience,
    network,
    publicKey: options.publicKey,
    issuedAt: issuedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    nonce: options.nonce ?? generateNonce(),
  };
}

export function generateNonce(): string {
  const bytes = new Uint8Array(24);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export type ChallengeValidationError =
  | 'expired'
  | 'not-yet-valid'
  | 'wrong-network'
  | 'wrong-audience';

export interface ChallengeValidationResult {
  valid: boolean;
  error?: ChallengeValidationError;
}

/**
 * Validate a challenge against the expected audience and network before any
 * signature verification or side effects occur.
 */
export function validateWalletChallenge(
  challenge: WalletChallenge,
  expected: { audience: string; network: string; now?: Date },
): ChallengeValidationResult {
  const now = expected.now ?? new Date();
  const issuedAt = new Date(challenge.issuedAt);
  const expiresAt = new Date(challenge.expiresAt);

  if (Number.isNaN(issuedAt.getTime()) || Number.isNaN(expiresAt.getTime())) {
    return { valid: false, error: 'expired' };
  }
  if (challenge.network !== expected.network) {
    return { valid: false, error: 'wrong-network' };
  }
  if (challenge.audience !== expected.audience) {
    return { valid: false, error: 'wrong-audience' };
  }
  if (now.getTime() < issuedAt.getTime()) {
    return { valid: false, error: 'not-yet-valid' };
  }
  if (now.getTime() >= expiresAt.getTime()) {
    return { valid: false, error: 'expired' };
  }
  return { valid: true };
}

/**
 * Verify a wallet signature over the challenge message using the existing
 * Stellar SDK verification path. The message is signed as a Stellar transaction
 * envelope so the network passphrase is bound into the signature.
 */
export function verifyWalletSignature(
  challenge: WalletChallenge,
  signedXdr: string,
): boolean {
  try {
    const message = buildChallengeMessage(challenge);
    const keypair = Keypair.fromPublicKey(challenge.publicKey);
    const transaction = TransactionBuilder.fromXDR(signedXdr, challenge.network) as Transaction;

    if (!transaction) {
      return false;
    }

    const sourceAccount = transaction.source;
    if (sourceAccount !== challenge.publicKey) {
      return false;
    }

    const txHash = transaction.hash();
    const expectedHash = hashChallengeMessage(message, challenge.network);
    if (txHash.toString('hex') !== expectedHash) {
      return false;
    }

    return transaction.signatures.some((sig) => {
      try {
        return keypair.verify(txHash, sig.signature());
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function hashChallengeMessage(message: string, network: string): string {
  const account = new Account('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '0');
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: network,
  })
    .addMemo({ type: 'text', value: message } as never)
    .setTimeout(0)
    .build();
  return tx.hash().toString('hex');
}
