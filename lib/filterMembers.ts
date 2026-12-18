import cache from './OnyxCache';
import createParamsCache from './paramsCache';
import type {ParamsCache} from './paramsCache';
import type {OnyxCollection} from './types';

type MemberPredicate<TMember, TParams extends readonly unknown[]> = (member: TMember, memberKey: string, ...params: TParams) => boolean;

type FilteredList<TMember> = {
    list: readonly TMember[];
    indexByKey: ReadonlyMap<string, number>;
};

type PredicateState<TMember> = {
    passes: WeakMap<WeakKey, {memberKey: string; pass: boolean}>;
    lists: WeakMap<WeakKey, FilteredList<TMember>>;
    lastList: FilteredList<TMember>;
};

const MAX_PARAMS_PER_PREDICATE = 8;

const EMPTY_LIST: FilteredList<never> = {list: Object.freeze([]), indexByKey: new Map()};

const statesByPredicate = new WeakMap<MemberPredicate<never, never>, ParamsCache<readonly unknown[], PredicateState<unknown>>>();

function getState<TMember>(predicate: MemberPredicate<never, never>, params: readonly unknown[]): PredicateState<TMember> {
    let states = statesByPredicate.get(predicate);
    if (!states) {
        states = createParamsCache(MAX_PARAMS_PER_PREDICATE);
        statesByPredicate.set(predicate, states);
    }
    let state = states.get(params);
    if (!state) {
        state = {passes: new WeakMap(), lists: new WeakMap(), lastList: EMPTY_LIST};
        states.add(params, state);
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- every state under this predicate holds its members
    return state as PredicateState<TMember>;
}

function doesPass<TMember, TParams extends readonly unknown[]>(
    state: PredicateState<TMember>,
    member: TMember,
    memberKey: string,
    predicate: MemberPredicate<TMember, TParams>,
    params: TParams,
): boolean {
    if (typeof member !== 'object' || member === null) {
        return predicate(member, memberKey, ...params);
    }
    const cached = state.passes.get(member);
    if (cached?.memberKey === memberKey) {
        return cached.pass;
    }
    const pass = predicate(member, memberKey, ...params);
    state.passes.set(member, {memberKey, pass});
    return pass;
}

function isSameList<TMember>(list: readonly TMember[], previous: readonly TMember[]): boolean {
    return list.length === previous.length && list.every((member, index) => member === previous[index]);
}

function patchPreviousList<TMember, TParams extends readonly unknown[]>(
    state: PredicateState<TMember>,
    collection: NonNullable<OnyxCollection<TMember>>,
    predicate: MemberPredicate<TMember, TParams>,
    params: TParams,
): FilteredList<TMember> | undefined {
    const changes = cache.getCollectionSnapshotChanges(collection);
    const previous = changes ? state.lists.get(changes.previous) : undefined;
    if (!changes || !previous) {
        return undefined;
    }

    let list: TMember[] | undefined;
    for (const memberKey of changes.changedKeys) {
        const member = collection[memberKey];
        const pass = member !== undefined && doesPass(state, member, memberKey, predicate, params);
        const index = previous.indexByKey.get(memberKey);
        if (index === undefined) {
            if (pass) {
                return undefined;
            }
            continue;
        }
        if (!pass || member === undefined) {
            return undefined;
        }
        list ??= previous.list.slice();
        list[index] = member;
    }
    return list ? {list: Object.freeze(list), indexByKey: previous.indexByKey} : previous;
}

function filterAllMembers<TMember, TParams extends readonly unknown[]>(
    state: PredicateState<TMember>,
    collection: NonNullable<OnyxCollection<TMember>>,
    predicate: MemberPredicate<TMember, TParams>,
    params: TParams,
): FilteredList<TMember> {
    const list: TMember[] = [];
    const indexByKey = new Map<string, number>();
    for (const memberKey of Object.keys(collection)) {
        const member = collection[memberKey];
        if (member === undefined || !doesPass(state, member, memberKey, predicate, params)) {
            continue;
        }
        indexByKey.set(memberKey, list.length);
        list.push(member);
    }

    if (list.length === 0) {
        return EMPTY_LIST;
    }
    if (isSameList(list, state.lastList.list)) {
        return state.lastList;
    }
    return {list: Object.freeze(list), indexByKey};
}

function filterMembers<TMember, TParams extends readonly unknown[]>(
    collection: OnyxCollection<TMember>,
    predicate: MemberPredicate<TMember, TParams>,
    ...params: TParams
): readonly TMember[] {
    if (!collection) {
        return EMPTY_LIST.list;
    }

    // The cache lookup goes first: Object.isFrozen walks every key of a large collection, so only a miss pays for it
    const state = getState<TMember>(predicate, params);
    const cached = state.lists.get(collection);
    if (cached) {
        return cached.list;
    }
    if (!Object.isFrozen(collection)) {
        return Object.keys(collection).flatMap((memberKey) => {
            const member = collection[memberKey];
            return member !== undefined && predicate(member, memberKey, ...params) ? [member] : [];
        });
    }

    const filtered = patchPreviousList(state, collection, predicate, params) ?? filterAllMembers(state, collection, predicate, params);
    state.lastList = filtered;
    state.lists.set(collection, filtered);
    return filtered.list;
}

export default filterMembers;
export type {MemberPredicate};
