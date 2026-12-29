import * as Logger from './Logger';
import cache, {TASK} from './OnyxCache';
import Storage from './storage';
import type {RamOnlyMessage, StorageKeyValuePair} from './storage/providers/types';
import utils from './utils';
import DevTools, {initDevTools} from './DevTools';
import type {
    CollectionKeyBase,
    Connection,
    ConnectOptions,
    InitOptions,
    KeyValueMapping,
    MixedOperationsQueue,
    NonUndefined,
    OnyxCollection,
    OnyxEntry,
    OnyxInput,
    OnyxInputKeyValueMapping,
    OnyxKey,
    OnyxMergeCollectionInput,
    OnyxMergeInput,
    OnyxMethodMap,
    OnyxMultiSetInput,
    OnyxSetCollectionInput,
    OnyxSetInput,
    OnyxUpdate,
    OnyxValue,
    SetOptions,
} from './types';
import OnyxUtils from './OnyxUtils';
import OnyxKeys from './OnyxKeys';
import PendingWrites from './PendingWrites';
import RamOnlySync from './RamOnlySync';
import logMessages from './logMessages';
import onyxSubscriptionManager from './OnyxSubscriptionManager';
import OnyxMerge from './OnyxMerge';

/**
 * Applies values that another tab changed. They are grouped so each affected collection is notified once
 * (mirroring the local mergeCollection batching) instead of re-delivering the whole collection per member.
 */
function applyPairsFromOtherInstance(pairs: StorageKeyValuePair[]): void {
    const individual: Array<[OnyxKey, OnyxEntry<KeyValueMapping[OnyxKey]>]> = [];
    const collectionBatches = new Map<string, {partial: NonUndefined<OnyxCollection<KeyValueMapping[OnyxKey]>>; previous: NonUndefined<OnyxCollection<KeyValueMapping[OnyxKey]>>}>();

    for (const [key, valueFromStorage] of pairs) {
        const value = utils.needsNormalization(valueFromStorage) ? utils.removeNestedNullValues(valueFromStorage) : valueFromStorage;

        const collectionKey = OnyxKeys.getCollectionKey(key);
        const isCollectionMember = !!collectionKey && OnyxKeys.isCollectionMemberKey(collectionKey, key);

        // Capture the previous cached value before cache.set() so notifyCollection() can diff old vs new per member.
        const previousValue = isCollectionMember ? cache.get(key) : undefined;
        // The key stays indexed because this answer can predate a write of ours still on its way to storage, and only indexed keys get deleted by Onyx.clear and collection sweeps.
        cache.set(key, value);
        if (value === null || value === undefined) {
            cache.addRemovedInOtherInstanceKey(key);
        }

        if (isCollectionMember && collectionKey) {
            let batch = collectionBatches.get(collectionKey);
            if (!batch) {
                batch = {partial: {}, previous: {}};
                collectionBatches.set(collectionKey, batch);
            }
            batch.partial[key] = value;

            // Keep the earliest previous value in case the same member appears twice in one batch.
            if (!(key in batch.previous)) {
                batch.previous[key] = previousValue;
            }
        } else {
            individual.push([key, value]);
        }
    }

    // Non-collection keys: notify individually, matching notifyKey() semantics for exact keys.
    for (const [key, value] of individual) {
        OnyxUtils.notifyKey(key, value);
    }

    // One notifyCollection() per collection notifies the collection-root subscriber once and lets
    // notifyCollection() decide which individual member subscribers actually changed.
    for (const [collectionKey, {partial, previous}] of collectionBatches) {
        OnyxUtils.notifyCollection(collectionKey, partial, previous);
    }
}

/**
 * Applies a RAM-only change from another tab. Keys excluded from sync stay tab-local, but a clear resets
 * them too so a sign-out in one tab leaves nothing from the old session in the others.
 */
function applyRamOnlyMessage(message: RamOnlyMessage): void {
    if (message.type === 'set') {
        const pairsToApply = message.pairs.filter(([key]) => RamOnlySync.shouldSyncKey(key));
        RamOnlySync.withoutSending(
            pairsToApply.map(([key]) => key),
            () => applyPairsFromOtherInstance(pairsToApply),
        );
        return;
    }

    const keysToReset = new Set([...cache.getAllKeys(), ...Object.keys(OnyxUtils.getDefaultKeyStates())]);
    const pairs: StorageKeyValuePair[] = [];
    for (const key of keysToReset) {
        if (!OnyxKeys.isRamOnlyKey(key) || message.keysToPreserve.some((preserveKey) => OnyxKeys.isKeyMatch(preserveKey, key))) {
            continue;
        }
        const defaultValue = OnyxUtils.getNullFreeDefaultKeyState(key) ?? null;
        if (cache.get(key) !== defaultValue) {
            pairs.push([key, defaultValue]);
        }
    }
    RamOnlySync.withoutSending(
        pairs.map(([key]) => key),
        () => applyPairsFromOtherInstance(pairs),
    );
}

/** Initialize the store with actions and listening for storage events */
function init({
    keys = {},
    initialKeyStates = {},
    evictableKeys = [],
    shouldSyncMultipleInstances = !!global.localStorage,
    enableDevTools = true,
    skippableCollectionMemberIDs = [],
    ramOnlyKeys = [],
    ramOnlyKeysExcludedFromSync = [],
    snapshotMergeKeys = [],
}: InitOptions): void {
    initDevTools(enableDevTools);

    Storage.init();

    OnyxUtils.setSkippableCollectionMemberIDs(new Set(skippableCollectionMemberIDs));
    OnyxUtils.setSnapshotMergeKeys(new Set(snapshotMergeKeys));

    OnyxKeys.setRamOnlyKeys(new Set<OnyxKey>(ramOnlyKeys));

    RamOnlySync.setKeysExcludedFromSync(new Set<OnyxKey>(ramOnlyKeysExcludedFromSync));

    if (shouldSyncMultipleInstances) {
        Storage.keepInstancesSync?.(
            (pairs) => {
                // RAM-only keys should never sync from storage as they may have stale persisted data
                // from before the key was migrated to RAM-only.
                applyPairsFromOtherInstance(pairs.filter(([key]) => !OnyxKeys.isRamOnlyKey(key)));
            },
            // A message applied during init would be overwritten by the default key states, and nothing sends it again.
            (message) => {
                OnyxUtils.afterInit(() => {
                    applyRamOnlyMessage(message);
                    return Promise.resolve();
                });
            },
        );
    }

    OnyxUtils.initStoreValues(keys, initialKeyStates, evictableKeys);

    // Initialize all of our keys with data provided then give green light to any pending connections.
    // addEvictableKeysToRecentlyAccessedList must run after initializeWithDefaultKeyStates because
    // eager cache loading populates the key index (cache.hydrate) inside initializeWithDefaultKeyStates,
    // and the evictable keys list depends on that index being populated.
    OnyxUtils.initializeWithDefaultKeyStates()
        .then(() => cache.addEvictableKeysToRecentlyAccessedList(OnyxKeys.isCollectionKey, OnyxUtils.getAllKeys))
        .then(() => {
            // Default key states are notified during init and must not reach other tabs.
            RamOnlySync.setIsEnabled(shouldSyncMultipleInstances);
            OnyxUtils.getDeferredInitTask().resolve();
        });
}

/**
 * Connects to an Onyx key given the options passed and listens to its changes.
 * This method will be deprecated soon. Please use `Onyx.connectWithoutView()` instead.
 *
 * @example
 * ```ts
 * const connection = Onyx.connect({
 *     key: ONYXKEYS.SESSION,
 *     callback: onSessionChange,
 * });
 * ```
 *
 * For a collection root key, the callback fires with the entire frozen collection
 * object whenever any member changes; signature `(collection, collectionKey)`.
 * For any other key, the callback fires with the value at that key; signature
 * `(value, key)`. The callback reads the latest snapshot and skips identical values. If another
 * subscriber synchronously overwrites the key, later subscribers may not see the superseded
 * value. `scheduleInitialSubscriberNotification` defers the initial cache read until relevant
 * same-tick writes settle, without waiting for unrelated writes.
 *
 * @param connectOptions The options object that will define the behavior of the connection.
 * @param connectOptions.key The Onyx key to subscribe to.
 * @param connectOptions.callback A function that will be called when the Onyx data we are subscribed changes.
 * @returns The `Connection` handle whose `unsubscribe()` stops this subscription.
 */
function connect<TKey extends OnyxKey>(connectOptions: ConnectOptions<TKey>): Connection {
    const {key, callback} = connectOptions;

    let active = true;
    let unsubscribeFn: (() => void) | null = null;

    const startSubscription = () => {
        if (!active) {
            return;
        }

        let lastDelivered: unknown = OnyxUtils.NOT_DELIVERED;
        const deliverSnapshot = () => {
            if (!active) {
                return;
            }
            const value = cache.getState(key) as Parameters<NonNullable<ConnectOptions<TKey>['callback']>>[0];
            if (Object.is(lastDelivered, value)) {
                return;
            }
            lastDelivered = value;
            callback?.(value, key);
        };
        unsubscribeFn = onyxSubscriptionManager.subscribe(key, deliverSnapshot).unsubscribe;
        PendingWrites.scheduleInitialSubscriberNotification(key, deliverSnapshot);
    };

    OnyxUtils.afterInit(() => {
        startSubscription();
        return Promise.resolve();
    });

    return {
        unsubscribe: () => {
            if (!active) {
                return;
            }
            active = false;
            if (unsubscribeFn) {
                unsubscribeFn();
                unsubscribeFn = null;
            }
        },
    };
}

/**
 * Connects to an Onyx key given the options passed and listens to its changes.
 *
 * @example
 * ```ts
 * const connection = Onyx.connectWithoutView({
 *     key: ONYXKEYS.SESSION,
 *     callback: onSessionChange,
 * });
 * ```
 *
 * For a collection root key, the callback fires with the entire frozen collection
 * object whenever any member changes; signature `(collection, collectionKey)`.
 * For any other key, the callback fires with the value at that key; signature
 * `(value, key)`. The callback reads the latest snapshot and skips identical values. If another
 * subscriber synchronously overwrites the key, later subscribers may not see the superseded
 * value. `scheduleInitialSubscriberNotification` defers the initial cache read until relevant
 * same-tick writes settle, without waiting for unrelated writes.
 *
 * @param connectOptions The options object that will define the behavior of the connection.
 * @param connectOptions.key The Onyx key to subscribe to.
 * @param connectOptions.callback A function that will be called when the Onyx data we are subscribed changes.
 * @returns The `Connection` handle whose `unsubscribe()` stops this subscription.
 */
function connectWithoutView<TKey extends OnyxKey>(connectOptions: ConnectOptions<TKey>): Connection {
    return connect(connectOptions);
}

const delayedUpdateAtMergeQueueStart = new WeakMap<Array<OnyxValue<OnyxKey>>, Promise<void> | undefined>();

const clearResetsOfWaitingWrites = new Set<OnyxKey[][]>();

/**
 * Records every `Onyx.clear` that runs while a write is waiting. `wasReset(key)` tells whether one of them reset `key`
 * instead of preserving it, so the waiting write can be dropped. Call `stop` once the write runs.
 */
function trackClearResets(): {wasReset: (key: OnyxKey) => boolean; stop: () => void} {
    const preservedKeysOfResets: OnyxKey[][] = [];
    clearResetsOfWaitingWrites.add(preservedKeysOfResets);
    return {
        wasReset: (key) => preservedKeysOfResets.some((keysToPreserve) => !keysToPreserve.some((preserveKey) => OnyxKeys.isKeyMatch(preserveKey, key))),
        stop: () => clearResetsOfWaitingWrites.delete(preservedKeysOfResets),
    };
}

/**
 * Runs `write` right away, or after the delayed `Onyx.update` calls when one is still waiting, so it cannot land before an update called earlier.
 * A write that waited gets `wasReset`, which tells whether an `Onyx.clear` called after it reset a key, so it can skip that key.
 */
function afterDelayedUpdates(write: (wasReset?: (key: OnyxKey) => boolean) => Promise<void>): Promise<void> {
    if (!OnyxUtils.getLastDelayedUpdate()) {
        return write();
    }

    const clearResets = trackClearResets();
    return OnyxUtils.scheduleUpdate(undefined, () => {
        clearResets.stop();
        return write(clearResets.wasReset);
    });
}

/**
 * Returns `values` without the keys that `wasReset` reports, or `values` itself when the write did not wait.
 */
function withoutResetKeys<TValues extends Record<OnyxKey, unknown>>(values: TValues, wasReset?: (key: OnyxKey) => boolean): TValues {
    if (!wasReset) {
        return values;
    }
    const resetKeys = Object.keys(values).filter(wasReset);
    if (resetKeys.length === 0) {
        return values;
    }
    const keptValues = {...values};
    for (const key of resetKeys) {
        Reflect.deleteProperty(keptValues, key);
    }
    return keptValues;
}

/**
 * Tells whether a waiting write that replaces `collection` has nothing left to apply, because an `Onyx.clear` called after it reset the collection and every member it sets.
 */
function wasCollectionReset(collectionKey: OnyxKey, collection: Record<OnyxKey, unknown>, wasReset?: (key: OnyxKey) => boolean): boolean {
    return !!wasReset && wasReset(collectionKey) && Object.keys(collection).every(wasReset);
}

/**
 * Write a value to our store with the given key
 *
 * @param key ONYXKEY to set
 * @param value value to store
 * @param options optional configuration object
 */
function set<TKey extends OnyxKey>(key: TKey, value: OnyxSetInput<TKey>, options?: SetOptions): Promise<void> {
    return PendingWrites.trackPendingWrite(
        key,
        OnyxUtils.afterInit(() => afterDelayedUpdates((wasReset) => (wasReset?.(key) ? Promise.resolve() : OnyxUtils.setWithRetry({key, value, options})))),
    );
}

/**
 * Sets multiple keys and values
 *
 * @example Onyx.multiSet({'key1': 'a', 'key2': 'b'});
 *
 * @param data object keyed by ONYXKEYS and the values to set
 */
function multiSet(data: OnyxMultiSetInput): Promise<void> {
    return PendingWrites.trackPendingWrite(
        Object.keys(data),
        OnyxUtils.afterInit(() => afterDelayedUpdates((wasReset) => onyxSubscriptionManager.batch(() => OnyxUtils.multiSetWithRetry(withoutResetKeys(data, wasReset))))),
    );
}

/**
 * Applies merge changes for `key` on top of `existingValue`. Changes incompatible with the existing value are
 * dropped, a trailing `null` removes the key, and otherwise the merged value is written to the cache, subscribers
 * are notified and the value is persisted. Resolves with the merged value, or `undefined` when nothing was merged.
 */
function applyMergeChanges<TKey extends OnyxKey>(key: TKey, existingValue: OnyxInput<TKey>, changes: Array<OnyxValue<OnyxKey>>): Promise<{mergedValue: OnyxInput<TKey>} | undefined> {
    try {
        const validChanges = changes.filter((change): change is OnyxInput<TKey> => {
            const {isCompatible, existingValueType, newValueType, isEmptyArrayCoercion} = utils.checkCompatibilityWithExistingValue(change, existingValue);
            if (isEmptyArrayCoercion) {
                // Merging an object into an empty array isn't semantically correct, but we allow it
                // in case we accidentally encoded an empty object as an empty array in PHP. If you're
                // looking at a bugbot from this message, we're probably missing that key in OnyxKeys::KEYS_REQUIRING_EMPTY_OBJECT
                Logger.logAlert(`[ENSURE_BUGBOT] Onyx merge called on key "${key}" whose existing value is an empty array. Will coerce to object.`);
            }
            if (!isCompatible) {
                Logger.logAlert(logMessages.incompatibleUpdateAlert(key, 'merge', existingValueType, newValueType));
            }
            return isCompatible;
        });

        if (!validChanges.length) {
            return Promise.resolve(undefined);
        }

        // If the last change is null, we can just delete the key.
        // Therefore, we don't need to further broadcast and update the value so we can return early.
        if (validChanges.at(-1) === null) {
            OnyxUtils.remove(key);
            OnyxUtils.logKeyRemoved(OnyxUtils.METHOD.MERGE, key);
            return Promise.resolve(undefined);
        }

        return OnyxMerge.applyMerge(key, existingValue, validChanges);
    } catch (error) {
        Logger.logAlert(`An error occurred while applying merge for key: ${key}, Error: ${error instanceof Error ? error.toString() : String(error)}`);
        return Promise.resolve(undefined);
    }
}

/**
 * Merges `changes` into `key` as part of an `Onyx.update`, synchronously writing the cache. An `Onyx.merge` still
 * queued for the key was called after the update, so it is left to apply on top once it runs.
 */
function mergeInUpdate(key: OnyxKey, changes: Array<OnyxValue<OnyxKey>>): Promise<void> {
    if (OnyxUtils.isSkippableCollectionMember(key)) {
        return Promise.resolve();
    }

    // Top-level undefined values are ignored, as in `Onyx.merge`.
    const definedChanges = changes.filter((change) => change !== undefined);
    if (!definedChanges.length) {
        return Promise.resolve();
    }

    const existingValue = cache.hasCacheForKey(key) ? cache.get(key) : undefined;
    return applyMergeChanges(key, existingValue, definedChanges).then((result) => {
        if (!result) {
            return;
        }
        OnyxUtils.sendActionToDevTools(OnyxUtils.METHOD.MERGE, key, definedChanges.at(-1), result.mergedValue);
    });
}

/**
 * Loads what `Onyx.update` reads from storage, so it can then apply its writes synchronously: the persisted key
 * index when it has not been read yet. The cache is hydrated eagerly, so merge targets need no read.
 * Returns `undefined` when there is nothing to load.
 */
function prepareSynchronousApply(): Promise<void> | undefined {
    if (cache.getAllKeys().size > 0) {
        return undefined;
    }
    return OnyxUtils.getAllKeys().then(() => undefined);
}

/**
 * Merge a new value into an existing value at a key.
 *
 * The types of values that can be merged are `Object` and `Array`. To set another type of value use `Onyx.set()`.
 * Values of type `Object` get merged with the old value, whilst for `Array`'s we simply replace the current value with the new one.
 *
 * Calls to `Onyx.merge()` are batched so that any calls performed in a single tick will stack in a queue and get
 * applied in the order they were called. Note: `Onyx.set()` calls do not work this way so use caution when mixing
 * `Onyx.merge()` and `Onyx.set()`.
 *
 * @example
 * Onyx.merge(ONYXKEYS.EMPLOYEE_LIST, ['Joe']); // -> ['Joe']
 * Onyx.merge(ONYXKEYS.EMPLOYEE_LIST, ['Jack']); // -> ['Jack']
 * Onyx.merge(ONYXKEYS.POLICY, {id: 1}); // -> {id: 1}
 * Onyx.merge(ONYXKEYS.POLICY, {name: 'My Workspace'}); // -> {id: 1, name: 'My Workspace'}
 */
function merge<TKey extends OnyxKey>(key: TKey, changes: OnyxMergeInput<TKey>): Promise<void> {
    return PendingWrites.trackPendingWrite(
        key,
        OnyxUtils.afterInit(() => {
            if (OnyxUtils.isSkippableCollectionMember(key)) {
                // The key is a skippable one, so we set the new changes to undefined.
                // eslint-disable-next-line no-param-reassign
                changes = undefined;
            }

            const mergeQueue = OnyxUtils.getMergeQueue();
            const mergeQueuePromise = OnyxUtils.getMergeQueuePromise();

            // Top-level undefined values are ignored
            // Therefore, we need to prevent adding them to the merge queue
            if (changes === undefined) {
                return mergeQueue[key] ? mergeQueuePromise[key] : Promise.resolve();
            }

            // Merge attempts are batched together. The delta should be applied after a single read of the
            // existing value to prevent a race condition. Using the initial value from storage in subsequent
            // merge attempts will lead to an incorrect final merged value.
            if (mergeQueue[key]) {
                if (delayedUpdateAtMergeQueueStart.get(mergeQueue[key]) === OnyxUtils.getLastDelayedUpdate()) {
                    mergeQueue[key].push(changes);
                    return mergeQueuePromise[key];
                }

                const clearResets = trackClearResets();
                return OnyxUtils.scheduleUpdate(undefined, () => {
                    clearResets.stop();
                    return clearResets.wasReset(key) ? Promise.resolve() : OnyxUtils.preservePendingMerges(() => mergeInUpdate(key, [changes]));
                });
            }
            const queuedChanges: Array<OnyxValue<OnyxKey>> = [changes];
            mergeQueue[key] = queuedChanges;

            // Eager hydration means an uncached key has nothing stored, and a storage round trip would land
            // this write after the same update's cached keys, where subscribers can see a half-applied batch.
            // A running `Onyx.clear` resets keys, so read what it leaves. An `Onyx.update` still waiting to apply
            // was called before this merge, so the merge waits for it to keep call order.
            const readMergeBase = () => (cache.hasCacheForKey(key) ? (cache.get(key) as OnyxValue<TKey>) : undefined);
            const applyQueuedChanges = (valueFromGet: OnyxValue<TKey> | undefined): Promise<void> => {
                // Calls to Onyx.set after a merge will terminate the current merge process and clear the merge queue
                if (mergeQueue[key] !== queuedChanges) {
                    return Promise.resolve();
                }

                // Other writers (notably Onyx.update's mergeCollection path, which doesn't participate in mergeQueue)
                // can land between the read above and this callback running. Applying the delta on top of the value
                // captured back then and broadcasting it would overwrite those writes wholesale, so re-read the cache.
                const baseValue = OnyxUtils.hasStaleMergeRead(queuedChanges) ? undefined : valueFromGet;
                const existingValue = cache.hasCacheForKey(key) ? (cache.get(key) as OnyxInput<TKey>) : baseValue;

                // Clean up the write queue, so we don't apply these changes again.
                delete mergeQueue[key];
                delete mergeQueuePromise[key];

                return applyMergeChanges(key, existingValue, queuedChanges).then((result) => {
                    if (!result) {
                        return;
                    }
                    OnyxUtils.sendActionToDevTools(OnyxUtils.METHOD.MERGE, key, changes, result.mergedValue);
                });
            };

            const pendingClear = cache.getTaskPromise(TASK.CLEAR);
            if (OnyxUtils.getLastDelayedUpdate()) {
                // Joins the queue of delayed updates, so an update called after this merge cannot apply before it.
                const settledClear = pendingClear?.then(
                    () => undefined,
                    () => undefined,
                );
                mergeQueuePromise[key] = OnyxUtils.scheduleUpdate(settledClear, () => applyQueuedChanges(readMergeBase()));
            } else {
                const mergeBase = pendingClear ? pendingClear.then(readMergeBase) : Promise.resolve(readMergeBase());
                mergeQueuePromise[key] = mergeBase.then(applyQueuedChanges);
            }
            delayedUpdateAtMergeQueueStart.set(queuedChanges, OnyxUtils.getLastDelayedUpdate());

            return mergeQueuePromise[key];
        }),
    );
}

/**
 * Merges a collection based on their keys.
 *
 * @example
 *
 * Onyx.mergeCollection(ONYXKEYS.COLLECTION.REPORT, {
 *     [`${ONYXKEYS.COLLECTION.REPORT}1`]: report1,
 *     [`${ONYXKEYS.COLLECTION.REPORT}2`]: report2,
 * });
 *
 * @param collectionKey e.g. `ONYXKEYS.COLLECTION.REPORT`
 * @param collection Object collection keyed by individual collection member keys and values
 */
function mergeCollection<TKey extends CollectionKeyBase>(collectionKey: TKey, collection: OnyxMergeCollectionInput<TKey>): Promise<void> {
    return PendingWrites.trackPendingWrite(
        Object.keys(collection),
        OnyxUtils.afterInit(() => afterDelayedUpdates((wasReset) => OnyxUtils.mergeCollectionWithPatches({collectionKey, collection: withoutResetKeys(collection, wasReset)}))),
    );
}

/**
 * Clear out all the data in the store
 *
 * Note that calling Onyx.clear() and then Onyx.set() on a key with a default
 * key state may store an unexpected value in Storage.
 *
 * E.g.
 * Onyx.clear();
 * Onyx.set(ONYXKEYS.DEFAULT_KEY, 'default');
 * Storage.getItem(ONYXKEYS.DEFAULT_KEY)
 *     .then((storedValue) => console.log(storedValue));
 * null is logged instead of the expected 'default'
 *
 * Onyx.set() might call Storage.setItem() before Onyx.clear() calls
 * Storage.setItem(). Use Onyx.merge() instead if possible. Onyx.merge() calls
 * Onyx.get(key) before calling Storage.setItem() via Onyx.set().
 * Storage.setItem() from Onyx.clear() will have already finished and the merged
 * value will be saved to storage after the default value.
 *
 * @param keysToPreserve is a list of ONYXKEYS that should not be cleared with the rest of the data
 */
function clear(keysToPreserve: OnyxKey[] = []): Promise<void> {
    return clearInternal(keysToPreserve, false).promise;
}

type ClearResult = {
    /** Resolves once the cache and storage are reset. */
    promise: Promise<void>;

    /** Notifies subscribers of the reset keys. Only set up when the notifications were deferred. */
    notifyReset: () => void;
};

/**
 * Implements `Onyx.clear`. With `deferNotifications`, subscribers are not notified when the clear finishes;
 * the caller calls `notifyReset` instead, so `Onyx.update` can deliver the reset together with its own writes.
 */
function clearInternal(keysToPreserve: OnyxKey[], deferNotifications: boolean): ClearResult {
    let notifyReset = () => {};

    // Writes can land while storage clears (e.g. a new sign-in's session), so record them to avoid clobbering them.
    // Matching on values instead would confuse them with reads refilling the cache from storage.
    const keysWrittenDuringClear = new Set<OnyxKey>();
    const removeWriteListener = PendingWrites.addWriteListener((keys) => {
        for (const key of keys) {
            keysWrittenDuringClear.add(key);
        }
    });

    const clearPromise = PendingWrites.trackPendingGlobalWrite(
        OnyxUtils.afterInit(() => {
            const pendingMergeEntries = OnyxUtils.getPendingMergeEntries(keysToPreserve);
            const waitingWrites = [...clearResetsOfWaitingWrites];
            const defaultKeyStates = OnyxUtils.getDefaultKeyStates();
            const initialKeys = Object.keys(defaultKeyStates);

            const promise = OnyxUtils.getAllKeys()
                .then((cachedKeys) => {
                    cache.clearNullishStorageKeys();

                    const keysToBeClearedFromStorage: OnyxKey[] = [];
                    const keyValuesToResetIndividually: KeyValueMapping = {};
                    // We need to store old and new values for collection keys to properly notify subscribers when clearing Onyx
                    // because the notification process needs the old values in cache but at that point they will be already removed from it.
                    const keyValuesToResetAsCollection: Record<
                        OnyxKey,
                        {oldValues: Record<string, KeyValueMapping[OnyxKey] | undefined>; newValues: Record<string, KeyValueMapping[OnyxKey] | undefined>}
                    > = {};

                    const allKeys = new Set([...cachedKeys, ...initialKeys]);

                    // A write issued before the reset below is overwritten by it, so only a cache value that differs from
                    // what clear set counts as a write that landed after the reset.
                    const valuesSetByClear: KeyValueMapping = {};
                    const wasWrittenDuringClear = (key: OnyxKey): boolean => {
                        if (!keysWrittenDuringClear.has(key) || !(key in valuesSetByClear)) {
                            return false;
                        }
                        const currentValue = cache.get(key);
                        return currentValue !== undefined && currentValue !== valuesSetByClear[key];
                    };

                    OnyxUtils.cancelPendingMerges(pendingMergeEntries);
                    for (const preservedKeysOfResets of waitingWrites) {
                        preservedKeysOfResets.push(keysToPreserve);
                    }

                    // The only keys that should not be cleared are:
                    // 1. Anything specifically passed in keysToPreserve (because some keys like language preferences, offline
                    //      status, or activeClients need to remain in Onyx even when signed out)
                    // 2. Any keys with a default state (because they need to remain in Onyx as their default, and setting them
                    //      to null would cause unknown behavior)
                    //   2.1 However, if a default key was explicitly set to null, we need to reset it to the default value
                    for (const key of allKeys) {
                        const isKeyToPreserve = keysToPreserve.some((preserveKey) => OnyxKeys.isKeyMatch(preserveKey, key));
                        const isDefaultKey = key in defaultKeyStates;

                        // If the key is being removed or reset to default:
                        // 1. Update it in the cache
                        // 2. Figure out whether it is a collection key or not,
                        //      since collection key subscribers need to be updated differently
                        if (!isKeyToPreserve) {
                            const oldValue = cache.get(key);
                            const newValue = OnyxUtils.getNullFreeDefaultKeyState(key);
                            valuesSetByClear[key] = newValue;
                            if (newValue !== oldValue) {
                                cache.set(key, newValue);

                                const collectionKey = OnyxKeys.getCollectionKey(key);

                                if (collectionKey) {
                                    if (!keyValuesToResetAsCollection[collectionKey]) {
                                        keyValuesToResetAsCollection[collectionKey] = {oldValues: {}, newValues: {}};
                                    }
                                    keyValuesToResetAsCollection[collectionKey].oldValues[key] = oldValue;
                                    keyValuesToResetAsCollection[collectionKey].newValues[key] = newValue ?? undefined;
                                } else {
                                    keyValuesToResetIndividually[key] = newValue ?? undefined;
                                }
                            }
                        }

                        if (isKeyToPreserve || isDefaultKey) {
                            continue;
                        }

                        // If it isn't preserved and doesn't have a default, we'll remove it
                        keysToBeClearedFromStorage.push(key);
                    }

                    // Exclude RAM-only keys to prevent them from being saved to storage
                    const defaultKeyValuePairs = Object.entries(
                        Object.keys(defaultKeyStates)
                            .filter((key) => !keysToPreserve.some((preserveKey) => OnyxKeys.isKeyMatch(preserveKey, key)) && !OnyxKeys.isRamOnlyKey(key))
                            .reduce((obj: KeyValueMapping, key) => {
                                // eslint-disable-next-line no-param-reassign
                                obj[key] = defaultKeyStates[key];
                                return obj;
                            }, {}),
                    );

                    // Remove only the items that we want cleared from storage, and reset others to default
                    for (const key of keysToBeClearedFromStorage) cache.drop(key);
                    return Storage.removeItems(keysToBeClearedFromStorage)
                        .then(() => {
                            // Save written keys again in case `removeItems` deleted them after they were stored.
                            const writtenKeyValuePairs = Object.keys(valuesSetByClear)
                                .filter((key) => !OnyxKeys.isRamOnlyKey(key) && wasWrittenDuringClear(key))
                                .map((key): [OnyxKey, OnyxValue<OnyxKey>] => [key, cache.get(key)]);
                            return Storage.multiSet([...defaultKeyValuePairs.filter(([key]) => !wasWrittenDuringClear(key)), ...writtenKeyValuePairs]);
                        })
                        .then(() => {
                            DevTools.clearState(keysToPreserve);

                            cache.resetCacheMissReports();

                            // Other tabs reset their own RAM-only keys from one message instead of per key.
                            RamOnlySync.sendClear(keysToPreserve);

                            // A value written during the clear was sent before the clear message, which resets it in other tabs.
                            RamOnlySync.sendKeys([...keysWrittenDuringClear]);

                            // Notify the subscribers for each key/value group so they can receive the new values.
                            // Keys written during the clear are skipped, their subscribers already have the newer value.
                            const resetKeys = [...Object.keys(keyValuesToResetIndividually), ...Object.values(keyValuesToResetAsCollection).flatMap((value) => Object.keys(value.newValues))];
                            notifyReset = () =>
                                RamOnlySync.withoutSending(resetKeys, () => {
                                    for (const [key, value] of Object.entries(keyValuesToResetIndividually)) {
                                        if (wasWrittenDuringClear(key)) {
                                            continue;
                                        }
                                        OnyxUtils.notifyKey(key, value);
                                    }
                                    for (const [key, value] of Object.entries(keyValuesToResetAsCollection)) {
                                        const writtenMemberKeys = Object.keys(value.newValues).filter(wasWrittenDuringClear);
                                        for (const memberKey of writtenMemberKeys) {
                                            delete value.newValues[memberKey];
                                            delete value.oldValues[memberKey];
                                        }
                                        if (Object.keys(value.newValues).length === 0) {
                                            continue;
                                        }
                                        OnyxUtils.notifyCollection(key, value.newValues, value.oldValues);
                                    }
                                });
                            if (!deferNotifications) {
                                notifyReset();
                            }
                        });
                })
                .then(() => undefined);

            return cache.captureTask(TASK.CLEAR, promise) as Promise<void>;
        }),
    );
    clearPromise.then(removeWriteListener, removeWriteListener);
    return {promise: clearPromise, notifyReset: () => notifyReset()};
}

/**
 * Insert API responses and lifecycle data into Onyx
 *
 * @param data An array of objects with update expressions
 * @returns resolves when all operations are complete
 */
function update<TKey extends OnyxKey>(data: Array<OnyxUpdate<TKey>>): Promise<void> {
    return PendingWrites.trackPendingWrite(
        // multiSet/collection items keep their keys in `.value`, not `.key`.
        data.flatMap((updateItem) => {
            if (
                updateItem.onyxMethod === OnyxUtils.METHOD.MULTI_SET ||
                updateItem.onyxMethod === OnyxUtils.METHOD.MERGE_COLLECTION ||
                updateItem.onyxMethod === OnyxUtils.METHOD.SET_COLLECTION
            ) {
                return Object.keys(updateItem.value ?? {});
            }
            return updateItem.key;
        }),
        OnyxUtils.afterInit(() => {
            // The queue of operations within a single `update` call in the format of <item key - list of operations updating the item>.
            // This allows us to batch the operations per item and merge them into one operation in the order they were requested.
            const updateQueue: Record<OnyxKey, Array<OnyxValue<OnyxKey>>> = {};
            const enqueueSetOperation = (key: OnyxKey, value: OnyxValue<OnyxKey>) => {
                // If a `set` operation is enqueued, we should clear the whole queue.
                // Since the `set` operation replaces the value entirely, there's no need to perform any previous operations.
                // To do this, we first put `null` in the queue, which removes the existing value, and then merge the new value.
                updateQueue[key] = [null, value];
            };
            const enqueueMergeOperation = (key: OnyxKey, value: OnyxValue<OnyxKey>) => {
                if (value === null) {
                    // If we merge `null`, the value is removed and all the previous operations are discarded.
                    updateQueue[key] = [null];
                } else if (!updateQueue[key]) {
                    updateQueue[key] = [value];
                } else {
                    updateQueue[key].push(value);
                }
            };

            const setCollectionOperations: Array<{collectionKey: TKey; collection: OnyxSetCollectionInput<TKey>}> = [];
            const clearsInUpdate: ClearResult[] = [];

            const onyxMethods = Object.values(OnyxUtils.METHOD);
            for (const {onyxMethod, key, value} of data) {
                if (!onyxMethods.includes(onyxMethod)) {
                    Logger.logInfo(`Invalid onyxMethod ${onyxMethod} in Onyx update. Skipping this operation.`);
                    continue;
                }
                if (onyxMethod !== OnyxUtils.METHOD.CLEAR && onyxMethod !== OnyxUtils.METHOD.MULTI_SET && typeof key !== 'string') {
                    Logger.logInfo(`Invalid ${typeof key} key provided in Onyx update. Key must be of type string. Skipping this operation.`);
                    continue;
                }

                const handlers: Record<OnyxMethodMap[keyof OnyxMethodMap], (k: typeof key, v: typeof value) => void> = {
                    [OnyxUtils.METHOD.SET]: enqueueSetOperation,
                    [OnyxUtils.METHOD.MERGE]: enqueueMergeOperation,
                    [OnyxUtils.METHOD.MERGE_COLLECTION]: () => {
                        const collection = value as OnyxMergeCollectionInput<OnyxKey>;
                        if (!OnyxUtils.isValidNonEmptyCollectionForMerge(collection)) {
                            Logger.logInfo('Invalid or empty value provided in Onyx mergeCollection. Skipping this operation.');
                            return;
                        }

                        // Confirm all the collection keys belong to the same parent
                        const collectionKeys = Object.keys(collection);
                        if (OnyxUtils.doAllCollectionItemsBelongToSameParent(key, collectionKeys)) {
                            const mergedCollection: OnyxInputKeyValueMapping = collection;
                            for (const collectionKey of collectionKeys) enqueueMergeOperation(collectionKey, mergedCollection[collectionKey]);
                        }
                    },
                    [OnyxUtils.METHOD.SET_COLLECTION]: (k, v) => setCollectionOperations.push({collectionKey: k as TKey, collection: v as OnyxSetCollectionInput<TKey>}),
                    [OnyxUtils.METHOD.MULTI_SET]: (k, v) => {
                        if (typeof value !== 'object' || Array.isArray(value) || typeof value === 'function') {
                            Logger.logInfo(`Invalid value provided in Onyx multiSet. Value must be of type object. Skipping this operation.`);
                            return;
                        }

                        for (const [entryKey, entryValue] of Object.entries(v as Partial<OnyxInputKeyValueMapping>)) enqueueSetOperation(entryKey, entryValue);
                    },
                    [OnyxUtils.METHOD.CLEAR]: () => {
                        clearsInUpdate.push(clearInternal([], true));
                    },
                };

                handlers[onyxMethod](key, value);
            }

            // Applies every write of the update to the cache in one synchronous pass, holding subscriber
            // notifications until all of them are in, so no subscriber sees the cache with only part of the
            // update applied. Storage writes are issued as each write is applied, and the update resolves once
            // they all settle.
            let isResetNotified = false;
            const notifyResets = () => {
                if (isResetNotified) {
                    return;
                }
                isResetNotified = true;
                for (const clearInUpdate of clearsInUpdate) {
                    clearInUpdate.notifyReset();
                }
            };

            const clearResets = trackClearResets();

            const applyUpdate = (): Promise<void> => {
                try {
                    for (const key of Object.keys(updateQueue)) {
                        if (clearResets.wasReset(key)) {
                            delete updateQueue[key];
                        }
                    }

                    const persistedKeys = cache.getAllKeys();

                    const mergeCollectionWrites: Array<() => Promise<void>> = [];
                    const partialSetCollectionWrites: Array<() => Promise<void>> = [];
                    const setWrites: Array<() => Promise<void>> = [];
                    const mergeWrites: Array<() => Promise<void>> = [];

                    // Group all the collection-related keys and update each collection in a single `mergeCollection` call.
                    // This is needed to prevent multiple `mergeCollection` calls for the same collection and `merge` calls for the individual items of the said collection.
                    // This way, we ensure there is no race condition in the queued updates of the same key.
                    for (const collectionKey of OnyxKeys.getCollectionKeys()) {
                        const collectionItemKeys = Object.keys(updateQueue).filter((key) => OnyxKeys.isKeyMatch(collectionKey, key));
                        if (collectionItemKeys.length <= 1) {
                            // If there are no items of this collection in the updateQueue, we should skip it.
                            // If there is only one item, we should update it individually, therefore retain it in the updateQueue.
                            continue;
                        }

                        const batchedCollectionUpdates = collectionItemKeys.reduce(
                            (queue: MixedOperationsQueue, key: string) => {
                                const operations = updateQueue[key];

                                // Remove the collection-related key from the updateQueue so that it won't be processed individually.
                                delete updateQueue[key];

                                const batchedChanges = OnyxUtils.mergeAndMarkChanges(operations);
                                if (operations[0] === null) {
                                    // eslint-disable-next-line no-param-reassign
                                    queue.set[key] = batchedChanges.result;
                                } else {
                                    // eslint-disable-next-line no-param-reassign
                                    queue.merge[key] = batchedChanges.result;
                                    if (batchedChanges.replaceNullPatches.length > 0) {
                                        // eslint-disable-next-line no-param-reassign
                                        queue.mergeReplaceNullPatches[key] = batchedChanges.replaceNullPatches;
                                    }
                                }
                                return queue;
                            },
                            {
                                merge: {},
                                mergeReplaceNullPatches: {},
                                set: {},
                            },
                        );

                        if (!utils.isEmptyObject(batchedCollectionUpdates.merge)) {
                            mergeCollectionWrites.push(() =>
                                OnyxUtils.mergeCollectionWithPatches(
                                    {
                                        collectionKey,
                                        collection: batchedCollectionUpdates.merge as OnyxMergeCollectionInput<OnyxKey>,
                                        mergeReplaceNullPatches: batchedCollectionUpdates.mergeReplaceNullPatches,
                                    },
                                    undefined,
                                    persistedKeys,
                                ),
                            );
                        }
                        if (!utils.isEmptyObject(batchedCollectionUpdates.set)) {
                            partialSetCollectionWrites.push(() =>
                                OnyxUtils.partialSetCollection({collectionKey, collection: batchedCollectionUpdates.set as OnyxSetCollectionInput<OnyxKey>}, undefined, persistedKeys),
                            );
                        }
                    }

                    for (const [key, operations] of Object.entries(updateQueue)) {
                        if (operations[0] === null) {
                            const batchedChanges = OnyxUtils.mergeChanges(operations).result;
                            setWrites.push(() => OnyxUtils.setWithRetry({key, value: batchedChanges}));
                            continue;
                        }

                        mergeWrites.push(() => mergeInUpdate(key, operations));
                    }

                    const snapshotWrites = OnyxUtils.updateSnapshots(data, (key, changes) => mergeInUpdate(key, [changes]));

                    const setCollectionWrites = setCollectionOperations
                        .filter(({collectionKey, collection}) => !wasCollectionReset(collectionKey, collection, clearResets.wasReset))
                        .map(
                            ({collectionKey, collection}) =>
                                () =>
                                    OnyxUtils.setCollectionWithRetry({collectionKey, collection: withoutResetKeys(collection, clearResets.wasReset)}, undefined, persistedKeys),
                        );

                    // The order decides which keys a collection gains first, and so the key order of its members.
                    // Snapshot updates run first so the snapshot data is updated before the loading state in the snapshot,
                    // and a set of a snapshot key in the same update replaces them.
                    const writes = [...snapshotWrites, ...setCollectionWrites, ...setWrites, ...partialSetCollectionWrites, ...mergeWrites, ...mergeCollectionWrites];
                    // A write that throws is skipped, so the rest of the update still applies.
                    const runWrite = (write: () => Promise<void>): Promise<void> => {
                        try {
                            return write();
                        } catch (error) {
                            Logger.logAlert(`Onyx.update failed to apply a write. Error: ${error instanceof Error ? error.toString() : String(error)}`);
                            return Promise.resolve();
                        }
                    };
                    const storageWrites = onyxSubscriptionManager.batch(() => {
                        // The update's own clears reset the cache before these writes, so they are delivered together.
                        notifyResets();
                        return OnyxUtils.preservePendingMerges(() => writes.map(runWrite));
                    });

                    return Promise.all(storageWrites).then(() => undefined);
                } catch (error) {
                    notifyResets();
                    return Promise.reject(error);
                }
            };

            // A running `Onyx.clear`, including one issued by this update, resets keys, so the update applies to what it leaves.
            // A clear the update did not issue still applies the update when it fails, as the update never depended on it.
            const externalClear = cache.getTaskPromise(TASK.CLEAR);
            const pendingClear =
                clearsInUpdate.length > 0
                    ? Promise.all(clearsInUpdate.map((clearInUpdate) => clearInUpdate.promise)).then(() => prepareSynchronousApply())
                    : externalClear?.then(
                          () => prepareSynchronousApply(),
                          () => prepareSynchronousApply(),
                      );
            const preparation = pendingClear ?? prepareSynchronousApply();

            // The update applies a microtask after the call, as it always has, so code running right after
            // `Onyx.update()` still reads the values from before it. An `Onyx.merge` called earlier has its own
            // microtask scheduled first, so it lands before the update.
            const scheduledUpdate = OnyxUtils.scheduleUpdate(preparation, applyUpdate);
            scheduledUpdate.then(clearResets.stop, clearResets.stop);
            return scheduledUpdate;
        }),
    );
}

/**
 * Sets a collection by replacing all existing collection members with new values.
 * Any existing collection members not included in the new data will be removed.
 *
 * @example
 * Onyx.setCollection(ONYXKEYS.COLLECTION.REPORT, {
 *     [`${ONYXKEYS.COLLECTION.REPORT}1`]: report1,
 *     [`${ONYXKEYS.COLLECTION.REPORT}2`]: report2,
 * });
 *
 * @param collectionKey e.g. `ONYXKEYS.COLLECTION.REPORT`
 * @param collection Object collection keyed by individual collection member keys and values
 */
function setCollection<TKey extends CollectionKeyBase>(collectionKey: TKey, collection: OnyxSetCollectionInput<TKey>): Promise<void> {
    return PendingWrites.trackPendingWrite(
        Object.keys(collection),
        OnyxUtils.afterInit(() =>
            afterDelayedUpdates((wasReset) =>
                wasCollectionReset(collectionKey, collection, wasReset)
                    ? Promise.resolve()
                    : OnyxUtils.setCollectionWithRetry({collectionKey, collection: withoutResetKeys(collection, wasReset)}),
            ),
        ),
    );
}

/**
 * Returns persisted Onyx key-value pairs as a plain object.
 * Live RAM-only values and writes that have not reached storage are not included.
 * Treat the returned object and its nested values as read-only.
 */
function exportState(): Promise<Record<OnyxKey, OnyxValue<OnyxKey>>> {
    return OnyxUtils.afterInit(() =>
        Storage.getAll().then((entries) => {
            const state: Record<OnyxKey, OnyxValue<OnyxKey>> = {};

            for (const [key, value] of entries) {
                if (OnyxKeys.isRamOnlyKey(key)) {
                    continue;
                }
                state[key] = value;
            }

            return state;
        }),
    );
}

/**
 * Reads the current value of an Onyx key once, without subscribing. Use `useOnyx()` or
 * `Onyx.connectWithoutView()` when the value has to stay current.
 *
 * The read is served from the cache, which `init()` fills with the whole store, so it returns what a
 * subscription to the same key would deliver. The value is the cached one rather than a copy, so treat
 * it as read-only.
 *
 * @example
 * const report = await Onyx.get(`${ONYXKEYS.COLLECTION.REPORT}${reportID}`);
 * const allReports = await Onyx.get(ONYXKEYS.COLLECTION.REPORT);
 *
 * @param key ONYXKEY to read, either a collection key or a single key
 * @returns The current value, or `undefined` if the key has none.
 */
function get<TKey extends OnyxKey>(key: TKey): Promise<OnyxValue<TKey>> {
    return OnyxUtils.afterInit(() => Promise.resolve(cache.getState(key) as OnyxValue<TKey>));
}

/**
 * Reads several Onyx keys at once, without subscribing. Use `useOnyx()` or `Onyx.connectWithoutView()` when
 * the values have to stay current.
 *
 * Values come back in the order of the keys given, and each is what get() returns for its key. To read a
 * whole collection, pass the collection key rather than listing its members.
 *
 * @example
 * const [session, wallet, report] = await Onyx.multiGet([
 *     ONYXKEYS.SESSION,
 *     ONYXKEYS.WALLET,
 *     `${ONYXKEYS.COLLECTION.REPORT}${reportID}`,
 * ]);
 *
 * @param keys ONYXKEYS to read, in any mix of collection keys and single keys
 * @returns The values in the order of their keys, each `undefined` where a key has no value.
 */
function multiGet<const Keys extends readonly OnyxKey[]>(keys: Keys): Promise<{[Index in keyof Keys]: OnyxValue<Keys[Index]>}> {
    // map() widens the key tuple to an array, so the per-slot value types survive only through the cast.
    return OnyxUtils.afterInit(() => Promise.resolve(keys.map((key) => cache.getState(key)) as {[Index in keyof Keys]: OnyxValue<Keys[Index]>}));
}

const Onyx = {
    METHOD: OnyxUtils.METHOD,
    connect,
    connectWithoutView,
    set,
    multiSet,
    merge,
    mergeCollection,
    setCollection,
    update,
    clear,
    exportState,
    init,
    get,
    multiGet,
    registerLogger: Logger.registerLogger,
};

export default Onyx;
export type {OnyxUpdate, ConnectOptions, SetOptions, Connection};
