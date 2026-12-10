import {deepEqual} from 'fast-equals';
import {useCallback, useMemo, useSyncExternalStore} from 'react';
import {useSyncExternalStoreWithSelector} from 'use-sync-external-store/with-selector';

import type {OnyxKey, OnyxValue} from './types';

import cache from './OnyxCache';
import onyxSubscriptionManager from './OnyxSubscriptionManager';
import OnyxUtils from './OnyxUtils';

type UseOnyxSelector<TKey extends OnyxKey, TReturnValue = OnyxValue<TKey>> = (data: OnyxValue<TKey> | undefined) => TReturnValue;

type UseOnyxOptions<TKey extends OnyxKey, TReturnValue> = {
    /**
     * Select a subset of the key's data. Re-renders only when the selector's output changes by deep
     * equality, so an inline selector that allocates fresh objects/arrays each render is safe.
     */
    selector?: UseOnyxSelector<TKey, TReturnValue>;
};

/**
 * `loading` until `Onyx.init` has hydrated the cache, `loaded` afterwards.
 */
type FetchStatus = 'loading' | 'loaded';

type ResultMetadata = {
    status: FetchStatus;
};

type UseOnyxResult<TValue> = [NonNullable<TValue> | undefined, ResultMetadata];

function isOnyxInitialised(): boolean {
    return OnyxUtils.getDeferredInitTask().isResolved;
}

/**
 * `Onyx.init` hydrates the cache without notifying subscribers, so hooks that mounted before it finished need
 * this to re-render. It also covers keys whose value stays the same, so their status can switch to `loaded`.
 */
function subscribeToInit(onStoreChange: () => void): () => void {
    const cancelHydrationNotification = OnyxUtils.scheduleHydrationNotification(onStoreChange);
    return () => cancelHydrationNotification?.();
}

/**
 * Subscribes a component to an Onyx key, re-rendering when the value changes (for a collection key,
 * when any member changes; the value is the frozen collection object). Returns `[value, {status}]`,
 * `status` `loading` until `Onyx.init` has hydrated the cache.
 */
function useOnyx<TKey extends OnyxKey, TReturnValue = OnyxValue<TKey>>(key: TKey, options?: UseOnyxOptions<TKey, TReturnValue>): UseOnyxResult<TReturnValue> {
    const selector = options?.selector;

    const subscribe = useCallback((onStoreChange: () => void) => onyxSubscriptionManager.subscribe(key, onStoreChange).unsubscribe, [key]);
    const getSnapshot = useCallback(() => cache.getState(key) as OnyxValue<TKey> | undefined, [key]);

    const select = useCallback((data: OnyxValue<TKey> | undefined): TReturnValue | undefined => (selector ? selector(data) : (data as TReturnValue | undefined)) ?? undefined, [selector]);

    // Deep-equal only with a selector (its output may be freshly allocated); raw values are ref-stable.
    const isEqual = selector ? deepEqual : undefined;

    const value = useSyncExternalStoreWithSelector<OnyxValue<TKey> | undefined, TReturnValue | undefined>(subscribe, getSnapshot, undefined, select, isEqual);

    const isInitialised = useSyncExternalStore(subscribeToInit, isOnyxInitialised);

    // Until init has hydrated the cache, the key's value isn't known yet.
    const result = isInitialised ? (value as NonNullable<TReturnValue> | undefined) : undefined;
    const status: FetchStatus = isInitialised ? 'loaded' : 'loading';

    return useMemo<UseOnyxResult<TReturnValue>>(() => [result, {status}], [result, status]);
}

export default useOnyx;

export type {FetchStatus, ResultMetadata, UseOnyxResult, UseOnyxOptions, UseOnyxSelector};
