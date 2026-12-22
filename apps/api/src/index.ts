import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createLogger } from "./logger";

const logger = createLogger("api");

const STELLAR_NETWORKS = {
  testnet: {
    passphrase: "Test SDF Network ; September 2015",
    rpcHost: "soroban-testnet.stellar.org",
    horizonHost: "horizon-testnet.stellar.org",
  },
  mainnet: {
    passphrase: "Public Global Stellar Network ; September 2015",
    rpcHost: "soroban.stellar.org",
    horizonHost: "horizon.stellar.org",
  },
} as const;

type StellarNetworkName = keyof typeof STELLAR_NETWORKS;

interface StellarStartupConfig {
  network: string;
  networkPassphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  contractIds: Record<string, string>;
  manifestVersion?: string;
}

interface ValidationResult {
  ok: boolean;
  errors: string[];
  fingerprint: string;
  network?: StellarNetworkName;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isContractId(value: string): boolean {
  return /^C[A-Z2-7]{55}$/.test(value);
}

function resolveNetwork(name: string): StellarNetworkName | null {
  const normalized = name.trim().toLowerCase();
  if (normalized === "testnet" || normalized === "mainnet" || normalized === "public") {
    return normalized === "public" ? "mainnet" : normalized;
  }
  return null;
}

function validateStellarStartupConfig(config: StellarStartupConfig): ValidationResult {
  const errors: string[] = [];
  const network = resolveNetwork(config.network);

  if (!network) {
    errors.push(`Unsupported Stellar network: ${config.network || "<missing>"}`);
  } else {
    const expected = STELLAR_NETWORKS[network];
    if (config.networkPassphrase !== expected.passphrase) {
      errors.push(
        `Network passphrase does not match ${network} (expected "${expected.passphrase}")`,
      );
    }

    const rpcHost = hostOf(config.rpcUrl);
    if (!rpcHost) {
      errors.push("Stellar RPC URL is missing or invalid");
    } else if (rpcHost !== expected.rpcHost) {
      errors.push(`RPC endpoint host "${rpcHost}" does not match ${network} (expected "${expected.rpcHost}")`);
    }

    const horizonHost = hostOf(config.horizonUrl);
    if (!horizonHost) {
      errors.push("Stellar Horizon URL is missing or invalid");
    } else if (horizonHost !== expected.horizonHost) {
      errors.push(
        `Horizon endpoint host "${horizonHost}" does not match ${network} (expected "${expected.horizonHost}")`,
      );
    }
  }

  const contractEntries = Object.entries(config.contractIds ?? {});
  if (contractEntries.length === 0) {
    errors.push("No Stellar contract IDs configured");
  }
  for (const [key, value] of contractEntries) {
    if (!value || !isContractId(value)) {
      errors.push(`Contract ID for "${key}" is missing or invalid`);
    }
  }

  if (!config.manifestVersion || !/^\d+\.\d+\.\d+$/.test(config.manifestVersion)) {
    errors.push("Deployment manifest version is missing or invalid");
  }

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        network: config.network,
        networkPassphrase: config.networkPassphrase,
        rpcUrl: config.rpcUrl,
        horizonUrl: config.horizonUrl,
        contractIds: config.contractIds,
        manifestVersion: config.manifestVersion,
      }),
    )
    .digest("hex")
    .slice(0, 16);

  return { ok: errors.length === 0, errors, fingerprint, network: network ?? undefined };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const stellarConfig: StellarStartupConfig = {
    network: config.stellarNetwork,
    networkPassphrase: config.stellarNetworkPassphrase,
    rpcUrl: config.stellarRpcUrl,
    horizonUrl: config.stellarHorizonUrl,
    contractIds: config.stellarContractIds,
    manifestVersion: config.stellarManifestVersion,
  };

  const validation = validateStellarStartupConfig(stellarConfig);
  logger.info("stellar.config.fingerprint", {
    fingerprint: validation.fingerprint,
    network: validation.network ?? config.stellarNetwork,
  });

  if (!validation.ok) {
    for (const error of validation.errors) {
      logger.error("stellar.config.invalid", { error });
    }
    if (config.nodeEnv === "production") {
      logger.error("stellar.config.fatal", {
        message: "Refusing to start with invalid production Stellar configuration",
      });
      process.exit(1);
    }
    logger.warn("stellar.config.write_disabled", {
      message: "Write operations disabled due to invalid Stellar configuration",
    });
  }

  const app = createApp({
    config,
    stellarConfigFingerprint: validation.fingerprint,
    writeOperationsEnabled: validation.ok,
  });
  const server = createServer(app);
  const port = config.port;

  server.listen(port, () => {
    logger.info("api.listening", { port, writeOperationsEnabled: validation.ok });
  });
}

main().catch((error) => {
  logger.error("api.startup_failed", { error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
