import cache from './OnyxCache';
import createParamsCache from './paramsCache';
import type {ParamsCache} from './paramsCache';
import type {OnyxCollection} from './types';

type MemberPredicate<TMember, TParams extends readonly unknown[]> = (member: TMember, memberKey: string, ...params: TParams) => boolean;

type FilteredList<TMember> = {
    list: readonly TMember[];
    indexByKey: ReadonlyMap<string, number>;
};

type PredicateState<TMember, TParams extends readonly unknown[]> = {
    predicate: MemberPredicate<TMember, TParams>;
    params: TParams;
    passesByMember: WeakMap<WeakKey, {memberKey: string; passes: boolean}>;
    listsBySnapshot: WeakMap<WeakKey, FilteredList<TMember>>;
    lastList: FilteredList<TMember>;
};

const MAX_PARAMS_PER_PREDICATE = 8;

const EMPTY_LIST: FilteredList<never> = {list: Object.freeze([]), indexByKey: new Map()};

const statesByPredicate = new WeakMap<MemberPredicate<never, never>, ParamsCache<readonly unknown[], unknown>>();

function getState<TMember, TParams extends readonly unknown[]>(predicate: MemberPredicate<TMember, TParams>, params: TParams): PredicateState<TMember, TParams> {
    let states = statesByPredicate.get(predicate);
    if (!states) {
        states = createParamsCache(MAX_PARAMS_PER_PREDICATE);
        statesByPredicate.set(predicate, states);
    }
    let state = states.get(params);
    if (!state) {
        state = {predicate, params, passesByMember: new WeakMap(), listsBySnapshot: new WeakMap(), lastList: EMPTY_LIST} satisfies PredicateState<TMember, TParams>;
        states.add(params, state);
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- every state under this predicate was created for it above
    return state as PredicateState<TMember, TParams>;
}

function filterWithoutCache<TMember, TParams extends readonly unknown[]>(
    collection: NonNullable<OnyxCollection<TMember>>,
    predicate: MemberPredicate<TMember, TParams>,
    params: TParams,
): readonly TMember[] {
    const list: TMember[] = [];
    for (const memberKey of Object.keys(collection)) {
        const member = collection[memberKey];
        if (member !== undefined && predicate(member, memberKey, ...params)) {
            list.push(member);
        }
    }
    return Object.freeze(list);
}

function doesCachedMemberPass<TMember, TParams extends readonly unknown[]>(state: PredicateState<TMember, TParams>, member: TMember, memberKey: string): boolean {
    if (typeof member !== 'object' || member === null) {
        return state.predicate(member, memberKey, ...state.params);
    }
    const cached = state.passesByMember.get(member);
    if (cached?.memberKey === memberKey) {
        return cached.passes;
    }
    const passes = state.predicate(member, memberKey, ...state.params);
    state.passesByMember.set(member, {memberKey, passes});
    return passes;
}

function patchPreviousList<TMember, TParams extends readonly unknown[]>(
    state: PredicateState<TMember, TParams>,
    collection: NonNullable<OnyxCollection<TMember>>,
): FilteredList<TMember> | undefined {
    const changes = cache.getCollectionSnapshotChanges(collection);
    const previous = changes ? state.listsBySnapshot.get(changes.previous) : undefined;
    if (!changes?.isOrderKept || !previous) {
        return undefined;
    }

    let list: TMember[] | undefined;
    for (const memberKey of changes.changedKeys) {
        const member = collection[memberKey];
        const index = previous.indexByKey.get(memberKey);
        const wasInList = index !== undefined;
        const isInList = member !== undefined && doesCachedMemberPass(state, member, memberKey);

        if (!wasInList && !isInList) {
            continue;
        }
        const wouldShiftIndexes = !wasInList || !isInList;
        if (wouldShiftIndexes) {
            return undefined;
        }
        list ??= previous.list.slice();
        list[index] = member;
    }
    return list ? {list: Object.freeze(list), indexByKey: previous.indexByKey} : previous;
}

function isSameList<TMember>(list: readonly TMember[], previous: readonly TMember[]): boolean {
    return list.length === previous.length && list.every((member, index) => member === previous[index]);
}

function filterAllMembers<TMember, TParams extends readonly unknown[]>(state: PredicateState<TMember, TParams>, collection: NonNullable<OnyxCollection<TMember>>): FilteredList<TMember> {
    const list: TMember[] = [];
    const indexByKey = new Map<string, number>();
    for (const memberKey of Object.keys(collection)) {
        const member = collection[memberKey];
        if (member === undefined || !doesCachedMemberPass(state, member, memberKey)) {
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
    const state = getState(predicate, params);
    const cached = state.listsBySnapshot.get(collection);
    if (cached) {
        return cached.list;
    }
    if (!Object.isFrozen(collection)) {
        return filterWithoutCache(collection, predicate, params);
    }

    const filtered = patchPreviousList(state, collection) ?? filterAllMembers(state, collection);
    state.lastList = filtered;
    state.listsBySnapshot.set(collection, filtered);
    return filtered.list;
}

export default filterMembers;
export type {MemberPredicate};
