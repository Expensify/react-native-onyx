import * as IDB from 'idb-keyval';
import IDBKeyValProvider from '../../../../lib/storage/providers/IDBKeyValProvider';
import utils from '../../../../lib/utils';
import {StorageErrorClass} from '../../../../lib/storage/errors';
import type {GenericDeepRecord} from '../../../types';

const ONYXKEYS = {
    TEST_KEY: 'test',
    TEST_KEY_2: 'test2',
    TEST_KEY_3: 'test3',
    COLLECTION: {
        TEST_KEY: 'test_',
        TEST_KEY_2: 'test2_',
    },
};

describe('IDBKeyValProvider', () => {
    const testEntries: Array<[string, unknown]> = [
        [ONYXKEYS.TEST_KEY, 'value'],
        [ONYXKEYS.TEST_KEY_2, 1000],
        [
            ONYXKEYS.TEST_KEY_3,
            {
                key: 'value',
                property: {
                    nestedProperty: {
                        nestedKey1: 'nestedValue1',
                        nestedKey2: 'nestedValue2',
                    },
                },
            },
        ],
        [`${ONYXKEYS.COLLECTION.TEST_KEY}id1`, true],
        [`${ONYXKEYS.COLLECTION.TEST_KEY}id2`, ['a', {key: 'value'}, 1, true]],
    ];

    beforeEach(async () => {
        IDBKeyValProvider.init();
        await IDB.clear(IDBKeyValProvider.store);
    });

    describe('init', () => {
        function withoutIndexedDB(callback: () => void) {
            const descriptor = Object.getOwnPropertyDescriptor(window, 'indexedDB');
            delete (window as {indexedDB?: unknown}).indexedDB;
            try {
                callback();
            } finally {
                if (descriptor) {
                    Object.defineProperty(window, 'indexedDB', descriptor);
                }
            }
        }

        it('should throw the store-could-not-be-created sentinel when there is no indexedDB global', () => {
            withoutIndexedDB(() => {
                expect(() => IDBKeyValProvider.init()).toThrow('IDBKeyVal store could not be created');
            });
        });

        it('should classify its own missing-engine error as UNAVAILABLE', () => {
            withoutIndexedDB(() => {
                let thrown: unknown;
                try {
                    IDBKeyValProvider.init();
                } catch (error) {
                    thrown = error;
                }

                expect(IDBKeyValProvider.classifyError(thrown)).toBe(StorageErrorClass.UNAVAILABLE);
            });
        });
    });

    describe('getItem', () => {
        it('should return the stored value for the key', async () => {
            await IDB.set(ONYXKEYS.TEST_KEY, 'value', IDBKeyValProvider.store);
            expect(await IDBKeyValProvider.getItem(ONYXKEYS.TEST_KEY)).toEqual('value');
        });

        it('should return null if there is no stored value for the key', async () => {
            expect(await IDBKeyValProvider.getItem(ONYXKEYS.TEST_KEY)).toBeNull();
        });

        it('should remove nested nulls from a stored value', async () => {
            // Given a value in storage that holds nested nulls
            await IDB.set(ONYXKEYS.TEST_KEY_3, {a: 1, b: null, nested: {c: null, d: 'd'}, list: [null, {e: null}]}, IDBKeyValProvider.store);

            // When it is read
            const value = await IDBKeyValProvider.getItem(ONYXKEYS.TEST_KEY_3);

            // Then the nested nulls are removed, and arrays are left as they are
            expect(value).toEqual({a: 1, nested: {d: 'd'}, list: [null, {e: null}]});
        });

        it('should remove the replace mark from a stored value', async () => {
            // Given a value in storage that holds the mark, as a version that leaked it could store
            await IDB.set(ONYXKEYS.TEST_KEY_3, {a: {x: {[utils.ONYX_INTERNALS__REPLACE_OBJECT_MARK]: true, y: 1}}}, IDBKeyValProvider.store);

            // When it is read
            const value = await IDBKeyValProvider.getItem(ONYXKEYS.TEST_KEY_3);

            // Then the mark is removed
            expect(value).toEqual({a: {x: {y: 1}}});
        });
    });

    describe('multiGet', () => {
        it('should return the tuples in the order of the keys supplied in a batch', async () => {
            await IDB.setMany(testEntries, IDBKeyValProvider.store);

            expect(await IDBKeyValProvider.multiGet([`${ONYXKEYS.COLLECTION.TEST_KEY}id1`, ONYXKEYS.TEST_KEY, ONYXKEYS.TEST_KEY_2])).toEqual([
                testEntries[3],
                testEntries[0],
                testEntries[1],
            ]);
        });
    });

    describe('setItem', () => {
        it('should set the value to the key', async () => {
            await IDBKeyValProvider.setItem(ONYXKEYS.TEST_KEY, 'value');
            expect(await IDB.get(ONYXKEYS.TEST_KEY, IDBKeyValProvider.store)).toEqual('value');
        });

        it('should remove the key when passing null', async () => {
            await IDBKeyValProvider.setItem(ONYXKEYS.TEST_KEY, 'value');
            expect(await IDB.get(ONYXKEYS.TEST_KEY, IDBKeyValProvider.store)).toEqual('value');

            await IDBKeyValProvider.setItem(ONYXKEYS.TEST_KEY, null);
            expect(await IDB.keys(IDBKeyValProvider.store)).not.toContainEqual(ONYXKEYS.TEST_KEY);
        });
    });

    describe('multiSet', () => {
        it('should set multiple keys in a batch', async () => {
            await IDBKeyValProvider.multiSet(testEntries);
            expect(
                await IDB.getMany(
                    testEntries.map((e) => e[0]),
                    IDBKeyValProvider.store,
                ),
            ).toEqual(testEntries.map((e) => (e[1] === null ? undefined : e[1])));
        });

        it('should set and remove multiple keys in a batch', async () => {
            await IDB.setMany(testEntries, IDBKeyValProvider.store);
            const changedEntries: Array<[string, unknown]> = [
                [ONYXKEYS.TEST_KEY, 'value_changed'],
                [ONYXKEYS.TEST_KEY_2, null],
                [ONYXKEYS.TEST_KEY_3, {changed: true}],
                [`${ONYXKEYS.COLLECTION.TEST_KEY}id1`, null],
            ];

            await IDBKeyValProvider.multiSet(changedEntries);
            // ONYXKEYS.TEST_KEY, ONYXKEYS.TEST_KEY_3 and `${ONYXKEYS.COLLECTION.TEST_KEY}id2`.
            expect((await IDB.keys(IDBKeyValProvider.store)).length).toEqual(3);
            expect(
                await IDB.getMany(
                    changedEntries.map((e) => e[0]),
                    IDBKeyValProvider.store,
                ),
            ).toEqual(changedEntries.map((e) => (e[1] === null ? undefined : e[1])));
        });
    });

    describe('multiMerge', () => {
        it('does not rewrite a stored array when its patch is deep-equal', async () => {
            const key = ONYXKEYS.TEST_KEY_3;
            await IDBKeyValProvider.setItem(key, [{id: 1}]);

            const put = jest.spyOn(IDBObjectStore.prototype, 'put');
            try {
                await IDBKeyValProvider.multiMerge([[key, [{id: 1}]]]);

                expect(put).not.toHaveBeenCalled();
            } finally {
                put.mockRestore();
            }
        });

        it.each([{first: [2]}, {first: null}])('writes a later patch equal to the original value after an earlier write ($first)', async ({first}) => {
            const key = ONYXKEYS.TEST_KEY_3;
            await IDBKeyValProvider.setItem(key, [1]);

            await IDBKeyValProvider.multiMerge([
                [key, first],
                [key, [1]],
            ]);

            expect(await IDB.get(key, IDBKeyValProvider.store)).toEqual([1]);
        });

        it('leaves untouched nulls in storage while honoring explicit deletions', async () => {
            const key = ONYXKEYS.TEST_KEY_3;
            await IDBKeyValProvider.setItem(key, {count: 1, untouched: null, remove: true});

            await IDBKeyValProvider.multiMerge([[key, {count: 2, remove: null}]]);

            expect(await IDB.get(key, IDBKeyValProvider.store)).toEqual({count: 2, untouched: null});
        });

        it('should merge multiple keys in a batch', async () => {
            await IDB.setMany(testEntries, IDBKeyValProvider.store);
            const changedEntries: Array<[string, unknown]> = [
                [ONYXKEYS.TEST_KEY, 'value_changed'],
                [ONYXKEYS.TEST_KEY_2, 1001],
                [
                    ONYXKEYS.TEST_KEY_3,
                    {
                        key: 'value_changed',
                        property: {
                            nestedProperty: {
                                nestedKey2: 'nestedValue2_changed',
                                [utils.ONYX_INTERNALS__REPLACE_OBJECT_MARK]: true,
                            },
                            newKey: 'newValue',
                        },
                    },
                ],
                [`${ONYXKEYS.COLLECTION.TEST_KEY}id1`, false],
                [`${ONYXKEYS.COLLECTION.TEST_KEY}id2`, ['a', {newKey: 'newValue'}]],
            ];

            const expectedEntries = structuredClone(changedEntries);
            const expectedTestKey3Value = structuredClone(testEntries[2])[1] as GenericDeepRecord;
            expectedTestKey3Value.key = 'value_changed';
            expectedTestKey3Value.property.nestedProperty = {nestedKey2: 'nestedValue2_changed'};
            expectedTestKey3Value.property.newKey = 'newValue';
            expectedEntries[2][1] = expectedTestKey3Value;

            await IDBKeyValProvider.multiMerge(changedEntries);
            expect(
                await IDB.getMany(
                    expectedEntries.map((e) => e[0]),
                    IDBKeyValProvider.store,
                ),
            ).toEqual(expectedEntries.map((e) => (e[1] === null ? undefined : e[1])));
        });

        it('should apply a replacement nested inside an earlier replacement without storing the marks', async () => {
            await IDB.set(ONYXKEYS.TEST_KEY_3, {outer: {oldKey: 'gone'}, keep: true}, IDBKeyValProvider.store);

            // Given the batched change from the merges {outer: null}, {outer: {nested: null}}, {outer: {nested: {newKey: 'newValue'}}}
            const change = {
                outer: {
                    [utils.ONYX_INTERNALS__REPLACE_OBJECT_MARK]: true,
                    nested: {[utils.ONYX_INTERNALS__REPLACE_OBJECT_MARK]: true, newKey: 'newValue'},
                },
            };

            // When the change is merged
            await IDBKeyValProvider.multiMerge([[ONYXKEYS.TEST_KEY_3, change]]);

            // Then the stored value holds the new objects and no mark
            expect(await IDB.get(ONYXKEYS.TEST_KEY_3, IDBKeyValProvider.store)).toEqual({outer: {nested: {newKey: 'newValue'}}, keep: true});
        });

        it('should merge and delete multiple keys in a batch', async () => {
            await IDB.setMany(testEntries, IDBKeyValProvider.store);
            const changedEntries: Array<[string, unknown]> = [
                [ONYXKEYS.TEST_KEY, null],
                [ONYXKEYS.TEST_KEY_2, null],
                [ONYXKEYS.TEST_KEY_3, {key: 'value_changed'}],
                [`${ONYXKEYS.COLLECTION.TEST_KEY}id1`, null],
                [`${ONYXKEYS.COLLECTION.TEST_KEY}id2`, ['a', {newKey: 'newValue'}]],
            ];

            const expectedEntries = structuredClone(changedEntries);
            const expectedTestKey3Value = structuredClone(testEntries[2])[1] as GenericDeepRecord;
            expectedTestKey3Value.key = 'value_changed';
            expectedEntries[2][1] = expectedTestKey3Value;

            await IDBKeyValProvider.multiMerge(changedEntries);
            // ONYXKEYS.TEST_KEY_3 and `${ONYXKEYS.COLLECTION.TEST_KEY}id2`.
            expect((await IDB.keys(IDBKeyValProvider.store)).length).toEqual(2);
            expect(
                await IDB.getMany(
                    expectedEntries.map((e) => e[0]),
                    IDBKeyValProvider.store,
                ),
            ).toEqual(expectedEntries.map((e) => (e[1] === null ? undefined : e[1])));
        });

        it('should insert a new record when key does not exist', async () => {
            await IDBKeyValProvider.multiMerge([[ONYXKEYS.TEST_KEY_2, {fresh: true}]]);
            expect(await IDBKeyValProvider.getItem(ONYXKEYS.TEST_KEY_2)).toEqual({fresh: true});
        });
    });

    describe('write-error normalization (aborted transactions)', () => {
        // A write transaction aborted by something other than its own request (connection close,
        // versionchange, a sibling transaction) leaves `transaction.error === null`, which idb-keyval
        // rejects with as-is. Every write path must instead reject with a real Error so the failure
        // can be classified and retried.
        function abortTransactionOnPut() {
            const originalPut = IDBObjectStore.prototype.put;
            jest.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function put(this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
                const request = originalPut.apply(this, args);
                this.transaction.abort();
                return request;
            });
        }

        function abortTransactionOnDelete() {
            const originalDelete = IDBObjectStore.prototype.delete;
            jest.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function del(this: IDBObjectStore, ...args: Parameters<IDBObjectStore['delete']>) {
                const request = originalDelete.apply(this, args);
                this.transaction.abort();
                return request;
            });
        }

        function expectAbortError(error: unknown) {
            expect(error).not.toBeNull();
            expect(error).toBeInstanceOf(DOMException);
            expect((error as DOMException).name).toBe('AbortError');
            expect((error as DOMException).message.length).toBeGreaterThan(0);
        }

        afterEach(() => {
            jest.restoreAllMocks();
        });

        it('should reject setItem with a tagged AbortError, never null', async () => {
            abortTransactionOnPut();
            const error = await IDBKeyValProvider.setItem(ONYXKEYS.TEST_KEY, 'value').catch((e: unknown) => e);
            expectAbortError(error);
        });

        it('should reject multiSet with a tagged AbortError, never null', async () => {
            abortTransactionOnPut();
            const error = await IDBKeyValProvider.multiSet([[ONYXKEYS.TEST_KEY, 'value']]).catch((e: unknown) => e);
            expectAbortError(error);
        });

        it('should reject multiMerge with a tagged AbortError, never null', async () => {
            abortTransactionOnPut();
            const error = await IDBKeyValProvider.multiMerge([[ONYXKEYS.TEST_KEY, 'value']]).catch((e: unknown) => e);
            expectAbortError(error);
        });

        it('should reject setItem(null) with a tagged AbortError, never null', async () => {
            abortTransactionOnDelete();
            const error = await IDBKeyValProvider.setItem(ONYXKEYS.TEST_KEY, null).catch((e: unknown) => e);
            expectAbortError(error);
        });

        it('should reject removeItem with a tagged AbortError, never null', async () => {
            abortTransactionOnDelete();
            const error = await IDBKeyValProvider.removeItem(ONYXKEYS.TEST_KEY).catch((e: unknown) => e);
            expectAbortError(error);
        });

        it('should reject removeItems with a tagged AbortError, never null', async () => {
            abortTransactionOnDelete();
            const error = await IDBKeyValProvider.removeItems([ONYXKEYS.TEST_KEY]).catch((e: unknown) => e);
            expectAbortError(error);
        });
    });

    describe('mergeItem', () => {
        it('should merge all the supported kinds of data correctly', async () => {
            await IDB.set(ONYXKEYS.TEST_KEY, 'value', IDBKeyValProvider.store);
            await IDB.set(ONYXKEYS.TEST_KEY_2, 1000, IDBKeyValProvider.store);
            await IDB.set(ONYXKEYS.TEST_KEY_3, {key: 'value', property: {propertyKey: 'propertyValue'}}, IDBKeyValProvider.store);
            await IDB.set(`${ONYXKEYS.COLLECTION.TEST_KEY}id1`, true, IDBKeyValProvider.store);
            await IDB.set(`${ONYXKEYS.COLLECTION.TEST_KEY}id2`, ['a', {key: 'value'}, 1, true], IDBKeyValProvider.store);

            await IDBKeyValProvider.mergeItem(ONYXKEYS.TEST_KEY, 'value_changed');
            await IDBKeyValProvider.mergeItem(ONYXKEYS.TEST_KEY_2, 1001);
            await IDBKeyValProvider.mergeItem(ONYXKEYS.TEST_KEY_3, {
                key: 'value_changed',
                property: {
                    [utils.ONYX_INTERNALS__REPLACE_OBJECT_MARK]: true,
                    newKey: 'newValue',
                },
            });
            await IDBKeyValProvider.mergeItem(`${ONYXKEYS.COLLECTION.TEST_KEY}id1` as string, false);
            await IDBKeyValProvider.mergeItem(`${ONYXKEYS.COLLECTION.TEST_KEY}id2` as string, ['a', {newKey: 'newValue'}]);

            expect(await IDB.get(ONYXKEYS.TEST_KEY, IDBKeyValProvider.store)).toEqual('value_changed');
            expect(await IDB.get(ONYXKEYS.TEST_KEY_2, IDBKeyValProvider.store)).toEqual(1001);
            expect(await IDB.get(ONYXKEYS.TEST_KEY_3, IDBKeyValProvider.store)).toEqual({key: 'value_changed', property: {newKey: 'newValue'}});
            expect(await IDB.get(`${ONYXKEYS.COLLECTION.TEST_KEY}id1`, IDBKeyValProvider.store)).toEqual(false);
            expect(await IDB.get(`${ONYXKEYS.COLLECTION.TEST_KEY}id2`, IDBKeyValProvider.store)).toEqual(['a', {newKey: 'newValue'}]);
        });

        it('should remove the key when passing null', async () => {
            await IDB.set(ONYXKEYS.TEST_KEY, 'value', IDBKeyValProvider.store);

            await IDBKeyValProvider.mergeItem(ONYXKEYS.TEST_KEY, null);
            expect(await IDB.keys(IDBKeyValProvider.store)).not.toContainEqual(ONYXKEYS.TEST_KEY);
        });
    });

    describe('getAllKeys', () => {
        it('should list all the keys stored', async () => {
            await IDB.setMany(testEntries, IDBKeyValProvider.store);
            expect((await IDBKeyValProvider.getAllKeys()).length).toEqual(5);
        });
    });

    describe('removeItem', () => {
        it('should remove the key from the store', async () => {
            await IDB.setMany(testEntries, IDBKeyValProvider.store);
            expect(await IDB.keys(IDBKeyValProvider.store)).toContainEqual(ONYXKEYS.TEST_KEY);

            await IDBKeyValProvider.removeItem(ONYXKEYS.TEST_KEY);
            expect(await IDB.keys(IDBKeyValProvider.store)).not.toContainEqual(ONYXKEYS.TEST_KEY);
        });
    });

    describe('removeItem', () => {
        it('should remove all the supplied keys from the store', async () => {
            await IDB.setMany(testEntries, IDBKeyValProvider.store);
            expect(await IDB.keys(IDBKeyValProvider.store)).toContainEqual(ONYXKEYS.TEST_KEY);
            expect(await IDB.keys(IDBKeyValProvider.store)).toContainEqual(ONYXKEYS.TEST_KEY_3);

            await IDBKeyValProvider.removeItems([ONYXKEYS.TEST_KEY, ONYXKEYS.TEST_KEY_3]);
            expect(await IDB.keys(IDBKeyValProvider.store)).not.toContainEqual(ONYXKEYS.TEST_KEY);
            expect(await IDB.keys(IDBKeyValProvider.store)).not.toContainEqual(ONYXKEYS.TEST_KEY_3);
        });
    });

    describe('clear', () => {
        it('should clear the storage', async () => {
            await IDB.setMany(testEntries, IDBKeyValProvider.store);
            expect((await IDB.keys(IDBKeyValProvider.store)).length).toEqual(5);

            await IDBKeyValProvider.clear();
            expect((await IDB.keys(IDBKeyValProvider.store)).length).toEqual(0);
        });
    });

    describe('getDatabaseSize', () => {
        beforeEach(() => {
            Object.defineProperty(window.navigator, 'storage', {
                value: {
                    estimate: jest.fn().mockResolvedValue({quota: 750000, usage: 250000, usageDetails: {caches: 100000, fileSystem: 50000, indexedDB: 100000}}),
                },
                configurable: true,
            });
        });

        afterEach(() => {
            // @ts-expect-error tear down of mocked property
            delete window.navigator.storage;
        });

        it('should get the current size of the store', async () => {
            expect(await IDBKeyValProvider.getDatabaseSize()).toEqual({
                bytesUsed: 250000,
                bytesRemaining: 500000,
                usageDetails: {caches: 100000, fileSystem: 50000, indexedDB: 100000},
            });
        });
    });
});
