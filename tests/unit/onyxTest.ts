import {act} from '@testing-library/react-native';

import lodashClone from 'lodash/clone';
import lodashCloneDeep from 'lodash/cloneDeep';

import type OnyxCache from '../../lib/OnyxCache';
import type {OnyxCollection, OnyxKey, OnyxUpdate} from '../../lib/types';
import type {GenericDeepRecord} from '../types';
import type GenericCollection from '../utils/GenericCollection';
import Onyx from '../../lib';
import type {Connection} from '../../lib/Onyx';
import createDeferredTask from '../../lib/createDeferredTask';
import * as Logger from '../../lib/Logger';
import onyxSubscriptionManager from '../../lib/OnyxSubscriptionManager';
import OnyxUtils from '../../lib/OnyxUtils';
import utils from '../../lib/utils';
import StorageMock from '../../lib/storage';
import waitForPromisesToResolve from '../utils/waitForPromisesToResolve';

const ONYX_KEYS = {
    TEST_KEY: 'test',
    OTHER_TEST: 'otherTest',
    // Special case: this key is not a collection key, but it has an underscore in its name
    KEY_WITH_UNDERSCORE: 'nvp_test',
    COLLECTION: {
        TEST_KEY: 'test_',
        TEST_CONNECT_COLLECTION: 'testConnectCollection_',
        TEST_POLICY: 'testPolicy_',
        TEST_UPDATE: 'testUpdate_',
        PEOPLE: 'people_',
        ANIMALS: 'animals_',
        SNAPSHOT: 'snapshot_',
        ROUTES: 'routes_',
        RAM_ONLY_COLLECTION: 'ramOnlyCollection_',
    },
    RAM_ONLY_TEST_KEY: 'ramOnlyKey',
    RAM_ONLY_WITH_INITIAL_VALUE: 'ramOnlyWithInitialValue',
};

describe('Onyx', () => {
    beforeAll(() => {
        Onyx.init({
            keys: ONYX_KEYS,
            initialKeyStates: {
                [ONYX_KEYS.OTHER_TEST]: 42,
                [ONYX_KEYS.KEY_WITH_UNDERSCORE]: 'default',
                [ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE]: 'default',
            },
            ramOnlyKeys: [ONYX_KEYS.RAM_ONLY_TEST_KEY, ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE],
            skippableCollectionMemberIDs: ['skippable-id'],
            snapshotMergeKeys: ['pendingAction', 'pendingFields'],
        });
    });

    let connection: Connection | undefined;

    let cache: typeof OnyxCache;

    beforeEach(() => {
        cache = require('../../lib/OnyxCache').default;
    });

    afterEach(() => {
        if (connection) {
            connection.unsubscribe();
        }
        return Onyx.clear();
    });

    describe('exportState', () => {
        it('exports persisted values without current RAM-only values', async () => {
            await Onyx.set(ONYX_KEYS.TEST_KEY, {nested: 'value'});
            await Onyx.set(ONYX_KEYS.RAM_ONLY_TEST_KEY, 'not persisted');

            const state = await Onyx.exportState();

            expect(state[ONYX_KEYS.TEST_KEY]).toEqual({nested: 'value'});
            expect(state).not.toHaveProperty(ONYX_KEYS.RAM_ONLY_TEST_KEY);
        });

        it('exports persisted collection members', async () => {
            const collectionMemberKey = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
            await Onyx.set(collectionMemberKey, {nested: 'value'});

            const state = await Onyx.exportState();

            expect(state[collectionMemberKey]).toEqual({nested: 'value'});
        });

        it('propagates storage read failures', async () => {
            const error = new Error('Storage read failed');
            jest.mocked(StorageMock.getAll).mockRejectedValueOnce(error);

            await expect(Onyx.exportState()).rejects.toBe(error);
        });

        it('excludes stale persisted RAM-only values', async () => {
            const staleCollectionMember = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`;
            jest.mocked(StorageMock.getAll).mockResolvedValueOnce([
                [ONYX_KEYS.TEST_KEY, 'persisted'],
                [ONYX_KEYS.RAM_ONLY_TEST_KEY, 'stale'],
                [staleCollectionMember, 'stale collection member'],
            ]);

            await expect(Onyx.exportState()).resolves.toEqual({[ONYX_KEYS.TEST_KEY]: 'persisted'});
        });
    });

    it('should remove key value from OnyxCache/Storage when set is called with null value', () =>
        Onyx.set(ONYX_KEYS.OTHER_TEST, 42)
            .then(() => OnyxUtils.getAllKeys())
            .then((keys) => {
                expect(keys.has(ONYX_KEYS.OTHER_TEST)).toBe(true);
                return Onyx.set(ONYX_KEYS.OTHER_TEST, null);
            })
            // Checks if cache value is removed.
            .then(() => {
                expect(cache.get(ONYX_KEYS.OTHER_TEST)).toBeUndefined();
                return OnyxUtils.getAllKeys();
            })
            .then((keys) => {
                expect(keys.has(ONYX_KEYS.OTHER_TEST)).toBe(false);
            }));

    it('should deliver the initial callback for a cached key while an unrelated write is still pending', async () => {
        let resolvePendingWrite: (() => void) | undefined;
        // `StorageMock.setItem` is already a jest.fn (see the storage manual mock), so swap its
        // implementation and restore it afterwards rather than spying.
        const setItemMock = StorageMock.setItem as jest.Mock;
        const originalSetItemImpl = setItemMock.getMockImplementation();
        setItemMock.mockImplementation((key: OnyxKey, value: unknown) => {
            // The write to TEST_KEY never finishes persisting; every other key persists normally.
            if (key === ONYX_KEYS.TEST_KEY) {
                return new Promise<void>((resolve) => {
                    resolvePendingWrite = () => resolve();
                });
            }
            return originalSetItemImpl?.(key, value);
        });
        const callback = jest.fn();

        try {
            await Onyx.set(ONYX_KEYS.OTHER_TEST, 'cached');

            // Start a write whose persistence never settles.
            Onyx.set(ONYX_KEYS.TEST_KEY, 'pending');

            // Connecting to an already-cached, unrelated key must still receive its initial callback
            // and not block on the unrelated pending write.
            connection = Onyx.connectWithoutView({key: ONYX_KEYS.OTHER_TEST, callback});

            await waitForPromisesToResolve();

            expect(callback).toHaveBeenCalledWith('cached', ONYX_KEYS.OTHER_TEST);
        } finally {
            resolvePendingWrite?.();
            setItemMock.mockImplementation(originalSetItemImpl);
        }
    });

    it('should not deliver a superseded snapshot when another subscriber synchronously writes to the same key', async () => {
        const key = ONYX_KEYS.RAM_ONLY_TEST_KEY;
        const initial = {phase: 'initial'};
        const inner = {phase: 'inner'};
        await Onyx.set(key, initial);
        let innerWrite: Promise<void> | undefined;
        const writer = Onyx.connectWithoutView({
            key,
            callback: (value) => {
                if (value?.phase === 'outer') {
                    innerWrite = Onyx.set(key, inner);
                }
            },
        });
        const callback = jest.fn();
        connection = Onyx.connectWithoutView({key, callback});

        try {
            await waitForPromisesToResolve();
            expect(callback).toHaveBeenCalledWith(initial, key);
            callback.mockClear();

            await Onyx.set(key, {phase: 'outer'});
            await innerWrite;

            expect(callback.mock.calls).toEqual([[inner, key]]);
        } finally {
            writer.unsubscribe();
        }
    });

    it('should restore a key with initial state if the key was set to null and Onyx.clear() is called', () =>
        Onyx.set(ONYX_KEYS.OTHER_TEST, 42)
            .then(() => Onyx.set(ONYX_KEYS.OTHER_TEST, null))
            .then(() => Onyx.clear())
            .then(() => {
                expect(cache.get(ONYX_KEYS.OTHER_TEST)).toBe(42);
            }));

    it('should set a simple key', () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        // Set a simple key
        return Onyx.set(ONYX_KEYS.TEST_KEY, 'test').then(() => {
            expect(testKeyValue).toBe('test');
        });
    });

    it('should not set the key if the value is incompatible (array vs object)', () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.set(ONYX_KEYS.TEST_KEY, ['test'])
            .then(() => {
                expect(testKeyValue).toStrictEqual(['test']);
                return Onyx.set(ONYX_KEYS.TEST_KEY, {test: 'test'});
            })
            .then(() => {
                expect(testKeyValue).toStrictEqual(['test']);
            });
    });

    it("shouldn't call a connection twice when setting a value", () => {
        const mockCallback = jest.fn();

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: mockCallback,
            // True is the default, just setting it here to be explicit
        });

        return Onyx.set(ONYX_KEYS.TEST_KEY, 'test').then(() => {
            expect(mockCallback).toHaveBeenCalledTimes(1);
        });
    });

    it('should merge an object with another object', () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.set(ONYX_KEYS.TEST_KEY, {test1: 'test1'})
            .then(() => {
                expect(testKeyValue).toEqual({test1: 'test1'});
                return Onyx.merge(ONYX_KEYS.TEST_KEY, {test2: 'test2'});
            })
            .then(() => {
                expect(testKeyValue).toEqual({test1: 'test1', test2: 'test2'});
            });
    });

    it('should not merge if the value is incompatible (array vs object)', () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.merge(ONYX_KEYS.TEST_KEY, ['test'])
            .then(() => {
                expect(testKeyValue).toStrictEqual(['test']);
                return Onyx.merge(ONYX_KEYS.TEST_KEY, {test2: 'test2'});
            })
            .then(() => {
                expect(testKeyValue).toStrictEqual(['test']);
            });
    });

    it('should merge an object into an empty array (treating [] as {})', async () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        await Onyx.set(ONYX_KEYS.TEST_KEY, []);
        expect(testKeyValue).toStrictEqual([]);
        await Onyx.merge(ONYX_KEYS.TEST_KEY, {test: 'value'});
        expect(testKeyValue).toStrictEqual({test: 'value'});
    });

    it('should still reject merging an object into a non-empty array', async () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        await Onyx.merge(ONYX_KEYS.TEST_KEY, ['existing']);
        expect(testKeyValue).toStrictEqual(['existing']);
        await Onyx.merge(ONYX_KEYS.TEST_KEY, {test: 'value'});
        expect(testKeyValue).toStrictEqual(['existing']);
    });

    it('should mergeCollection an object into an empty array (treating [] as {})', async () => {
        const collectionKey = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        await Onyx.set(collectionKey, []);
        expect((testKeyValue as Record<string, unknown>)?.[collectionKey]).toStrictEqual([]);
        await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {[collectionKey]: {test: 'value'}});
        expect((testKeyValue as Record<string, unknown>)?.[collectionKey]).toStrictEqual({test: 'value'});
    });

    it('should set an object over an empty array (treating [] as {})', async () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        await Onyx.set(ONYX_KEYS.TEST_KEY, []);
        expect(testKeyValue).toStrictEqual([]);
        await Onyx.set(ONYX_KEYS.TEST_KEY, {test: 'value'});
        expect(testKeyValue).toStrictEqual({test: 'value'});
    });

    it('should notify subscribers when data has been cleared', () => {
        let testKeyValue: unknown;
        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        const mockCallback = jest.fn();
        const otherTestConnection = Onyx.connect({
            key: ONYX_KEYS.OTHER_TEST,
            callback: mockCallback,
        });

        return waitForPromisesToResolve()
            .then(() => {
                expect(mockCallback).toHaveBeenCalledTimes(1);
                expect(mockCallback).toHaveBeenCalledWith(42, ONYX_KEYS.OTHER_TEST);
                mockCallback.mockClear();
            })
            .then(() => Onyx.set(ONYX_KEYS.TEST_KEY, 'test'))
            .then(() => {
                expect(testKeyValue).toBe('test');
                return Onyx.clear();
            })
            .then(() => waitForPromisesToResolve())
            .then(() => {
                // Test key should be cleared
                expect(testKeyValue).toBeUndefined();

                // Expect that the connection to a key with a default value that wasn't changed is not called on clear
                expect(mockCallback).toHaveBeenCalledTimes(0);

                return otherTestConnection.unsubscribe();
            });
    });

    it('should notify key subscribers that use a underscore in their name', () => {
        const mockCallback = jest.fn();
        connection = Onyx.connect({
            key: ONYX_KEYS.KEY_WITH_UNDERSCORE,
            callback: mockCallback,
        });

        return waitForPromisesToResolve()
            .then(() => mockCallback.mockReset())
            .then(() => Onyx.set(ONYX_KEYS.KEY_WITH_UNDERSCORE, 'test'))
            .then(() => {
                expect(mockCallback).toHaveBeenCalledTimes(1);
                expect(mockCallback).toHaveBeenLastCalledWith('test', ONYX_KEYS.KEY_WITH_UNDERSCORE);
                mockCallback.mockReset();
                return Onyx.clear();
            })
            .then(() => {
                expect(mockCallback).toHaveBeenCalledTimes(1);
                expect(mockCallback).toHaveBeenCalledWith('default', ONYX_KEYS.KEY_WITH_UNDERSCORE);
            })
            .then(() => Onyx.set(ONYX_KEYS.KEY_WITH_UNDERSCORE, 'default'))
            .then(() => mockCallback.mockReset())
            .then(() => Onyx.set(ONYX_KEYS.KEY_WITH_UNDERSCORE, 'test'))
            .then(() => {
                expect(mockCallback).toHaveBeenCalledTimes(1);
                expect(mockCallback).toHaveBeenCalledWith('test', ONYX_KEYS.KEY_WITH_UNDERSCORE);
            });
    });

    it('should not notify subscribers after they have disconnected', () => {
        let testKeyValue: unknown;
        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.set(ONYX_KEYS.TEST_KEY, 'test')
            .then(() => {
                expect(testKeyValue).toBe('test');
                if (connection) {
                    connection.unsubscribe();
                }
                return Onyx.set(ONYX_KEYS.TEST_KEY, 'test updated');
            })
            .then(() => {
                // Test value has not changed
                expect(testKeyValue).toBe('test');
            });
    });

    it('should merge arrays by replacing previous value with new value', () => {
        let testKeyValue: unknown;
        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.set(ONYX_KEYS.TEST_KEY, ['test1'])
            .then(() => {
                expect(testKeyValue).toStrictEqual(['test1']);
                return Onyx.merge(ONYX_KEYS.TEST_KEY, ['test2', 'test3', 'test4']);
            })
            .then(waitForPromisesToResolve)
            .then(() => {
                expect(testKeyValue).toStrictEqual(['test2', 'test3', 'test4']);
            });
    });

    it('should merge 2 objects when it has no initial stored value for test key', () => {
        let testKeyValue: unknown;
        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        Onyx.merge(ONYX_KEYS.TEST_KEY, {test1: 'test1'});
        return Onyx.merge(ONYX_KEYS.TEST_KEY, {test2: 'test2'}).then(() => {
            expect(testKeyValue).toStrictEqual({test1: 'test1', test2: 'test2'});
        });
    });

    it('should merge 2 arrays when it has no initial stored value for test key', () => {
        let testKeyValue: unknown;
        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        Onyx.merge(ONYX_KEYS.TEST_KEY, ['test1']);
        return Onyx.merge(ONYX_KEYS.TEST_KEY, ['test2']).then(() => {
            expect(testKeyValue).toEqual(['test2']);
        });
    });

    it('should remove keys that are set to null when merging', () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.set(ONYX_KEYS.TEST_KEY, {
            test1: {
                test2: 'test2',
                test3: {
                    test4: 'test4',
                },
            },
        })
            .then(() => {
                expect(testKeyValue).toEqual({
                    test1: {
                        test2: 'test2',
                        test3: {
                            test4: 'test4',
                        },
                    },
                });

                return Onyx.merge(ONYX_KEYS.TEST_KEY, {
                    test1: {
                        test3: {
                            test4: null,
                        },
                    },
                });
            })
            .then(() => {
                expect(testKeyValue).toEqual({
                    test1: {
                        test2: 'test2',
                        test3: {},
                    },
                });

                return Onyx.merge(ONYX_KEYS.TEST_KEY, {
                    test1: {
                        test3: null,
                    },
                });
            })
            .then(() => {
                expect(testKeyValue).toEqual({test1: {test2: 'test2'}});

                return Onyx.merge(ONYX_KEYS.TEST_KEY, {test1: null});
            })
            .then(() => {
                expect(testKeyValue).toEqual({});
            });
    });

    it('should ignore top-level and remove nested `undefined` values in Onyx.set', () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.set(ONYX_KEYS.TEST_KEY, {
            test1: {
                test2: 'test2',
                test3: 'test3',
            },
        })
            .then(() => {
                expect(testKeyValue).toEqual({
                    test1: {
                        test2: 'test2',
                        test3: 'test3',
                    },
                });

                return Onyx.set(ONYX_KEYS.TEST_KEY, {
                    test1: {
                        test2: undefined,
                        test3: 'test3',
                    },
                });
            })
            .then(() => {
                expect(testKeyValue).toEqual({test1: {test3: 'test3'}});

                return Onyx.set(ONYX_KEYS.TEST_KEY, {test1: undefined});
            })
            .then(() => {
                expect(testKeyValue).toEqual({});

                return Onyx.set(ONYX_KEYS.TEST_KEY, undefined);
            })
            .then(() => {
                expect(testKeyValue).toEqual({});

                return Onyx.set(ONYX_KEYS.TEST_KEY, {test1: undefined});
            });
    });

    it('should ignore top-level and remove nested `undefined` values in Onyx.multiSet', () => {
        let testKeyValue: unknown;
        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        let otherTestKeyValue: unknown;
        connection = Onyx.connect({
            key: ONYX_KEYS.OTHER_TEST,
            callback: (value) => {
                otherTestKeyValue = value;
            },
        });

        return Onyx.multiSet({
            [ONYX_KEYS.TEST_KEY]: {
                test1: 'test1',
                test2: 'test2',
            },
            [ONYX_KEYS.OTHER_TEST]: 'otherTest',
        })
            .then(() => {
                expect(testKeyValue).toEqual({
                    test1: 'test1',
                    test2: 'test2',
                });
                expect(otherTestKeyValue).toEqual('otherTest');

                return Onyx.multiSet({
                    [ONYX_KEYS.TEST_KEY]: {
                        test1: 'test1',
                        test2: undefined,
                    },
                    [ONYX_KEYS.OTHER_TEST]: undefined,
                });
            })
            .then(() => {
                expect(testKeyValue).toEqual({
                    test1: 'test1',
                });
                expect(otherTestKeyValue).toEqual('otherTest');

                return Onyx.multiSet({
                    [ONYX_KEYS.TEST_KEY]: null,
                    [ONYX_KEYS.OTHER_TEST]: null,
                });
            })
            .then(() => {
                expect(testKeyValue).toEqual(undefined);
                expect(otherTestKeyValue).toEqual(undefined);
            });
    });

    it('should ignore top-level and remove nested `undefined` values in Onyx.merge', () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.set(ONYX_KEYS.TEST_KEY, {
            test1: {
                test2: 'test2',
                test3: 'test3',
            },
        })
            .then(() => {
                expect(testKeyValue).toEqual({
                    test1: {
                        test2: 'test2',
                        test3: 'test3',
                    },
                });
                return Onyx.merge(ONYX_KEYS.TEST_KEY, {
                    test1: {
                        test2: undefined,
                    },
                });
            })
            .then(() => {
                expect(testKeyValue).toEqual({test1: {test2: 'test2', test3: 'test3'}});
                return Onyx.merge(ONYX_KEYS.TEST_KEY, {test1: undefined});
            })
            .then(() => {
                expect(testKeyValue).toEqual({test1: {test2: 'test2', test3: 'test3'}});
                return Onyx.merge(ONYX_KEYS.TEST_KEY, undefined);
            })
            .then(() => {
                expect(testKeyValue).toEqual({test1: {test2: 'test2', test3: 'test3'}});
            });
    });

    it('should ignore top-level and remove nested `undefined` values in Onyx.mergeCollection', () => {
        let result: OnyxCollection<unknown>;

        const routineRoute = `${ONYX_KEYS.COLLECTION.TEST_KEY}routine`;
        const holidayRoute = `${ONYX_KEYS.COLLECTION.TEST_KEY}holiday`;
        const workRoute = `${ONYX_KEYS.COLLECTION.TEST_KEY}work`;

        connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_KEY,
            callback: (value) => (result = value),
        });

        return Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
            [routineRoute]: {
                waypoints: {
                    1: 'Home',
                    2: 'Work',
                    3: undefined,
                },
            },
            [holidayRoute]: {
                waypoints: undefined,
            },
            [workRoute]: undefined,
        } as GenericCollection).then(() => {
            expect(result).toEqual({
                [routineRoute]: {
                    waypoints: {
                        1: 'Home',
                        2: 'Work',
                    },
                },
                [holidayRoute]: {},
                [workRoute]: undefined,
            });
        });
    });

    it('should overwrite an array key nested inside an object', () => {
        let testKeyValue: unknown;
        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        Onyx.merge(ONYX_KEYS.TEST_KEY, {something: [1, 2, 3]});
        return Onyx.merge(ONYX_KEYS.TEST_KEY, {something: [4]}).then(() => {
            expect(testKeyValue).toEqual({something: [4]});
        });
    });

    it('should properly set and merge when using mergeCollection', async () => {
        const mockCallback = jest.fn();
        connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_KEY,
            callback: mockCallback,
        });
        await waitForPromisesToResolve();

        mockCallback.mockReset();

        // The first time we call mergeCollection we'll be doing a multiSet internally
        return Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
            test_1: {
                ID: 123,
                value: 'one',
            },
            test_2: {
                ID: 234,
                value: 'two',
            },
            test_3: {
                ID: 345,
                value: 'three',
            },
        } as GenericCollection)
            .then(() =>
                // 2 key values to update and 2 new keys to add.
                // MergeCollection will perform a mix of multiSet and multiMerge
                Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
                    test_1: {
                        ID: 123,
                        value: 'five',
                    },
                    test_2: {
                        ID: 234,
                        value: 'four',
                    },
                    test_3: ['abc', 'xyz'], // This shouldn't be merged since it's an array, and the original value is an object {ID, value}
                    test_4: {
                        ID: 456,
                        value: 'two',
                    },
                    test_5: {
                        ID: 567,
                        value: 'one',
                    },
                } as GenericCollection),
            )
            .then(() => {
                // Callback fires once per mergeCollection with the full collection object.
                expect(mockCallback).toHaveBeenCalledTimes(2);
                expect(mockCallback).toHaveBeenNthCalledWith(
                    1,
                    {test_1: {ID: 123, value: 'one'}, test_2: {ID: 234, value: 'two'}, test_3: {ID: 345, value: 'three'}},
                    ONYX_KEYS.COLLECTION.TEST_KEY,
                );
                expect(mockCallback).toHaveBeenNthCalledWith(
                    2,
                    {
                        test_1: {ID: 123, value: 'five'},
                        test_2: {ID: 234, value: 'four'},
                        // test_3 unchanged (incompatible array merge rejected)
                        test_3: {ID: 345, value: 'three'},
                        test_4: {ID: 456, value: 'two'},
                        test_5: {ID: 567, value: 'one'},
                    },
                    ONYX_KEYS.COLLECTION.TEST_KEY,
                );
            });
    });

    it('should skip the update when a key not belonging to collection key is present in mergeCollection', () => {
        const valuesReceived: Record<string, unknown> = {};
        connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_KEY,
            callback: (data, key) => (valuesReceived[key] = data),
        });

        return Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {test_1: {ID: 123}, notMyTest: {beep: 'boop'}} as GenericCollection).then(() => {
            expect(valuesReceived).toEqual({});
        });
    });

    it('should return full object to callback when calling mergeCollection()', () => {
        let lastCollectionObject: unknown;
        connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_KEY,
            callback: (value) => (lastCollectionObject = value),
        });

        return Onyx.multiSet({
            test_1: {
                existingData: 'test',
            },
            test_2: {
                existingData: 'test',
            },
        })
            .then(() =>
                Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
                    test_1: {
                        ID: 123,
                        value: 'one',
                    },
                    test_2: {
                        ID: 234,
                        value: 'two',
                    },
                } as GenericCollection),
            )
            .then(() => {
                expect(lastCollectionObject).toEqual({
                    test_1: {
                        ID: 123,
                        value: 'one',
                        existingData: 'test',
                    },
                    test_2: {
                        ID: 234,
                        value: 'two',
                        existingData: 'test',
                    },
                });
            });
    });

    it('should only trigger collection callback once when mergeCollection is called', async () => {
        const mockCallback = jest.fn();
        const key1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
        const key2 = `${ONYX_KEYS.COLLECTION.TEST_KEY}2`;
        const key3 = `${ONYX_KEYS.COLLECTION.TEST_KEY}3`;

        connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_KEY,
            callback: mockCallback,
        });

        await waitForPromisesToResolve();
        expect(mockCallback).toHaveBeenCalledTimes(1);
        mockCallback.mockClear();

        // Call mergeCollection with multiple items
        await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
            [key1]: {id: '1', name: 'Item 1'},
            [key2]: {id: '2', name: 'Item 2'},
            [key3]: {id: '3', name: 'Item 3'},
        } as GenericCollection);

        // Should only be called once
        expect(mockCallback).toHaveBeenCalledTimes(1);

        // Should receive the entire merged collection
        const receivedData = mockCallback.mock.calls[0][0];
        expect(receivedData).toEqual(
            expect.objectContaining({
                [key1]: {id: '1', name: 'Item 1'},
                [key2]: {id: '2', name: 'Item 2'},
                [key3]: {id: '3', name: 'Item 3'},
            }),
        );
    });

    it('should only trigger collection callback once when mergeCollection is called with null values', async () => {
        const mockCallback = jest.fn();
        const key1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
        const key2 = `${ONYX_KEYS.COLLECTION.TEST_KEY}2`;
        const key3 = `${ONYX_KEYS.COLLECTION.TEST_KEY}3`;

        // Set up initial data
        await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
            [key1]: {id: '1', name: 'Item 1'},
            [key2]: {id: '2', name: 'Item 2'},
            [key3]: {id: '3', name: 'Item 3'},
        } as GenericCollection);

        connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_KEY,
            callback: mockCallback,
        });

        await waitForPromisesToResolve();
        expect(mockCallback).toHaveBeenCalledTimes(1);
        mockCallback.mockClear();

        // Call mergeCollection with mixed null and data values
        await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
            [key1]: null,
            [key2]: {id: '2', name: 'Updated Item 2'},
            [key3]: null,
        } as GenericCollection);

        // Should only be called once
        expect(mockCallback).toHaveBeenCalledTimes(1);

        // Should receive filtered collection
        const receivedData = mockCallback.mock.calls[0][0];
        expect(receivedData).toEqual({
            [key2]: {id: '2', name: 'Updated Item 2'},
        });

        // Verify removed items are not present
        expect(receivedData[key1]).toBeUndefined();
        expect(receivedData[key3]).toBeUndefined();
    });

    it('should use update data object to set/merge keys', () => {
        let testKeyValue: unknown;
        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        let otherTestKeyValue: unknown;
        connection = Onyx.connect({
            key: ONYX_KEYS.OTHER_TEST,
            callback: (value) => {
                otherTestKeyValue = value;
            },
        });

        return waitForPromisesToResolve()
            .then(() => {
                // Given the initial Onyx state: {test: true, otherTest: {test1: 'test1'}}
                Onyx.set(ONYX_KEYS.TEST_KEY, true);
                Onyx.set(ONYX_KEYS.OTHER_TEST, {test1: 'test1'});
                return waitForPromisesToResolve();
            })
            .then(() => {
                expect(testKeyValue).toBe(true);
                expect(otherTestKeyValue).toEqual({test1: 'test1'});

                // When we pass a data object to Onyx.update
                return Onyx.update([
                    {
                        onyxMethod: 'set',
                        key: ONYX_KEYS.TEST_KEY,
                        value: 'one',
                    },
                    {
                        onyxMethod: 'merge',
                        key: ONYX_KEYS.OTHER_TEST,
                        value: {test2: 'test2'},
                    },
                ]);
            })
            .then(() => {
                // Then the final Onyx state should be {test: 'one', otherTest: {test1: 'test1', test2: 'test2'}}
                expect(testKeyValue).toBe('one');
                expect(otherTestKeyValue).toEqual({test1: 'test1', test2: 'test2'});
            });
    });

    it('should use update data object to merge a collection of keys', () => {
        const mockCallback = jest.fn();
        connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_KEY,
            callback: mockCallback,
        });

        return waitForPromisesToResolve()
            .then(() => {
                mockCallback.mockReset();

                // Given the initial Onyx state: {test_1: {existingData: 'test',}, test_2: {existingData: 'test',}}
                Onyx.multiSet({
                    test_1: {
                        existingData: 'test',
                    },
                    test_2: {
                        existingData: 'test',
                    },
                });
                return waitForPromisesToResolve();
            })
            .then(() => {
                // The collection callback receives the whole collection object.
                expect(mockCallback).toHaveBeenLastCalledWith({test_1: {existingData: 'test'}, test_2: {existingData: 'test'}}, ONYX_KEYS.COLLECTION.TEST_KEY);
                mockCallback.mockReset();

                // When we pass a mergeCollection data object to Onyx.update
                return Onyx.update([
                    {
                        onyxMethod: 'mergecollection',
                        key: ONYX_KEYS.COLLECTION.TEST_KEY,
                        value: {
                            test_1: {
                                ID: 123,
                                value: 'one',
                            },
                            test_2: {
                                ID: 234,
                                value: 'two',
                            },
                            test_3: {
                                ID: 345,
                                value: 'three',
                            },
                        } as GenericCollection,
                    },
                ]);
            })
            .then(() => {
                // mergeCollection fires the collection object once with all 3 merged members.
                expect(mockCallback).toHaveBeenCalledTimes(1);
                expect(mockCallback).toHaveBeenNthCalledWith(
                    1,
                    {
                        test_1: {ID: 123, value: 'one', existingData: 'test'},
                        test_2: {ID: 234, value: 'two', existingData: 'test'},
                        test_3: {ID: 345, value: 'three'},
                    },
                    ONYX_KEYS.COLLECTION.TEST_KEY,
                );
            });
    });

    it('should properly set all keys provided in a multiSet called via update', () => {
        let lastCollectionObject: unknown;
        connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_KEY,
            callback: (value) => (lastCollectionObject = value),
        });

        return Onyx.multiSet({
            test_1: {
                existingData: 'test',
            },
            test_2: {
                existingData: 'test',
            },
        })
            .then(() =>
                Onyx.update([
                    {
                        onyxMethod: 'multiset',
                        value: {
                            test_1: {
                                ID: 123,
                                value: 'one',
                            },
                            test_2: {
                                ID: 234,
                                value: 'two',
                            },
                        },
                    },
                ] as unknown as Array<OnyxUpdate<OnyxKey>>),
            )
            .then(() => {
                expect(lastCollectionObject).toEqual({
                    test_1: {
                        ID: 123,
                        value: 'one',
                    },
                    test_2: {
                        ID: 234,
                        value: 'two',
                    },
                });
            });
    });

    it('should return all collection keys as a single object when connecting to a collection key', () => {
        const mockCallback = jest.fn();

        // Given some initial collection data
        const initialCollectionData = {
            testConnectCollection_1: {
                ID: 123,
                value: 'one',
            },
            testConnectCollection_2: {
                ID: 234,
                value: 'two',
            },
            testConnectCollection_3: {
                ID: 345,
                value: 'three',
            },
        };

        return Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_CONNECT_COLLECTION, initialCollectionData as GenericCollection)
            .then(() => {
                // When we connect to that collection key
                connection = Onyx.connect({
                    key: ONYX_KEYS.COLLECTION.TEST_CONNECT_COLLECTION,
                    callback: mockCallback,
                });
                return waitForPromisesToResolve();
            })
            .then(() => {
                // Then we expect the callback to be called only once and the initial stored value to be initialCollectionData
                expect(mockCallback).toHaveBeenCalledTimes(1);
                expect(mockCallback).toHaveBeenCalledWith(initialCollectionData, ONYX_KEYS.COLLECTION.TEST_CONNECT_COLLECTION);
            });
    });

    it('should return all collection keys as a single object when updating a collection key', () => {
        const mockCallback = jest.fn();
        const collectionUpdate = {
            testPolicy_1: {ID: 234, value: 'one'},
            testPolicy_2: {ID: 123, value: 'two'},
        };

        // Given an Onyx.connect call to a collection key
        connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_POLICY,
            callback: mockCallback,
        });
        return (
            waitForPromisesToResolve()
                // When mergeCollection is called with an updated collection
                .then(() => Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_POLICY, collectionUpdate as GenericCollection))
                .then(() => {
                    // Then we expect the callback to have called twice, once for the initial connect call + once for the collection update
                    expect(mockCallback).toHaveBeenCalledTimes(2);

                    // AND the value for the first call should be {} since the initial fire delivers the post-init frozen empty collection
                    expect(mockCallback).toHaveBeenNthCalledWith(1, {}, ONYX_KEYS.COLLECTION.TEST_POLICY);

                    // AND the value for the second call should be collectionUpdate since the collection was updated
                    expect(mockCallback).toHaveBeenNthCalledWith(2, collectionUpdate, ONYX_KEYS.COLLECTION.TEST_POLICY);
                })
        );
    });

    it('should send a value to Onyx.connect() when subscribing to a specific collection member key and keysChanged() is called', () => {
        const mockCallback = jest.fn();
        const collectionUpdate = {
            testPolicy_1: {ID: 234, value: 'one'},
            testPolicy_2: {ID: 123, value: 'two'},
        };

        // Given an Onyx.connect call to a single collection member key
        connection = Onyx.connect({
            key: `${ONYX_KEYS.COLLECTION.TEST_POLICY}${1}`,
            callback: mockCallback,
        });
        return (
            waitForPromisesToResolve()
                // When mergeCollection is called with an updated collection
                .then(() => Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_POLICY, collectionUpdate as GenericCollection))
                .then(() => {
                    // Then we expect the callback to have called twice, once for the initial connect call + once for the collection update
                    expect(mockCallback).toHaveBeenCalledTimes(2);

                    // AND the value for the first call should be `undefined` since the cache has no entry for testPolicy_1 yet
                    expect(mockCallback).toHaveBeenNthCalledWith(1, undefined, 'testPolicy_1');

                    // AND the value for the second call should be collectionUpdate since the collection was updated
                    expect(mockCallback).toHaveBeenNthCalledWith(2, collectionUpdate.testPolicy_1, 'testPolicy_1');
                })
        );
    });

    it('should return all collection keys as a single object for a collection subscriber when a single collection member key is updated', () => {
        const mockCallback = jest.fn();
        const collectionUpdate = {
            testPolicy_1: {ID: 234, value: 'one'},
        };

        // Given an Onyx.connect call to a collection key
        connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_POLICY,
            callback: mockCallback,
        });
        return (
            waitForPromisesToResolve()
                // When mergeCollection is called with an updated collection
                .then(() => Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_POLICY}${1}`, collectionUpdate.testPolicy_1))
                .then(() => {
                    // Then we expect the callback to have called twice, once for the initial connect call + once for the collection update
                    expect(mockCallback).toHaveBeenCalledTimes(2);

                    // AND the value for the second call should be collectionUpdate
                    expect(mockCallback).toHaveBeenNthCalledWith(1, {}, ONYX_KEYS.COLLECTION.TEST_POLICY);
                    expect(mockCallback).toHaveBeenNthCalledWith(2, collectionUpdate, ONYX_KEYS.COLLECTION.TEST_POLICY);
                })
        );
    });

    it('should return a promise when set() called with the same value and there is no change', () => {
        const promiseOne = Onyx.set('test', 'pizza');
        expect(promiseOne).toBeInstanceOf(Promise);
        return promiseOne.then(() => {
            const promiseTwo = Onyx.set('test', 'pizza');
            expect(promiseTwo).toBeInstanceOf(Promise);
        });
    });

    it('should not update a subscriber if the value in the cache has not changed at all', () => {
        const mockCallback = jest.fn();
        const collectionUpdate = {
            testPolicy_1: {ID: 234, value: 'one'},
        };

        // Given an Onyx.connect call to a collection key
        connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_POLICY,
            callback: mockCallback,
        });
        return (
            waitForPromisesToResolve()
                // When merge is called with an updated collection
                .then(() => Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_POLICY}${1}`, collectionUpdate.testPolicy_1))
                .then(() => {
                    // Then we expect the callback to have called twice, once for the initial connect call + once for the collection update
                    expect(mockCallback).toHaveBeenCalledTimes(2);

                    // And the value for the second call should be collectionUpdate
                    expect(mockCallback).toHaveBeenNthCalledWith(2, collectionUpdate, ONYX_KEYS.COLLECTION.TEST_POLICY);
                })

                // When merge is called again with the same collection not modified
                .then(() => Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_POLICY}${1}`, collectionUpdate.testPolicy_1))
                .then(() => {
                    // Then we should not expect another invocation of the callback
                    expect(mockCallback).toHaveBeenCalledTimes(2);
                })

                // When merge is called again with an object of equivalent value but not the same reference
                .then(() => Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_POLICY}${1}`, lodashClone(collectionUpdate.testPolicy_1)))
                .then(() => {
                    // Then we should not expect another invocation of the callback
                    expect(mockCallback).toHaveBeenCalledTimes(2);
                })
        );
    });

    it('should return a promise that completes when all update() operations are done', () => {
        const connections: Connection[] = [];

        const testCallback = jest.fn();
        const otherTestCallback = jest.fn();
        const collectionCallback = jest.fn();
        const itemKey = `${ONYX_KEYS.COLLECTION.TEST_UPDATE}1`;

        connections.push(Onyx.connect({key: ONYX_KEYS.TEST_KEY, callback: testCallback}));
        connections.push(Onyx.connect({key: ONYX_KEYS.OTHER_TEST, callback: otherTestCallback}));
        connections.push(Onyx.connect({key: ONYX_KEYS.COLLECTION.TEST_UPDATE, callback: collectionCallback}));
        return waitForPromisesToResolve().then(() =>
            Onyx.update([
                {onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.TEST_KEY, value: 'taco'},
                {onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.OTHER_TEST, value: 'pizza'},
                {onyxMethod: Onyx.METHOD.MERGE_COLLECTION, key: ONYX_KEYS.COLLECTION.TEST_UPDATE, value: {[itemKey]: {a: 'a'}} as GenericCollection},
            ]).then(() => {
                expect(collectionCallback).toHaveBeenCalledTimes(2);
                expect(collectionCallback).toHaveBeenNthCalledWith(1, {}, ONYX_KEYS.COLLECTION.TEST_UPDATE);
                expect(collectionCallback).toHaveBeenNthCalledWith(2, {[itemKey]: {a: 'a'}}, ONYX_KEYS.COLLECTION.TEST_UPDATE);

                expect(testCallback).toHaveBeenCalledTimes(2);
                expect(testCallback).toHaveBeenNthCalledWith(1, undefined, ONYX_KEYS.TEST_KEY);
                expect(testCallback).toHaveBeenNthCalledWith(2, 'taco', ONYX_KEYS.TEST_KEY);

                expect(otherTestCallback).toHaveBeenCalledTimes(2);
                // We set an initial value of 42 for ONYX_KEYS.OTHER_TEST in Onyx.init()
                expect(otherTestCallback).toHaveBeenNthCalledWith(1, 42, ONYX_KEYS.OTHER_TEST);
                expect(otherTestCallback).toHaveBeenNthCalledWith(2, 'pizza', ONYX_KEYS.OTHER_TEST);
                for (const id of connections) id.unsubscribe();
            }),
        );
    });

    it('should merge an object with a batch of objects and undefined', () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.set(ONYX_KEYS.TEST_KEY, {test1: 'test1'})
            .then(() => {
                expect(testKeyValue).toEqual({test1: 'test1'});
                Onyx.merge(ONYX_KEYS.TEST_KEY, {test2: 'test2'});
                Onyx.merge(ONYX_KEYS.TEST_KEY, {test3: 'test3'});
                Onyx.merge(ONYX_KEYS.TEST_KEY, undefined);
                Onyx.merge(ONYX_KEYS.TEST_KEY, {test4: 'test4'});
                Onyx.merge(ONYX_KEYS.TEST_KEY, undefined);
                return waitForPromisesToResolve();
            })
            .then(() => {
                expect(testKeyValue).toEqual({
                    test1: 'test1',
                    test2: 'test2',
                    test3: 'test3',
                    test4: 'test4',
                });
            });
    });

    it('should merge an object with null and overwrite the value', () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.set(ONYX_KEYS.TEST_KEY, {test1: 'test1'})
            .then(() => {
                expect(testKeyValue).toEqual({test1: 'test1'});
                Onyx.merge(ONYX_KEYS.TEST_KEY, null);
                Onyx.merge(ONYX_KEYS.TEST_KEY, {test2: 'test2'});
                Onyx.merge(ONYX_KEYS.TEST_KEY, {test3: 'test3'});
                return waitForPromisesToResolve();
            })
            .then(() => {
                expect(testKeyValue).toEqual({
                    test2: 'test2',
                    test3: 'test3',
                });
            });
    });

    it('should merge a key with null and allow subsequent updates', () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.set(ONYX_KEYS.TEST_KEY, 1)
            .then(() => {
                expect(testKeyValue).toEqual(1);
                Onyx.merge(ONYX_KEYS.TEST_KEY, null);
                return waitForPromisesToResolve();
            })
            .then(() => {
                expect(testKeyValue).toEqual(undefined);
                return Onyx.merge(ONYX_KEYS.TEST_KEY, 2);
            })
            .then(() => {
                expect(testKeyValue).toEqual(2);
            });
    });

    it('should merge a key after an invalid change is merged', () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.set(ONYX_KEYS.TEST_KEY, {})
            .then(() => {
                expect(testKeyValue).toEqual({});
                Onyx.merge(ONYX_KEYS.TEST_KEY, []);
                return waitForPromisesToResolve();
            })
            .then(() => {
                expect(testKeyValue).toEqual({});
                return Onyx.merge(ONYX_KEYS.TEST_KEY, {test1: 'test1'});
            })
            .then(() => {
                expect(testKeyValue).toEqual({test1: 'test1'});
            });
    });

    it("should not set null values in Onyx.merge, when the key doesn't exist yet", () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.merge(ONYX_KEYS.TEST_KEY, {
            waypoints: {
                1: 'Home',
                2: 'Work',
                3: null,
            },
        }).then(() => {
            expect(testKeyValue).toEqual({
                waypoints: {
                    1: 'Home',
                    2: 'Work',
                },
            });
        });
    });
    it('should apply updates in order with Onyx.update', () => {
        let testKeyValue: unknown;

        connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                testKeyValue = value;
            },
        });

        return Onyx.set(ONYX_KEYS.TEST_KEY, {})
            .then(() => {
                expect(testKeyValue).toEqual({});
                Onyx.update([
                    {
                        onyxMethod: 'merge',
                        key: ONYX_KEYS.TEST_KEY,
                        value: {test1: 'test1'},
                    },
                    {
                        onyxMethod: 'set',
                        key: ONYX_KEYS.TEST_KEY,
                        value: null,
                    },
                ]);
                return waitForPromisesToResolve();
            })
            .then(() => {
                expect(testKeyValue).toBeUndefined();
            });
    });

    it('mergeCollection should omit nested null values', () => {
        let result: OnyxCollection<unknown>;

        const routineRoute = `${ONYX_KEYS.COLLECTION.TEST_KEY}routine`;
        const holidayRoute = `${ONYX_KEYS.COLLECTION.TEST_KEY}holiday`;

        connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_KEY,
            callback: (value) => (result = value),
        });

        return Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
            [routineRoute]: {
                waypoints: {
                    1: 'Home',
                    2: 'Work',
                    3: 'Gym',
                },
            },
            [holidayRoute]: {
                waypoints: {
                    1: 'Home',
                    2: 'Beach',
                    3: null,
                },
            },
        } as GenericCollection).then(() => {
            expect(result).toEqual({
                [routineRoute]: {
                    waypoints: {
                        1: 'Home',
                        2: 'Work',
                        3: 'Gym',
                    },
                },
                [holidayRoute]: {
                    waypoints: {
                        1: 'Home',
                        2: 'Beach',
                    },
                },
            });
        });
    });

    it('should not call a collection item subscriber if the value did not change', () => {
        const connections: Connection[] = [];

        const cat = `${ONYX_KEYS.COLLECTION.ANIMALS}cat`;
        const dog = `${ONYX_KEYS.COLLECTION.ANIMALS}dog`;

        const collectionCallback = jest.fn();
        const catCallback = jest.fn();
        const dogCallback = jest.fn();

        connections.push(
            Onyx.connect({
                key: ONYX_KEYS.COLLECTION.ANIMALS,
                callback: collectionCallback,
            }),
        );
        connections.push(Onyx.connect({key: cat, callback: catCallback}));
        connections.push(Onyx.connect({key: dog, callback: dogCallback}));

        const initialValue = {name: 'Fluffy'};

        const collectionDiff: GenericCollection = {
            [cat]: initialValue,
            [dog]: {name: 'Rex'},
        };

        return Onyx.set(cat, initialValue)
            .then(() => {
                Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ANIMALS, collectionDiff);
                return waitForPromisesToResolve();
            })
            .then(() => {
                expect(collectionCallback).toHaveBeenCalledTimes(2);
                expect(collectionCallback).toHaveBeenNthCalledWith(1, {[cat]: initialValue}, ONYX_KEYS.COLLECTION.ANIMALS);
                expect(collectionCallback).toHaveBeenNthCalledWith(2, collectionDiff, ONYX_KEYS.COLLECTION.ANIMALS);

                // Cat hasn't changed from its original value, expect only the initial connect callback
                expect(catCallback).toHaveBeenCalledTimes(1);

                // Dog does not exist when its subscription is created, and the mergeCollection that
                // creates it is issued after connect, so the initial fire delivers `undefined` and the
                // merge then delivers the created value.
                expect(dogCallback).toHaveBeenCalledTimes(2);
                expect(dogCallback).toHaveBeenNthCalledWith(1, undefined, dog);
                expect(dogCallback).toHaveBeenLastCalledWith({name: 'Rex'}, dog);

                connections.map((id) => id.unsubscribe());
            });
    });

    it('should not call collection subscribers when every merged collection member is deep-equal and contains arrays', async () => {
        const cat = `${ONYX_KEYS.COLLECTION.ANIMALS}cat`;
        const dog = `${ONYX_KEYS.COLLECTION.ANIMALS}dog`;
        const createCollection = (): GenericCollection => ({
            [cat]: [{name: 'Fluffy', tags: ['small']}],
            [dog]: {name: 'Rex', tags: [{id: 1}, {id: 2}]},
        });

        await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ANIMALS, createCollection());

        const collectionCallback = jest.fn();
        const catCallback = jest.fn();
        const connections = [Onyx.connect({key: ONYX_KEYS.COLLECTION.ANIMALS, callback: collectionCallback}), Onyx.connect({key: cat, callback: catCallback})];
        await waitForPromisesToResolve();
        expect(collectionCallback).toHaveBeenCalledTimes(1);
        expect(catCallback).toHaveBeenCalledTimes(1);

        const cachedCat = cache.get(cat);
        const cachedDog = cache.get(dog);

        // When the same collection is merged again with new, deep-equal values
        await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ANIMALS, createCollection());

        // And then merged through Onyx.update, which batches members of the same collection
        await Onyx.update(Object.entries(createCollection()).map(([key, value]) => ({onyxMethod: Onyx.METHOD.MERGE, key, value})) as Array<OnyxUpdate<OnyxKey>>);

        // Then the cached values keep their references and no subscriber is called again
        expect(cache.get(cat)).toBe(cachedCat);
        expect(cache.get(dog)).toBe(cachedDog);
        expect(collectionCallback).toHaveBeenCalledTimes(1);
        expect(catCallback).toHaveBeenCalledTimes(1);

        for (const id of connections) {
            id.unsubscribe();
        }
    });

    it('should use the cached array reference to refresh stale storage on a collection cache hit', async () => {
        const cat = `${ONYX_KEYS.COLLECTION.ANIMALS}cat`;
        await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ANIMALS, {[cat]: [{name: 'Fluffy'}]});
        const cachedCat = cache.get(cat);
        await StorageMock.setItem(cat, [{name: 'Old value'}]);

        await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ANIMALS, {[cat]: [{name: 'Fluffy'}]});

        expect(cache.get(cat)).toBe(cachedCat);
        expect(await StorageMock.getItem(cat)).toBe(cachedCat);
    });

    it('should update Snapshot when its data changed', async () => {
        const cat = `${ONYX_KEYS.COLLECTION.ANIMALS}cat`;
        const snapshot1 = `${ONYX_KEYS.COLLECTION.SNAPSHOT}1`;

        const initialValue = {name: 'Fluffy'};
        const finalValue = {name: 'Kitty'};

        await Onyx.set(cat, initialValue);
        await Onyx.set(snapshot1, {data: {[cat]: initialValue}});

        const callback = jest.fn();

        Onyx.connect({
            key: ONYX_KEYS.COLLECTION.SNAPSHOT,
            callback,
        });

        await waitForPromisesToResolve();

        await Onyx.update([{key: cat, value: finalValue, onyxMethod: Onyx.METHOD.MERGE}]);

        // The SNAPSHOT collection-root subscriber receives the whole collection.
        expect(callback).toBeCalledTimes(2);
        expect(callback).toHaveBeenNthCalledWith(1, {[snapshot1]: {data: {[cat]: initialValue}}}, ONYX_KEYS.COLLECTION.SNAPSHOT);
        expect(callback).toHaveBeenNthCalledWith(2, {[snapshot1]: {data: {[cat]: finalValue}}}, ONYX_KEYS.COLLECTION.SNAPSHOT);
    });

    it('should merge allowlisted keys into Snapshot even if they were missing', async () => {
        const cat = `${ONYX_KEYS.COLLECTION.ANIMALS}cat`;
        const snapshot1 = `${ONYX_KEYS.COLLECTION.SNAPSHOT}1`;

        const initialValue = {name: 'Fluffy'};
        const finalValue = {
            name: 'Kitty',
            pendingAction: 'delete',
            pendingFields: {preview: 'delete'},
            other: 'ignored',
        };

        await Onyx.set(cat, initialValue);
        await Onyx.set(snapshot1, {data: {[cat]: initialValue}});

        const callback = jest.fn();

        Onyx.connect({
            key: ONYX_KEYS.COLLECTION.SNAPSHOT,
            callback,
        });

        await waitForPromisesToResolve();

        await Onyx.update([{key: cat, value: finalValue, onyxMethod: Onyx.METHOD.MERGE}]);

        // The SNAPSHOT collection-root subscriber receives the whole collection.
        expect(callback).toBeCalledTimes(2);
        expect(callback).toHaveBeenNthCalledWith(1, {[snapshot1]: {data: {[cat]: initialValue}}}, ONYX_KEYS.COLLECTION.SNAPSHOT);
        expect(callback).toHaveBeenNthCalledWith(
            2,
            {[snapshot1]: {data: {[cat]: {name: 'Kitty', pendingAction: 'delete', pendingFields: {preview: 'delete'}}}}},
            ONYX_KEYS.COLLECTION.SNAPSHOT,
        );
    });

    it('should skip update entries without a key when updating Snapshots instead of rejecting', async () => {
        const cat = `${ONYX_KEYS.COLLECTION.ANIMALS}cat`;
        const snapshot1 = `${ONYX_KEYS.COLLECTION.SNAPSHOT}1`;

        const initialValue = {name: 'Fluffy'};
        const finalValue = {name: 'Kitty'};

        await Onyx.set(cat, initialValue);
        await Onyx.set(snapshot1, {data: {[cat]: initialValue}});

        const callback = jest.fn();

        Onyx.connect({
            key: ONYX_KEYS.COLLECTION.SNAPSHOT,
            callback,
        });

        await waitForPromisesToResolve();

        const keylessUpdate = {onyxMethod: Onyx.METHOD.MERGE, value: {name: 'Ghost'}} as unknown as OnyxUpdate<OnyxKey>;

        await expect(Onyx.update([keylessUpdate, {key: cat, value: finalValue, onyxMethod: Onyx.METHOD.MERGE}])).resolves.not.toThrow();

        // The valid update still lands in the snapshot.
        expect(callback.mock.calls.at(-1)?.[0]).toEqual({[snapshot1]: {data: {[cat]: finalValue}}});
    });

    it('should expand keyless multiSet updates into per-key Snapshot updates', async () => {
        const cat = `${ONYX_KEYS.COLLECTION.ANIMALS}cat`;
        const dog = `${ONYX_KEYS.COLLECTION.ANIMALS}dog`;
        const snapshot1 = `${ONYX_KEYS.COLLECTION.SNAPSHOT}1`;

        await Onyx.set(cat, {name: 'Fluffy'});
        await Onyx.set(dog, {name: 'Rex'});
        await Onyx.set(snapshot1, {data: {[cat]: {name: 'Fluffy'}}});

        const callback = jest.fn();

        Onyx.connect({
            key: ONYX_KEYS.COLLECTION.SNAPSHOT,
            callback,
        });

        await waitForPromisesToResolve();

        const multiSetUpdate = {onyxMethod: Onyx.METHOD.MULTI_SET, value: {[cat]: {name: 'Kitty'}, [dog]: {name: 'Buddy'}}} as unknown as OnyxUpdate<OnyxKey>;

        await Onyx.update([multiSetUpdate]);

        // Only the key that exists in the snapshot is updated there, so it stays in sync with the real Onyx value.
        expect(callback.mock.calls.at(-1)?.[0]).toEqual({[snapshot1]: {data: {[cat]: {name: 'Kitty'}}}});
    });

    describe('update', () => {
        let logInfoFn = jest.fn();

        beforeEach(() => {
            logInfoFn = jest.fn();
            jest.spyOn(Logger, 'logInfo').mockImplementation(logInfoFn);
        });

        afterEach(() => {
            jest.restoreAllMocks();
        });

        it('should squash all updates of collection-related keys into a single mergeCollection call', () => {
            const connections: Connection[] = [];

            const routineRoute = `${ONYX_KEYS.COLLECTION.ROUTES}routine`;
            const holidayRoute = `${ONYX_KEYS.COLLECTION.ROUTES}holiday`;

            const routesCollectionCallback = jest.fn();
            connections.push(
                Onyx.connect({
                    key: ONYX_KEYS.COLLECTION.ROUTES,
                    callback: routesCollectionCallback,
                }),
            );

            return Onyx.update([
                {
                    onyxMethod: Onyx.METHOD.MERGE,
                    key: routineRoute,
                    value: {
                        waypoints: {
                            1: 'Home',
                            2: 'Work',
                            3: 'Gym',
                        },
                    },
                },
                {
                    onyxMethod: Onyx.METHOD.MERGE,
                    key: holidayRoute,
                    value: {
                        waypoints: {
                            1: 'Home',
                            2: 'Beach',
                            3: 'Restaurant',
                        },
                    },
                },
                {
                    onyxMethod: Onyx.METHOD.MERGE_COLLECTION,
                    key: ONYX_KEYS.COLLECTION.ROUTES,
                    value: {
                        [holidayRoute]: {
                            waypoints: {
                                0: 'Bed',
                            },
                        },
                        [routineRoute]: {
                            waypoints: {
                                0: 'Bed',
                            },
                        },
                    } as GenericCollection,
                },
                {
                    onyxMethod: Onyx.METHOD.MERGE,
                    key: holidayRoute,
                    value: {
                        waypoints: {
                            4: 'Home',
                        },
                    },
                },
                {
                    onyxMethod: Onyx.METHOD.MERGE,
                    key: routineRoute,
                    value: {
                        waypoints: {
                            3: 'Gym',
                        },
                    },
                },
            ]).then(() => {
                // The deferred initial fire reads the post-update collection and dedups against the
                // write-driven fire, so the subscriber receives the merged collection exactly once.
                expect(routesCollectionCallback).toHaveBeenCalledTimes(1);
                expect(routesCollectionCallback).toHaveBeenNthCalledWith(
                    1,
                    {
                        [holidayRoute]: {
                            waypoints: {
                                0: 'Bed',
                                1: 'Home',
                                2: 'Beach',
                                3: 'Restaurant',
                                4: 'Home',
                            },
                        },
                        [routineRoute]: {
                            waypoints: {
                                0: 'Bed',
                                1: 'Home',
                                2: 'Work',
                                3: 'Gym',
                            },
                        },
                    },
                    ONYX_KEYS.COLLECTION.ROUTES,
                );

                connections.map((id) => id.unsubscribe());
            });
        });

        it('should return a promise that completes when all update() operations are done', () => {
            const connections: Connection[] = [];

            const bob = `${ONYX_KEYS.COLLECTION.PEOPLE}bob`;
            const lisa = `${ONYX_KEYS.COLLECTION.PEOPLE}lisa`;

            const cat = `${ONYX_KEYS.COLLECTION.ANIMALS}cat`;
            const dog = `${ONYX_KEYS.COLLECTION.ANIMALS}dog`;

            const testCallback = jest.fn();
            const otherTestCallback = jest.fn();
            const peopleCollectionCallback = jest.fn();
            const animalsCollectionCallback = jest.fn();
            const catCallback = jest.fn();

            connections.push(Onyx.connect({key: ONYX_KEYS.TEST_KEY, callback: testCallback}));
            connections.push(Onyx.connect({key: ONYX_KEYS.OTHER_TEST, callback: otherTestCallback}));
            connections.push(
                Onyx.connect({
                    key: ONYX_KEYS.COLLECTION.ANIMALS,
                    callback: animalsCollectionCallback,
                }),
            );
            connections.push(
                Onyx.connect({
                    key: ONYX_KEYS.COLLECTION.PEOPLE,
                    callback: peopleCollectionCallback,
                }),
            );
            connections.push(Onyx.connect({key: cat, callback: catCallback}));

            return Onyx.update([
                {onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.TEST_KEY, value: 'none'},
                {onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.TEST_KEY, value: {food: 'taco'}},
                {onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.TEST_KEY, value: {drink: 'wine'}},
                {onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.OTHER_TEST, value: {food: 'pizza'}},
                {onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.OTHER_TEST, value: {drink: 'water'}},
                {onyxMethod: Onyx.METHOD.MERGE, key: dog, value: {sound: 'woof'}},
                {
                    onyxMethod: Onyx.METHOD.MERGE_COLLECTION,
                    key: ONYX_KEYS.COLLECTION.ANIMALS,
                    value: {
                        [cat]: {age: 5, size: 'S'},
                        [dog]: {size: 'M'},
                    } as GenericCollection,
                },
                {onyxMethod: Onyx.METHOD.SET, key: cat, value: {age: 3}},
                {onyxMethod: Onyx.METHOD.MERGE, key: cat, value: {sound: 'meow'}},
                {onyxMethod: Onyx.METHOD.MERGE, key: bob, value: {car: 'sedan'}},
                {onyxMethod: Onyx.METHOD.MERGE, key: lisa, value: {car: 'SUV', age: 21}},
                {onyxMethod: Onyx.METHOD.MERGE, key: bob, value: {age: 25}},
            ]).then(() => {
                expect(testCallback).toHaveBeenNthCalledWith(1, {food: 'taco', drink: 'wine'}, ONYX_KEYS.TEST_KEY);

                expect(otherTestCallback).toHaveBeenNthCalledWith(1, {food: 'pizza', drink: 'water'}, ONYX_KEYS.OTHER_TEST);

                expect(animalsCollectionCallback).toHaveBeenNthCalledWith(
                    1,
                    {
                        [cat]: {age: 3, sound: 'meow'},
                    },
                    ONYX_KEYS.COLLECTION.ANIMALS,
                );
                expect(animalsCollectionCallback).toHaveBeenNthCalledWith(
                    2,
                    {
                        [cat]: {age: 3, sound: 'meow'},
                        [dog]: {size: 'M', sound: 'woof'},
                    },
                    ONYX_KEYS.COLLECTION.ANIMALS,
                );

                expect(catCallback).toHaveBeenNthCalledWith(1, {age: 3, sound: 'meow'}, cat);

                expect(peopleCollectionCallback).toHaveBeenNthCalledWith(
                    1,
                    {
                        [bob]: {age: 25, car: 'sedan'},
                        [lisa]: {age: 21, car: 'SUV'},
                    },
                    ONYX_KEYS.COLLECTION.PEOPLE,
                );

                connections.map((id) => id.unsubscribe());
            });
        });

        it('should apply updates in the correct order with Onyx.update', () => {
            let testKeyValue: unknown;

            connection = Onyx.connect({
                key: ONYX_KEYS.TEST_KEY,
                callback: (value) => {
                    testKeyValue = value;
                },
            });

            return Onyx.set(ONYX_KEYS.TEST_KEY, {})
                .then(() => {
                    expect(testKeyValue).toEqual({});
                    Onyx.update([
                        {
                            onyxMethod: 'merge',
                            key: ONYX_KEYS.TEST_KEY,
                            value: {test1: 'test1'},
                        },
                        {
                            onyxMethod: 'set',
                            key: ONYX_KEYS.TEST_KEY,
                            value: null,
                        },
                    ]);
                    return waitForPromisesToResolve();
                })
                .then(() => {
                    expect(testKeyValue).toBeUndefined();
                });
        });

        it('should replace the old value after a null merge in the top-level object when batching updates', async () => {
            let result: unknown;
            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.TEST_UPDATE,
                callback: (value) => {
                    result = value;
                },
            });

            await Onyx.multiSet({
                [`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: {
                    id: 'entry1',
                    someKey: 'someValue',
                },
            });

            const queuedUpdates: Array<OnyxUpdate<OnyxKey>> = [
                {
                    key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                    onyxMethod: 'merge',
                    // Removing the entire object in this update.
                    // Any subsequent changes to this key should completely replace the old value.
                    value: null,
                },
                {
                    key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                    onyxMethod: 'merge',
                    // This change should completely replace `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1` old value.
                    value: {
                        someKey: 'someValueChanged',
                    },
                },
            ];

            await Onyx.update(queuedUpdates);

            expect(result).toEqual({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: {someKey: 'someValueChanged'}});
            expect(await StorageMock.getItem(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`)).toEqual({someKey: 'someValueChanged'});
        });

        describe('should replace the old value after a null merge in a nested property when batching updates', () => {
            let result: unknown;

            beforeEach(() => {
                connection = Onyx.connect({
                    key: ONYX_KEYS.COLLECTION.TEST_UPDATE,
                    callback: (value) => {
                        result = value;
                    },
                });
            });

            it('replacing old object after null merge', async () => {
                const entry1: GenericDeepRecord = {
                    sub_entry1: {
                        id: 'sub_entry1',
                        someKey: 'someValue',
                    },
                };
                await Onyx.multiSet({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1});

                const entry1ExpectedResult = lodashCloneDeep(entry1);
                const queuedUpdates: Array<OnyxUpdate<OnyxKey>> = [];

                queuedUpdates.push({
                    key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                    onyxMethod: 'merge',
                    value: {
                        // Removing the "sub_entry1" object in this update.
                        // Any subsequent changes to this object should completely replace the existing object in store.
                        sub_entry1: null,
                    },
                });
                delete entry1ExpectedResult.sub_entry1;

                queuedUpdates.push({
                    key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                    onyxMethod: 'merge',
                    value: {
                        // This change should completely replace "sub_entry1" existing object in store.
                        sub_entry1: {
                            newKey: 'newValue',
                        },
                    },
                });
                entry1ExpectedResult.sub_entry1 = {newKey: 'newValue'};

                await Onyx.update(queuedUpdates);

                expect(result).toEqual({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1ExpectedResult});
                expect(await StorageMock.getItem(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`)).toEqual(entry1ExpectedResult);
            });

            it('setting new object after null merge', async () => {
                const entry1: GenericDeepRecord = {
                    sub_entry1: {
                        id: 'sub_entry1',
                        someKey: 'someValue',
                        someNestedObject: {
                            someNestedKey: 'someNestedValue',
                            anotherNestedObject: {
                                anotherNestedKey: 'anotherNestedValue',
                            },
                        },
                    },
                };
                await Onyx.multiSet({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1});

                const entry1ExpectedResult = lodashCloneDeep(entry1);
                const queuedUpdates: Array<OnyxUpdate<OnyxKey>> = [];

                queuedUpdates.push({
                    key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                    onyxMethod: 'merge',
                    value: {
                        sub_entry1: {
                            someNestedObject: {
                                // Introducing a new "anotherNestedObject2" object in this update.
                                anotherNestedObject2: {
                                    anotherNestedKey2: 'anotherNestedValue2',
                                },
                            },
                        },
                    },
                });
                entry1ExpectedResult.sub_entry1.someNestedObject.anotherNestedObject2 = {anotherNestedKey2: 'anotherNestedValue2'};

                queuedUpdates.push({
                    key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                    onyxMethod: 'merge',
                    value: {
                        sub_entry1: {
                            someNestedObject: {
                                // Removing the "anotherNestedObject2" object in this update.
                                // This property was only introduced in a previous update, so we don't need to care
                                // about an old existing value because there isn't one.
                                anotherNestedObject2: null,
                            },
                        },
                    },
                });
                delete entry1ExpectedResult.sub_entry1.someNestedObject.anotherNestedObject2;

                queuedUpdates.push({
                    key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                    onyxMethod: 'merge',
                    value: {
                        sub_entry1: {
                            someNestedObject: {
                                // Introducing the "anotherNestedObject2" object again with this update.
                                anotherNestedObject2: {
                                    newNestedKey2: 'newNestedValue2',
                                },
                            },
                        },
                    },
                });
                entry1ExpectedResult.sub_entry1.someNestedObject.anotherNestedObject2 = {newNestedKey2: 'newNestedValue2'};

                await Onyx.update(queuedUpdates);

                expect(result).toEqual({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1ExpectedResult});
                expect(await StorageMock.getItem(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`)).toEqual(entry1ExpectedResult);
            });

            it('setting new object after null merge of a primitive property', async () => {
                const entry1: GenericDeepRecord = {
                    sub_entry1: {
                        id: 'sub_entry1',
                        someKey: 'someValue',
                        someNestedObject: {
                            someNestedKey: 'someNestedValue',
                            anotherNestedObject: {
                                anotherNestedKey: 'anotherNestedValue',
                            },
                        },
                    },
                };
                await Onyx.multiSet({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1});

                const entry1ExpectedResult = lodashCloneDeep(entry1);
                const queuedUpdates: Array<OnyxUpdate<OnyxKey>> = [];

                queuedUpdates.push({
                    key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                    onyxMethod: 'merge',
                    value: {
                        sub_entry1: {
                            someNestedObject: {
                                anotherNestedObject: {
                                    // Removing the "anotherNestedKey" property in this update.
                                    // This property's existing value in store is a primitive value, so we don't need to care
                                    // about it when merging new values in any next updates.
                                    anotherNestedKey: null,
                                },
                            },
                        },
                    },
                });
                delete entry1ExpectedResult.sub_entry1.someNestedObject.anotherNestedObject.anotherNestedKey;

                queuedUpdates.push({
                    key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                    onyxMethod: 'merge',
                    value: {
                        sub_entry1: {
                            someNestedObject: {
                                anotherNestedObject: {
                                    // Setting a new object to the "anotherNestedKey" property.
                                    anotherNestedKey: {
                                        newNestedKey: 'newNestedValue',
                                    },
                                },
                            },
                        },
                    },
                });
                entry1ExpectedResult.sub_entry1.someNestedObject.anotherNestedObject.anotherNestedKey = {newNestedKey: 'newNestedValue'};

                await Onyx.update(queuedUpdates);

                expect(result).toEqual({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1ExpectedResult});
                expect(await StorageMock.getItem(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`)).toEqual(entry1ExpectedResult);
            });

            it('replacing nested object during updates', async () => {
                const entry1: GenericDeepRecord | undefined = {
                    id: 'entry1',
                    someKey: 'someValue',
                };
                await Onyx.multiSet({
                    [`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: {
                        id: 'entry1',
                        someKey: 'someValue',
                    },
                });

                let entry1ExpectedResult = lodashCloneDeep(entry1) as GenericDeepRecord | undefined;
                const queuedUpdates: Array<OnyxUpdate<OnyxKey>> = [];

                queuedUpdates.push({
                    key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                    onyxMethod: 'merge',
                    // Removing the entire object in this update.
                    // Any subsequent changes to this key should completely replace the old value.
                    value: null,
                });
                entry1ExpectedResult = undefined;

                queuedUpdates.push({
                    key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                    onyxMethod: 'merge',
                    // This change should completely replace `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1` old value.
                    value: {
                        someKey: 'someValueChanged',
                        someNestedObject: {
                            someNestedKey: 'someNestedValue',
                        },
                    },
                });
                entry1ExpectedResult = {someKey: 'someValueChanged', someNestedObject: {someNestedKey: 'someNestedValue'}};

                queuedUpdates.push({
                    key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                    onyxMethod: 'merge',
                    value: {
                        // Removing the "sub_entry1" object in this update.
                        // Any subsequent changes to this key should completely replace the old update's value.
                        someNestedObject: null,
                    },
                });
                delete entry1ExpectedResult.someNestedObject;

                queuedUpdates.push({
                    key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                    onyxMethod: 'merge',
                    // This change should completely replace `someNestedObject` old update's value.
                    value: {
                        someNestedObject: {
                            someNestedKeyChanged: 'someNestedValueChange',
                        },
                    },
                });
                entry1ExpectedResult.someNestedObject = {someNestedKeyChanged: 'someNestedValueChange'};

                await Onyx.update(queuedUpdates);

                expect(result).toEqual({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1ExpectedResult});
                expect(await StorageMock.getItem(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`)).toEqual(entry1ExpectedResult);
            });

            describe('mergeCollection', () => {
                it('replacing old object after null merge', async () => {
                    const entry1: GenericDeepRecord = {
                        sub_entry1: {
                            id: 'sub_entry1',
                            someKey: 'someValue',
                        },
                    };

                    const entry2: GenericDeepRecord = {
                        sub_entry2: {
                            id: 'sub_entry2',
                            someKey: 'someValue',
                        },
                    };
                    await Onyx.multiSet({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1});
                    await Onyx.multiSet({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry2`]: entry2});

                    const entry1ExpectedResult = lodashCloneDeep(entry1);
                    const entry2ExpectedResult = lodashCloneDeep(entry2);
                    const queuedUpdates: Array<OnyxUpdate<OnyxKey>> = [];

                    queuedUpdates.push(
                        {
                            key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                            onyxMethod: 'merge',
                            value: {
                                // Removing the "sub_entry1" object in this update.
                                // Any subsequent changes to this object should completely replace the existing object in store.
                                sub_entry1: null,
                            },
                        },
                        {
                            key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry2`,
                            onyxMethod: 'merge',
                            value: {
                                // Removing the "sub_entry2" object in this update.
                                // Any subsequent changes to this object should completely replace the existing object in store.
                                sub_entry2: null,
                            },
                        },
                    );
                    delete entry1ExpectedResult.sub_entry1;
                    delete entry2ExpectedResult.sub_entry2;

                    queuedUpdates.push(
                        {
                            key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`,
                            onyxMethod: 'merge',
                            value: {
                                // This change should completely replace "sub_entry1" existing object in store.
                                sub_entry1: {
                                    newKey: 'newValue',
                                },
                            },
                        },
                        {
                            key: `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry2`,
                            onyxMethod: 'merge',
                            value: {
                                // This change should completely replace "sub_entry2" existing object in store.
                                sub_entry2: {
                                    newKey: 'newValue',
                                },
                            },
                        },
                    );
                    entry1ExpectedResult.sub_entry1 = {newKey: 'newValue'};
                    entry2ExpectedResult.sub_entry2 = {newKey: 'newValue'};

                    await Onyx.update(queuedUpdates);

                    expect(result).toEqual({
                        [`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1ExpectedResult,
                        [`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry2`]: entry2ExpectedResult,
                    });
                    expect(await StorageMock.multiGet([`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`, `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry2`])).toEqual([
                        [`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`, entry1ExpectedResult],
                        [`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry2`, entry2ExpectedResult],
                    ]);
                });

                it('should not save a RAM-only collection to storage', async () => {
                    const key1 = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`;
                    const key2 = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}2`;

                    await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, {
                        [key1]: 'value 1',
                        [key2]: 'value 2',
                    });

                    await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, {
                        [key1]: 'updated value 1',
                        [key2]: 'updated value 2',
                    });

                    expect(await cache.get(key1)).toEqual('updated value 1');
                    expect(await cache.get(key2)).toEqual('updated value 2');
                    expect(await StorageMock.getItem(key1)).toBeNull();
                    expect(await StorageMock.getItem(key2)).toBeNull();
                });
            });
        });

        it('should properly handle setCollection operations in update()', () => {
            const routeA = `${ONYX_KEYS.COLLECTION.ROUTES}A`;
            const routeB = `${ONYX_KEYS.COLLECTION.ROUTES}B`;
            const routeC = `${ONYX_KEYS.COLLECTION.ROUTES}C`;

            let routesCollection: unknown;

            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.ROUTES,
                callback: (value) => {
                    routesCollection = value;
                },
            });

            return Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'Route B'},
                [routeC]: {name: 'Route C'},
            } as GenericCollection)
                .then(() =>
                    Onyx.update([
                        {
                            onyxMethod: Onyx.METHOD.SET_COLLECTION,
                            key: ONYX_KEYS.COLLECTION.ROUTES,
                            value: {
                                [routeA]: {name: 'New Route A'},
                                [routeB]: {name: 'New Route B'},
                            } as GenericCollection,
                        },
                    ]),
                )
                .then(() => {
                    expect(routesCollection).toEqual({
                        [routeA]: {name: 'New Route A'},
                        [routeB]: {name: 'New Route B'},
                    });
                });
        });

        it('should handle mixed operations with setCollection in update()', () => {
            const routeA = `${ONYX_KEYS.COLLECTION.ROUTES}A`;
            const routeB = `${ONYX_KEYS.COLLECTION.ROUTES}B`;
            const testKey = ONYX_KEYS.TEST_KEY;
            let routesCollection: unknown;

            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.ROUTES,
                callback: (value) => {
                    routesCollection = value;
                },
            });

            let testKeyValue: unknown;
            Onyx.connect({
                key: testKey,
                callback: (value) => {
                    testKeyValue = value;
                },
            });

            return Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'Route B'},
            } as GenericCollection)
                .then(() =>
                    Onyx.update([
                        {
                            onyxMethod: Onyx.METHOD.SET,
                            key: testKey,
                            value: 'test value',
                        },
                        {
                            onyxMethod: Onyx.METHOD.SET_COLLECTION,
                            key: ONYX_KEYS.COLLECTION.ROUTES,
                            value: {
                                [routeA]: {name: 'Final Route A'},
                            } as GenericCollection,
                        },
                        {
                            onyxMethod: Onyx.METHOD.MERGE,
                            key: testKey,
                            value: 'merged value',
                        },
                    ]),
                )
                .then(() => {
                    expect(routesCollection).toEqual({
                        [routeA]: {name: 'Final Route A'},
                    });

                    expect(testKeyValue).toBe('merged value');
                });
        });

        it('should trigger individual callbacks for each key when update is called with mergeCollection', async () => {
            const collectionCallback = jest.fn();
            const individualCallback1 = jest.fn();
            const individualCallback2 = jest.fn();
            const key1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
            const key2 = `${ONYX_KEYS.COLLECTION.TEST_KEY}2`;

            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.TEST_KEY,
                callback: collectionCallback,
            });

            const connection1 = Onyx.connect({
                key: key1,
                callback: individualCallback1,
            });

            const connection2 = Onyx.connect({
                key: key2,
                callback: individualCallback2,
            });

            await waitForPromisesToResolve();
            collectionCallback.mockClear();
            individualCallback1.mockClear();
            individualCallback2.mockClear();

            // Perform update with mergeCollection
            await Onyx.update([
                {
                    onyxMethod: 'mergecollection',
                    key: ONYX_KEYS.COLLECTION.TEST_KEY,
                    value: {
                        [key1]: {id: '1', name: 'Updated Item 1'},
                        [key2]: {id: '2', name: 'Updated Item 2'},
                    } as GenericCollection,
                },
            ]);

            // Collection callback should be called
            expect(collectionCallback).toHaveBeenCalled();

            // Individual callbacks should still work
            expect(individualCallback1).toHaveBeenCalledWith({id: '1', name: 'Updated Item 1'}, key1);
            expect(individualCallback2).toHaveBeenCalledWith({id: '2', name: 'Updated Item 2'}, key2);

            connection1.unsubscribe();
            connection2.unsubscribe();
        });

        it('should not save a RAM-only collection to storage', async () => {
            const queuedUpdates: Array<OnyxUpdate<OnyxKey>> = [];

            queuedUpdates.push(
                {
                    key: `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`,
                    onyxMethod: 'merge',
                    value: null,
                },
                {
                    key: `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}2`,
                    onyxMethod: 'merge',
                    value: null,
                },
            );

            queuedUpdates.push(
                {
                    key: `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`,
                    onyxMethod: 'merge',
                    value: 'updated test 1',
                },
                {
                    key: `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}2`,
                    onyxMethod: 'merge',
                    value: 'updated test 2',
                },
            );

            await Onyx.update(queuedUpdates);

            expect(cache.get(`${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`)).toEqual('updated test 1');
            expect(cache.get(`${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}2`)).toEqual('updated test 2');
            expect(await StorageMock.getItem(`${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`)).toBeNull();
            expect(await StorageMock.getItem(`${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}2`)).toBeNull();
        });

        describe('should log and skip invalid operations', () => {
            it('invalid method', async () => {
                await act(async () =>
                    Onyx.update([
                        {onyxMethod: 'set', key: ONYX_KEYS.TEST_KEY, value: 'test1'},
                        // @ts-expect-error invalid method
                        {onyxMethod: 'invalidMethod', key: ONYX_KEYS.OTHER_TEST, value: 'test2'},
                    ]),
                );

                expect(logInfoFn).toHaveBeenNthCalledWith(1, 'Invalid onyxMethod invalidMethod in Onyx update. Skipping this operation.');
            });

            it('non-object value passed to multiSet', async () => {
                await act(async () =>
                    Onyx.update([
                        // @ts-expect-error non-object value
                        {onyxMethod: 'multiset', key: ONYX_KEYS.TEST_KEY, value: []},
                    ]),
                );

                expect(logInfoFn).toHaveBeenNthCalledWith(1, 'Invalid value provided in Onyx multiSet. Value must be of type object. Skipping this operation.');
            });

            it('non-string value passed to key', async () => {
                await act(async () =>
                    Onyx.update([
                        // @ts-expect-error invalid key
                        {onyxMethod: 'set', key: 1000, value: 'test'},
                    ]),
                );

                expect(logInfoFn).toHaveBeenNthCalledWith(1, 'Invalid number key provided in Onyx update. Key must be of type string. Skipping this operation.');
            });

            it('invalid or empty value passed to mergeCollection', async () => {
                await act(async () =>
                    Onyx.update([
                        // @ts-expect-error invalid value
                        {onyxMethod: 'mergecollection', key: ONYX_KEYS.COLLECTION.TEST_KEY, value: 'test1'},
                    ]),
                );

                expect(logInfoFn).toHaveBeenNthCalledWith(1, 'Invalid or empty value provided in Onyx mergeCollection. Skipping this operation.');
            });
        });
    });

    describe('merge', () => {
        it('should replace the old value after a null merge in the top-level object when batching merges', async () => {
            let result: unknown;
            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.TEST_UPDATE,
                callback: (value) => {
                    result = value;
                },
            });

            await Onyx.multiSet({
                [`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: {
                    id: 'entry1',
                    someKey: 'someValue',
                },
            });

            // Removing the entire object in this merge.
            // Any subsequent changes to this key should completely replace the old value.
            Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`, null);

            // This change should completely replace `${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1` old value.
            Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`, {
                someKey: 'someValueChanged',
            });

            await waitForPromisesToResolve();

            expect(result).toEqual({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: {someKey: 'someValueChanged'}});
            expect(await StorageMock.getItem(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`)).toEqual({someKey: 'someValueChanged'});
        });

        describe('should replace the old value after a null merge in a nested property when batching merges', () => {
            let result: unknown;

            beforeEach(() => {
                connection = Onyx.connect({
                    key: ONYX_KEYS.COLLECTION.TEST_UPDATE,
                    callback: (value) => {
                        result = value;
                    },
                });
            });

            it('replacing old object after null merge', async () => {
                const entry1: GenericDeepRecord = {
                    sub_entry1: {
                        id: 'sub_entry1',
                        someKey: 'someValue',
                    },
                };
                await Onyx.multiSet({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1});

                const entry1ExpectedResult = lodashCloneDeep(entry1);

                Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`, {
                    // Removing the "sub_entry1" object in this merge.
                    // Any subsequent changes to this object should completely replace the existing object in store.
                    sub_entry1: null,
                });
                delete entry1ExpectedResult.sub_entry1;

                Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`, {
                    // This change should completely replace "sub_entry1" existing object in store.
                    sub_entry1: {
                        newKey: 'newValue',
                    },
                });
                entry1ExpectedResult.sub_entry1 = {newKey: 'newValue'};

                await waitForPromisesToResolve();

                expect(result).toEqual({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1ExpectedResult});
                expect(await StorageMock.getItem(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`)).toEqual(entry1ExpectedResult);
            });

            it('setting new object after null merge', async () => {
                const entry1: GenericDeepRecord = {
                    sub_entry1: {
                        id: 'sub_entry1',
                        someKey: 'someValue',
                        someNestedObject: {
                            someNestedKey: 'someNestedValue',
                            anotherNestedObject: {
                                anotherNestedKey: 'anotherNestedValue',
                            },
                        },
                    },
                };
                await Onyx.multiSet({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1});

                const entry1ExpectedResult = lodashCloneDeep(entry1);

                Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`, {
                    sub_entry1: {
                        someNestedObject: {
                            // Introducing a new "anotherNestedObject2" object in this merge.
                            anotherNestedObject2: {
                                anotherNestedKey2: 'anotherNestedValue2',
                            },
                        },
                    },
                });
                entry1ExpectedResult.sub_entry1.someNestedObject.anotherNestedObject2 = {anotherNestedKey2: 'anotherNestedValue2'};

                Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`, {
                    sub_entry1: {
                        someNestedObject: {
                            // Removing the "anotherNestedObject2" object in this merge.
                            // This property was only introduced in a previous merge, so we don't need to care
                            // about an old existing value because there isn't one.
                            anotherNestedObject2: null,
                        },
                    },
                });
                delete entry1ExpectedResult.sub_entry1.someNestedObject.anotherNestedObject2;

                Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`, {
                    sub_entry1: {
                        someNestedObject: {
                            // Introducing the "anotherNestedObject2" object again with this update.
                            anotherNestedObject2: {
                                newNestedKey2: 'newNestedValue2',
                            },
                        },
                    },
                });
                entry1ExpectedResult.sub_entry1.someNestedObject.anotherNestedObject2 = {newNestedKey2: 'newNestedValue2'};

                await waitForPromisesToResolve();

                expect(result).toEqual({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1ExpectedResult});
                expect(await StorageMock.getItem(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`)).toEqual(entry1ExpectedResult);
            });

            it('setting new object after null merge of a primitive property', async () => {
                const entry1: GenericDeepRecord = {
                    sub_entry1: {
                        id: 'sub_entry1',
                        someKey: 'someValue',
                        someNestedObject: {
                            someNestedKey: 'someNestedValue',
                            anotherNestedObject: {
                                anotherNestedKey: 'anotherNestedValue',
                            },
                        },
                    },
                };
                await Onyx.multiSet({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1});

                const entry1ExpectedResult = lodashCloneDeep(entry1);

                Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`, {
                    sub_entry1: {
                        someNestedObject: {
                            anotherNestedObject: {
                                // Removing the "anotherNestedKey" property in this merge.
                                // This property's existing value in store is a primitive value, so we don't need to care
                                // about it when merging new values in any next merges.
                                anotherNestedKey: null,
                            },
                        },
                    },
                });
                delete entry1ExpectedResult.sub_entry1.someNestedObject.anotherNestedObject.anotherNestedKey;

                Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`, {
                    sub_entry1: {
                        someNestedObject: {
                            anotherNestedObject: {
                                // Setting a new object to the "anotherNestedKey" property.
                                anotherNestedKey: {
                                    newNestedKey: 'newNestedValue',
                                },
                            },
                        },
                    },
                });
                entry1ExpectedResult.sub_entry1.someNestedObject.anotherNestedObject.anotherNestedKey = {newNestedKey: 'newNestedValue'};

                await waitForPromisesToResolve();

                expect(result).toEqual({[`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`]: entry1ExpectedResult});
                expect(await StorageMock.getItem(`${ONYX_KEYS.COLLECTION.TEST_UPDATE}entry1`)).toEqual(entry1ExpectedResult);
            });
        });

        it('should remove a deeply nested null when merging an existing key', () => {
            let result: unknown;

            connection = Onyx.connect({
                key: ONYX_KEYS.TEST_KEY,
                callback: (value) => (result = value),
            });

            const initialValue = {
                waypoints: {
                    1: 'Home',
                    2: 'Work',
                    3: 'Gym',
                },
            };

            return Onyx.set(ONYX_KEYS.TEST_KEY, initialValue)
                .then(() => {
                    expect(result).toEqual(initialValue);
                    Onyx.merge(ONYX_KEYS.TEST_KEY, {
                        waypoints: {
                            1: 'Home',
                            2: 'Work',
                            3: null,
                        },
                    });
                    return waitForPromisesToResolve();
                })
                .then(() => {
                    expect(result).toEqual({
                        waypoints: {
                            1: 'Home',
                            2: 'Work',
                        },
                    });
                });
        });

        it('should not save a RAM-only key to storage when using merge', async () => {
            await Onyx.merge(ONYX_KEYS.RAM_ONLY_TEST_KEY, {someProperty: 'value'});

            expect(cache.get(ONYX_KEYS.RAM_ONLY_TEST_KEY)).toEqual({someProperty: 'value'});
            expect(await StorageMock.getItem(ONYX_KEYS.RAM_ONLY_TEST_KEY)).toBeNull();
        });

        it('should not save a RAM-only collection member to storage when using merge', async () => {
            const collectionMemberKey = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`;
            await Onyx.merge(collectionMemberKey, {data: 'test'});

            expect(cache.get(collectionMemberKey)).toEqual({data: 'test'});
            expect(await StorageMock.getItem(collectionMemberKey)).toBeNull();
        });

        describe('concurrency with Onyx.update', () => {
            afterEach(() => {
                jest.restoreAllMocks();
            });

            it('should apply the delta on top of an Onyx.update that landed after get() is resolved', async () => {
                const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
                const member2 = `${ONYX_KEYS.COLLECTION.TEST_KEY}2`;

                await Onyx.merge(member1, {itemA: {pendingAction: 'add'}, itemB: {name: 'b'}});
                await Onyx.merge(member2, {itemC: {name: 'c'}});
                await waitForPromisesToResolve();

                const staleValue = lodashCloneDeep(cache.get(member1));

                // Park merge()'s read so the update below is guaranteed to land first.
                const deferredGet = createDeferredTask();
                const originalGet = OnyxUtils.get;
                jest.spyOn(OnyxUtils, 'get').mockImplementation(((key: OnyxKey) =>
                    key === member1 ? deferredGet.promise.then(() => staleValue) : originalGet(key)) as typeof OnyxUtils.get);

                const mergePromise = Onyx.merge(member1, {itemA: {childID: '1'}});

                // Two keys of the same collection, so this goes through mergeCollectionWithPatches.
                await Onyx.update([
                    {onyxMethod: Onyx.METHOD.MERGE, key: member1, value: {itemA: {pendingAction: null}, itemB: null}},
                    {onyxMethod: Onyx.METHOD.MERGE, key: member2, value: {itemC: {touched: true}}},
                ]);
                await waitForPromisesToResolve();

                deferredGet.resolve();
                await mergePromise;
                await waitForPromisesToResolve();

                expect(cache.get(member1)).toEqual({itemA: {childID: '1'}});
                expect(await StorageMock.getItem(member1)).toEqual({itemA: {childID: '1'}});
            });

            it('should keep the key deleted when a pending merge read resolves after Onyx.update deleted it', async () => {
                const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
                const member2 = `${ONYX_KEYS.COLLECTION.TEST_KEY}2`;

                await Onyx.merge(member1, {itemA: {id: 'a', stale: 'SHOULD BE GONE'}});
                await Onyx.merge(member2, {itemB: {id: 'b'}});
                await waitForPromisesToResolve();

                const staleValue = lodashCloneDeep(cache.get(member1));

                // Park merge()'s read so the deletion below is guaranteed to land first.
                const deferredGet = createDeferredTask();
                const originalGet = OnyxUtils.get;
                jest.spyOn(OnyxUtils, 'get').mockImplementation(((key: OnyxKey) =>
                    key === member1 ? deferredGet.promise.then(() => staleValue) : originalGet(key)) as typeof OnyxUtils.get);

                const mergePromise = Onyx.merge(member1, {itemA: {childID: '1'}});

                // Two keys of the same collection, so the removal goes through partialSetCollection.
                await Onyx.update([
                    {onyxMethod: Onyx.METHOD.MERGE, key: member1, value: null},
                    {onyxMethod: Onyx.METHOD.MERGE, key: member2, value: {itemB: {touched: true}}},
                ]);
                await waitForPromisesToResolve();

                deferredGet.resolve();
                await mergePromise;
                await waitForPromisesToResolve();

                expect(cache.get(member1)).toBeUndefined();
                expect(await StorageMock.getItem(member1)).toBeNull();
            });

            it('should keep the key deleted when a pending merge read resolves after mergeCollection deleted it', async () => {
                const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
                const member2 = `${ONYX_KEYS.COLLECTION.TEST_KEY}2`;

                await Onyx.merge(member1, {itemA: {id: 'a', stale: 'SHOULD BE GONE'}});
                await Onyx.merge(member2, {itemB: {id: 'b'}});
                await waitForPromisesToResolve();

                const staleValue = lodashCloneDeep(cache.get(member1));

                const deferredGet = createDeferredTask();
                const originalGet = OnyxUtils.get;
                jest.spyOn(OnyxUtils, 'get').mockImplementation(((key: OnyxKey) =>
                    key === member1 ? deferredGet.promise.then(() => staleValue) : originalGet(key)) as typeof OnyxUtils.get);

                const mergePromise = Onyx.merge(member1, {itemA: {childID: '1'}});

                await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
                    [member1]: null,
                    [member2]: {itemB: {touched: true}},
                } as GenericCollection);
                await waitForPromisesToResolve();

                deferredGet.resolve();
                await mergePromise;
                await waitForPromisesToResolve();

                expect(cache.get(member1)).toBeUndefined();
                expect(await StorageMock.getItem(member1)).toBeNull();
            });

            it('should keep the key deleted when a pending merge read resolves after setCollection dropped it', async () => {
                const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
                const member2 = `${ONYX_KEYS.COLLECTION.TEST_KEY}2`;

                await Onyx.merge(member1, {itemA: {id: 'a', stale: 'SHOULD BE GONE'}});
                await Onyx.merge(member2, {itemB: {id: 'b'}});
                await waitForPromisesToResolve();

                const staleValue = lodashCloneDeep(cache.get(member1));

                const deferredGet = createDeferredTask();
                const originalGet = OnyxUtils.get;
                jest.spyOn(OnyxUtils, 'get').mockImplementation(((key: OnyxKey) =>
                    key === member1 ? deferredGet.promise.then(() => staleValue) : originalGet(key)) as typeof OnyxUtils.get);

                const mergePromise = Onyx.merge(member1, {itemA: {childID: '1'}});

                // member1 is omitted, so setCollection removes it via cache.drop.
                await Onyx.setCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
                    [member2]: {itemB: {id: 'b'}},
                } as GenericCollection);
                await waitForPromisesToResolve();

                deferredGet.resolve();
                await mergePromise;
                await waitForPromisesToResolve();

                expect(cache.get(member1)).toBeUndefined();
                expect(await StorageMock.getItem(member1)).toBeNull();
            });

            it('should not resurrect pre-deletion data when a merge is queued after the key was removed', async () => {
                const testKey = ONYX_KEYS.TEST_KEY;

                await Onyx.merge(testKey, {itemA: {id: 'a', stale: 'SHOULD BE GONE'}});
                await waitForPromisesToResolve();

                const staleValue = lodashCloneDeep(cache.get(testKey));

                // Park both merges' reads independently so the first read can resolve while the
                // second merge is still queued.
                const firstGet = createDeferredTask();
                const secondGet = createDeferredTask();
                const originalGet = OnyxUtils.get;
                let getCallCount = 0;
                jest.spyOn(OnyxUtils, 'get').mockImplementation(((key: OnyxKey) => {
                    if (key !== testKey) {
                        return originalGet(key);
                    }
                    getCallCount += 1;
                    return getCallCount === 1 ? firstGet.promise.then(() => staleValue) : secondGet.promise.then(() => originalGet(key));
                }) as typeof OnyxUtils.get);

                const firstMergePromise = Onyx.merge(testKey, {itemA: {childID: '1'}});
                await Onyx.set(testKey, null);
                const secondMergePromise = Onyx.merge(testKey, {itemA: {childID: '2'}});
                await waitForPromisesToResolve();

                firstGet.resolve();
                await waitForPromisesToResolve();
                secondGet.resolve();
                await Promise.all([firstMergePromise, secondMergePromise]);
                await waitForPromisesToResolve();

                expect(cache.get(testKey)).toEqual({itemA: {childID: '2'}});
                expect(await StorageMock.getItem(testKey)).toEqual({itemA: {childID: '2'}});
            });

            it('should keep the key deleted when a single-key Onyx.update removal lands during a pending merge', async () => {
                const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;

                await Onyx.merge(member1, {itemA: {id: 'a', stale: 'SHOULD BE GONE'}});
                await waitForPromisesToResolve();

                const staleValue = lodashCloneDeep(cache.get(member1));

                const deferredGet = createDeferredTask();
                const originalGet = OnyxUtils.get;
                jest.spyOn(OnyxUtils, 'get').mockImplementation(((key: OnyxKey) =>
                    key === member1 ? deferredGet.promise.then(() => staleValue) : originalGet(key)) as typeof OnyxUtils.get);

                const mergePromise = Onyx.merge(member1, {itemA: {childID: '1'}});

                // A single collection key stays out of the batched collection paths and goes through set.
                await Onyx.update([{onyxMethod: Onyx.METHOD.MERGE, key: member1, value: null}]);
                await waitForPromisesToResolve();

                deferredGet.resolve();
                await mergePromise;
                await waitForPromisesToResolve();

                expect(cache.get(member1)).toBeUndefined();
                expect(await StorageMock.getItem(member1)).toBeNull();
            });

            it('should keep the key deleted when a pending merge read resolves after multiSet removed it', async () => {
                const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
                const member2 = `${ONYX_KEYS.COLLECTION.TEST_KEY}2`;

                await Onyx.merge(member1, {itemA: {id: 'a', stale: 'SHOULD BE GONE'}});
                await Onyx.merge(member2, {itemB: {id: 'b'}});
                await waitForPromisesToResolve();

                const staleValue = lodashCloneDeep(cache.get(member1));

                const deferredGet = createDeferredTask();
                const originalGet = OnyxUtils.get;
                jest.spyOn(OnyxUtils, 'get').mockImplementation(((key: OnyxKey) =>
                    key === member1 ? deferredGet.promise.then(() => staleValue) : originalGet(key)) as typeof OnyxUtils.get);

                const mergePromise = Onyx.merge(member1, {itemA: {childID: '1'}});

                await Onyx.multiSet({[member1]: null, [member2]: {itemB: {touched: true}}});
                await waitForPromisesToResolve();

                deferredGet.resolve();
                await mergePromise;
                await waitForPromisesToResolve();

                expect(cache.get(member1)).toBeUndefined();
                expect(await StorageMock.getItem(member1)).toBeNull();
                expect(cache.get(member2)).toEqual({itemB: {touched: true}});
            });
        });

        describe('concurrency with Onyx.clear', () => {
            afterEach(() => {
                jest.restoreAllMocks();
            });

            it('should keep the key cleared when a pending merge read resolves after Onyx.clear() removed it', async () => {
                const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;

                await Onyx.merge(member1, {itemA: {id: 'a', stale: 'SHOULD BE GONE'}});
                await waitForPromisesToResolve();

                const staleValue = lodashCloneDeep(cache.get(member1));

                // Park merge()'s read so the clear below is guaranteed to land first.
                const deferredGet = createDeferredTask();
                const originalGet = OnyxUtils.get;
                jest.spyOn(OnyxUtils, 'get').mockImplementation(((key: OnyxKey) =>
                    key === member1 ? deferredGet.promise.then(() => staleValue) : originalGet(key)) as typeof OnyxUtils.get);

                const mergePromise = Onyx.merge(member1, {itemA: {childID: '1'}});

                await Onyx.clear();
                await waitForPromisesToResolve();

                deferredGet.resolve();
                await mergePromise;
                await waitForPromisesToResolve();

                expect(cache.get(member1)).toBeUndefined();
                expect(await StorageMock.getItem(member1)).toBeNull();
            });

            it('should still apply a pending merge for a key passed to Onyx.clear() in keysToPreserve', async () => {
                const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;

                await Onyx.merge(member1, {itemA: {id: 'a'}});
                await waitForPromisesToResolve();

                const preservedValue = lodashCloneDeep(cache.get(member1));

                const deferredGet = createDeferredTask();
                const originalGet = OnyxUtils.get;
                jest.spyOn(OnyxUtils, 'get').mockImplementation(((key: OnyxKey) =>
                    key === member1 ? deferredGet.promise.then(() => preservedValue) : originalGet(key)) as typeof OnyxUtils.get);

                const mergePromise = Onyx.merge(member1, {itemA: {childID: '1'}});

                await Onyx.clear([member1]);
                await waitForPromisesToResolve();

                deferredGet.resolve();
                await mergePromise;
                await waitForPromisesToResolve();

                expect(cache.get(member1)).toEqual({itemA: {id: 'a', childID: '1'}});
                expect(await StorageMock.getItem(member1)).toEqual({itemA: {id: 'a', childID: '1'}});
            });

            it('should not cancel a merge that was queued after Onyx.clear() was called', async () => {
                const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;

                const firstGet = createDeferredTask();
                const secondGet = createDeferredTask();
                const deferredGets = [firstGet, secondGet];
                const originalGet = OnyxUtils.get;
                jest.spyOn(OnyxUtils, 'get').mockImplementation(((key: OnyxKey) => {
                    if (key !== member1) {
                        return originalGet(key);
                    }
                    const deferred = deferredGets.shift();
                    return deferred ? deferred.promise.then(() => undefined) : originalGet(key);
                }) as typeof OnyxUtils.get);

                const deferredGetAllKeys = createDeferredTask();
                const originalGetAllKeys = OnyxUtils.getAllKeys;
                let shouldParkGetAllKeys = true;
                jest.spyOn(OnyxUtils, 'getAllKeys').mockImplementation((() => {
                    if (!shouldParkGetAllKeys) {
                        return originalGetAllKeys();
                    }
                    shouldParkGetAllKeys = false;
                    return deferredGetAllKeys.promise.then(() => originalGetAllKeys());
                }) as typeof OnyxUtils.getAllKeys);

                const firstMergePromise = Onyx.merge(member1, {itemA: {id: 'a'}});
                const clearPromise = Onyx.clear();
                await waitForPromisesToResolve();

                firstGet.resolve();
                await firstMergePromise;
                await waitForPromisesToResolve();

                const secondMergePromise = Onyx.merge(member1, {itemB: {id: 'b'}});
                await waitForPromisesToResolve();

                deferredGetAllKeys.resolve();
                await clearPromise;
                await waitForPromisesToResolve();

                secondGet.resolve();
                await secondMergePromise;
                await waitForPromisesToResolve();

                expect(cache.get(member1)).toEqual({itemB: {id: 'b'}});
                expect(await StorageMock.getItem(member1)).toEqual({itemB: {id: 'b'}});
            });

            it('should keep a merge appended to an in-flight queue after Onyx.clear() was called', async () => {
                const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;

                await Onyx.merge(member1, {itemA: {id: 'a', stale: 'SHOULD BE GONE'}});
                await waitForPromisesToResolve();

                const staleValue = lodashCloneDeep(cache.get(member1));

                const deferredGet = createDeferredTask();
                const originalGet = OnyxUtils.get;
                jest.spyOn(OnyxUtils, 'get').mockImplementation(((key: OnyxKey) =>
                    key === member1 ? deferredGet.promise.then(() => staleValue) : originalGet(key)) as typeof OnyxUtils.get);

                const deferredGetAllKeys = createDeferredTask();
                const originalGetAllKeys = OnyxUtils.getAllKeys;
                let shouldParkGetAllKeys = true;
                jest.spyOn(OnyxUtils, 'getAllKeys').mockImplementation((() => {
                    if (!shouldParkGetAllKeys) {
                        return originalGetAllKeys();
                    }
                    shouldParkGetAllKeys = false;
                    return deferredGetAllKeys.promise.then(() => originalGetAllKeys());
                }) as typeof OnyxUtils.getAllKeys);

                const firstMergePromise = Onyx.merge(member1, {itemA: {childID: '1'}});
                const clearPromise = Onyx.clear();
                await waitForPromisesToResolve();

                const secondMergePromise = Onyx.merge(member1, {itemB: {id: 'b'}});

                deferredGetAllKeys.resolve();
                await clearPromise;

                deferredGet.resolve();
                await Promise.all([firstMergePromise, secondMergePromise]);
                await waitForPromisesToResolve();

                expect(cache.get(member1)).toEqual({itemB: {id: 'b'}});
                expect(await StorageMock.getItem(member1)).toEqual({itemB: {id: 'b'}});
            });

            it('should cancel a merge queued before Onyx.clear() when both are called before Onyx is initialized', async () => {
                const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;

                const initGate = createDeferredTask();
                jest.spyOn(OnyxUtils, 'afterInit').mockImplementation((<T>(action: () => Promise<T>) => initGate.promise.then(action)) as typeof OnyxUtils.afterInit);

                const deferredGet = createDeferredTask();
                const originalGet = OnyxUtils.get;
                jest.spyOn(OnyxUtils, 'get').mockImplementation(((key: OnyxKey) => (key === member1 ? deferredGet.promise.then(() => undefined) : originalGet(key))) as typeof OnyxUtils.get);

                const mergePromise = Onyx.merge(member1, {itemA: {stale: 'SHOULD BE GONE'}});
                const clearPromise = Onyx.clear();

                initGate.resolve();
                await clearPromise;
                await waitForPromisesToResolve();

                deferredGet.resolve();
                await mergePromise;
                await waitForPromisesToResolve();

                expect(cache.get(member1)).toBeUndefined();
                expect(await StorageMock.getItem(member1)).toBeNull();
            });
        });

        describe('concurrency with Onyx.update', () => {
            afterEach(() => {
                jest.restoreAllMocks();
            });

            it('should drop a pending merge when Onyx.update batches set operations for the same collection', async () => {
                const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
                const member2 = `${ONYX_KEYS.COLLECTION.TEST_KEY}2`;

                await Onyx.merge(member1, {itemA: {id: 'a'}});
                await waitForPromisesToResolve();

                const staleValue = lodashCloneDeep(cache.get(member1));

                const deferredGet = createDeferredTask();
                const originalGet = OnyxUtils.get;
                jest.spyOn(OnyxUtils, 'get').mockImplementation(((key: OnyxKey) =>
                    key === member1 ? deferredGet.promise.then(() => staleValue) : originalGet(key)) as typeof OnyxUtils.get);

                const mergePromise = Onyx.merge(member1, {itemA: {stale: 'SHOULD BE GONE'}});

                await Onyx.update([
                    {onyxMethod: 'set', key: member1, value: {itemB: {id: 'b'}}},
                    {onyxMethod: 'set', key: member2, value: {itemC: {id: 'c'}}},
                ]);
                await waitForPromisesToResolve();

                deferredGet.resolve();
                await mergePromise;
                await waitForPromisesToResolve();

                expect(cache.get(member1)).toEqual({itemB: {id: 'b'}});
                expect(await StorageMock.getItem(member1)).toEqual({itemB: {id: 'b'}});
            });
        });
    });

    describe('set', () => {
        it('should work with skipCacheCheck option', () => {
            let testKeyValue: unknown;

            connection = Onyx.connect({
                key: ONYX_KEYS.TEST_KEY,
                callback: (value) => {
                    testKeyValue = value;
                },
            });

            const testData = {id: 1, name: 'test'};

            return Onyx.set(ONYX_KEYS.TEST_KEY, testData)
                .then(() => {
                    expect(testKeyValue).toEqual(testData);

                    return Onyx.set(ONYX_KEYS.TEST_KEY, testData, {skipCacheCheck: true});
                })
                .then(() => {
                    expect(testKeyValue).toEqual(testData);
                });
        });

        it('should not save a RAM-only key to storage', async () => {
            await Onyx.set(ONYX_KEYS.RAM_ONLY_TEST_KEY, 'test');

            expect(cache.get(ONYX_KEYS.RAM_ONLY_TEST_KEY)).toEqual('test');
            expect(await StorageMock.getItem(ONYX_KEYS.RAM_ONLY_TEST_KEY)).toBeNull();
        });

        it('should not save a member of a RAM-only collection to storage', async () => {
            const collectionMemberKey = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`;
            await Onyx.set(collectionMemberKey, 'test');

            expect(cache.get(collectionMemberKey)).toEqual('test');
            expect(await StorageMock.getItem(collectionMemberKey)).toBeNull();
        });
    });

    describe('multiSet', () => {
        it('should only save non RAM-only keys to storage', async () => {
            const otherTestValue = 'non ram only value';
            const collectionMemberKey = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}2`;

            await Onyx.multiSet({
                [ONYX_KEYS.OTHER_TEST]: otherTestValue,
                [ONYX_KEYS.RAM_ONLY_TEST_KEY]: 'test value 1',
                [collectionMemberKey]: 'test value 2',
            });

            expect(await StorageMock.getItem(ONYX_KEYS.OTHER_TEST)).toEqual(otherTestValue);
            expect(cache.get(ONYX_KEYS.RAM_ONLY_TEST_KEY)).toEqual('test value 1');
            expect(await StorageMock.getItem(ONYX_KEYS.RAM_ONLY_TEST_KEY)).toBeNull();
            expect(cache.get(collectionMemberKey)).toEqual('test value 2');
            expect(await StorageMock.getItem(collectionMemberKey)).toBeNull();
        });
    });

    describe('setCollection', () => {
        it('should replace all existing collection members with new values and remove old ones', async () => {
            let result: OnyxCollection<unknown>;
            const routeA = `${ONYX_KEYS.COLLECTION.ROUTES}A`;
            const routeB = `${ONYX_KEYS.COLLECTION.ROUTES}B`;
            const routeB1 = `${ONYX_KEYS.COLLECTION.ROUTES}B1`;
            const routeC = `${ONYX_KEYS.COLLECTION.ROUTES}C`;

            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.ROUTES,
                callback: (value) => (result = value),
            });

            // Set initial collection state
            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB1]: {name: 'Route B1'},
                [routeC]: {name: 'Route C'},
            } as GenericCollection);

            // Replace with new collection data
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'New Route A'},
                [routeB]: {name: 'New Route B'},
                [routeC]: {name: 'New Route C'},
            } as GenericCollection);

            expect(result).toEqual({
                [routeA]: {name: 'New Route A'},
                [routeB]: {name: 'New Route B'},
                [routeC]: {name: 'New Route C'},
            });
        });

        it('should replace the collection with empty values', async () => {
            let result: OnyxCollection<unknown>;
            const routeA = `${ONYX_KEYS.COLLECTION.ROUTES}A`;
            const callback = jest.fn();

            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.ROUTES,
                callback,
            });
            await waitForPromisesToResolve();

            callback.mockReset();
            callback.mockImplementation((value) => {
                result = value;
            });

            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
            } as GenericCollection);

            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {} as GenericCollection);

            expect(result).toEqual({});
        });

        it('should reject collection items with invalid keys', async () => {
            let result: OnyxCollection<unknown>;
            const routeA = `${ONYX_KEYS.COLLECTION.ROUTES}A`;
            const invalidRoute = 'invalid_route';

            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.ROUTES,
                callback: (value) => (result = value),
            });

            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
            } as GenericCollection);

            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [invalidRoute]: {name: 'Invalid Route'},
            });

            expect(result).toEqual({
                [routeA]: {name: 'Route A'},
            });
        });

        it('should keep, update and remove persisted members when replacing a collection', async () => {
            const count = 1000;
            const key = (i: number) => `${ONYX_KEYS.COLLECTION.ROUTES}${i}`;
            const initial: GenericCollection = {};
            const next: GenericCollection = {};
            for (let i = 0; i < count; i++) {
                initial[key(i)] = {v: i};
                next[key(i + count / 2)] = {v: `new${i}`};
            }
            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, initial);

            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, next);

            const keys = await OnyxUtils.getAllKeys();
            expect(keys.has(key(0))).toBe(false);
            expect(keys.has(key(count / 2 - 1))).toBe(false);
            expect(keys.has(key(count / 2))).toBe(true);
            expect(keys.has(key(count + count / 2 - 1))).toBe(true);
            expect(await StorageMock.getItem(key(0))).toBeNull();
            expect(await StorageMock.getItem(key(count / 2))).toEqual({v: 'new0'});
            expect(await StorageMock.getItem(key(count))).toEqual({v: `new${count / 2}`});
        });

        it('should only trigger collection callback once when setCollection is called with null values', async () => {
            const mockCallback = jest.fn();
            const routeA = `${ONYX_KEYS.COLLECTION.ROUTES}A`;
            const routeB = `${ONYX_KEYS.COLLECTION.ROUTES}B`;
            const routeC = `${ONYX_KEYS.COLLECTION.ROUTES}C`;

            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.ROUTES,
                callback: mockCallback,
            });

            await waitForPromisesToResolve();
            expect(mockCallback).toHaveBeenCalledTimes(1);
            mockCallback.mockClear();

            // Call setCollection with mixed null and data values
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: null,
                [routeB]: {name: 'Route B'},
                [routeC]: null,
            } as GenericCollection);

            // Should only be called once
            expect(mockCallback).toHaveBeenCalledTimes(1);

            // Should receive filtered collection (only non-null values)
            const receivedData = mockCallback.mock.calls[0][0];
            expect(receivedData).toEqual({
                [routeB]: {name: 'Route B'},
            });
        });

        it('should not save a RAM-only collection to storage', async () => {
            const key1 = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`;
            const key2 = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}2`;

            await Onyx.setCollection(ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, {
                [key1]: 'test1',
                [key2]: 'test2',
            });

            expect(cache.get(key1)).toEqual('test1');
            expect(cache.get(key2)).toEqual('test2');
            expect(await StorageMock.getItem(key1)).toBeNull();
            expect(await StorageMock.getItem(key2)).toBeNull();
        });
    });

    describe('bulk set keeps deep-equal values', () => {
        const routeA = `${ONYX_KEYS.COLLECTION.ROUTES}A`;
        const routeB = `${ONYX_KEYS.COLLECTION.ROUTES}B`;
        const routeC = `${ONYX_KEYS.COLLECTION.ROUTES}C`;
        let memberConnection: Connection | undefined;

        afterEach(() => {
            memberConnection?.unsubscribe();
            memberConnection = undefined;
        });

        it('setCollection should keep the cached object of a deep-equal member and not notify its subscribers', async () => {
            // Given a cached collection member and a subscriber to it
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A', stops: [{id: 1}, {id: 2}]},
                [routeB]: {name: 'Route B'},
            });
            const cachedRouteA = cache.get(routeA);
            const memberCallback = jest.fn();
            memberConnection = Onyx.connect({key: routeA, callback: memberCallback});
            await waitForPromisesToResolve();
            memberCallback.mockClear();

            // When the collection is set again with a new object for that member that is deep-equal to the cached one,
            // which is what a full reconnect response does for every member that didn't change
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A', stops: [{id: 1}, {id: 2}]},
                [routeB]: {name: 'New Route B'},
            });

            // Then the cache still holds the old object, so reference-based consumers see no change for it,
            // and its subscriber isn't called since nothing about it changed
            expect(cache.get(routeA)).toBe(cachedRouteA);
            expect(memberCallback).not.toHaveBeenCalled();
            expect(cache.get(routeB)).toEqual({name: 'New Route B'});
        });

        it('setCollection should hand collection subscribers the old object of a deep-equal member', async () => {
            // Given a cached collection and a subscriber to the whole collection
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'Route B'},
            });
            const cachedRouteA = cache.get(routeA);
            let collection: OnyxCollection<unknown>;
            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.ROUTES,
                callback: (value) => {
                    collection = value;
                },
            });
            await waitForPromisesToResolve();

            // When only one member really changes
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'New Route B'},
            });

            // Then the collection subscriber gets the update, and the unchanged member in it is the old object,
            // so consumers that diff members by reference (e.g. derived values) only see the changed one
            expect(collection?.[routeA]).toBe(cachedRouteA);
            expect(collection?.[routeB]).toEqual({name: 'New Route B'});
        });

        it('setCollection should not notify collection subscribers when no member changed', async () => {
            // Given a cached collection and a subscriber to the whole collection
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'Route B'},
            });
            const collectionCallback = jest.fn();
            connection = Onyx.connect({key: ONYX_KEYS.COLLECTION.ROUTES, callback: collectionCallback});
            await waitForPromisesToResolve();
            collectionCallback.mockClear();

            // When the same collection is set again with new but deep-equal objects
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'Route B'},
            });

            // Then nothing changed, so the collection subscriber isn't called
            expect(collectionCallback).not.toHaveBeenCalled();
        });

        it('setCollection should replace a member whose nested field changed', async () => {
            // Given a cached member with a nested object and a subscriber to it
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A', details: {distance: 10, stops: [1, 2]}},
            });
            const cachedRouteA = cache.get(routeA);
            const memberCallback = jest.fn();
            memberConnection = Onyx.connect({key: routeA, callback: memberCallback});
            await waitForPromisesToResolve();
            memberCallback.mockClear();

            // When the member is set again with only a deeply nested value changed
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A', details: {distance: 10, stops: [1, 3]}},
            });

            // Then the deep comparison finds the difference, so the member gets the new object and its subscriber is called
            const newRouteA = {name: 'Route A', details: {distance: 10, stops: [1, 3]}};
            expect(cache.get(routeA)).not.toBe(cachedRouteA);
            expect(cache.get(routeA)).toEqual(newRouteA);
            expect(memberCallback).toHaveBeenCalledTimes(1);
            expect(memberCallback).toHaveBeenCalledWith(newRouteA, routeA);
            expect(await StorageMock.getItem(routeA)).toEqual(newRouteA);
        });

        it('setCollection should compare a member without its nested null values', async () => {
            // Given a cached member
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A', details: {distance: 10}},
            });
            const cachedRouteA = cache.get(routeA);

            // When it is set again with extra nested null values, which Onyx strips before caching
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A', pendingAction: null, details: {distance: 10, comment: null}},
            });

            // Then the value the cache would hold is deep-equal to the cached one, as Onyx.set would also decide,
            // so the old object is kept
            expect(cache.get(routeA)).toBe(cachedRouteA);
        });

        it('setCollection should still remove and notify members missing from the new collection', async () => {
            // Given two cached members and a subscriber to the one that the new collection will leave out
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'Route B'},
            });
            const cachedRouteA = cache.get(routeA);
            const removedMemberCallback = jest.fn();
            memberConnection = Onyx.connect({key: routeB, callback: removedMemberCallback});
            await waitForPromisesToResolve();
            removedMemberCallback.mockClear();

            // When the collection is set with only the unchanged member
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
            });

            // Then the unchanged member keeps its object, while the missing one is still removed from cache and
            // storage and its subscriber is told about it, since setCollection replaces the whole collection
            expect(cache.get(routeA)).toBe(cachedRouteA);
            expect(cache.get(routeB)).toBeUndefined();
            expect(await StorageMock.getItem(routeB)).toBeNull();
            expect(removedMemberCallback).toHaveBeenCalledTimes(1);
            expect(removedMemberCallback).toHaveBeenCalledWith(undefined, routeB);
        });

        it('setCollection should still write unchanged members to storage', async () => {
            // Given two cached members
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'Route B'},
            });
            jest.mocked(StorageMock.multiSet).mockClear();

            // When the collection is set with one unchanged, one changed and one new member
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'New Route B'},
                [routeC]: {name: 'Route C'},
            });

            // Then all three are written, because storage may not match the cache for the unchanged member
            // (e.g. it was changed in place, or an earlier write failed), and storage matches the cache for all three
            expect(StorageMock.multiSet).toHaveBeenCalledTimes(1);
            const writtenKeys = jest.mocked(StorageMock.multiSet).mock.calls[0][0].map(([key]) => key);
            expect(writtenKeys).toEqual([routeA, routeB, routeC]);
            expect(await StorageMock.getItem(routeA)).toEqual({name: 'Route A'});
            expect(await StorageMock.getItem(routeB)).toEqual({name: 'New Route B'});
            expect(await StorageMock.getItem(routeC)).toEqual({name: 'Route C'});
        });

        it('multiSet should keep the cached objects of deep-equal collection members and plain keys', async () => {
            // Given a cached collection member and a cached plain key, each with a subscriber
            await Onyx.multiSet({
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'Route B'},
                [ONYX_KEYS.TEST_KEY]: {id: 1, tags: ['a']},
            });
            const cachedRouteA = cache.get(routeA);
            const cachedTestKey = cache.get(ONYX_KEYS.TEST_KEY);
            const memberCallback = jest.fn();
            const plainKeyCallback = jest.fn();
            memberConnection = Onyx.connect({key: routeA, callback: memberCallback});
            connection = Onyx.connect({key: ONYX_KEYS.TEST_KEY, callback: plainKeyCallback});
            await waitForPromisesToResolve();
            memberCallback.mockClear();
            plainKeyCallback.mockClear();
            jest.mocked(StorageMock.multiSet).mockClear();

            // When multiSet writes deep-equal copies of both, a changed member and a changed plain key
            await Onyx.multiSet({
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'New Route B'},
                [ONYX_KEYS.TEST_KEY]: {id: 1, tags: ['a']},
                [ONYX_KEYS.OTHER_TEST]: 'changed',
            });

            // Then, as with Onyx.set, the unchanged values keep their old objects and aren't notified, while the changed
            // ones are updated. Unlike Onyx.set, every value is still written to storage.
            expect(cache.get(routeA)).toBe(cachedRouteA);
            expect(cache.get(ONYX_KEYS.TEST_KEY)).toBe(cachedTestKey);
            expect(memberCallback).not.toHaveBeenCalled();
            expect(plainKeyCallback).not.toHaveBeenCalled();
            expect(cache.get(routeB)).toEqual({name: 'New Route B'});
            expect(cache.get(ONYX_KEYS.OTHER_TEST)).toEqual('changed');
            const writtenKeys = jest.mocked(StorageMock.multiSet).mock.calls[0][0].map(([key]) => key);
            expect(writtenKeys).toEqual([routeA, routeB, ONYX_KEYS.TEST_KEY, ONYX_KEYS.OTHER_TEST]);
            expect(await StorageMock.getItem(routeB)).toEqual({name: 'New Route B'});
            expect(await StorageMock.getItem(ONYX_KEYS.OTHER_TEST)).toEqual('changed');
        });

        it('update with SET_COLLECTION should keep the cached objects of deep-equal members', async () => {
            // Given a cached collection
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'Route B'},
            });
            const cachedRouteA = cache.get(routeA);

            // When a server response applies the collection again through Onyx.update, like a full reconnect does
            await Onyx.update([
                {
                    onyxMethod: Onyx.METHOD.SET_COLLECTION,
                    key: ONYX_KEYS.COLLECTION.ROUTES,
                    value: {
                        [routeA]: {name: 'Route A'},
                        [routeB]: {name: 'New Route B'},
                    },
                },
            ]);

            // Then only the changed member gets a new object
            expect(cache.get(routeA)).toBe(cachedRouteA);
            expect(cache.get(routeB)).toEqual({name: 'New Route B'});
        });
    });

    describe('skippable collection member ids', () => {
        it('should skip the collection member id value when using Onyx.set()', async () => {
            let testKeyValue: unknown;
            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.TEST_KEY,
                callback: (value) => {
                    testKeyValue = value;
                },
            });

            await Onyx.set(`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`, {id: 'entry1_id', name: 'entry2_name'});
            await Onyx.set(`${ONYX_KEYS.COLLECTION.TEST_KEY}skippable-id`, {id: 'skippable-id_id', name: 'skippable-id_name'});

            expect(testKeyValue).toEqual({
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry2_name'},
            });
        });

        it('should skip the collection member id value when using Onyx.merge()', async () => {
            let testKeyValue: unknown;
            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.TEST_KEY,
                callback: (value) => {
                    testKeyValue = value;
                },
            });

            await Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`, {id: 'entry1_id', name: 'entry2_name'});
            await Onyx.merge(`${ONYX_KEYS.COLLECTION.TEST_KEY}skippable-id`, {id: 'skippable-id_id', name: 'skippable-id_name'});

            expect(testKeyValue).toEqual({
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry2_name'},
            });
        });

        it('should skip the collection member id value when using Onyx.mergeCollection()', async () => {
            let testKeyValue: unknown;
            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.TEST_KEY,
                callback: (value) => {
                    testKeyValue = value;
                },
            });

            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name'},
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry2`]: {id: 'entry2_id', name: 'entry2_name'},
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}skippable-id`]: {id: 'skippable-id_id', name: 'skippable-id_name'},
            } as GenericCollection);

            expect(testKeyValue).toEqual({
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name'},
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry2`]: {id: 'entry2_id', name: 'entry2_name'},
            });
        });

        it('should skip the collection member id value when using Onyx.setCollection()', async () => {
            let testKeyValue: unknown;
            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.TEST_KEY,
                callback: (value) => {
                    testKeyValue = value;
                },
            });

            await Onyx.setCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name'},
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry2`]: {id: 'entry2_id', name: 'entry2_name'},
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}skippable-id`]: {id: 'skippable-id_id', name: 'skippable-id_name'},
            } as GenericCollection);

            expect(testKeyValue).toEqual({
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name'},
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry2`]: {id: 'entry2_id', name: 'entry2_name'},
            });
        });

        it('should skip the collection member id value when using Onyx.multiSet()', async () => {
            let testKeyValue: unknown;
            connection = Onyx.connect({
                key: ONYX_KEYS.COLLECTION.TEST_KEY,
                callback: (value) => {
                    testKeyValue = value;
                },
            });

            await Onyx.multiSet({
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name'},
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry2`]: {id: 'entry2_id', name: 'entry2_name'},
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}skippable-id`]: {id: 'skippable-id_id', name: 'skippable-id_name'},
            } as GenericCollection);

            expect(testKeyValue).toEqual({
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`]: {id: 'entry1_id', name: 'entry1_name'},
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}entry2`]: {id: 'entry2_id', name: 'entry2_name'},
            });
        });
        it('should clear pending merge for a key during multiSet()', async () => {
            const testKey = `${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`;

            // Mock the merge queue with the correct type
            const mockMergeQueue: Record<string, unknown[]> = {
                [testKey]: [{some: 'mergeData'}],
            };

            // Mock the utility functions
            jest.spyOn(OnyxUtils, 'hasPendingMergeForKey').mockImplementation((key) => key === testKey);
            jest.spyOn(OnyxUtils, 'getMergeQueue').mockImplementation(() => mockMergeQueue);

            await Onyx.multiSet({
                [testKey]: {id: 'entry1_id', name: 'entry1_name'},
            });

            expect(mockMergeQueue[testKey]).toBeUndefined();

            jest.restoreAllMocks();
        });
    });

    describe('batched collection member removals', () => {
        const routeA = `${ONYX_KEYS.COLLECTION.ROUTES}A`;
        const routeB = `${ONYX_KEYS.COLLECTION.ROUTES}B`;

        it('mergeCollection deletes null members from cache and storage via one batched removeItems call', async () => {
            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'Route B'},
            } as GenericCollection);

            (StorageMock.removeItem as jest.Mock).mockClear();
            (StorageMock.removeItems as jest.Mock).mockClear();

            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: null,
                [routeB]: {name: 'Route B v2'},
            } as GenericCollection);

            // Per-key removals would raise one cross-tab sync event per member; the batch must persist in one call.
            expect(StorageMock.removeItem).not.toHaveBeenCalled();
            expect(StorageMock.removeItems).toHaveBeenCalledTimes(1);
            expect(StorageMock.removeItems).toHaveBeenCalledWith([routeA]);

            expect(cache.get(routeA)).toBeUndefined();
            const keys = await OnyxUtils.getAllKeys();
            expect(keys.has(routeA)).toBe(false);
            expect(keys.has(routeB)).toBe(true);
        });

        it('mergeCollection notifies member subscribers about batched removals', async () => {
            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
            } as GenericCollection);

            let received: unknown = 'sentinel';
            connection = Onyx.connect({
                key: routeA,
                callback: (value) => (received = value),
            });
            await waitForPromisesToResolve();
            expect(received).toEqual({name: 'Route A'});

            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: null,
            } as GenericCollection);

            expect(received).toBeUndefined();
        });

        it('mergeCollection skips removals of members that are neither cached nor persisted', async () => {
            const routeMissing = `${ONYX_KEYS.COLLECTION.ROUTES}Missing`;

            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
            } as GenericCollection);

            (StorageMock.removeItem as jest.Mock).mockClear();
            (StorageMock.removeItems as jest.Mock).mockClear();

            // Nulling a member that was never stored must not raise any storage removal.
            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeMissing]: null,
                [routeA]: {name: 'Route A v2'},
            } as GenericCollection);

            expect(StorageMock.removeItem).not.toHaveBeenCalled();
            expect(StorageMock.removeItems).not.toHaveBeenCalled();
        });

        it('setCollection deletes missing members via one batched removeItems call', async () => {
            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'Route B'},
            } as GenericCollection);

            (StorageMock.removeItem as jest.Mock).mockClear();
            (StorageMock.removeItems as jest.Mock).mockClear();

            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'New Route A'},
            } as GenericCollection);

            expect(StorageMock.removeItem).not.toHaveBeenCalled();
            expect(StorageMock.removeItems).toHaveBeenCalledTimes(1);
            expect(StorageMock.removeItems).toHaveBeenCalledWith([routeB]);

            const keys = await OnyxUtils.getAllKeys();
            expect(keys.has(routeB)).toBe(false);
        });

        it('notifies member subscribers when a cached-only (RAM-only) member is removed via a batched set', async () => {
            const ramKey = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}removal`;

            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, {
                [ramKey]: {name: 'RAM member'},
            } as GenericCollection);

            let received: unknown = 'sentinel';
            connection = Onyx.connect({
                key: ramKey,
                callback: (value) => (received = value),
            });
            await waitForPromisesToResolve();
            expect(received).toEqual({name: 'RAM member'});

            // Two set updates on members of the same collection are batched into partialSetCollection,
            // where the removed member exists only in cache (RAM-only keys are never persisted).
            const ramKeyOther = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}other`;
            await Onyx.update([
                {onyxMethod: Onyx.METHOD.SET, key: ramKey, value: null},
                {onyxMethod: Onyx.METHOD.SET, key: ramKeyOther, value: {name: 'other'}},
            ]);

            expect(received).toBeUndefined();
        });

        it('multiSet deletes null keys via one batched removeItems call', async () => {
            await Onyx.multiSet({[ONYX_KEYS.OTHER_TEST]: 42});

            (StorageMock.removeItem as jest.Mock).mockClear();
            (StorageMock.removeItems as jest.Mock).mockClear();

            await Onyx.multiSet({[ONYX_KEYS.OTHER_TEST]: null});

            expect(StorageMock.removeItem).not.toHaveBeenCalled();
            expect(StorageMock.removeItems).toHaveBeenCalledTimes(1);
            expect(StorageMock.removeItems).toHaveBeenCalledWith([ONYX_KEYS.OTHER_TEST]);
            expect(cache.get(ONYX_KEYS.OTHER_TEST)).toBeUndefined();
        });

        it('multiSet skips removals of keys that are neither cached nor persisted', async () => {
            const routeMissing = `${ONYX_KEYS.COLLECTION.ROUTES}Missing`;
            await Onyx.multiSet({[ONYX_KEYS.OTHER_TEST]: 42});

            (StorageMock.removeItem as jest.Mock).mockClear();
            (StorageMock.removeItems as jest.Mock).mockClear();

            // Nulling a key that was never stored must not raise any storage removal.
            await Onyx.multiSet({[routeMissing]: null, [ONYX_KEYS.OTHER_TEST]: 43});

            expect(StorageMock.removeItem).not.toHaveBeenCalled();
            expect(StorageMock.removeItems).not.toHaveBeenCalled();
        });

        it('mergeCollection removal does not wipe out a concurrent write issued during the pre-warm read', async () => {
            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {a: 1},
                [routeB]: {b: 1},
            } as GenericCollection);

            // Evict both members' values (their keys stay indexed) so the merge below takes the slow
            // pre-warm path and awaits a real storage read before applying.
            cache.set(routeA, undefined);
            cache.set(routeB, undefined);

            const removal = Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: null,
                [routeB]: {b: 2},
            } as GenericCollection);
            const concurrent = Onyx.merge(routeA, {y: 2});
            await Promise.all([removal, concurrent]);

            // The merge was issued after the removal, so it must win in both cache and storage.
            expect(cache.get(routeA)).toEqual(expect.objectContaining({y: 2}));
            const persisted = await StorageMock.getItem(routeA);
            expect(persisted).toEqual(expect.objectContaining({y: 2}));
        });

        it('does not re-run the whole write when only the batched removal fails', async () => {
            await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'Route A'},
                [routeB]: {name: 'Route B'},
            } as GenericCollection);

            (StorageMock.multiSet as jest.Mock).mockClear();
            (StorageMock.removeItems as jest.Mock).mockImplementationOnce(() => Promise.reject(new Error('storage removal failed')));

            // routeB is missing from the new collection, so its removal is attempted and fails.
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.ROUTES, {
                [routeA]: {name: 'New Route A'},
            } as GenericCollection);

            // The failed removal must not trigger a retry of the (already successful) multiSet.
            expect(StorageMock.multiSet).toHaveBeenCalledTimes(1);
            expect(cache.get(routeB)).toBeUndefined();
        });
    });

    describe('clear', () => {
        it('should handle RAM-only keys with defaults correctly during clear', async () => {
            // Set a value for RAM-only key
            await Onyx.set(ONYX_KEYS.RAM_ONLY_TEST_KEY, 'some value');
            await Onyx.set(ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE, 'some other value');

            await Onyx.clear();

            // Verify it's not in storage
            expect(await StorageMock.getItem(ONYX_KEYS.RAM_ONLY_TEST_KEY)).toBeNull();
            expect(await StorageMock.getItem(ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE)).toBeNull();
            // Verify cache state based on whether there's a default
            expect(cache.get(ONYX_KEYS.RAM_ONLY_TEST_KEY)).toBeUndefined();
            expect(cache.get(ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE)).toEqual('default');
        });
    });

    describe('get', () => {
        it('should read a single key', async () => {
            await Onyx.set(ONYX_KEYS.TEST_KEY, 'value');

            await expect(Onyx.get(ONYX_KEYS.TEST_KEY)).resolves.toEqual('value');
        });

        it('should read a missing key as undefined', async () => {
            await expect(Onyx.get(ONYX_KEYS.TEST_KEY)).resolves.toBeUndefined();
        });

        it('should read a whole collection assembled from its member keys', async () => {
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}1`]: {id: 1},
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}2`]: {id: 2},
            } as GenericCollection);

            await expect(Onyx.get(ONYX_KEYS.COLLECTION.TEST_KEY)).resolves.toEqual({
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}1`]: {id: 1},
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}2`]: {id: 2},
            });
        });

        it('should not read a key the cache does not hold, the same as a subscription', async () => {
            const memberKey = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
            await StorageMock.setItem(ONYX_KEYS.TEST_KEY, {a: 1});
            await StorageMock.setItem(memberKey, {id: 1});

            await expect(Onyx.get(ONYX_KEYS.TEST_KEY)).resolves.toBeUndefined();
            await expect(Onyx.get(memberKey)).resolves.toBeUndefined();
            await expect(Onyx.get(ONYX_KEYS.COLLECTION.TEST_KEY)).resolves.toEqual({});
        });

        it('should not read stale storage data for RAM-only keys', async () => {
            const memberKey = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`;
            await StorageMock.setItem(ONYX_KEYS.RAM_ONLY_TEST_KEY, {stale: true});
            await StorageMock.setItem(memberKey, {stale: true});
            cache.drop(ONYX_KEYS.RAM_ONLY_TEST_KEY);
            cache.drop(memberKey);
            cache.clearNullishStorageKeys();

            await expect(Onyx.get(ONYX_KEYS.RAM_ONLY_TEST_KEY)).resolves.toBeUndefined();
            await expect(Onyx.get(memberKey)).resolves.toBeUndefined();
            await expect(Onyx.get(ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION)).resolves.toEqual({});
        });

        it('should read a collection with no members as an empty object once the store holds data', async () => {
            await Onyx.set(ONYX_KEYS.TEST_KEY, 'value');

            // One key loaded means hydration ran, so "no members" is empty rather than unloaded.
            await expect(Onyx.get(ONYX_KEYS.COLLECTION.ANIMALS)).resolves.toEqual({});
        });

        it('should not subscribe to the key it reads', async () => {
            await Onyx.set(ONYX_KEYS.TEST_KEY, 'first');

            const hadListeners = onyxSubscriptionManager.hasListenersForKey(ONYX_KEYS.TEST_KEY);
            await expect(Onyx.get(ONYX_KEYS.TEST_KEY)).resolves.toEqual('first');

            // The read must not register a listener of its own, so the registry is left as it was.
            expect(onyxSubscriptionManager.hasListenersForKey(ONYX_KEYS.TEST_KEY)).toBe(hadListeners);

            // A later write still reads back, so the read stayed correct without holding a listener.
            await Onyx.set(ONYX_KEYS.TEST_KEY, 'second');

            await expect(Onyx.get(ONYX_KEYS.TEST_KEY)).resolves.toEqual('second');
        });

        it('should not see an un-awaited merge to the same key', async () => {
            await Onyx.set(ONYX_KEYS.TEST_KEY, {a: 1});

            // The merge is applied on a later tick than the read resolves, so awaiting the read does not
            // make the write visible. Await the write first.
            const mergePromise = Onyx.merge(ONYX_KEYS.TEST_KEY, {b: 2});
            await expect(Onyx.get(ONYX_KEYS.TEST_KEY)).resolves.toEqual({a: 1});

            await mergePromise;
            await expect(Onyx.get(ONYX_KEYS.TEST_KEY)).resolves.toEqual({a: 1, b: 2});
        });

        it('should resolve a single key to the live cached object, not a copy', async () => {
            await Onyx.set(ONYX_KEYS.TEST_KEY, {a: 1});

            const value = await Onyx.get(ONYX_KEYS.TEST_KEY);

            // toBe rather than toEqual, so a defensive copy would fail this.
            expect(value).toBe(cache.get(ONYX_KEYS.TEST_KEY));
        });

        it('should resolve a collection to a frozen object', async () => {
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}1`]: {id: 1},
            } as GenericCollection);

            const collection = await Onyx.get(ONYX_KEYS.COLLECTION.TEST_KEY);

            expect(Object.isFrozen(collection)).toBe(true);
        });
    });

    describe('multiGet', () => {
        it('should resolve the values of several keys in the order the keys were given', async () => {
            await Onyx.set(ONYX_KEYS.TEST_KEY, 'value');
            await Onyx.set(`${ONYX_KEYS.COLLECTION.TEST_KEY}1`, {id: 1});

            await expect(Onyx.multiGet([`${ONYX_KEYS.COLLECTION.TEST_KEY}1`, ONYX_KEYS.TEST_KEY])).resolves.toEqual([{id: 1}, 'value']);
        });

        it('should resolve a collection key listed alongside single keys', async () => {
            await Onyx.setCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}1`]: {id: 1},
                [`${ONYX_KEYS.COLLECTION.TEST_KEY}2`]: {id: 2},
            } as GenericCollection);
            await Onyx.set(ONYX_KEYS.TEST_KEY, 'value');

            await expect(Onyx.multiGet([ONYX_KEYS.TEST_KEY, ONYX_KEYS.COLLECTION.TEST_KEY])).resolves.toEqual([
                'value',
                {
                    [`${ONYX_KEYS.COLLECTION.TEST_KEY}1`]: {id: 1},
                    [`${ONYX_KEYS.COLLECTION.TEST_KEY}2`]: {id: 2},
                },
            ]);
        });

        it('should resolve a key with no value to undefined without failing the others', async () => {
            await Onyx.set(ONYX_KEYS.TEST_KEY, 'value');

            await expect(Onyx.multiGet([ONYX_KEYS.TEST_KEY, 'neverWrittenKey'])).resolves.toEqual(['value', undefined]);
        });

        it('should resolve an empty key list to an empty array', async () => {
            await expect(Onyx.multiGet([])).resolves.toEqual([]);
        });
    });

    describe('null-free cache', () => {
        it('should remove nested nulls when the native merge path replaces an object built in mark mode', () => {
            // Given a batch that removes an object and then sets a new one holding a nested null (native applyMerge batches like this)
            const {result: batchedChanges} = utils.combineMergePatches([{a: null}, {a: {b: 1, c: null}}]);

            // When the batched change is merged into the existing value
            const mergedValue = OnyxUtils.mergeChanges([batchedChanges], {a: {x: 1}});

            // Then the replacing object has its nested null removed, so it can be cached
            expect(mergedValue).toStrictEqual({a: {b: 1}});
        });

        it('should alert in development when a skipped cached subtree was mutated to hold a null', async () => {
            // Given a cached subtree that app code mutated in place, which Onyx does not support
            await Onyx.set(ONYX_KEYS.TEST_KEY, {a: {x: 1}});
            const cachedValue = cache.get(ONYX_KEYS.TEST_KEY) as GenericDeepRecord;
            (cachedValue.a as GenericDeepRecord).x = null;
            const logAlertSpy = jest.spyOn(Logger, 'logAlert');
            const previousNodeEnv = process.env.NODE_ENV;
            process.env.NODE_ENV = 'development';

            try {
                // When a value sharing that subtree is set
                await Onyx.set(ONYX_KEYS.TEST_KEY, {...cachedValue, b: 1});

                // Then the mutation is reported instead of silently persisting the null
                expect(logAlertSpy).toHaveBeenCalledWith(expect.stringContaining('skipped a cached subtree that holds nested null values'));
            } finally {
                process.env.NODE_ENV = previousNodeEnv;
                logAlertSpy.mockRestore();
            }
        });

        it('should keep every cached value free of nested nulls across random writes', async () => {
            // Given random sequences of set, merge, multiSet, mergeCollection and update writes that carry nested nulls
            let state = 7;
            const random = () => {
                state = (state * 1664525 + 1013904223) % 4294967296;
                return state / 4294967296;
            };
            const randomValue = (depth: number): unknown => {
                const roll = random();
                if (roll < 0.2) {
                    return null;
                }
                if (roll < 0.45 || depth === 0) {
                    return Math.floor(random() * 10);
                }
                const value: Record<string, unknown> = {};
                for (let i = 0; i < 1 + Math.floor(random() * 3); i++) {
                    value[`p${Math.floor(random() * 4)}`] = randomValue(depth - 1);
                }
                return value;
            };
            const keys = [ONYX_KEYS.TEST_KEY, `${ONYX_KEYS.COLLECTION.TEST_KEY}1`, `${ONYX_KEYS.COLLECTION.TEST_KEY}2`, `${ONYX_KEYS.COLLECTION.TEST_KEY}3`];
            const randomKey = () => keys[Math.floor(random() * keys.length)];
            const randomObject = () => ({...(randomValue(3) as Record<string, unknown>), id: 1});

            for (let step = 0; step < 300; step++) {
                const roll = random();
                if (roll < 0.25) {
                    Onyx.set(randomKey(), randomObject());
                } else if (roll < 0.5) {
                    Onyx.merge(randomKey(), randomObject());
                } else if (roll < 0.6) {
                    Onyx.multiSet({[randomKey()]: randomObject()});
                } else if (roll < 0.75) {
                    Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
                        [`${ONYX_KEYS.COLLECTION.TEST_KEY}1`]: randomObject(),
                        [`${ONYX_KEYS.COLLECTION.TEST_KEY}2`]: randomObject(),
                    } as GenericCollection);
                } else if (roll < 0.88) {
                    Onyx.update([
                        {onyxMethod: Onyx.METHOD.MERGE, key: randomKey(), value: random() < 0.3 ? null : randomObject()},
                        {onyxMethod: Onyx.METHOD.MERGE, key: randomKey(), value: randomObject()},
                        {onyxMethod: random() < 0.5 ? Onyx.METHOD.SET : Onyx.METHOD.MERGE, key: randomKey(), value: randomObject()},
                    ]);
                } else {
                    // Removes a nested object and replaces it with a new one holding nulls in the same batch (replace mode)
                    const member = `${ONYX_KEYS.COLLECTION.TEST_KEY}${1 + Math.floor(random() * 3)}`;
                    Onyx.update([
                        {onyxMethod: Onyx.METHOD.MERGE, key: member, value: {p0: null}},
                        {onyxMethod: Onyx.METHOD.MERGE, key: member, value: {p0: {q: 1, r: null, s: {t: null}}}},
                        {onyxMethod: Onyx.METHOD.MERGE, key: randomKey(), value: randomObject()},
                    ]);
                }
                if (step % 10 === 9) {
                    await waitForPromisesToResolve();

                    // Then no cached value holds a nested null
                    for (const key of keys) {
                        const value = cache.get(key);
                        expect(value === undefined || value === null || !utils.needsNormalization(value)).toBe(true);
                    }
                }
            }
        });

        it('should not cache nested nulls of an object that replaced a removed object in a batched update', async () => {
            const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
            const member2 = `${ONYX_KEYS.COLLECTION.TEST_KEY}2`;
            await Onyx.multiSet({[member1]: {a: {x: 1}}, [member2]: {a: {x: 1}}});

            await Onyx.update([
                {onyxMethod: Onyx.METHOD.MERGE, key: member1, value: {a: null}},
                {onyxMethod: Onyx.METHOD.MERGE, key: member1, value: {a: {b: 1, c: null}}},
                {onyxMethod: Onyx.METHOD.MERGE, key: member2, value: {z: 1}},
            ]);

            expect(cache.get(member1)).toStrictEqual({a: {b: 1}});
        });

        it('should keep the cached subtrees and remove new nulls when setting a value built from the cached one', async () => {
            await Onyx.set(ONYX_KEYS.TEST_KEY, {a: {x: 1}, b: {y: 2}});
            const cachedValue = cache.get(ONYX_KEYS.TEST_KEY) as GenericDeepRecord;

            await Onyx.set(ONYX_KEYS.TEST_KEY, {...cachedValue, b: {y: 3, z: null}, c: null});

            const newValue = cache.get(ONYX_KEYS.TEST_KEY) as GenericDeepRecord;
            expect(newValue).toStrictEqual({a: {x: 1}, b: {y: 3}});
            expect(newValue.a).toBe(cachedValue.a);
            expect(await StorageMock.getItem(ONYX_KEYS.TEST_KEY)).toStrictEqual({a: {x: 1}, b: {y: 3}});
        });

        it('should keep the cached subtrees and remove new nulls when multi-setting values built from the cached ones', async () => {
            await Onyx.set(ONYX_KEYS.TEST_KEY, {a: {x: 1}});
            const cachedValue = cache.get(ONYX_KEYS.TEST_KEY) as GenericDeepRecord;

            await Onyx.multiSet({[ONYX_KEYS.TEST_KEY]: {...cachedValue, b: {y: null}}, [ONYX_KEYS.OTHER_TEST]: {c: {d: null}}});

            const newValue = cache.get(ONYX_KEYS.TEST_KEY) as GenericDeepRecord;
            expect(newValue).toStrictEqual({a: {x: 1}, b: {}});
            expect(newValue.a).toBe(cachedValue.a);
            expect(cache.get(ONYX_KEYS.OTHER_TEST)).toStrictEqual({c: {}});
        });
    });
});

// Separate describe block for Onyx.init to control initialization during each test.
describe('Onyx.init', () => {
    let cache: typeof OnyxCache;

    beforeEach(() => {
        // Resets the deferred init task before each test.
        Object.assign(OnyxUtils.getDeferredInitTask(), createDeferredTask());
        cache = require('../../lib/OnyxCache').default;
    });

    afterEach(() => {
        jest.restoreAllMocks();
        return Onyx.clear();
    });

    describe('should only execute Onyx methods after initialization', () => {
        it('set', async () => {
            Onyx.set(ONYX_KEYS.TEST_KEY, 'test');
            await act(async () => waitForPromisesToResolve());

            expect(cache.get(ONYX_KEYS.TEST_KEY)).toBeUndefined();

            Onyx.init({keys: ONYX_KEYS});
            await act(async () => waitForPromisesToResolve());

            expect(cache.get(ONYX_KEYS.TEST_KEY)).toEqual('test');
        });

        it('multiSet', async () => {
            Onyx.multiSet({[`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`]: 'test_1'});
            await act(async () => waitForPromisesToResolve());

            expect(cache.get(`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`)).toBeUndefined();

            Onyx.init({keys: ONYX_KEYS});
            await act(async () => waitForPromisesToResolve());

            expect(cache.get(`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`)).toEqual('test_1');
        });

        it('merge', async () => {
            Onyx.merge(ONYX_KEYS.TEST_KEY, 'test');
            await act(async () => waitForPromisesToResolve());

            expect(cache.get(ONYX_KEYS.TEST_KEY)).toBeUndefined();

            Onyx.init({keys: ONYX_KEYS});
            await act(async () => waitForPromisesToResolve());

            expect(cache.get(ONYX_KEYS.TEST_KEY)).toEqual('test');
        });

        it('mergeCollection', async () => {
            Onyx.mergeCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {[`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`]: 'test_1'});
            await act(async () => waitForPromisesToResolve());

            expect(cache.get(`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`)).toBeUndefined();

            Onyx.init({keys: ONYX_KEYS});
            await act(async () => waitForPromisesToResolve());

            expect(cache.get(`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`)).toEqual('test_1');
        });

        it('clear', async () => {
            // Spies on a function that is exclusively called during Onyx.clear().
            const spyClearNullishStorageKeys = jest.spyOn(cache, 'clearNullishStorageKeys');

            Onyx.clear();
            await act(async () => waitForPromisesToResolve());

            expect(spyClearNullishStorageKeys).not.toHaveBeenCalled();

            Onyx.init({keys: ONYX_KEYS});
            await act(async () => waitForPromisesToResolve());

            expect(spyClearNullishStorageKeys).toHaveBeenCalled();
        });

        it('update', async () => {
            Onyx.update([{onyxMethod: 'set', key: ONYX_KEYS.TEST_KEY, value: 'test'}]);
            await act(async () => waitForPromisesToResolve());

            expect(cache.get(ONYX_KEYS.TEST_KEY)).toBeUndefined();

            Onyx.init({keys: ONYX_KEYS});
            await act(async () => waitForPromisesToResolve());

            expect(cache.get(ONYX_KEYS.TEST_KEY)).toEqual('test');
        });

        it('setCollection', async () => {
            Onyx.setCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {[`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`]: 'test_1'});
            await act(async () => waitForPromisesToResolve());

            expect(cache.get(`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`)).toBeUndefined();

            Onyx.init({keys: ONYX_KEYS});
            await act(async () => waitForPromisesToResolve());

            expect(cache.get(`${ONYX_KEYS.COLLECTION.TEST_KEY}entry1`)).toEqual('test_1');
        });

        describe('get', () => {
            // Pre-init state is asserted after init: asserting before it leaves the shared afterEach on an
            // Onyx.clear() that never resolves, turning any failure into a 60s timeout.
            it('should stay pending until init, then resolve from storage', async () => {
                await StorageMock.setItem(ONYX_KEYS.TEST_KEY, 'from-storage');

                let resolvedValue: unknown = 'not-resolved';
                Onyx.get(ONYX_KEYS.TEST_KEY).then((value) => {
                    resolvedValue = value;
                });
                await act(async () => waitForPromisesToResolve());
                const valueBeforeInit = resolvedValue;

                Onyx.init({keys: ONYX_KEYS});
                await act(async () => waitForPromisesToResolve());

                expect(valueBeforeInit).toBe('not-resolved');
                expect(resolvedValue).toBe('from-storage');
            });

            it('should resolve a collection to an empty object while the store is empty', async () => {
                Onyx.init({keys: ONYX_KEYS});
                await act(async () => waitForPromisesToResolve());

                // init seeds a frozen empty snapshot for every declared collection, which is the
                // post-init "loaded" signal a subscriber reads too.
                await expect(Onyx.get(ONYX_KEYS.COLLECTION.TEST_KEY)).resolves.toEqual({});
            });
        });

        it('multiGet', async () => {
            const memberKey = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
            await StorageMock.setItem(ONYX_KEYS.TEST_KEY, 'from-storage');
            await StorageMock.setItem(memberKey, {id: 1});

            let resolvedValues: unknown = 'not-resolved';
            Onyx.multiGet([ONYX_KEYS.TEST_KEY, memberKey]).then((values) => {
                resolvedValues = values;
            });
            await act(async () => waitForPromisesToResolve());
            const valuesBeforeInit = resolvedValues;

            Onyx.init({keys: ONYX_KEYS});
            await act(async () => waitForPromisesToResolve());

            expect(valuesBeforeInit).toBe('not-resolved');
            expect(resolvedValues).toEqual(['from-storage', {id: 1}]);
        });

        it('exportState', async () => {
            await StorageMock.setItem(ONYX_KEYS.TEST_KEY, 'persisted');
            jest.mocked(StorageMock.getAll).mockClear();

            const exportPromise = Onyx.exportState();
            await act(async () => waitForPromisesToResolve());

            expect(StorageMock.getAll).not.toHaveBeenCalled();

            Onyx.init({keys: ONYX_KEYS});

            await expect(exportPromise).resolves.toEqual({[ONYX_KEYS.TEST_KEY]: 'persisted'});
        });
    });
});

// Separate describe block to control Onyx.init() per-test so we can pre-seed storage before init.
describe('RAM-only keys should not read from storage', () => {
    let cache: typeof OnyxCache;

    beforeEach(() => {
        // Resets the deferred init task before each test.
        Object.assign(OnyxUtils.getDeferredInitTask(), createDeferredTask());
        cache = require('../../lib/OnyxCache').default;
    });

    afterEach(() => {
        jest.restoreAllMocks();
        return Onyx.clear();
    });

    it('should not return stale storage data for a RAM-only key via get', async () => {
        // Simulate stale data left in storage from before the key was RAM-only
        await StorageMock.setItem(ONYX_KEYS.RAM_ONLY_TEST_KEY, 'stale_value');

        Onyx.init({
            keys: ONYX_KEYS,
            ramOnlyKeys: [ONYX_KEYS.RAM_ONLY_TEST_KEY, ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE],
        });
        await act(async () => waitForPromisesToResolve());

        let receivedValue: unknown;
        const connection = Onyx.connect({
            key: ONYX_KEYS.RAM_ONLY_TEST_KEY,
            callback: (value) => {
                receivedValue = value;
            },
        });
        await act(async () => waitForPromisesToResolve());

        expect(receivedValue).toBeUndefined();
        expect(cache.get(ONYX_KEYS.RAM_ONLY_TEST_KEY)).toBeUndefined();

        connection.unsubscribe();
    });

    it('should not return stale storage data for RAM-only collection members via multiGet', async () => {
        const collectionMember1 = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`;
        const collectionMember2 = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}2`;

        // Simulate stale collection members in storage
        await StorageMock.setItem(collectionMember1, {name: 'stale_1'});
        await StorageMock.setItem(collectionMember2, {name: 'stale_2'});

        Onyx.init({
            keys: ONYX_KEYS,
            ramOnlyKeys: [ONYX_KEYS.RAM_ONLY_TEST_KEY, ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE],
        });
        await act(async () => waitForPromisesToResolve());

        let receivedCollection: OnyxCollection<unknown>;
        const connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION,
            callback: (value) => {
                receivedCollection = value;
            },
        });
        await act(async () => waitForPromisesToResolve());

        expect(receivedCollection).toEqual({});
        expect(cache.get(collectionMember1)).toBeUndefined();
        expect(cache.get(collectionMember2)).toBeUndefined();

        connection.unsubscribe();
    });

    it('should not include stale RAM-only keys in getAllKeys results', async () => {
        // Simulate stale data in storage
        await StorageMock.setItem(ONYX_KEYS.RAM_ONLY_TEST_KEY, 'stale_value');
        await StorageMock.setItem(`${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`, {stale: 'member'});
        await StorageMock.setItem(ONYX_KEYS.OTHER_TEST, 'normal_value');

        Onyx.init({
            keys: ONYX_KEYS,
            ramOnlyKeys: [ONYX_KEYS.RAM_ONLY_TEST_KEY, ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE],
        });
        await act(async () => waitForPromisesToResolve());

        const keys = await OnyxUtils.getAllKeys();

        expect(keys.has(ONYX_KEYS.RAM_ONLY_TEST_KEY)).toBe(false);
        expect(keys.has(`${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`)).toBe(false);
        // Normal keys should still be present
        expect(keys.has(ONYX_KEYS.OTHER_TEST)).toBe(true);
    });

    it('should not read stale storage data for RAM-only keys during initializeWithDefaultKeyStates', async () => {
        // Simulate stale data for a RAM-only key that also has a default key state
        await StorageMock.setItem(ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE, 'stale_value');

        Onyx.init({
            keys: ONYX_KEYS,
            initialKeyStates: {
                [ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE]: 'default_value',
            },
            ramOnlyKeys: [ONYX_KEYS.RAM_ONLY_TEST_KEY, ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE],
        });
        await act(async () => waitForPromisesToResolve());

        // The cache should have the default value, not the stale storage value
        expect(cache.get(ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE)).toEqual('default_value');
    });

    it('should not use stale storage data as merge base for RAM-only keys', async () => {
        // Simulate stale data in storage
        await StorageMock.setItem(ONYX_KEYS.RAM_ONLY_TEST_KEY, {name: 'stale', token: 'old_token'});

        Onyx.init({
            keys: ONYX_KEYS,
            ramOnlyKeys: [ONYX_KEYS.RAM_ONLY_TEST_KEY, ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE],
        });
        await act(async () => waitForPromisesToResolve());

        // Merge new data — should NOT merge with stale storage value
        await Onyx.merge(ONYX_KEYS.RAM_ONLY_TEST_KEY, {name: 'new'});

        // The result should only contain the merged value, not the stale token
        expect(cache.get(ONYX_KEYS.RAM_ONLY_TEST_KEY)).toEqual({name: 'new'});
    });

    it('should not read stale storage data when subscribing to individual RAM-only collection members', async () => {
        const collectionMember = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`;

        // Simulate stale data in storage
        await StorageMock.setItem(collectionMember, {data: 'stale'});

        Onyx.init({
            keys: ONYX_KEYS,
            ramOnlyKeys: [ONYX_KEYS.RAM_ONLY_TEST_KEY, ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE],
        });
        await act(async () => waitForPromisesToResolve());

        const receivedValues: unknown[] = [];
        const connection = Onyx.connect({
            key: collectionMember,
            callback: (value) => {
                receivedValues.push(value);
            },
        });
        await act(async () => waitForPromisesToResolve());

        // Should never receive the stale value
        expect(receivedValues.every((v) => v === undefined || v === null)).toBe(true);

        connection.unsubscribe();
    });

    it('should still work correctly for normal keys when RAM-only keys have stale storage data', async () => {
        // Simulate both normal and RAM-only stale data in storage
        await StorageMock.setItem(ONYX_KEYS.TEST_KEY, 'normal_value');
        await StorageMock.setItem(ONYX_KEYS.RAM_ONLY_TEST_KEY, 'stale_ram_value');

        Onyx.init({
            keys: ONYX_KEYS,
            ramOnlyKeys: [ONYX_KEYS.RAM_ONLY_TEST_KEY, ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE],
        });
        await act(async () => waitForPromisesToResolve());

        let normalValue: unknown;
        let ramOnlyValue: unknown;

        const connection1 = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                normalValue = value;
            },
        });
        const connection2 = Onyx.connect({
            key: ONYX_KEYS.RAM_ONLY_TEST_KEY,
            callback: (value) => {
                ramOnlyValue = value;
            },
        });
        await act(async () => waitForPromisesToResolve());

        // Normal key should read from storage as expected
        expect(normalValue).toEqual('normal_value');
        // RAM-only key should NOT read stale value from storage
        expect(ramOnlyValue).toBeUndefined();

        connection1.unsubscribe();
        connection2.unsubscribe();
    });

    it('should not sync RAM-only keys from other instances via keepInstancesSync', async () => {
        Onyx.init({
            keys: ONYX_KEYS,
            ramOnlyKeys: [ONYX_KEYS.RAM_ONLY_TEST_KEY, ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE],
            shouldSyncMultipleInstances: true,
        });
        await act(async () => waitForPromisesToResolve());

        // Get the callback that was passed to keepInstancesSync
        const syncCallback = (StorageMock.keepInstancesSync as jest.Mock).mock.calls[0]?.[0];
        expect(syncCallback).toBeDefined();

        let receivedValue: unknown;
        const connection = Onyx.connect({
            key: ONYX_KEYS.RAM_ONLY_TEST_KEY,
            callback: (value) => {
                receivedValue = value;
            },
        });
        await act(async () => waitForPromisesToResolve());

        // Simulate another tab syncing a stale RAM-only key value
        syncCallback([[ONYX_KEYS.RAM_ONLY_TEST_KEY, 'synced_stale_value']]);
        await act(async () => waitForPromisesToResolve());

        // The RAM-only key should NOT have been updated from the sync
        expect(receivedValue).toBeUndefined();
        expect(cache.get(ONYX_KEYS.RAM_ONLY_TEST_KEY)).toBeUndefined();

        // Verify that normal keys still sync correctly
        let normalValue: unknown;
        const connection2 = Onyx.connect({
            key: ONYX_KEYS.OTHER_TEST,
            callback: (value) => {
                normalValue = value;
            },
        });
        await act(async () => waitForPromisesToResolve());

        syncCallback([[ONYX_KEYS.OTHER_TEST, 'synced_normal_value']]);
        await act(async () => waitForPromisesToResolve());

        expect(normalValue).toEqual('synced_normal_value');

        connection.unsubscribe();
        connection2.unsubscribe();
    });

    it('should notify collection-root and collection member subscribers when a collection member syncs from another instance', async () => {
        Onyx.init({
            keys: ONYX_KEYS,
            shouldSyncMultipleInstances: true,
        });
        await act(async () => waitForPromisesToResolve());

        const syncCallback = (StorageMock.keepInstancesSync as jest.Mock).mock.calls.at(-1)?.[0];
        expect(syncCallback).toBeDefined();

        await Onyx.setCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
            [`${ONYX_KEYS.COLLECTION.TEST_KEY}1`]: {name: 'entry 1'},
            [`${ONYX_KEYS.COLLECTION.TEST_KEY}2`]: {name: 'entry 2'},
            [`${ONYX_KEYS.COLLECTION.TEST_KEY}3`]: {name: 'entry 3'},
        } as GenericCollection);

        let collection: GenericCollection = {};
        const collectionConn = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_KEY,
            callback: (value) => {
                collection = value as GenericCollection;
            },
        });

        let collectionMember2: unknown;
        const collectionMember2Conn = Onyx.connect({
            key: `${ONYX_KEYS.COLLECTION.TEST_KEY}2`,
            callback: (value) => {
                collectionMember2 = value;
            },
        });
        await act(async () => waitForPromisesToResolve());

        // Another tab writes a collection member; the storage-sync batch must notify the collection-root subscriber.
        syncCallback([[`${ONYX_KEYS.COLLECTION.TEST_KEY}2`, {name: 'entry 2 changed'}]]);
        await act(async () => waitForPromisesToResolve());

        // The collection-root subscriber must receive the whole collection including the synced member.
        expect(Object.keys(collection).length).toBe(3);
        expect(collection[`${ONYX_KEYS.COLLECTION.TEST_KEY}2`]).toEqual({name: 'entry 2 changed'});

        // The collection member subscriber must receive the synced data.
        expect(collectionMember2).toEqual({name: 'entry 2 changed'});

        collectionConn.unsubscribe();
        collectionMember2Conn.unsubscribe();
    });

    it('should notify a collection-root subscriber once when multiple members sync from another instance', async () => {
        Onyx.init({
            keys: ONYX_KEYS,
            shouldSyncMultipleInstances: true,
        });
        await act(async () => waitForPromisesToResolve());

        const syncCallback = (StorageMock.keepInstancesSync as jest.Mock).mock.calls.at(-1)?.[0];
        expect(syncCallback).toBeDefined();

        await Onyx.setCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
            [`${ONYX_KEYS.COLLECTION.TEST_KEY}1`]: {name: 'entry 1'},
            [`${ONYX_KEYS.COLLECTION.TEST_KEY}2`]: {name: 'entry 2'},
            [`${ONYX_KEYS.COLLECTION.TEST_KEY}3`]: {name: 'entry 3'},
        } as GenericCollection);

        const collectionCallback = jest.fn();
        const connection = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_KEY,
            callback: collectionCallback,
        });
        await act(async () => waitForPromisesToResolve());
        collectionCallback.mockClear();

        // Another tab writes two members; storage sync delivers them as one batch.
        syncCallback([
            [`${ONYX_KEYS.COLLECTION.TEST_KEY}1`, {name: 'entry 1 changed'}],
            [`${ONYX_KEYS.COLLECTION.TEST_KEY}3`, {name: 'entry 3 changed'}],
        ]);
        await waitForPromisesToResolve();

        // The batch produces a single collection-root notification carrying all members.
        expect(collectionCallback).toHaveBeenCalledTimes(1);
        const collection = collectionCallback.mock.calls[0][0] as Record<string, unknown>;
        expect(collection[`${ONYX_KEYS.COLLECTION.TEST_KEY}1`]).toEqual({name: 'entry 1 changed'});
        expect(collection[`${ONYX_KEYS.COLLECTION.TEST_KEY}2`]).toEqual({name: 'entry 2'});
        expect(collection[`${ONYX_KEYS.COLLECTION.TEST_KEY}3`]).toEqual({name: 'entry 3 changed'});

        connection.unsubscribe();
    });

    it('should notify subscribers with undefined when a collection member is removed in another instance', async () => {
        Onyx.init({
            keys: ONYX_KEYS,
            shouldSyncMultipleInstances: true,
        });
        await act(async () => waitForPromisesToResolve());

        const syncCallback = (StorageMock.keepInstancesSync as jest.Mock).mock.calls.at(-1)?.[0];
        expect(syncCallback).toBeDefined();

        await Onyx.setCollection(ONYX_KEYS.COLLECTION.TEST_KEY, {
            [`${ONYX_KEYS.COLLECTION.TEST_KEY}1`]: {name: 'entry 1'},
            [`${ONYX_KEYS.COLLECTION.TEST_KEY}2`]: {name: 'entry 2'},
        } as GenericCollection);

        let collection: GenericCollection = {};
        const collectionConn = Onyx.connect({
            key: ONYX_KEYS.COLLECTION.TEST_KEY,
            callback: (value) => {
                collection = value as GenericCollection;
            },
        });

        let collectionMember2: unknown = 'initial';
        const collectionMember2Conn = Onyx.connect({
            key: `${ONYX_KEYS.COLLECTION.TEST_KEY}2`,
            callback: (value) => {
                collectionMember2 = value;
            },
        });
        await act(async () => waitForPromisesToResolve());

        // Another tab removes member 2; the removed key reads back as undefined from storage.
        syncCallback([[`${ONYX_KEYS.COLLECTION.TEST_KEY}2`, undefined]]);
        await act(async () => waitForPromisesToResolve());

        // The member subscriber must be told the member is gone.
        expect(collectionMember2).toBeUndefined();

        // The collection-root subscriber must receive the collection without the removed member.
        expect(collection).toEqual({[`${ONYX_KEYS.COLLECTION.TEST_KEY}1`]: {name: 'entry 1'}});

        collectionConn.unsubscribe();
        collectionMember2Conn.unsubscribe();
    });

    it('should serve RAM-only keys from cache and normal keys from storage in multiGet', async () => {
        const ramOnlyMember = `${ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION}1`;
        const normalMember = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;

        // Pre-seed storage with stale data for both normal and RAM-only keys
        await StorageMock.setItem(normalMember, 'normal_from_storage');
        await StorageMock.setItem(ramOnlyMember, {data: 'stale_collection_member'});

        Onyx.init({
            keys: ONYX_KEYS,
            ramOnlyKeys: [ONYX_KEYS.RAM_ONLY_TEST_KEY, ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE],
        });
        await act(async () => waitForPromisesToResolve());

        // Set a RAM-only collection member via Onyx (goes to cache only)
        await Onyx.set(ramOnlyMember, {data: 'fresh_from_cache'});

        // multiGet receives individual keys (e.g. collection members), not collection base keys
        const result = await OnyxUtils.multiGet([normalMember, ramOnlyMember]);

        // Normal key should come from storage
        expect(result.get(normalMember)).toEqual('normal_from_storage');
        // RAM-only collection member should come from cache, not stale storage
        expect(result.get(ramOnlyMember)).toEqual({data: 'fresh_from_cache'});
    });

    it('should return cached value for RAM-only key after set then connect', async () => {
        await StorageMock.setItem(ONYX_KEYS.RAM_ONLY_TEST_KEY, 'stale_value');

        Onyx.init({
            keys: ONYX_KEYS,
            ramOnlyKeys: [ONYX_KEYS.RAM_ONLY_TEST_KEY, ONYX_KEYS.COLLECTION.RAM_ONLY_COLLECTION, ONYX_KEYS.RAM_ONLY_WITH_INITIAL_VALUE],
        });
        await act(async () => waitForPromisesToResolve());

        // Write a fresh value to the RAM-only key
        await Onyx.set(ONYX_KEYS.RAM_ONLY_TEST_KEY, 'fresh_value');

        let receivedValue: unknown;
        const connection = Onyx.connect({
            key: ONYX_KEYS.RAM_ONLY_TEST_KEY,
            callback: (value) => {
                receivedValue = value;
            },
        });
        await act(async () => waitForPromisesToResolve());

        // Should get the fresh cached value, not the stale storage value
        expect(receivedValue).toEqual('fresh_value');
        expect(cache.get(ONYX_KEYS.RAM_ONLY_TEST_KEY)).toEqual('fresh_value');

        // Verify storage was NOT written to
        const storageValue = await StorageMock.getItem(ONYX_KEYS.RAM_ONLY_TEST_KEY);
        expect(storageValue).toEqual('stale_value');

        connection.unsubscribe();
    });
});

// A sync read can start before this instance's write reaches storage and answer after it. The answer reports the key as removed, while storage ends up holding the write.
describe('a stale removal synced from another instance', () => {
    const COLLECTION = ONYX_KEYS.COLLECTION.TEST_KEY;
    const MEMBER_1 = `${COLLECTION}1`;
    const MEMBER_2 = `${COLLECTION}2`;

    const writeThenReceiveStaleRemoval = async (key: OnyxKey, value: unknown) => {
        await Onyx.set(key, value);
        const syncCallback = (StorageMock.keepInstancesSync as jest.Mock).mock.calls.at(-1)?.[0];
        syncCallback([[key, undefined]]);
    };

    beforeEach(async () => {
        Object.assign(OnyxUtils.getDeferredInitTask(), createDeferredTask());
        Onyx.init({keys: ONYX_KEYS, shouldSyncMultipleInstances: true});
        await act(async () => waitForPromisesToResolve());

        // Another key keeps the index non-empty, as in any running app, because getAllKeys lists storage when the index is empty and that would hide a missed key.
        await Onyx.set(ONYX_KEYS.OTHER_TEST, 'other');
    });

    afterEach(async () => {
        await Onyx.clear();
        await StorageMock.clear();
    });

    it('should still delete the key on Onyx.clear', async () => {
        // Given a stored value whose key this instance was told is removed
        await writeThenReceiveStaleRemoval(ONYX_KEYS.TEST_KEY, 'mine');

        // When this instance clears, as it does on sign-out
        await Onyx.clear();

        // Then the value doesn't survive into the next session
        expect(await StorageMock.getItem(ONYX_KEYS.TEST_KEY)).toBeNull();
    });

    it('should merge into the stored value on mergeCollection instead of overwriting it', async () => {
        // Given a stored member whose key this instance was told is removed
        await writeThenReceiveStaleRemoval(MEMBER_1, {a: 1, b: 2});

        // When a collection merge touches that member
        await Onyx.mergeCollection(COLLECTION, {[MEMBER_1]: {c: 3}} as GenericCollection);

        // Then the stored fields are kept
        expect(await StorageMock.getItem(MEMBER_1)).toEqual({a: 1, b: 2, c: 3});
    });

    it.each<[string, () => Promise<void>]>([
        ['multiSet', () => Onyx.multiSet({[MEMBER_1]: null})],
        ['mergeCollection', () => Onyx.mergeCollection(COLLECTION, {[MEMBER_1]: null} as GenericCollection)],
    ])('should delete the stored value when %s writes null', async (_name, writeNull) => {
        // Given a stored member whose key this instance was told is removed
        await writeThenReceiveStaleRemoval(MEMBER_1, {a: 1});

        // When a later write removes it
        await writeNull();

        // Then the row doesn't come back on the next load
        expect(await StorageMock.getItem(MEMBER_1)).toBeNull();
    });

    it('should delete a member that setCollection leaves out', async () => {
        // Given a stored member whose key this instance was told is removed
        await writeThenReceiveStaleRemoval(MEMBER_1, {a: 1});

        // When setCollection replaces the collection without it
        await Onyx.setCollection(COLLECTION, {[MEMBER_2]: {b: 2}} as GenericCollection);

        // Then the row doesn't come back on the next load
        expect(await StorageMock.getItem(MEMBER_1)).toBeNull();
    });
});

describe('get() should prefer cache over stale storage', () => {
    let cache: typeof OnyxCache;

    // StorageMock.getItem is a plain jest.fn(), not a spy, so jest.restoreAllMocks() will not undo a
    // mockImplementation() set on it. Capture the default now and put it back after each test, otherwise the
    // override below leaks into every suite that runs afterwards.
    const getItemMock = StorageMock.getItem as jest.Mock;
    const defaultGetItem = getItemMock.getMockImplementation() as (key: OnyxKey) => Promise<unknown>;

    beforeEach(() => {
        Object.assign(OnyxUtils.getDeferredInitTask(), createDeferredTask());
        cache = require('../../lib/OnyxCache').default;
        Onyx.init({keys: ONYX_KEYS});
    });

    afterEach(() => {
        getItemMock.mockImplementation(defaultGetItem);
        jest.restoreAllMocks();
        return Onyx.clear();
    });

    it('should preserve data from Onyx.update when a concurrent Onyx.merge fires before cache is written', async () => {
        const member1 = `${ONYX_KEYS.COLLECTION.TEST_KEY}1`;
        const member2 = `${ONYX_KEYS.COLLECTION.TEST_KEY}2`;

        // Delay getItem for member1 to simulate slow Native storage (returns null before the write lands)
        getItemMock.mockImplementation((key: OnyxKey) => {
            if (key === member1) {
                return new Promise<undefined>((resolve) => {
                    setTimeout(() => resolve(undefined), 50);
                });
            }
            return defaultGetItem(key);
        });

        // 2+ collection keys get batched into mergeCollectionWithPatches (deferred cache write)
        const updatePromise = Onyx.update([
            {onyxMethod: Onyx.METHOD.MERGE, key: member1, value: {isOptimistic: true, name: 'first'}},
            {onyxMethod: Onyx.METHOD.MERGE, key: member2, value: {isOptimistic: true, name: 'second'}},
        ]);

        // Concurrent merge fires before cache write — its get() hits the delayed storage mock
        const mergePromise = Onyx.merge(member1, {lastVisitTime: '2025-01-01'});

        await act(async () => {
            await updatePromise;
            await mergePromise;
            await new Promise<void>((resolve) => {
                setTimeout(resolve, 100);
            });
        });

        const value = cache.get(member1);
        expect(value).toHaveProperty('isOptimistic', true);
        expect(value).toHaveProperty('lastVisitTime', '2025-01-01');
    });
});

describe('null-free cache with init options', () => {
    let cache: typeof OnyxCache;

    beforeEach(() => {
        Object.assign(OnyxUtils.getDeferredInitTask(), createDeferredTask());
        cache = require('../../lib/OnyxCache').default;
    });

    afterEach(() => {
        jest.restoreAllMocks();
        return Onyx.clear();
    });

    it('should reset a key to its default without nested nulls, keeping the same reference on every clear', async () => {
        // Given a default key state that holds nested nulls
        Onyx.init({
            keys: ONYX_KEYS,
            initialKeyStates: {[ONYX_KEYS.OTHER_TEST]: {errors: null, nested: {a: null, b: 1}, isLoading: false}},
        });
        await act(async () => waitForPromisesToResolve());
        await Onyx.merge(ONYX_KEYS.OTHER_TEST, {isLoading: true});
        const callback = jest.fn();
        const connection = Onyx.connect({key: ONYX_KEYS.OTHER_TEST, callback});
        await act(async () => waitForPromisesToResolve());
        callback.mockClear();

        // When Onyx is cleared twice
        await Onyx.clear();
        const valueAfterFirstClear = cache.get(ONYX_KEYS.OTHER_TEST);
        await Onyx.clear();

        // Then the default has no nested nulls and the second clear keeps the same reference without notifying again
        expect(valueAfterFirstClear).toStrictEqual({nested: {b: 1}, isLoading: false});
        expect(cache.get(ONYX_KEYS.OTHER_TEST)).toBe(valueAfterFirstClear);
        expect(callback).toHaveBeenCalledTimes(1);

        connection.unsubscribe();
    });

    it('should remove nested nulls from a value synced from another instance', async () => {
        // Given Onyx syncing values written by other instances
        Onyx.init({keys: ONYX_KEYS, shouldSyncMultipleInstances: true});
        await act(async () => waitForPromisesToResolve());
        const syncCallback = (StorageMock.keepInstancesSync as jest.Mock).mock.calls.at(-1)?.[0];
        let receivedValue: unknown;
        const connection = Onyx.connect({
            key: ONYX_KEYS.TEST_KEY,
            callback: (value) => {
                receivedValue = value;
            },
        });
        await act(async () => waitForPromisesToResolve());

        // When another instance stores a value that holds nested nulls
        syncCallback([[ONYX_KEYS.TEST_KEY, {a: {b: null, c: 1}, d: null}]]);
        await act(async () => waitForPromisesToResolve());

        // Then the cache and subscribers get the value without the nested nulls
        expect(cache.get(ONYX_KEYS.TEST_KEY)).toStrictEqual({a: {c: 1}});
        expect(receivedValue).toStrictEqual({a: {c: 1}});

        connection.unsubscribe();
    });
});
