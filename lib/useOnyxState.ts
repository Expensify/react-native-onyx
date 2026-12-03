import {deepEqual} from 'fast-equals';
import {useCallback, useEffect, useMemo, useRef, useSyncExternalStore} from 'react';

import type {OnyxKey, OnyxValue} from './types';

import DependencyTrackingOnyxStateView from './DependencyTrackingOnyxStateView';
import cache from './OnyxCache';
import type {OnyxState} from './OnyxStateView';
import onyxSubscriptionManager from './OnyxSubscriptionManager';
import type {Subscription} from './OnyxSubscriptionManager';
import OnyxUtils from './OnyxUtils';

/** The `state` a `useOnyxState` selector reads from. See `OnyxState`. */
type OnyxStateView = OnyxState;

type UseOnyxStateSelector<TReturnValue> = (state: OnyxStateView) => TReturnValue;

type UseOnyxStateOptions<TReturnValue> = {
    /**
     * Equality for the selector's output. Defaults to `===` with a deep-equal fallback for objects.
     * When it returns true, the React update is skipped.
     *
     * The default does not deep-compare an output that is a value read straight from the store, such
     * as `state[key]`: a new reference there is returned as a new value, the way `useOnyx` without a
     * selector returns it.
     */
    selectorEquality?: (a: TReturnValue, b: TReturnValue) => boolean;
};

/** Shared by every hook: a selector runs to completion before another one starts. */
const stateView = new DependencyTrackingOnyxStateView();

const NO_READS: ReadonlyMap<OnyxKey, OnyxValue<OnyxKey>> = new Map();

type SnapshotCache<TValue> = {
    value: TValue;
    selector: UseOnyxStateSelector<TValue>;
    selectorEquality: (a: TValue, b: TValue) => boolean;
    /** The keys that were read in the selector run that produced `value`, with the values it read. */
    readValues: ReadonlyMap<OnyxKey, OnyxValue<OnyxKey>>;
};

/** True when `a` and `b` hold the same keys. */
function hasSameKeys(a: ReadonlyMap<OnyxKey, unknown>, b: ReadonlyMap<OnyxKey, unknown>): boolean {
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

/** True when every key still reads as the same reference it had when it was read. */
function areReadValuesUnchanged(readValues: ReadonlyMap<OnyxKey, OnyxValue<OnyxKey>>): boolean {
    for (const [key, value] of readValues) {
        if (!Object.is(cache.getState(key), value)) {
            return false;
        }
    }
    return true;
}

/** True when `output` is one of the values the selector read. */
function isReadValue(readValues: ReadonlyMap<OnyxKey, OnyxValue<OnyxKey>>, output: unknown): boolean {
    for (const value of readValues.values()) {
        if (value === output) {
            return true;
        }
    }
    return false;
}

/**
 * deepEqual for an object the selector freshly allocated with unchanged content. `isOutputEqual` has
 * already settled `===`, which covers primitives and frozen snapshot references.
 */
function defaultSelectorEquality<TValue>(a: TValue, b: TValue): boolean {
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
        return false;
    }
    return deepEqual(a, b);
}

/**
 * Compares a new selector output with the previous one. An output that is one of the values the
 * selector read from the store, say a whole collection, is settled by `===` under the default
 * equality.
 */
function isOutputEqual<TValue>(previousOutput: TValue, output: TValue, readValues: ReadonlyMap<OnyxKey, OnyxValue<OnyxKey>>, selectorEquality: (a: TValue, b: TValue) => boolean): boolean {
    if (Object.is(previousOutput, output)) {
        return true;
    }
    if (selectorEquality === defaultSelectorEquality && typeof output === 'object' && output !== null && isReadValue(readValues, output)) {
        return false;
    }
    return selectorEquality(previousOutput, output);
}

/** Runs one selector and caches its latest run. */
type Snapshotter<TValue> = {
    getSnapshot: () => TValue;
    /** The latest run of this snapshotter, `null` before its first one. */
    peek: () => SnapshotCache<TValue> | null;
};

type SnapshotterState<TValue> = {
    last: SnapshotCache<TValue> | null;
};

/**
 * Subscribes a component to a value derived from several Onyx keys. The selector gets a `state` view.
 *
 * Each selector run records the keys it read from `state`, and the hook subscribes to exactly those.
 * A run's output depends only on what it read, so a key it skipped can't change it until a key it did
 * read changes and the selector runs again. Reading `report_1` subscribes to that member only, while
 * reading the `report_` root subscribes to every member.
 *
 * Skips the React update when the output is equal to the previous one, per `selectorEquality`.
 *
 * Mounting before `Onyx.init` has hydrated runs the selector against an empty state and re-runs it
 * once init lands.
 */
function useOnyxState<TReturnValue>(selector: UseOnyxStateSelector<TReturnValue>, options: UseOnyxStateOptions<TReturnValue> = {}): TReturnValue {
    const {selectorEquality = defaultSelectorEquality} = options;

    // The snapshotter of the last committed render. A render that never commits does not touch it.
    const committedSnapshotterRef = useRef<Snapshotter<TReturnValue> | null>(null);
    const syncKeysRef = useRef<(() => void) | null>(null);

    // `useSyncExternalStore` unsubscribes and subscribes again whenever `subscribe` changes identity. A new
    // `subscribe` on every render would tear down and rebuild the Onyx subscription on every render, so it has
    // no dependencies and reads what it needs from refs. A new `getSnapshot` costs nothing, since React just
    // calls the latest one, so the snapshotter below can use the current `selector` without a ref.
    const subscribe = useCallback((onStoreChange: () => void) => {
        // React subscribes after the commit, so the snapshot behind the committed value is already there.
        let subscribedReads = committedSnapshotterRef.current?.peek()?.readValues ?? NO_READS;
        let subscription: Subscription | null = onyxSubscriptionManager.subscribe([...subscribedReads.keys()], handleStoreChange);

        // Subscribes to keys the selector's latest run started reading and unsubscribes from keys it stopped reading.
        function syncKeys() {
            const lastSnapshot = committedSnapshotterRef.current?.peek() ?? null;
            if (subscription === null || lastSnapshot === null || subscribedReads === lastSnapshot.readValues) {
                return;
            }
            const previousReads = subscribedReads;
            subscribedReads = lastSnapshot.readValues;
            if (hasSameKeys(previousReads, subscribedReads)) {
                return;
            }
            subscription.updateDeps([...subscribedReads.keys()]);
            // A write that landed on a newly read key before this point fired nobody.
            if (!areReadValuesUnchanged(subscribedReads)) {
                handleStoreChange();
            }
        }

        // Moving the subscription here rather than only after a commit matters when a run reads a new key
        // but returns an equal output: nothing commits then.
        function handleStoreChange() {
            if (subscription === null) {
                return;
            }
            onStoreChange();
            // `onStoreChange` usually runs `getSnapshot` already, so this call normally returns the cached value.
            // Calling it here keeps the keys current even when React has not run `getSnapshot` yet.
            committedSnapshotterRef.current?.getSnapshot();
            syncKeys();
        }
        syncKeysRef.current = syncKeys;

        // `Onyx.init` hydrates the cache without notifying anyone, so a selector that ran before it
        // finished saw an empty state and would never hear the stored values arrive. Re-read once
        // init lands.
        const initTask = OnyxUtils.getDeferredInitTask();
        if (!initTask.isResolved) {
            initTask.promise.then(handleStoreChange);
        }

        return () => {
            subscription?.unsubscribe();
            subscription = null;
        };
    }, []);

    // One snapshotter per selector. Its runs are cached in its own closure rather than in a ref shared
    // by every render, because React can throw a render away (a suspended or interrupted transition).
    // A shared ref would then hold the output of a selector that never reached the screen, and the next
    // run would be compared against it instead of the committed value.
    const snapshotter = useMemo((): Snapshotter<TReturnValue> => {
        const own: SnapshotterState<TReturnValue> = {last: null};

        function getSnapshot(): TReturnValue {
            // The first run has nothing of its own yet, so it starts from the committed snapshot.
            const previous = own.last ?? committedSnapshotterRef.current?.peek() ?? null;

            // React calls `getSnapshot` on every render, not only after a store change. When the selector and
            // every dep are the same references as last time, the output can't differ, so skip the selector
            // and its reads through the state view. A parent re-rendering a list of rows otherwise re-runs
            // every row's selector.
            if (previous !== null && previous.selector === selector && previous.selectorEquality === selectorEquality && areReadValuesUnchanged(previous.readValues)) {
                own.last = previous;
                return previous.value;
            }

            const {output, reads: readValues} = stateView.track(selector);

            // Hand back the previous reference when the output is equal, so React bails out via `===`
            // and an unchanged store keeps returning the same value even as `getSnapshot`'s identity moves.
            const value = previous !== null && isOutputEqual(previous.value, output, readValues, selectorEquality) ? previous.value : output;
            own.last = {value, selector, selectorEquality, readValues};
            return value;
        }

        return {getSnapshot, peek: () => own.last};
    }, [selector, selectorEquality]);

    // Declared before `useSyncExternalStore` so that on mount it runs ahead of `subscribe`, which reads it.
    useEffect(() => {
        committedSnapshotterRef.current = snapshotter;
    }, [snapshotter]);

    const value = useSyncExternalStore(subscribe, snapshotter.getSnapshot);

    // A render can run the selector without a store change, say with a new selector, so the keys can move here too.
    useEffect(() => {
        syncKeysRef.current?.();
    });

    return value;
}

export default useOnyxState;
export type {OnyxStateView, UseOnyxStateOptions, UseOnyxStateSelector};
