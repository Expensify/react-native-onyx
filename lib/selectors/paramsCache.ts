/** Holds one entry per params tuple and drops the least recently used one past `maxSize` */
type ParamsCache<TParams extends readonly unknown[], TEntry> = {
    /** Returns the entry for `params` and marks it as the most recently used one */
    get: (params: TParams) => TEntry | undefined;
    add: (params: TParams, entry: TEntry) => void;
};

function areParamsEqual(first: readonly unknown[], second: readonly unknown[]): boolean {
    return first.length === second.length && first.every((value, index) => Object.is(value, second[index]));
}

function createParamsCache<TParams extends readonly unknown[], TEntry>(maxSize: number): ParamsCache<TParams, TEntry> {
    const entries: Array<{params: TParams; entry: TEntry}> = [];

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
    };
}

export default createParamsCache;
