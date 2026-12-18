type ParamsCache<TParams extends readonly unknown[], TEntry> = {
    get: (params: TParams) => TEntry | undefined;
    add: (params: TParams, entry: TEntry) => void;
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
    const entries: Array<{params: TParams; entry: TEntry}> = [];

    return {
        get: (params) => {
            const mostRecent = entries.at(0);
            if (mostRecent && areParamsEqual(mostRecent.params, params)) {
                return mostRecent.entry;
            }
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
export type {ParamsCache};
