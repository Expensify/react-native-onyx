import type {CollectionKeyBase, KeyValueMapping, OnyxKey} from './types';

import * as Logger from './Logger';

type GroupKey = string | number | null | undefined;

type IndexConfig<TKey extends CollectionKeyBase = CollectionKeyBase> = {
    /** The collection whose members are grouped. */
    sourceCollection: TKey;

    /** Returns the group a source member belongs to, or nothing when the member belongs to no group. */
    getGroupKey: (value: NonNullable<KeyValueMapping[TKey]>, memberID: string) => GroupKey;
};

/**
 * Index collection key mapped to its config. Each group is read as the member `${indexKey}${groupKey}`.
 * The union over every collection key lets `sourceCollection` decide the type `getGroupKey` receives.
 */
type IndexConfigs = Partial<Record<OnyxKey, {[TKey in CollectionKeyBase]: IndexConfig<TKey>}[CollectionKeyBase]>>;

/** A method signature, so a `getGroupKey` typed for one collection is accepted where the value type is not known. */
type GetGroupKey = {
    bivarianceHack(value: unknown, memberID: string): GroupKey;
}['bivarianceHack'];

type IndexSnapshot = Readonly<Record<OnyxKey, readonly string[]>>;

type IndexState = {
    indexKey: OnyxKey;
    sourceCollection: OnyxKey;
    getGroupKey: GetGroupKey;

    /** Group member key mapped to the IDs of the source members in that group. */
    groups: Map<OnyxKey, readonly string[]>;

    /** The whole index as one frozen object, built on the first read after a change. */
    snapshot: IndexSnapshot | undefined;
};

type GroupChange = {
    added: string[];
    removed: Set<string> | null;
};

type ReadSourceValue = (key: OnyxKey) => unknown;
type GetSourceKeys = (collectionKey: OnyxKey) => Iterable<OnyxKey> | undefined;

let indexStates: IndexState[] = [];
let indexStatesByKey = new Map<OnyxKey, IndexState>();
let indexesBySource = new Map<OnyxKey, IndexState[]>();

/** Per source collection, the members written since the last flush with the value each had before its first write. */
let pendingSourceKeys = new Map<OnyxKey, Map<OnyxKey, unknown>>();

/** Source collections whose indexes are built from scratch on the next flush. */
let collectionsToRebuild = new Set<OnyxKey>();
let hasPending = false;
let changedGroupKeys = new Map<OnyxKey, Set<OnyxKey>>();

function init(configs: IndexConfigs): void {
    indexStates = [];
    indexStatesByKey = new Map();
    indexesBySource = new Map();
    pendingSourceKeys = new Map();
    collectionsToRebuild = new Set();
    hasPending = false;
    changedGroupKeys = new Map();

    const indexKeys = Object.keys(configs);
    for (const indexKey of indexKeys) {
        const config = configs[indexKey];
        if (!config) {
            continue;
        }
        const {sourceCollection, getGroupKey} = config;
        if (indexKeys.includes(sourceCollection)) {
            throw new Error(`Onyx index '${indexKey}' cannot use another index as its source.`);
        }
        const state: IndexState = {indexKey, sourceCollection, getGroupKey, groups: new Map(), snapshot: undefined};
        indexStates.push(state);
        indexStatesByKey.set(indexKey, state);
        const states = indexesBySource.get(sourceCollection);
        if (states) {
            states.push(state);
        } else {
            indexesBySource.set(sourceCollection, [state]);
        }
    }
}

function getIndexKeys(): OnyxKey[] {
    return indexStates.map((state) => state.indexKey);
}

function hasIndexes(): boolean {
    return indexStates.length > 0;
}

function isIndexCollection(key: OnyxKey): boolean {
    return indexStatesByKey.has(key);
}

function isIndexKey(key: OnyxKey): boolean {
    for (const state of indexStates) {
        if (key.startsWith(state.indexKey)) {
            return true;
        }
    }
    return false;
}

function isSourceCollection(collectionKey: OnyxKey): boolean {
    return indexesBySource.has(collectionKey);
}

/** Records a source member that is about to change, with its current value. The groups are updated on the next flush. */
function markSourceKeyChanged(collectionKey: OnyxKey, key: OnyxKey, previousValue: unknown): void {
    if (collectionsToRebuild.has(collectionKey)) {
        return;
    }
    let keys = pendingSourceKeys.get(collectionKey);
    if (!keys) {
        keys = new Map();
        pendingSourceKeys.set(collectionKey, keys);
    }
    if (!keys.has(key)) {
        keys.set(key, previousValue);
    }
    hasPending = true;
}

/** Schedules a build from scratch, for a bulk load where recording every member would cost more than one scan. */
function markCollectionForRebuild(collectionKey: OnyxKey): void {
    if (!indexesBySource.has(collectionKey)) {
        return;
    }
    collectionsToRebuild.add(collectionKey);
    pendingSourceKeys.delete(collectionKey);
    hasPending = true;
}

function hasPendingChanges(): boolean {
    return hasPending;
}

/** True when members were written one by one since the last flush, so subscribers may have to be notified. */
function hasPendingMemberChanges(): boolean {
    return pendingSourceKeys.size > 0;
}

function resolveGroup(state: IndexState, value: unknown, memberID: string): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    try {
        const group = state.getGroupKey(value, memberID);
        return group === undefined || group === null || group === '' ? undefined : String(group);
    } catch (error) {
        Logger.logAlert(`[OnyxIndexes] getGroupKey of '${state.indexKey}' threw: ${String(error)}`);
        return undefined;
    }
}

function getGroupChange(changes: Map<string, GroupChange>, group: string): GroupChange {
    let change = changes.get(group);
    if (!change) {
        change = {added: [], removed: null};
        changes.set(group, change);
    }
    return change;
}

/** Groups every member of the collection in one pass. Nobody is notified: this runs for the silent load in `Onyx.init`. */
function rebuild(collectionKey: OnyxKey, states: IndexState[], readSourceValue: ReadSourceValue, getSourceKeys: GetSourceKeys): void {
    const memberIDsByGroup = states.map(() => new Map<string, string[]>());
    const sourceKeys = getSourceKeys(collectionKey);
    if (sourceKeys) {
        for (const sourceKey of sourceKeys) {
            const value = readSourceValue(sourceKey);
            if (value === undefined || value === null) {
                continue;
            }
            const memberID = sourceKey.slice(collectionKey.length);
            for (let i = 0; i < states.length; i++) {
                const group = resolveGroup(states[i], value, memberID);
                if (group === undefined) {
                    continue;
                }
                const memberIDs = memberIDsByGroup[i].get(group);
                if (memberIDs) {
                    memberIDs.push(memberID);
                } else {
                    memberIDsByGroup[i].set(group, [memberID]);
                }
            }
        }
    }
    for (let i = 0; i < states.length; i++) {
        const state = states[i];
        const groups = new Map<OnyxKey, readonly string[]>();
        for (const [group, memberIDs] of memberIDsByGroup[i]) {
            groups.set(`${state.indexKey}${group}`, Object.freeze(memberIDs));
        }
        state.groups = groups;
        state.snapshot = undefined;
    }
}

/**
 * Applies the recorded source changes. A member's old group comes from the value it had before the write,
 * so the only state an index keeps is its groups.
 */
function flush(readSourceValue: ReadSourceValue, getSourceKeys: GetSourceKeys): void {
    if (!hasPending) {
        return;
    }
    const toRebuild = collectionsToRebuild;
    const pending = pendingSourceKeys;
    collectionsToRebuild = new Set();
    pendingSourceKeys = new Map();
    hasPending = false;

    for (const collectionKey of toRebuild) {
        const states = indexesBySource.get(collectionKey);
        if (states) {
            rebuild(collectionKey, states, readSourceValue, getSourceKeys);
        }
    }

    for (const [collectionKey, sourceKeys] of pending) {
        const states = indexesBySource.get(collectionKey);
        if (!states) {
            continue;
        }
        for (const state of states) {
            const changes = new Map<string, GroupChange>();
            for (const [sourceKey, previousValue] of sourceKeys) {
                const value = readSourceValue(sourceKey);
                if (value === previousValue) {
                    continue;
                }
                const memberID = sourceKey.slice(collectionKey.length);
                const group = resolveGroup(state, value, memberID);
                const previousGroup = resolveGroup(state, previousValue, memberID);
                if (group === previousGroup) {
                    continue;
                }
                if (previousGroup !== undefined) {
                    (getGroupChange(changes, previousGroup).removed ??= new Set()).add(memberID);
                }
                if (group !== undefined) {
                    getGroupChange(changes, group).added.push(memberID);
                }
            }
            if (changes.size === 0) {
                continue;
            }

            let changed = changedGroupKeys.get(state.indexKey);
            if (!changed) {
                changed = new Set();
                changedGroupKeys.set(state.indexKey, changed);
            }
            for (const [group, {added, removed}] of changes) {
                const groupMemberKey = `${state.indexKey}${group}`;
                const current = state.groups.get(groupMemberKey);
                let memberIDs: readonly string[] = added;
                if (current) {
                    const kept = removed ? current.filter((memberID) => !removed.has(memberID)) : current;
                    memberIDs = added.length > 0 ? kept.concat(added) : kept;
                }
                if (memberIDs.length > 0) {
                    state.groups.set(groupMemberKey, Object.freeze(memberIDs));
                } else {
                    state.groups.delete(groupMemberKey);
                }
                changed.add(groupMemberKey);
            }
            state.snapshot = undefined;
        }
    }
}

/** Returns one group. Call `flush` first when changes are pending. */
function getGroup(groupMemberKey: OnyxKey): readonly string[] | undefined {
    for (const state of indexStates) {
        if (groupMemberKey.startsWith(state.indexKey)) {
            return state.groups.get(groupMemberKey);
        }
    }
    return undefined;
}

/** Returns the whole index as a frozen object that keeps its reference until a group changes, or nothing when it is empty. */
function getSnapshot(indexKey: OnyxKey): IndexSnapshot | undefined {
    const state = indexStatesByKey.get(indexKey);
    if (!state || state.groups.size === 0) {
        return undefined;
    }
    state.snapshot ??= Object.freeze(Object.fromEntries(state.groups));
    return state.snapshot;
}

/** Returns the group keys written since the last call, per index, so their subscribers can be notified. */
function takeChangedGroupKeys(): Map<OnyxKey, Set<OnyxKey>> | undefined {
    if (changedGroupKeys.size === 0) {
        return undefined;
    }
    const changed = changedGroupKeys;
    changedGroupKeys = new Map();
    return changed;
}

const OnyxIndexes = {
    init,
    getIndexKeys,
    hasIndexes,
    isIndexCollection,
    isIndexKey,
    isSourceCollection,
    markSourceKeyChanged,
    markCollectionForRebuild,
    hasPendingChanges,
    hasPendingMemberChanges,
    flush,
    getGroup,
    getSnapshot,
    takeChangedGroupKeys,
};

export default OnyxIndexes;
export type {GetGroupKey, IndexConfig, IndexConfigs};
