import cache from '../OnyxCache';
import type {OnyxCollection, OnyxEntry} from '../types';
import createParamsCache from './paramsCache';
import {registerSelectorCache} from './selectorCacheRegistry';

type CollectionSelectorOptions<TMember, TParams extends readonly unknown[], TMemberResult, TResult> = {
    /** The part of the result that depends on one member. It runs again only when that member changes. */
    selectMember: (member: OnyxEntry<TMember>, ...params: TParams) => TMemberResult;

    /** Builds the result from every member's part, keyed by member key in snapshot order. Runs only when a part changed. */
    combine: (memberResults: ReadonlyMap<string, TMemberResult>) => TResult;

    /** How many params tuples stay cached; the least recently used one is dropped first. Defaults to 1. */
    maxSize?: number;
};

type CollectionSelectorState<TMember, TMemberResult, TResult> = {
    source: OnyxCollection<TMember>;
    memberResults: Map<string, TMemberResult>;
    result: TResult;
};

/** A `combine` for yes/no questions: whether any member's part is true */
function hasAnyTrueMemberResult(memberResults: ReadonlyMap<string, boolean>): boolean {
    for (const memberResult of memberResults.values()) {
        if (memberResult) {
            return true;
        }
    }
    return false;
}

/**
 * A selector over an Onyx collection that every subscriber shares and that recomputes only the members a write
 * changed. Onyx records which members each new collection snapshot changed, so a write costs work for those members
 * only, instead of the full per-member work a plain selector repeats in every subscriber.
 *
 * Params are compared with `Object.is`, so pass primitives. `selectMember` and `combine` must be pure: anything they
 * read besides their arguments is not part of the cache key.
 */
function createCollectionSelector<TMember, TParams extends readonly unknown[], TMemberResult, TResult>({
    selectMember,
    combine,
    maxSize = 1,
}: CollectionSelectorOptions<TMember, TParams, TMemberResult, TResult>): (source: OnyxCollection<TMember>, ...params: TParams) => TResult {
    const states = createParamsCache<TParams, CollectionSelectorState<TMember, TMemberResult, TResult>>(maxSize);
    registerSelectorCache(states.clear);

    function buildMemberResults(source: OnyxCollection<TMember>, params: TParams): Map<string, TMemberResult> {
        const memberResults = new Map<string, TMemberResult>();
        const members = source ?? {};
        for (const key of Object.keys(members)) {
            memberResults.set(key, selectMember(members[key], ...params));
        }
        return memberResults;
    }

    /** Recomputes the parts of `keys` against `source` and returns whether a part changed and whether keys came or went */
    function updateMemberResults(
        memberResults: Map<string, TMemberResult>,
        source: OnyxCollection<TMember>,
        keys: Iterable<string>,
        params: TParams,
    ): {hasChangedResult: boolean; hasChangedKeys: boolean} {
        const members = source ?? {};
        let hasChangedResult = false;
        let hasChangedKeys = false;

        for (const key of keys) {
            if (!(key in members)) {
                if (memberResults.delete(key)) {
                    hasChangedResult = true;
                    hasChangedKeys = true;
                }
                continue;
            }
            const memberResult = selectMember(members[key], ...params);
            if (!memberResults.has(key)) {
                hasChangedKeys = true;
            } else if (Object.is(memberResults.get(key), memberResult)) {
                continue;
            }
            memberResults.set(key, memberResult);
            hasChangedResult = true;
        }
        return {hasChangedResult, hasChangedKeys};
    }

    /** Walks every member when Onyx has no record of what changed since `previousSource`, e.g. after a remount */
    function getChangedKeys(previousSource: OnyxCollection<TMember>, source: OnyxCollection<TMember>, memberResults: Map<string, TMemberResult>): readonly string[] {
        const changes = cache.getCollectionSnapshotChanges(source);
        if (changes && changes.previous === previousSource) {
            return changes.changedKeys;
        }

        const previousMembers = previousSource ?? {};
        const members = source ?? {};
        const changedKeys: string[] = [];
        const keys = Object.keys(members);
        let addedKeyCount = 0;
        for (const key of keys) {
            if (!memberResults.has(key)) {
                addedKeyCount++;
                changedKeys.push(key);
            } else if (members[key] !== previousMembers[key]) {
                changedKeys.push(key);
            }
        }
        // Skips the second walk on the common write that only changes or adds members
        if (memberResults.size + addedKeyCount > keys.length) {
            for (const key of memberResults.keys()) {
                if (!(key in members)) {
                    changedKeys.push(key);
                }
            }
        }
        return changedKeys;
    }

    /** Restores snapshot order after members came or went, so `combine` sees the same order as a fresh build */
    function orderLikeSource(memberResults: Map<string, TMemberResult>, source: OnyxCollection<TMember>): Map<string, TMemberResult> {
        const positions = new Map<string, number>();
        for (const key of Object.keys(source ?? {})) {
            positions.set(key, positions.size);
        }
        return new Map([...memberResults].sort(([firstKey], [secondKey]) => (positions.get(firstKey) ?? 0) - (positions.get(secondKey) ?? 0)));
    }

    return (source, ...params) => {
        // Onyx freezes every collection snapshot it hands out. Any other object can still be changed by its owner
        // after the call while keeping its reference, so it is never cached.
        if (source && !Object.isFrozen(source)) {
            return combine(buildMemberResults(source, params));
        }

        const state = states.get(params);
        if (!state) {
            const memberResults = buildMemberResults(source, params);
            const result = combine(memberResults);
            states.add(params, {source, memberResults, result});
            return result;
        }

        if (state.source === source) {
            return state.result;
        }

        const changedKeys = getChangedKeys(state.source, source, state.memberResults);
        const {hasChangedResult, hasChangedKeys} = updateMemberResults(state.memberResults, source, changedKeys, params);
        state.source = source;
        if (hasChangedKeys) {
            state.memberResults = orderLikeSource(state.memberResults, source);
        }
        if (hasChangedResult) {
            state.result = combine(state.memberResults);
        }
        return state.result;
    };
}

export default createCollectionSelector;
export {hasAnyTrueMemberResult};
export type {CollectionSelectorOptions};
