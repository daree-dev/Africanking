export type NetworkType = "mainnet" | "testnet" | "futurenet" | "custom";
export interface Network {
    id: NetworkType;
    label: string;
    passphrase: string;
    rpcUrl: string;
    horizonUrl: string;
}
export declare const stellarNetwork: "PUBLIC" | "FUTURENET" | "TESTNET" | "LOCAL";
export declare const networkPassphrase: string;
export declare const rpcUrl: string;
export declare const horizonUrl: string;
export declare const network: Network;
export declare function getHorizonHost(mode: string): string;
export declare function getRpcHost(mode: string): string;
