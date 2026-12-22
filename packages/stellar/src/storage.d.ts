/**
 * Typed wrapper around localStorage for wallet data persistence
 */
type Schema = {
    walletId: string;
    walletAddress: string;
    walletNetwork: string;
    networkPassphrase: string;
};
declare class TypedStorage<T> {
    private readonly storage;
    constructor();
    get length(): number;
    key<U extends keyof T>(index: number): U;
    getItem<U extends keyof T>(key: U, retrievalMode?: "fail" | "raw" | "safe"): T[U] | null;
    setItem<U extends keyof T>(key: U, value: T[U]): void;
    removeItem<U extends keyof T>(key: U): void;
    clear(): void;
}
export declare const storage: TypedStorage<Schema>;
export {};
