/**
 * Single validated Stellar network configuration used by the web app.
 *
 * Horizon (payment history) and Soroban RPC (contract events) endpoints are
 * always derived from the same validated network entry so the activity model
 * can never mix data from two different networks.
 */

export type StellarNetworkId = "public" | "testnet" | "futurenet" | "custom";

export interface StellarNetworkConfig {
  id: StellarNetworkId;
  label: string;
  /** Network passphrase used for transaction signing and verification. */
  networkPassphrase: string;
  /** Horizon base URL for payment history. */
  horizonUrl: string;
  /** Soroban RPC base URL for contract events and simulation. */
  rpcUrl: string;
  /** Whether contract event history is supported on this network. */
  supportsContractEvents: boolean;
}

const KNOWN_NETWORKS: Record<Exclude<StellarNetworkId, "custom">, StellarNetworkConfig> = {
  public: {
    id: "public",
    label: "Stellar Public Network",
    networkPassphrase: "Public Global Stellar Network ; September 2015",
    horizonUrl: "https://horizon.stellar.org",
    rpcUrl: "https://mainnet.sorobanrpc.com",
    supportsContractEvents: true,
  },
  testnet: {
    id: "testnet",
    label: "Stellar Testnet",
    networkPassphrase: "Test SDF Network ; September 2015",
    horizonUrl: "https://horizon-testnet.stellar.org",
    rpcUrl: "https://soroban-testnet.stellar.org",
    supportsContractEvents: true,
  },
  futurenet: {
    id: "futurenet",
    label: "Stellar Futurenet",
    networkPassphrase: "Test SDF Future Network ; October 2022",
    horizonUrl: "https://horizon-futurenet.stellar.org",
    rpcUrl: "https://rpc-futurenet.stellar.org",
    supportsContractEvents: true,
  },
};

function isValidHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Resolve and validate a network configuration. Custom networks must provide
 * an explicit passphrase, Horizon URL, and RPC URL; invalid input throws so
 * callers never silently fall back to a mismatched network.
 */
export function resolveStellarNetwork(
  id: StellarNetworkId,
  overrides?: Partial<Pick<StellarNetworkConfig, "networkPassphrase" | "horizonUrl" | "rpcUrl" | "label">>,
): StellarNetworkConfig {
  if (id !== "custom") {
    const base = KNOWN_NETWORKS[id];
    return overrides ? { ...base, ...overrides } : base;
  }

  const networkPassphrase = overrides?.networkPassphrase?.trim();
  const horizonUrl = overrides?.horizonUrl?.trim();
  const rpcUrl = overrides?.rpcUrl?.trim();

  if (!networkPassphrase) {
    throw new Error("Custom Stellar network requires a network passphrase.");
  }
  if (!horizonUrl || !isValidHttpUrl(horizonUrl)) {
    throw new Error("Custom Stellar network requires a valid Horizon URL.");
  }
  if (!rpcUrl || !isValidHttpUrl(rpcUrl)) {
    throw new Error("Custom Stellar network requires a valid RPC URL.");
  }

  return {
    id: "custom",
    label: overrides?.label?.trim() || "Custom Stellar Network",
    networkPassphrase,
    horizonUrl,
    rpcUrl,
    supportsContractEvents: true,
  };
}

/**
 * Validate that a network configuration is internally consistent before it is
 * used to fetch activity. Returns the config when valid, otherwise throws.
 */
export function assertValidNetworkConfig(config: StellarNetworkConfig): StellarNetworkConfig {
  if (!config.networkPassphrase?.trim()) {
    throw new Error("Stellar network configuration is missing a network passphrase.");
  }
  if (!isValidHttpUrl(config.horizonUrl)) {
    throw new Error("Stellar network configuration has an invalid Horizon URL.");
  }
  if (!isValidHttpUrl(config.rpcUrl)) {
    throw new Error("Stellar network configuration has an invalid RPC URL.");
  }
  return config;
}
