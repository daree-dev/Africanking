import { Horizon } from "@stellar/stellar-sdk";
export interface LiveWalletInfo {
    address: string | null;
    network: string | null;
    networkPassphrase: string | null;
}
/**
 * Ask the wallet extension directly for its current account and network,
 * bypassing cached localStorage state. Used to revalidate around signing.
 */
export declare const getLiveWalletInfo: () => Promise<LiveWalletInfo>;
export type MappedBalances = Record<string, Horizon.HorizonApi.BalanceLine>;
export interface ConnectResult {
    address: string;
    network: string;
    networkPassphrase: string;
}
export declare const connectWallet: () => Promise<ConnectResult | null>;
export declare const disconnectWallet: () => Promise<void>;
export declare const fetchBalances: (address: string) => Promise<MappedBalances>;
export declare const wallet: () => StellarWalletsKit;
