/**
 * Holds one entry per params tuple and drops the least recently used one past `maxSize`. Params are compared with
 * `Object.is`, so selectors take primitives, not objects or closures.
 */
type ParamsCache<TParams extends readonly unknown[], TEntry> = {
    /** Returns the entry for `params` and marks it as the most recently used one */
    get: (params: TParams) => TEntry | undefined;
    add: (params: TParams, entry: TEntry) => void;
    clear: () => void;
};

function areParamsEqual(first: readonly unknown[], second: readonly unknown[]): boolean {
    if (first.length !== second.length) {
        return false;
    }
    for (let index = 0; index < first.length; index++) {
        if (!Object.is(first[index], second[index])) {
            return false;
        }
    }
    return true;
}

function createParamsCache<TParams extends readonly unknown[], TEntry>(maxSize: number): ParamsCache<TParams, TEntry> {
    let entries: Array<{params: TParams; entry: TEntry}> = [];

    return {
        get: (params) => {
            const index = entries.findIndex((candidate) => areParamsEqual(candidate.params, params));
            if (index === -1) {
                return undefined;
            }
            const found = entries[index];
            if (index > 0) {
                entries.splice(index, 1);
                entries.unshift(found);
            }
            return found.entry;
        },
        add: (params, entry) => {
            entries.unshift({params, entry});
            if (entries.length > maxSize) {
                entries.pop();
            }
        },
        clear: () => {
            entries = [];
        },
    };
}

export default createParamsCache;
export type {ParamsCache};
