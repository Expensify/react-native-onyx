/** True when `a` and `b` hold the same keys. */
function hasSameKeys<TKey>(a: ReadonlyMap<TKey, unknown>, b: ReadonlyMap<TKey, unknown>): boolean {
    if (a.size !== b.size) {
        return false;
    }
    for (const key of a.keys()) {
        if (!b.has(key)) {
            return false;
        }
    }
    return true;
}

/** True when `value` is one of the map's values, compared with `===`. */
function containsValue(map: ReadonlyMap<unknown, unknown>, value: unknown): boolean {
    for (const mapValue of map.values()) {
        if (mapValue === value) {
            return true;
        }
    }
    return false;
}

export default {hasSameKeys, containsValue};
