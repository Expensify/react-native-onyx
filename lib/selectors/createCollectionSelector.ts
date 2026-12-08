import cache from '../OnyxCache';
import type {OnyxCollection, OnyxEntry} from '../types';
import createParamsCache from './paramsCache';

/** Marks a state whose last update threw partway. It never equals a real snapshot, so the next call rebuilds every member. */
const UNKNOWN_SOURCE = Object.freeze({});

type CollectionSelectorState<TMember, TMemberResult, TResult> = {
    source: OnyxCollection<TMember>;
    memberResults: Map<string, TMemberResult>;
    result: TResult;
};

/**
 * A selector over an Onyx collection that every subscriber shares and that recomputes only the members a write
 * changed. Onyx records which members each new collection snapshot changed, so a write costs work for those members
 * only, instead of the full per-member work a plain selector repeats in every subscriber.
 *
 * Params are compared with `Object.is`, so pass primitives. `selectMember` and `combine` must be pure: anything they
 * read besides their arguments is not part of the cache key.
 *
 * Each params tuple keeps its own state, and only `maxSize` of them are kept. When more subscribers with different
 * params are mounted than `maxSize`, they evict each other and every call rebuilds all members, which costs more
 * than a plain selector. Set `maxSize` to the number of params tuples mounted at once.
 */
function createCollectionSelector<TMember, TParams extends readonly unknown[], TMemberResult, TResult>({
    selectMember,
    combine,
    maxSize = 1,
}: {
    /** The part of the result that depends on one member. It runs again only when that member changes. */
    selectMember: (member: OnyxEntry<TMember>, ...params: TParams) => TMemberResult;

    /** Builds the result from every member's part, keyed by member key in snapshot order. Runs only when a part changed. */
    combine: (memberResults: ReadonlyMap<string, TMemberResult>) => TResult;

    /** How many params tuples stay cached; the least recently used one is dropped first. Defaults to 1. */
    maxSize?: number;
}): (source: OnyxCollection<TMember>, ...params: TParams) => TResult {
    const states = createParamsCache<TParams, CollectionSelectorState<TMember, TMemberResult, TResult>>(maxSize);

    function buildMemberResults(source: OnyxCollection<TMember>, params: TParams): Map<string, TMemberResult> {
        const memberResults = new Map<string, TMemberResult>();
        const members = source ?? {};
        for (const key of Object.keys(members)) {
            memberResults.set(key, selectMember(members[key], ...params));
        }
        return memberResults;
    }

    function getChangedKeys(previousSource: OnyxCollection<TMember>, source: OnyxCollection<TMember>, memberResults: Map<string, TMemberResult>): readonly string[] {
        const changes = cache.getCollectionSnapshotChanges(source);
        if (changes && changes.previous === previousSource) {
            return changes.changedKeys;
        }

        // Onyx has no record of what changed since `previousSource`, e.g. after a remount, so walk every member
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

        if (Object.is(state.source, source)) {
            return state.result;
        }

        const previousSource = state.source;
        let memberResults = state.memberResults;
        // A throw from `selectMember` or `combine` below then leaves a state that rebuilds instead of a stale result
        state.source = UNKNOWN_SOURCE;
        state.memberResults = new Map();

        const members = source ?? {};
        let hasChangedResult = false;
        let hasAddedKeys = false;
        for (const key of getChangedKeys(previousSource, source, memberResults)) {
            if (!(key in members)) {
                hasChangedResult = memberResults.delete(key) || hasChangedResult;
                continue;
            }
            const memberResult = selectMember(members[key], ...params);
            if (!memberResults.has(key)) {
                hasAddedKeys = true;
            } else if (Object.is(memberResults.get(key), memberResult)) {
                continue;
            }
            memberResults.set(key, memberResult);
            hasChangedResult = true;
        }

        // A Map appends new keys, so after an addition it is rebuilt in snapshot order for `combine`
        if (hasAddedKeys) {
            const resultsByKey = Object.fromEntries(memberResults);
            memberResults = new Map(Object.keys(members).map((key) => [key, resultsByKey[key]]));
        }

        if (hasChangedResult) {
            state.result = combine(memberResults);
        }
        state.source = source;
        state.memberResults = memberResults;
        return state.result;
    };
}

export default createCollectionSelector;
