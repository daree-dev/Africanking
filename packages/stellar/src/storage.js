/**
 * Typed wrapper around localStorage for wallet data persistence
 */
class TypedStorage {
    constructor() {
        this.storage = typeof window !== "undefined" ? localStorage : null;
    }
    get length() {
        return this.storage?.length ?? 0;
    }
    key(index) {
        return this.storage?.key(index);
    }
    getItem(key, retrievalMode = "fail") {
        const item = this.storage?.getItem(key.toString());
        if (item == null) {
            return item;
        }
        try {
            return JSON.parse(item);
        }
        catch (error) {
            switch (retrievalMode) {
                case "safe":
                    return null;
                case "raw":
                    return item;
                default:
                    throw error;
            }
        }
    }
    setItem(key, value) {
        this.storage?.setItem(key.toString(), JSON.stringify(value));
    }
    removeItem(key) {
        this.storage?.removeItem(key.toString());
    }
    clear() {
        this.storage?.clear();
    }
}
export const storage = new TypedStorage();
