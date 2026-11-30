import {act, renderHook} from '@testing-library/react-native';

import type {OnyxCollection, OnyxEntry, OnyxKey} from '../../lib';
import type {UseOnyxSelector} from '../../lib/useOnyx';
import type GenericCollection from '../utils/GenericCollection';

import Onyx, {useOnyx} from '../../lib';
import cache from '../../lib/OnyxCache';
import {resetDeferredInitTask} from '../../lib/OnyxUtils';
import StorageMock from '../../lib/storage';
import waitForPromisesToResolve from '../utils/waitForPromisesToResolve';

const ONYXKEYS = {
    TEST_KEY: 'test',
    TEST_KEY_2: 'test2',
    COLLECTION: {
        TEST_KEY: 'test_',
        TEST_KEY_2: 'test2_',
        RAM_ONLY_COLLECTION: 'ramOnlyCollection_',
    },
    RAM_ONLY_KEY: 'ramOnlyKey',
    RAM_ONLY_WITH_INITIAL_VALUE: 'ramOnlyWithInitialValue',
};

Onyx.init({
    keys: ONYXKEYS,
    skippableCollectionMemberIDs: ['skippable-id'],
    ramOnlyKeys: [ONYXKEYS.RAM_ONLY_KEY, ONYXKEYS.COLLECTION.RAM_ONLY_COLLECTION, ONYXKEYS.RAM_ONLY_WITH_INITIAL_VALUE],
    shouldSyncMultipleInstances: true,
});

beforeEach(async () => {
    await Onyx.clear();
});

describe('useOnyx', () => {
    describe('dynamic key', () => {
        beforeEach(() => {
            jest.spyOn(console, 'error').mockImplementation(jest.fn);
        });

        afterEach(() => {
            (console.error as unknown as jest.SpyInstance<void, Parameters<typeof console.error>>).mockRestore();
        });

        it('should not throw any errors when changing from a collection member key to another one', async () => {
            const {rerender} = renderHook((key: string) => useOnyx(key), {initialProps: `${ONYXKEYS.COLLECTION.TEST_KEY}1` as string});

            try {
                await act(async () => {
                    rerender(`${ONYXKEYS.COLLECTION.TEST_KEY}2`);
                });
            } catch (e) {
                fail('Expected to not throw any errors.');
            }
        });

        it('should return cached value immediately with loaded status when switching to a key that has data', async () => {
            Onyx.set(`${ONYXKEYS.COLLECTION.TEST_KEY}2`, 'test_value');

            const {result, rerender} = renderHook((key: string) => useOnyx(key), {initialProps: `${ONYXKEYS.COLLECTION.TEST_KEY}1` as string});

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loaded');

            // Switch to a key that has cached data
            rerender(`${ONYXKEYS.COLLECTION.TEST_KEY}2`);

            // Value and loaded status should be available synchronously, without waiting for promises
            expect(result.current[0]).toEqual('test_value');
            expect(result.current[1].status).toEqual('loaded');

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('test_value');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should return the new value when switching from a key with data to another key with different data', async () => {
            Onyx.set(`${ONYXKEYS.COLLECTION.TEST_KEY}1`, 'value_one');
            Onyx.set(`${ONYXKEYS.COLLECTION.TEST_KEY}2`, 'value_two');

            const {result, rerender} = renderHook((key: string) => useOnyx(key), {initialProps: `${ONYXKEYS.COLLECTION.TEST_KEY}1` as string});

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('value_one');
            expect(result.current[1].status).toEqual('loaded');

            // Switch to another key that also has data
            rerender(`${ONYXKEYS.COLLECTION.TEST_KEY}2`);

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('value_two');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should apply the selector against the new key data when switching keys', async () => {
            Onyx.set(`${ONYXKEYS.COLLECTION.TEST_KEY}1`, {id: 'entry1_id', name: 'entry1_name'});
            Onyx.set(`${ONYXKEYS.COLLECTION.TEST_KEY}2`, {id: 'entry2_id', name: 'entry2_name'});

            const selector = ((entry: OnyxEntry<{id: string; name: string}>) => entry?.name) as UseOnyxSelector<OnyxKey, string | undefined>;

            const {result, rerender} = renderHook((key: string) => useOnyx(key, {selector}), {initialProps: `${ONYXKEYS.COLLECTION.TEST_KEY}1` as string});

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('entry1_name');
            expect(result.current[1].status).toEqual('loaded');

            // Switch key — selector should run against the new key's data
            rerender(`${ONYXKEYS.COLLECTION.TEST_KEY}2`);

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('entry2_name');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should handle rapid key switching and settle on the final key value', async () => {
            Onyx.set(`${ONYXKEYS.COLLECTION.TEST_KEY}1`, 'value_one');
            Onyx.set(`${ONYXKEYS.COLLECTION.TEST_KEY}2`, 'value_two');
            Onyx.set(`${ONYXKEYS.COLLECTION.TEST_KEY}3`, 'value_three');

            const {result, rerender} = renderHook((key: string) => useOnyx(key), {initialProps: `${ONYXKEYS.COLLECTION.TEST_KEY}1` as string});

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('value_one');

            // Rapidly switch keys without waiting for promises between switches
            rerender(`${ONYXKEYS.COLLECTION.TEST_KEY}2`);
            rerender(`${ONYXKEYS.COLLECTION.TEST_KEY}3`);

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('value_three');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should correctly switch between non-collection keys', async () => {
            Onyx.set(ONYXKEYS.TEST_KEY, 'value_one');
            Onyx.set(ONYXKEYS.TEST_KEY_2, 'value_two');

            const {result, rerender} = renderHook((key: string) => useOnyx(key), {initialProps: ONYXKEYS.TEST_KEY as string});

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('value_one');
            expect(result.current[1].status).toEqual('loaded');

            rerender(ONYXKEYS.TEST_KEY_2);

            // Cached value should be available synchronously
            expect(result.current[0]).toEqual('value_two');
            expect(result.current[1].status).toEqual('loaded');

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('value_two');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should correctly return to a previously used key (A → B → A round-trip)', async () => {
            Onyx.set(`${ONYXKEYS.COLLECTION.TEST_KEY}1`, 'value_one');
            Onyx.set(`${ONYXKEYS.COLLECTION.TEST_KEY}2`, 'value_two');

            const {result, rerender} = renderHook((key: string) => useOnyx(key), {initialProps: `${ONYXKEYS.COLLECTION.TEST_KEY}1` as string});

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('value_one');
            expect(result.current[1].status).toEqual('loaded');

            // A → B
            rerender(`${ONYXKEYS.COLLECTION.TEST_KEY}2`);

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('value_two');
            expect(result.current[1].status).toEqual('loaded');

            // B → A
            rerender(`${ONYXKEYS.COLLECTION.TEST_KEY}1`);

            // Cached value should be available synchronously
            expect(result.current[0]).toEqual('value_one');
            expect(result.current[1].status).toEqual('loaded');

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('value_one');
            expect(result.current[1].status).toEqual('loaded');
        });
    });

    describe('misc', () => {
        it('should return value and loaded state when loading cached key', async () => {
            Onyx.set(ONYXKEYS.TEST_KEY, 'test');

            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));

            expect(result.current[0]).toEqual('test');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should return value from cache, and return updated value after a merge operation', async () => {
            Onyx.set(ONYXKEYS.TEST_KEY, 'test1');

            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));

            expect(result.current[0]).toEqual('test1');
            expect(result.current[1].status).toEqual('loaded');

            await act(async () => Onyx.merge(ONYXKEYS.TEST_KEY, 'test2'));

            expect(result.current[0]).toEqual('test2');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should keep reporting loading for a key another tab removed while a merge to it is pending', async () => {
            const syncCallback = (StorageMock.keepInstancesSync as jest.Mock).mock.calls.at(-1)?.[0];
            expect(syncCallback).toBeDefined();

            await Onyx.set(ONYXKEYS.TEST_KEY, 'before');
            await StorageMock.removeItem(ONYXKEYS.TEST_KEY);
            syncCallback([[ONYXKEYS.TEST_KEY, undefined]]);
            Onyx.merge(ONYXKEYS.TEST_KEY, 'after');

            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));

            // Same as after a local removal: the pending merge keeps the hook loading until it lands.
            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loading');

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('after');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should keep reporting loading for a known-empty key another tab removed while a merge to it is pending', async () => {
            const syncCallback = (StorageMock.keepInstancesSync as jest.Mock).mock.calls.at(-1)?.[0];
            expect(syncCallback).toBeDefined();

            // Given a key this tab knows is empty, which another tab then removes
            cache.addNullishStorageKey(ONYXKEYS.TEST_KEY);
            syncCallback([[ONYXKEYS.TEST_KEY, undefined]]);

            // When a merge to it is pending as a subscriber mounts
            Onyx.merge(ONYXKEYS.TEST_KEY, 'after');
            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));

            // Then the subscriber waits for the merge instead of seeing a loaded key with no value
            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loading');

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('after');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should initially return undefined and then return cached value after multiple merge operations', async () => {
            Onyx.merge(ONYXKEYS.TEST_KEY, 'test1');
            Onyx.merge(ONYXKEYS.TEST_KEY, 'test2');
            Onyx.merge(ONYXKEYS.TEST_KEY, 'test3');

            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));

            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loading');

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('test3');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should transition to loaded after a pending merge lands even when the selector output is unchanged', async () => {
            Onyx.merge(ONYXKEYS.TEST_KEY, {done: true});

            // Identical selector output before/after load would dedupe the load re-render and strand `loading`.
            const selector = (() => 'same') as UseOnyxSelector<OnyxKey, string>;
            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY, {selector}));

            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loading');

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('same');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should return loaded state after an Onyx.clear() call while connecting and loading from cache', async () => {
            await StorageMock.setItem(ONYXKEYS.TEST_KEY, 'test');

            Onyx.clear();

            const {result: result1} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));
            const {result: result2} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));

            expect(result1.current[0]).toBeUndefined();
            expect(result1.current[1].status).toEqual('loaded');
            expect(result2.current[0]).toBeUndefined();
            expect(result2.current[1].status).toEqual('loaded');

            Onyx.merge(ONYXKEYS.TEST_KEY, 'test2');
            await act(async () => waitForPromisesToResolve());

            expect(result1.current[0]).toEqual('test2');
            expect(result1.current[1].status).toEqual('loaded');
            expect(result2.current[0]).toEqual('test2');
            expect(result2.current[1].status).toEqual('loaded');
        });

        it('should not update the result when a new object with shallow-equal content is set', async () => {
            Onyx.set(ONYXKEYS.TEST_KEY, {id: 'test_id', name: 'test_name'});

            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));
            await act(async () => waitForPromisesToResolve());

            const firstResult = result.current;

            await act(async () => Onyx.set(ONYXKEYS.TEST_KEY, {id: 'test_id', name: 'test_name'}));

            expect(result.current).toBe(firstResult);
        });

        it('should preserve unchanged member references across collection updates', async () => {
            const entry1 = {id: 'entry1_id', name: 'entry1_name'};
            const entry2 = {id: 'entry2_id', name: 'entry2_name'};
            Onyx.mergeCollection(ONYXKEYS.COLLECTION.TEST_KEY, {
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]: entry1,
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`]: entry2,
            } as GenericCollection);

            const {result} = renderHook(() => useOnyx(ONYXKEYS.COLLECTION.TEST_KEY));
            await act(async () => waitForPromisesToResolve());

            const firstCollection = result.current[0] as OnyxCollection<{id: string; name: string}>;
            const firstEntry1Ref = firstCollection?.[`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`];

            await act(async () => Onyx.merge(`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`, {name: 'entry2_updated'}));

            const secondCollection = result.current[0] as OnyxCollection<{id: string; name: string}>;

            expect(secondCollection).not.toBe(firstCollection);
            expect(secondCollection?.[`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]).toBe(firstEntry1Ref);
        });

        it('should keep the same collection reference when no members change', async () => {
            Onyx.mergeCollection(ONYXKEYS.COLLECTION.TEST_KEY, {
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name'},
            } as GenericCollection);

            const {result} = renderHook(() => useOnyx(ONYXKEYS.COLLECTION.TEST_KEY));
            await act(async () => waitForPromisesToResolve());

            const firstResult = result.current;

            await act(async () => Onyx.set(`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`, {id: 'entry1_id', name: 'entry1_name'}));

            expect(result.current).toBe(firstResult);
        });
    });

    describe('selector', () => {
        it('should return selected data from a non-collection key', async () => {
            Onyx.set(ONYXKEYS.TEST_KEY, {id: 'test_id', name: 'test_name'});

            const {result} = renderHook(() =>
                useOnyx(ONYXKEYS.TEST_KEY, {
                    selector: ((entry: OnyxEntry<{id: string; name: string}>) => `id - ${entry?.id}, name - ${entry?.name}`) as UseOnyxSelector<OnyxKey, string>,
                }),
            );

            expect(result.current[0]).toEqual('id - test_id, name - test_name');
            expect(result.current[1].status).toEqual('loaded');

            await act(async () => Onyx.merge(ONYXKEYS.TEST_KEY, {id: 'changed_id', name: 'changed_name'}));

            expect(result.current[0]).toEqual('id - changed_id, name - changed_name');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should return selected data from a collection key', async () => {
            Onyx.mergeCollection(ONYXKEYS.COLLECTION.TEST_KEY, {
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name'},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`]: {id: 'entry2_id', name: 'entry2_name'},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry3`]: {id: 'entry3_id', name: 'entry3_name'},
            } as GenericCollection);

            const {result} = renderHook(() =>
                useOnyx(ONYXKEYS.COLLECTION.TEST_KEY, {
                    selector: ((entries: OnyxCollection<{id: string; name: string}>) =>
                        Object.entries(entries ?? {}).reduce<NonNullable<OnyxCollection<string>>>((acc, [key, value]) => {
                            acc[key] = value?.id;
                            return acc;
                        }, {})) as UseOnyxSelector<OnyxKey, NonNullable<OnyxCollection<string>>>,
                }),
            );

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual({
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]: 'entry1_id',
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`]: 'entry2_id',
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry3`]: 'entry3_id',
            });
            expect(result.current[1].status).toEqual('loaded');

            await act(async () => Onyx.merge(`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`, null));

            expect(result.current[0]).toEqual({
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]: 'entry1_id',
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry3`]: 'entry3_id',
            });
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should not change selected data if a property outside that data was changed', async () => {
            Onyx.set(ONYXKEYS.TEST_KEY, {id: 'test_id', name: 'test_name'});

            // primitive
            const {result: primitiveResult} = renderHook(() =>
                useOnyx(ONYXKEYS.TEST_KEY, {
                    selector: ((entry: OnyxEntry<{id: string; name: string}>) => entry?.id) as UseOnyxSelector<OnyxKey, string>,
                }),
            );

            // object
            const {result: objectResult} = renderHook(() =>
                useOnyx(ONYXKEYS.TEST_KEY, {
                    selector: ((entry: OnyxEntry<{id: string; name: string}>) => ({id: entry?.id})) as UseOnyxSelector<OnyxKey, {id?: string}>,
                }),
            );

            // array
            const {result: arrayResult} = renderHook(() =>
                useOnyx(ONYXKEYS.TEST_KEY, {
                    selector: ((entry: OnyxEntry<{id: string; name: string}>) => [{id: entry?.id}]) as UseOnyxSelector<OnyxKey, Array<{id?: string}>>,
                }),
            );

            await act(async () => waitForPromisesToResolve());

            const oldPrimitiveResult = primitiveResult.current;
            const oldObjectResult = objectResult.current;
            const oldArrayResult = arrayResult.current;

            await act(async () => Onyx.merge(ONYXKEYS.TEST_KEY, {name: 'test_name_changed'}));

            // must be the same reference
            expect(oldPrimitiveResult).toBe(primitiveResult.current);
            expect(oldObjectResult).toBe(objectResult.current);
            expect(oldArrayResult).toBe(arrayResult.current);
        });

        it('should not change selected collection data if a property outside that data was changed', async () => {
            Onyx.mergeCollection(ONYXKEYS.COLLECTION.TEST_KEY, {
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name'},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`]: {id: 'entry2_id', name: 'entry2_name'},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry3`]: {id: 'entry3_id', name: 'entry3_name'},
            } as GenericCollection);

            const {result} = renderHook(() =>
                useOnyx(ONYXKEYS.COLLECTION.TEST_KEY, {
                    selector: ((entry: OnyxEntry<{id: string; name: string}>) => ({id: entry?.id})) as UseOnyxSelector<OnyxKey, {id?: string}>,
                }),
            );

            await act(async () => waitForPromisesToResolve());

            const oldResult = result.current;

            await act(async () => Onyx.merge(`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`, {name: 'entry2_changed'}));

            // must be the same reference
            expect(oldResult).toBe(result.current);
        });

        it('should keep result identity when a new subscriber with the same key and selector mounts', async () => {
            Onyx.set(ONYXKEYS.TEST_KEY, {id: 'test_id', name: 'test_name'});

            const selector = ((entry: OnyxEntry<{id: string; name: string}>) => ({id: entry?.id})) as UseOnyxSelector<OnyxKey, {id?: string}>;

            const {result, rerender} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY, {selector}));

            await act(async () => waitForPromisesToResolve());

            const oldResult = result.current;

            // A subscriber that mounts later computes its own content-equal selector output and publishes it into the shared snapshot cache slot.
            renderHook(() => useOnyx(ONYXKEYS.TEST_KEY, {selector}));

            await act(async () => waitForPromisesToResolve());

            rerender(undefined);

            // must be the same reference — the new subscriber's content-equal result must not replace it
            expect(result.current).toBe(oldResult);
        });

        it('should always use the current selector reference to return new data', async () => {
            Onyx.set(ONYXKEYS.TEST_KEY, {id: 'test_id', name: 'test_name'});

            let selector: UseOnyxSelector<OnyxKey, string> = ((entry: OnyxEntry<{id: string; name: string}>) => `id - ${entry?.id}, name - ${entry?.name}`) as UseOnyxSelector<
                OnyxKey,
                string
            >;

            const {result, rerender} = renderHook(() =>
                useOnyx(ONYXKEYS.TEST_KEY, {
                    selector,
                }),
            );

            expect(result.current[0]).toEqual('id - test_id, name - test_name');
            expect(result.current[1].status).toEqual('loaded');

            selector = ((entry: OnyxEntry<{id: string; name: string}>) => `id - ${entry?.id}, name - ${entry?.name} - selector changed synchronously`) as UseOnyxSelector<OnyxKey, string>;

            rerender(undefined);

            expect(result.current[0]).toEqual('id - test_id, name - test_name - selector changed synchronously');
            expect(result.current[1].status).toEqual('loaded');

            selector = ((entry: OnyxEntry<{id: string; name: string}>) => `id - ${entry?.id}, name - ${entry?.name} - selector changed after macrotask`) as UseOnyxSelector<OnyxKey, string>;

            await act(async () => {
                // This is necessary to avoid regressions of the selector interleaving bug, see https://github.com/Expensify/App/issues/79449
                await waitForPromisesToResolve();
                rerender(undefined);
            });

            expect(result.current[0]).toEqual('id - test_id, name - test_name - selector changed after macrotask');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should memoize selector output and return same reference when input unchanged', async () => {
            Onyx.set(ONYXKEYS.TEST_KEY, {id: 'test_id', name: 'test_name', count: 1});

            const {result} = renderHook(() =>
                useOnyx(ONYXKEYS.TEST_KEY, {
                    selector: ((entry: OnyxEntry<{id: string; name: string; count: number}>) => ({
                        id: entry?.id,
                        name: entry?.name,
                    })) as UseOnyxSelector<OnyxKey, {id?: string; name?: string}>,
                }),
            );

            await act(async () => waitForPromisesToResolve());

            const firstResult = result.current[0];

            // Trigger another render without changing the data
            await act(async () => waitForPromisesToResolve());

            // Should return the exact same reference due to memoization
            expect(result.current[0]).toBe(firstResult);
        });

        it('should return new reference when selector input changes', async () => {
            Onyx.set(ONYXKEYS.TEST_KEY, {id: 'test_id', name: 'test_name'});

            const {result} = renderHook(() =>
                useOnyx(ONYXKEYS.TEST_KEY, {
                    selector: ((entry: OnyxEntry<{id: string; name: string}>) => ({
                        id: entry?.id,
                        name: entry?.name,
                    })) as UseOnyxSelector<OnyxKey, {id?: string; name?: string}>,
                }),
            );

            await act(async () => waitForPromisesToResolve());

            const firstResult = result.current[0];

            // Change the data
            await act(async () => Onyx.merge(ONYXKEYS.TEST_KEY, {id: 'changed_id'}));

            // Should return a new reference since data changed
            expect(result.current[0]).not.toBe(firstResult);
            expect(result.current[0]).toEqual({id: 'changed_id', name: 'test_name'});
        });

        it('should memoize selector output using deep equality check', async () => {
            let selectorCallCount = 0;

            Onyx.set(ONYXKEYS.TEST_KEY, {id: 'test_id', name: 'test_name'});

            const {result} = renderHook(() =>
                useOnyx(ONYXKEYS.TEST_KEY, {
                    selector: ((entry: OnyxEntry<{id: string; name: string}>) => {
                        selectorCallCount++;
                        return {id: entry?.id, name: entry?.name};
                    }) as UseOnyxSelector<OnyxKey, {id?: string; name?: string}>,
                }),
            );

            await act(async () => waitForPromisesToResolve());

            const firstResult = result.current[0];
            const initialCallCount = selectorCallCount;

            // Add a property that will change object reference but keep selected data same
            await act(async () => Onyx.merge(ONYXKEYS.TEST_KEY, {extraProp: 'new'}));

            // Selector should be called again due to input object reference change
            expect(selectorCallCount).toBe(initialCallCount + 1);
            // But output should be the same reference due to deep equality check in memoized selector
            expect(result.current[0]).toBe(firstResult);
        });

        it('should memoize primitive selector results correctly', async () => {
            Onyx.set(ONYXKEYS.TEST_KEY, {count: 5, name: 'test'});

            const {result} = renderHook(() =>
                useOnyx(ONYXKEYS.TEST_KEY, {
                    selector: ((entry: OnyxEntry<{count: number; name: string}>) => entry?.count || 0) as UseOnyxSelector<OnyxKey, number>,
                }),
            );

            await act(async () => waitForPromisesToResolve());

            const firstResult = result.current[0];
            expect(firstResult).toBe(5);

            // Change unrelated property
            await act(async () => Onyx.merge(ONYXKEYS.TEST_KEY, {name: 'changed'}));

            // Should return the same primitive value (number 5)
            expect(result.current[0]).toBe(firstResult);
            expect(result.current[0]).toBe(5);

            // Change the selected property
            await act(async () => Onyx.merge(ONYXKEYS.TEST_KEY, {count: 10}));

            // Should return new value
            expect(result.current[0]).not.toBe(firstResult);
            expect(result.current[0]).toBe(10);
        });

        it('should recompute selector when dependencies change even if input data stays the same', async () => {
            const testCollection = {
                [`${ONYXKEYS.COLLECTION.TEST_KEY}1`]: {id: '1', value: 'item1'},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}2`]: {id: '2', value: 'item2'},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}3`]: {id: '3', value: 'item3'},
            };

            await act(async () => Onyx.mergeCollection(ONYXKEYS.COLLECTION.TEST_KEY, testCollection as GenericCollection));

            let filterIds = ['1'];
            let selectorCallCount = 0;

            const {result, rerender} = renderHook(() =>
                useOnyx(ONYXKEYS.COLLECTION.TEST_KEY, {
                    selector: (collection) => {
                        selectorCallCount++;
                        return filterIds.map((id) => (collection as OnyxCollection<GenericCollection>)?.[`${ONYXKEYS.COLLECTION.TEST_KEY}${id}`]).filter(Boolean);
                    },
                }),
            );

            await act(async () => waitForPromisesToResolve());

            // Record count after initial stabilization
            const initialCallCount = selectorCallCount;
            const initialResult = result.current[0];

            // Should return item with id '1'
            expect(initialResult).toEqual([{id: '1', value: 'item1'}]);

            // Change dependencies without changing underlying data
            await act(async () => {
                filterIds = ['1', '2'];
                rerender(ONYXKEYS.COLLECTION.TEST_KEY);
            });

            // Selector should recompute and return items with id '1' and '2'
            expect(result.current[0]).toEqual([
                {id: '1', value: 'item1'},
                {id: '2', value: 'item2'},
            ]);
            expect(selectorCallCount).toBeGreaterThan(initialCallCount);

            // Record count after first dependency change
            const firstChangeCallCount = selectorCallCount;

            // Change dependencies again
            await act(async () => {
                filterIds = ['2', '3'];
                rerender(ONYXKEYS.COLLECTION.TEST_KEY);
            });

            // Selector should recompute and return items with id '2' and '3'
            expect(result.current[0]).toEqual([
                {id: '2', value: 'item2'},
                {id: '3', value: 'item3'},
            ]);
            expect(selectorCallCount).toBeGreaterThan(firstChangeCallCount);
        });

        it('should handle complex dependency scenarios with multiple values', async () => {
            type TestItem = {id: string; category: string; priority: number};
            const testData = {
                [`${ONYXKEYS.COLLECTION.TEST_KEY}item1`]: {id: 'item1', category: 'A', priority: 1},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}item2`]: {id: 'item2', category: 'B', priority: 2},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}item3`]: {id: 'item3', category: 'A', priority: 3},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}item4`]: {id: 'item4', category: 'B', priority: 4},
            };

            await act(async () => Onyx.mergeCollection(ONYXKEYS.COLLECTION.TEST_KEY, testData as GenericCollection));

            let categoryFilter = 'A';
            let sortAscending = true;

            const {result, rerender} = renderHook(() =>
                useOnyx(ONYXKEYS.COLLECTION.TEST_KEY, {
                    selector: (collection) => {
                        const typedCollection = collection as OnyxCollection<TestItem>;
                        if (!typedCollection) return [];

                        const filtered = Object.values(typedCollection).filter((item) => item?.category === categoryFilter);

                        return filtered.sort((a, b) => (sortAscending ? (a?.priority ?? 0) - (b?.priority ?? 0) : (b?.priority ?? 0) - (a?.priority ?? 0)));
                    },
                }),
            );

            await act(async () => waitForPromisesToResolve());

            // Should return category A items sorted ascending
            expect(result.current[0]).toEqual([
                {id: 'item1', category: 'A', priority: 1},
                {id: 'item3', category: 'A', priority: 3},
            ]);

            // Change sort order only
            await act(async () => {
                sortAscending = false;
                rerender(ONYXKEYS.COLLECTION.TEST_KEY);
            });

            // Should return category A items sorted descending
            expect(result.current[0]).toEqual([
                {id: 'item3', category: 'A', priority: 3},
                {id: 'item1', category: 'A', priority: 1},
            ]);

            // Change category filter
            await act(async () => {
                categoryFilter = 'B';
                rerender(ONYXKEYS.COLLECTION.TEST_KEY);
            });

            // Should return category B items sorted descending
            expect(result.current[0]).toEqual([
                {id: 'item4', category: 'B', priority: 4},
                {id: 'item2', category: 'B', priority: 2},
            ]);
        });

        it('should not trigger unnecessary recomputations when dependencies remain the same', async () => {
            await act(async () => Onyx.set(ONYXKEYS.TEST_KEY, {value: 'test'}));

            const dependencies = ['constant'];
            let selectorCallCount = 0;
            const selector = ((data) => {
                selectorCallCount++;
                return `${dependencies.join(',')}:${(data as {value?: string})?.value}`;
            }) as UseOnyxSelector<OnyxKey, string>;

            const {result, rerender} = renderHook(() =>
                useOnyx(ONYXKEYS.TEST_KEY, {
                    selector,
                }),
            );

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toBe('constant:test');
            expect(selectorCallCount).toBe(1);

            // Force rerender without changing dependencies
            await act(async () => {
                rerender(ONYXKEYS.COLLECTION.TEST_KEY);
            });

            // Selector should not recompute since dependencies haven't changed
            expect(result.current[0]).toBe('constant:test');
            expect(selectorCallCount).toBe(1);

            // Update underlying data
            await act(async () => Onyx.merge(ONYXKEYS.TEST_KEY, {value: 'updated'}));

            // Selector should recompute due to data change
            expect(result.current[0]).toBe('constant:updated');
            expect(selectorCallCount).toBe(2);
        });
    });

    describe('dependencies', () => {
        it('should return the updated selected value when a external value passed to the dependencies list changes', async () => {
            Onyx.mergeCollection(ONYXKEYS.COLLECTION.TEST_KEY, {
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name'},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`]: {id: 'entry2_id', name: 'entry2_name'},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry3`]: {id: 'entry3_id', name: 'entry3_name'},
            } as GenericCollection);

            let externalValue = 'ex1';

            const {result, rerender} = renderHook(() =>
                useOnyx(ONYXKEYS.COLLECTION.TEST_KEY, {
                    selector: ((entries: OnyxCollection<{id: string; name: string}>) =>
                        Object.entries(entries ?? {}).reduce<NonNullable<OnyxCollection<string>>>((acc, [key, value]) => {
                            acc[key] = `${value?.id}_${externalValue}`;
                            return acc;
                        }, {})) as UseOnyxSelector<OnyxKey, NonNullable<OnyxCollection<string>>>,
                }),
            );

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual({
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]: 'entry1_id_ex1',
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`]: 'entry2_id_ex1',
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry3`]: 'entry3_id_ex1',
            });
            expect(result.current[1].status).toEqual('loaded');

            externalValue = 'ex2';

            await act(async () => {
                rerender(undefined);
            });

            expect(result.current[0]).toEqual({
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]: 'entry1_id_ex2',
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`]: 'entry2_id_ex2',
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry3`]: 'entry3_id_ex2',
            });
            expect(result.current[1].status).toEqual('loaded');
        });
    });

    describe('skippable collection member ids', () => {
        it('should always return undefined entry when subscribing to a collection with skippable member ids', async () => {
            Onyx.mergeCollection(ONYXKEYS.COLLECTION.TEST_KEY, {
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name'},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`]: {id: 'entry2_id', name: 'entry2_name'},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}skippable-id`]: {id: 'skippable-id_id', name: 'skippable-id_name'},
            } as GenericCollection);

            const {result} = renderHook(() => useOnyx(ONYXKEYS.COLLECTION.TEST_KEY));

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual({
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name'},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`]: {id: 'entry2_id', name: 'entry2_name'},
            });
            expect(result.current[1].status).toEqual('loaded');

            await act(async () =>
                Onyx.mergeCollection(ONYXKEYS.COLLECTION.TEST_KEY, {
                    [`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name_changed'},
                    [`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`]: {id: 'entry2_id', name: 'entry2_name_changed'},
                    [`${ONYXKEYS.COLLECTION.TEST_KEY}skippable-id`]: {id: 'skippable-id_id', name: 'skippable-id_name_changed'},
                } as GenericCollection),
            );

            expect(result.current[0]).toEqual({
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name_changed'},
                [`${ONYXKEYS.COLLECTION.TEST_KEY}entry2`]: {id: 'entry2_id', name: 'entry2_name_changed'},
            });
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should always return undefined when subscribing to a skippable collection member id', async () => {
            await StorageMock.setItem<string>(`${ONYXKEYS.COLLECTION.TEST_KEY}skippable-id`, 'skippable-id_value');

            const {result} = renderHook(() => useOnyx(`${ONYXKEYS.COLLECTION.TEST_KEY}skippable-id`));

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loaded');

            await act(async () => Onyx.merge(`${ONYXKEYS.COLLECTION.TEST_KEY}skippable-id`, 'skippable-id_value_changed'));

            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loaded');
        });
    });

    describe('RAM-only keys', () => {
        it('should not return stale storage data for a RAM-only key', async () => {
            await StorageMock.setItem(ONYXKEYS.RAM_ONLY_KEY, 'stale_value');

            const {result} = renderHook(() => useOnyx(ONYXKEYS.RAM_ONLY_KEY));

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should return value and loaded state after setting a RAM-only key', async () => {
            const {result} = renderHook(() => useOnyx(ONYXKEYS.RAM_ONLY_KEY));

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loaded');

            await act(async () => Onyx.set(ONYXKEYS.RAM_ONLY_KEY, 'fresh_value'));

            expect(result.current[0]).toEqual('fresh_value');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should return updated value after merge on a RAM-only key', async () => {
            await act(async () => Onyx.set(ONYXKEYS.RAM_ONLY_KEY, {name: 'test'}));

            const {result} = renderHook(() => useOnyx(ONYXKEYS.RAM_ONLY_KEY));

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual({name: 'test'});
            expect(result.current[1].status).toEqual('loaded');

            await act(async () => Onyx.merge(ONYXKEYS.RAM_ONLY_KEY, {age: 25}));

            expect(result.current[0]).toEqual({name: 'test', age: 25});
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should return collection data from cache for a RAM-only collection key', async () => {
            await act(async () =>
                Onyx.mergeCollection(ONYXKEYS.COLLECTION.RAM_ONLY_COLLECTION, {
                    [`${ONYXKEYS.COLLECTION.RAM_ONLY_COLLECTION}entry1`]: {id: '1'},
                    [`${ONYXKEYS.COLLECTION.RAM_ONLY_COLLECTION}entry2`]: {id: '2'},
                } as GenericCollection),
            );

            const {result} = renderHook(() => useOnyx(ONYXKEYS.COLLECTION.RAM_ONLY_COLLECTION));

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual({
                [`${ONYXKEYS.COLLECTION.RAM_ONLY_COLLECTION}entry1`]: {id: '1'},
                [`${ONYXKEYS.COLLECTION.RAM_ONLY_COLLECTION}entry2`]: {id: '2'},
            });
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should return value for a RAM-only collection member after set', async () => {
            const {result} = renderHook(() => useOnyx(`${ONYXKEYS.COLLECTION.RAM_ONLY_COLLECTION}entry1`));

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loaded');

            await act(async () => Onyx.set(`${ONYXKEYS.COLLECTION.RAM_ONLY_COLLECTION}entry1`, {id: 'fresh'}));

            expect(result.current[0]).toEqual({id: 'fresh'});
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should work with selector on a RAM-only key', async () => {
            await act(async () => Onyx.set(ONYXKEYS.RAM_ONLY_KEY, {id: 'test_id', name: 'test_name'}));

            const {result} = renderHook(() =>
                useOnyx(ONYXKEYS.RAM_ONLY_KEY, {
                    selector: ((entry: OnyxEntry<{id: string; name: string}>) => entry?.id) as UseOnyxSelector<OnyxKey, string | undefined>,
                }),
            );

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('test_id');
            expect(result.current[1].status).toEqual('loaded');

            await act(async () => Onyx.merge(ONYXKEYS.RAM_ONLY_KEY, {id: 'changed_id'}));

            expect(result.current[0]).toEqual('changed_id');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should return `undefined` after clearing a RAM-only key', async () => {
            await act(async () => Onyx.set(ONYXKEYS.RAM_ONLY_KEY, 'value'));

            const {result} = renderHook(() => useOnyx(ONYXKEYS.RAM_ONLY_KEY));

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('value');
            expect(result.current[1].status).toEqual('loaded');

            await act(async () => Onyx.clear());

            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loaded');
        });
    });

    // Regression coverage for Expensify/App#87850 ("[Onyx] Fix extra mount render introduced in useOnyx v3.0.59").
    // The bug: `subscribe` unconditionally reset `resultRef.current` to a fresh tuple, including on initial mount.
    // `useSyncExternalStore` then observed a different snapshot reference post-subscribe and scheduled an extra
    // render per `useOnyx` hook. The fix guards the reset behind `hasMountedRef` so it only runs on re-subscription.
    describe('initial mount render count', () => {
        it('should render only once when the key has a value already in Onyx cache', async () => {
            await Onyx.set(ONYXKEYS.TEST_KEY, 'cached_value');

            let renderCount = 0;
            const {result} = renderHook(() => {
                renderCount++;
                return useOnyx(ONYXKEYS.TEST_KEY);
            });

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('cached_value');
            expect(result.current[1].status).toEqual('loaded');
            // A single render — no extra render caused by subscribe resetting state on initial mount.
            expect(renderCount).toBe(1);
        });
    });

    describe('bulk set of deep-equal values', () => {
        it('should not re-render collection and member subscribers when setCollection writes deep-equal members', async () => {
            const memberKey1 = `${ONYXKEYS.COLLECTION.TEST_KEY}1`;
            const memberKey2 = `${ONYXKEYS.COLLECTION.TEST_KEY}2`;

            // Given a cached collection and components subscribed to the collection and to one member
            await Onyx.setCollection(ONYXKEYS.COLLECTION.TEST_KEY, {
                [memberKey1]: {id: 1, items: [{name: 'a'}]},
                [memberKey2]: {id: 2},
            });

            let collectionRenderCount = 0;
            const {result: collectionResult} = renderHook(() => {
                collectionRenderCount++;
                return useOnyx(ONYXKEYS.COLLECTION.TEST_KEY);
            });
            let memberRenderCount = 0;
            const {result: memberResult} = renderHook(() => {
                memberRenderCount++;
                return useOnyx(memberKey1);
            });
            await act(async () => waitForPromisesToResolve());
            const initialCollection = collectionResult.current[0];
            const initialMember = memberResult.current[0];
            const collectionRendersBefore = collectionRenderCount;
            const memberRendersBefore = memberRenderCount;

            // When the same collection is set again with new but deep-equal objects, like a full reconnect response
            await act(async () =>
                Onyx.setCollection(ONYXKEYS.COLLECTION.TEST_KEY, {
                    [memberKey1]: {id: 1, items: [{name: 'a'}]},
                    [memberKey2]: {id: 2},
                }),
            );

            // Then both components keep the same objects and don't re-render, since nothing changed
            expect(collectionResult.current[0]).toBe(initialCollection);
            expect(memberResult.current[0]).toBe(initialMember);
            expect(collectionRenderCount).toBe(collectionRendersBefore);
            expect(memberRenderCount).toBe(memberRendersBefore);
        });
    });

    describe('loading status', () => {
        it('should report loading while a pending merge is in flight, then loaded once it resolves', async () => {
            Onyx.merge(ONYXKEYS.TEST_KEY, 'test1');
            Onyx.merge(ONYXKEYS.TEST_KEY, 'test2');
            Onyx.merge(ONYXKEYS.TEST_KEY, 'test3');

            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));

            expect(result.current[1].status).toEqual('loading');

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('test3');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should report loaded immediately for a cached value with no pending merge', async () => {
            Onyx.set(ONYXKEYS.TEST_KEY, 'cached');

            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));

            expect(result.current[0]).toEqual('cached');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should not flip back to loading for a merge queued after the hook has already connected', async () => {
            await Onyx.set(ONYXKEYS.TEST_KEY, 'existing');

            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));

            // Let the hook complete its first connection.
            await act(async () => waitForPromisesToResolve());
            expect(result.current[0]).toEqual('existing');
            expect(result.current[1].status).toEqual('loaded');

            // A merge queued after the hook has connected is an optimistic update, so status must stay loaded
            // so already-shown data is never blanked mid-interaction.
            await act(async () => {
                Onyx.merge(ONYXKEYS.TEST_KEY, 'updated');
                await waitForPromisesToResolve();
            });
            expect(result.current[0]).toEqual('updated');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should not re-enter loading after the value is cleared while connected', async () => {
            await Onyx.set(ONYXKEYS.TEST_KEY, 'existing');

            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));

            await act(async () => waitForPromisesToResolve());
            expect(result.current[1].status).toEqual('loaded');

            // Clear the value and queue a merge to repopulate it. The hook has already connected, so this is
            // not a first connection and status must stay loaded; a value going away does not re-trigger loading.
            await act(async () => {
                Onyx.set(ONYXKEYS.TEST_KEY, null);
                Onyx.merge(ONYXKEYS.TEST_KEY, 'again');
                await waitForPromisesToResolve();
            });
            expect(result.current[0]).toEqual('again');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should report loading with a selector while a merge is pending, then return the selected value', async () => {
            const selector = ((entry: OnyxEntry<{id: string}>) => entry?.id) as UseOnyxSelector<OnyxKey, string | undefined>;

            Onyx.merge(ONYXKEYS.TEST_KEY, {id: 'abc'});

            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY, {selector}));

            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loading');

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual('abc');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should show a cached value as loaded when a merge is pending on first render', async () => {
            await Onyx.set(ONYXKEYS.TEST_KEY, {a: 1});

            Onyx.merge(ONYXKEYS.TEST_KEY, {a: 1});

            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));

            expect(result.current[0]).toEqual({a: 1});
            expect(result.current[1].status).toEqual('loaded');

            await act(async () => waitForPromisesToResolve());

            expect(result.current[0]).toEqual({a: 1});
            expect(result.current[1].status).toEqual('loaded');
        });
    });

    describe('clear', () => {
        it('should return the cleared value for both existing and newly-connected subscribers, then propagate a later merge', async () => {
            await Onyx.set(ONYXKEYS.TEST_KEY, 'test');

            const {result: existing} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));
            await act(async () => waitForPromisesToResolve());
            expect(existing.current[0]).toEqual('test');

            await act(async () => Onyx.clear());

            // A subscriber that connects after the clear sees the cleared value, not stale data.
            const {result: fresh} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));
            await act(async () => waitForPromisesToResolve());

            expect(existing.current[0]).toBeUndefined();
            expect(existing.current[1].status).toEqual('loaded');
            expect(fresh.current[0]).toBeUndefined();
            expect(fresh.current[1].status).toEqual('loaded');

            // A merge after the clear reaches both the pre-clear and post-clear subscribers.
            await act(async () => Onyx.merge(ONYXKEYS.TEST_KEY, 'test2'));

            expect(existing.current[0]).toEqual('test2');
            expect(fresh.current[0]).toEqual('test2');
        });

        it('should return the cleared value then propagate a later merge for a collection member key', async () => {
            const memberKey = `${ONYXKEYS.COLLECTION.TEST_KEY}entry1`;
            await Onyx.set(memberKey, 'test');

            const {result: existing} = renderHook(() => useOnyx(memberKey));
            await act(async () => waitForPromisesToResolve());
            expect(existing.current[0]).toEqual('test');

            await act(async () => Onyx.clear());

            const {result: fresh} = renderHook(() => useOnyx(memberKey));
            await act(async () => waitForPromisesToResolve());

            expect(existing.current[0]).toBeUndefined();
            expect(existing.current[1].status).toEqual('loaded');
            expect(fresh.current[0]).toBeUndefined();
            expect(fresh.current[1].status).toEqual('loaded');

            await act(async () => Onyx.merge(memberKey, 'test2'));

            expect(existing.current[0]).toEqual('test2');
            expect(fresh.current[0]).toEqual('test2');
        });
    });
    describe('before Onyx.init has finished', () => {
        // Providers above the app's migration gate subscribe during a cold start, before the cache has
        // been hydrated, so put Onyx back to "not initialised" for these.
        beforeEach(async () => {
            // `Onyx.clear()` waits for init, so clear storage directly before taking init away.
            await StorageMock.clear();
            resetDeferredInitTask();
        });

        afterEach(async () => {
            Onyx.init({keys: ONYXKEYS});
            await act(async () => waitForPromisesToResolve());
        });

        it('should report loading until init hydrates the cache, then deliver the stored value', async () => {
            // Given a value already in storage and a subscriber mounted before init runs
            await StorageMock.setItem(ONYXKEYS.TEST_KEY, 'from storage');

            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));

            // Then it reports loading rather than claiming the key has no value
            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loading');

            // When init hydrates the cache
            Onyx.init({keys: ONYXKEYS});
            await act(async () => waitForPromisesToResolve());

            // Then the subscriber sees what was in storage
            expect(result.current[0]).toEqual('from storage');
            expect(result.current[1].status).toEqual('loaded');
        });

        it('should stop reporting loading once init finishes, even when the key has no stored value', async () => {
            // Given a subscriber to a key that storage has nothing for
            const {result} = renderHook(() => useOnyx(ONYXKEYS.TEST_KEY));
            expect(result.current[1].status).toEqual('loading');

            // When init finishes without producing a value for it
            Onyx.init({keys: ONYXKEYS});
            await act(async () => waitForPromisesToResolve());

            // Then it reports loaded with no value, rather than sitting on a skeleton forever
            expect(result.current[0]).toBeUndefined();
            expect(result.current[1].status).toEqual('loaded');
        });
    });
});
