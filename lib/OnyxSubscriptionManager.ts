import type {CollectionKeyBase, KeyValueMapping, OnyxCollection, OnyxKey} from './types';

import * as Logger from './Logger';
import cache from './OnyxCache';
import OnyxKeys from './OnyxKeys';

/** Signals that a subscriber should re-read its snapshot. */
type Listener = () => void;

/**
 * A collection's notifications held during a batch. `previous` keeps a member's value from before the batch,
 * so delivery can skip member subscribers whose value ended up unchanged. A member held without a previous
 * value always notifies.
 */
type HeldCollection = {
    members: Set<OnyxKey>;
    previous: Record<OnyxKey, unknown>;
};

type Subscription = {
    /** Moves the subscription to `deps`, adding and removing only the keys that differ. */
    updateDeps: (deps: readonly OnyxKey[]) => void;
    unsubscribe: () => void;
};

/**
 * Indexes snapshot listeners by dependency key. A collection key is a dependency on all its members.
 */
class OnyxSubscriptionManager {
    private listenersByDep = new Map<OnyxKey, Set<Listener>>();

    private batchDepth = 0;

    private isDeliveringBatch = false;

    private deferredListeners = new Set<Listener>();

    private heldKeys = new Set<OnyxKey>();

    private heldCollections = new Map<CollectionKeyBase, HeldCollection>();

    /**
     * Subscribe to one or more dependencies, with one signal per dispatch.
     * With `shouldMergeBatches`, batches that arrive together give one signal in a following microtask. Hooks use it, because
     * every signal re-runs their selector, and a loop of `Onyx.update` calls would otherwise re-run it once per call.
     */
    subscribe(deps: OnyxKey | readonly OnyxKey[], listener: Listener, shouldMergeBatches = false): Subscription {
        // Give each subscription its own identity, even when callers share a callback.
        const signal = () => listener();
        const entry = shouldMergeBatches ? () => (this.isDeliveringBatch ? this.defer(signal) : signal()) : signal;
        let currentDeps: readonly OnyxKey[] | Set<OnyxKey> | null = typeof deps === 'string' ? [deps] : new Set(deps);
        for (const dep of currentDeps) {
            this.addListener(dep, entry);
        }

        return {
            updateDeps: (nextDeps) => {
                if (!currentDeps) {
                    return;
                }
                const previous = currentDeps instanceof Set ? currentDeps : new Set(currentDeps);
                const next = new Set(nextDeps);
                for (const dep of previous) {
                    if (!next.has(dep)) {
                        this.removeListener(dep, entry);
                    }
                }
                for (const dep of next) {
                    if (!previous.has(dep)) {
                        this.addListener(dep, entry);
                    }
                }
                currentDeps = next;
            },
            unsubscribe: () => {
                if (!currentDeps) {
                    return;
                }
                for (const dep of currentDeps) {
                    this.removeListener(dep, entry);
                }
                this.deferredListeners.delete(signal);
                currentDeps = null;
            },
        };
    }

    /** Signal the key and, for a member write, its parent collection. Held until the end of a running batch. */
    notifyKey(key: OnyxKey): void {
        if (this.batchDepth === 0) {
            this.dispatchKey(key);
            return;
        }

        // A member write is held with its collection, so the collection's subscribers fire once for the batch.
        const collectionKey = OnyxKeys.getCollectionKey(key);
        if (collectionKey !== undefined && collectionKey !== key) {
            this.getHeldCollection(collectionKey).members.add(key);
            return;
        }
        this.heldKeys.add(key);
    }

    /** Signal the collection and members not known to have kept their previous reference. Held until the end of a running batch. */
    notifyCollection<TKey extends CollectionKeyBase>(
        collectionKey: TKey,
        partialCollection: OnyxCollection<KeyValueMapping[TKey]>,
        partialPreviousCollection?: OnyxCollection<KeyValueMapping[TKey]>,
    ): void {
        if (this.batchDepth === 0) {
            this.dispatchCollection(collectionKey, partialCollection, partialPreviousCollection);
            return;
        }

        const heldCollection = this.getHeldCollection(collectionKey);
        for (const memberKey of Object.keys(partialCollection ?? {})) {
            if (heldCollection.members.has(memberKey)) {
                continue;
            }
            heldCollection.members.add(memberKey);
            if (partialPreviousCollection && Object.prototype.hasOwnProperty.call(partialPreviousCollection, memberKey)) {
                heldCollection.previous[memberKey] = partialPreviousCollection[memberKey];
            }
        }
    }

    /**
     * Runs `applyWrites` with notifications held back, then notifies every key it wrote, so no subscriber
     * sees the cache with only part of the writes applied. `applyWrites` must write the cache synchronously;
     * notifications from writes that settle later are delivered when they happen.
     */
    batch<T>(applyWrites: () => T): T {
        this.batchDepth++;
        try {
            return applyWrites();
        } finally {
            this.batchDepth--;
            if (this.batchDepth === 0) {
                this.deliverHeldNotifications();
            }
        }
    }

    private dispatchKey(key: OnyxKey): void {
        if (this.listenersByDep.size === 0) {
            return;
        }
        const collectionKey = OnyxKeys.getCollectionKey(key);
        const hasParentListeners = collectionKey !== undefined && collectionKey !== key && this.listenersByDep.has(collectionKey);
        if (!hasParentListeners) {
            this.dispatch(key);
        } else if (this.listenersByDep.has(key)) {
            this.dispatch(key, [collectionKey]);
        } else {
            this.dispatch(collectionKey);
        }
    }

    private dispatchCollection<TKey extends CollectionKeyBase>(
        collectionKey: TKey,
        partialCollection: OnyxCollection<KeyValueMapping[TKey]>,
        partialPreviousCollection?: OnyxCollection<KeyValueMapping[TKey]>,
    ): void {
        if (this.listenersByDep.size === 0) {
            return;
        }
        const changedKeys = Object.keys(partialCollection ?? {});
        if (changedKeys.length === 0) {
            return;
        }
        let firstDep: OnyxKey | undefined = this.listenersByDep.has(collectionKey) ? collectionKey : undefined;
        let otherDeps: OnyxKey[] | undefined;
        for (const memberKey of changedKeys) {
            if (memberKey === collectionKey || !this.listenersByDep.has(memberKey)) {
                continue;
            }
            // Without a previous entry, undefined may mean a removal rather than a no-op.
            if (partialPreviousCollection && Object.prototype.hasOwnProperty.call(partialPreviousCollection, memberKey) && cache.get(memberKey) === partialPreviousCollection[memberKey]) {
                continue;
            }
            if (firstDep === undefined) {
                firstDep = memberKey;
            } else {
                (otherDeps ??= []).push(memberKey);
            }
        }
        if (firstDep !== undefined) {
            this.dispatch(firstDep, otherDeps);
        }
    }

    /**
     * Wipe all subscriptions. Used by tests and `Onyx.clear()` follow-on.
     */
    clearAll(): void {
        this.listenersByDep.clear();
        this.heldKeys.clear();
        this.heldCollections.clear();
        this.deferredListeners.clear();
    }

    /**
     * True if there are any subscribers for the given key (exact or parent collection).
     */
    hasListenersForKey(key: OnyxKey): boolean {
        if (this.listenersByDep.has(key)) {
            return true;
        }

        const collectionKey = OnyxKeys.getCollectionKey(key);
        return collectionKey !== undefined && collectionKey !== key && this.listenersByDep.has(collectionKey);
    }

    private addListener(dep: OnyxKey, listener: Listener): void {
        let set = this.listenersByDep.get(dep);
        if (!set) {
            set = new Set();
            this.listenersByDep.set(dep, set);
        }
        set.add(listener);
    }

    private removeListener(dep: OnyxKey, listener: Listener): void {
        const set = this.listenersByDep.get(dep);
        if (!set?.delete(listener)) {
            return;
        }
        if (set.size === 0) {
            this.listenersByDep.delete(dep);
        }
    }

    private dispatch(firstDep: OnyxKey, otherDeps?: readonly OnyxKey[]): void {
        // A single bucket is already deduplicated by its Set.
        if (!otherDeps) {
            this.fireListeners(firstDep);
            return;
        }
        const fired = new Set<Listener>();
        this.fireListeners(firstDep, fired);
        for (const dep of otherDeps) {
            this.fireListeners(dep, fired);
        }
    }

    private fireListeners(dep: OnyxKey, fired?: Set<Listener>): void {
        const listeners = this.listenersByDep.get(dep);
        if (!listeners) {
            return;
        }

        // Copy first: a `Set` would also visit listeners subscribed during this loop.
        for (const listener of Array.from(listeners)) {
            if (fired?.has(listener)) {
                continue;
            }
            fired?.add(listener);
            this.safeInvoke(listener, dep);
        }
    }

    private getHeldCollection(collectionKey: CollectionKeyBase): HeldCollection {
        let heldCollection = this.heldCollections.get(collectionKey);
        if (!heldCollection) {
            heldCollection = {members: new Set(), previous: {}};
            this.heldCollections.set(collectionKey, heldCollection);
        }
        return heldCollection;
    }

    private deliverHeldNotifications(): void {
        // Snapshot and reset first, so writes made by listeners during delivery notify on their own.
        const heldKeys = [...this.heldKeys];
        const heldCollections = [...this.heldCollections];
        this.heldKeys.clear();
        this.heldCollections.clear();

        if (this.listenersByDep.size === 0) {
            return;
        }

        // Every dep is dispatched together, so a subscriber to several written keys is signalled once per batch.
        const deps: OnyxKey[] = [];
        for (const key of heldKeys) {
            if (this.listenersByDep.has(key)) {
                deps.push(key);
            }
        }
        for (const [collectionKey, {members, previous}] of heldCollections) {
            if (this.listenersByDep.has(collectionKey)) {
                deps.push(collectionKey);
            }
            for (const memberKey of members) {
                if (!this.listenersByDep.has(memberKey)) {
                    continue;
                }
                if (Object.prototype.hasOwnProperty.call(previous, memberKey) && cache.get(memberKey) === previous[memberKey]) {
                    continue;
                }
                deps.push(memberKey);
            }
        }

        const [firstDep, ...otherDeps] = deps;
        if (firstDep === undefined) {
            return;
        }
        this.isDeliveringBatch = true;
        this.dispatch(firstDep, otherDeps.length > 0 ? otherDeps : undefined);
        this.isDeliveringBatch = false;
    }

    private defer(listener: Listener): void {
        if (this.deferredListeners.size === 0) {
            queueMicrotask(() => {
                const listeners = Array.from(this.deferredListeners);
                this.deferredListeners.clear();
                for (const deferredListener of listeners) {
                    this.safeInvoke(deferredListener, 'batch');
                }
            });
        }
        this.deferredListeners.add(listener);
    }

    /**
     * Runs a listener, catching and logging any throw so one failing listener can't stop the rest.
     */
    private safeInvoke(fn: () => void, contextKey: OnyxKey): void {
        try {
            fn();
        } catch (error) {
            Logger.logAlert(`[OnyxSubscriptionManager] Listener threw an error for key '${contextKey}': ${error}`);
        }
    }
}

const onyxSubscriptionManager = new OnyxSubscriptionManager();

export default onyxSubscriptionManager;
export type {Subscription};
