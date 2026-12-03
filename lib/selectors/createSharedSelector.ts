import {deepEqual} from 'fast-equals';
import createParamsCache from './paramsCache';
import {registerSelectorCache} from './selectorCacheRegistry';

type SharedSelectorOptions<TResult> = {
    /** How many params tuples stay cached; the least recently used one is dropped first. Defaults to 1. */
    maxSize?: number;

    /**
     * Whether a result computed from a new source can be swapped for the previous one, which keeps its reference
     * stable for every subscriber. Defaults to deep equality. Pass `false` when no consumer compares the result.
     */
    isEqual?: ((previous: TResult, next: TResult) => boolean) | false;
};

type SharedSelectorEntry<TSource, TResult> = {
    source: TSource;
    result: TResult;
};

/**
 * Shares one result of `compute` between every `useOnyx` instance and across remounts. `useOnyx` keeps a selector's
 * result per hook instance, so N subscribers of a key otherwise run the same computation N times per write.
 *
 * `source` must be a value Onyx handed out: it is compared by reference, which is safe only because Onyx gives a
 * changed value a new reference. `compute` must be pure: anything it reads besides its arguments is not part of the
 * cache key.
 */
function createSharedSelector<TSource, TParams extends readonly unknown[], TResult>(
    compute: (source: TSource, ...params: TParams) => TResult,
    {maxSize = 1, isEqual = deepEqual}: SharedSelectorOptions<TResult> = {},
): (source: TSource, ...params: TParams) => TResult {
    const entries = createParamsCache<TParams, SharedSelectorEntry<TSource, TResult>>(maxSize);
    registerSelectorCache(entries.clear);

    return (source, ...params) => {
        const entry = entries.get(params);
        if (entry && Object.is(entry.source, source)) {
            return entry.result;
        }

        const result = compute(source, ...params);
        if (!entry) {
            entries.add(params, {source, result});
            return result;
        }

        entry.source = source;
        if (!isEqual || !isEqual(entry.result, result)) {
            entry.result = result;
        }
        return entry.result;
    };
}

export default createSharedSelector;
export type {SharedSelectorOptions};
