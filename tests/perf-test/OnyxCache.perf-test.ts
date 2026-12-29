import {measureAsyncFunction, measureFunction} from 'reassure';
import type OnyxCache from '../../lib/OnyxCache';
import createRandomReportAction, {getRandomReportActions} from '../utils/collections/reportActions';
import type GenericCollection from '../utils/GenericCollection';
import {TASK} from '../../lib/OnyxCache';

const ONYXKEYS = {
    TEST_KEY: 'test',
    TEST_KEY_2: 'test2',
    COLLECTION: {
        TEST_KEY: 'test_',
        TEST_NESTED_KEY: 'test_nested_',
        TEST_NESTED_NESTED_KEY: 'test_nested_nested_',
        TEST_KEY_2: 'test2_',
        TEST_KEY_3: 'test3_',
        TEST_KEY_4: 'test4_',
        TEST_KEY_5: 'test5_',
        EVICTABLE_TEST_KEY: 'evictable_test_',
        SNAPSHOT: 'snapshot_',
    },
};

const collectionKey = ONYXKEYS.COLLECTION.TEST_KEY;
const mockedReportActionsMap = getRandomReportActions(collectionKey);
const mockedReportActionsKeys = Object.keys(mockedReportActionsMap);

let cache: typeof OnyxCache;

const resetCacheBeforeEachMeasure = () => {
    // Always use a "fresh" instance
    jest.resetModules();

    cache = require('../../lib/OnyxCache').default;
};

describe('OnyxCache', () => {
    describe('getAllKeys', () => {
        test('one call getting 10k keys', async () => {
            await measureFunction(() => cache.getAllKeys(), {
                beforeEach: async () => {
                    resetCacheBeforeEachMeasure();
                    cache.setAllKeys(mockedReportActionsKeys);
                },
            });
        });
    });

    describe('setAllKeys', () => {
        test('one call setting 10k keys', async () => {
            await measureFunction(() => cache.setAllKeys(mockedReportActionsKeys), {
                beforeEach: resetCacheBeforeEachMeasure,
            });
        });
    });

    describe('addKey', () => {
        test('one call adding one key', async () => {
            await measureFunction(() => cache.addKey(mockedReportActionsKeys[0]), {
                beforeEach: resetCacheBeforeEachMeasure,
            });
        });
    });

    describe('addNullishStorageKey', () => {
        test('one call adding one key', async () => {
            await measureFunction(() => cache.addNullishStorageKey(mockedReportActionsKeys[0]), {
                beforeEach: resetCacheBeforeEachMeasure,
            });
        });
    });

    describe('hasNullishStorageKey', () => {
        test('one call checking one key among 10k ones', async () => {
            await measureFunction(() => cache.hasNullishStorageKey(mockedReportActionsKeys[0]), {
                beforeEach: async () => {
                    resetCacheBeforeEachMeasure();
                    cache.setAllKeys(mockedReportActionsKeys);
                },
            });
        });
    });

    describe('clearNullishStorageKeys', () => {
        test('one call clearing 10k keys', async () => {
            await measureFunction(() => cache.clearNullishStorageKeys(), {
                beforeEach: async () => {
                    resetCacheBeforeEachMeasure();
                    cache.setAllKeys(mockedReportActionsKeys);
                },
            });
        });
    });

    describe('hasCacheForKey', () => {
        test('one call checking one key among 10k ones', async () => {
            await measureFunction(() => cache.hasCacheForKey(mockedReportActionsKeys[0]), {
                beforeEach: async () => {
                    resetCacheBeforeEachMeasure();
                    cache.setAllKeys(mockedReportActionsKeys);
                },
            });
        });
    });

    describe('get', () => {
        test('one call getting one key among 10k ones', async () => {
            await measureFunction(() => cache.get(mockedReportActionsKeys[0]), {
                beforeEach: async () => {
                    resetCacheBeforeEachMeasure();
                    for (const [k, v] of Object.entries(mockedReportActionsMap)) cache.set(k, v);
                },
            });
        });
    });

    describe('set', () => {
        test('one call setting one key', async () => {
            const value = mockedReportActionsMap[mockedReportActionsKeys[0]];
            await measureFunction(() => cache.set(mockedReportActionsKeys[0], value), {
                beforeEach: resetCacheBeforeEachMeasure,
            });
        });
    });

    describe('drop', () => {
        test('one call dropping one key among 10k ones', async () => {
            await measureFunction(() => cache.drop(mockedReportActionsKeys[1000]), {
                beforeEach: async () => {
                    resetCacheBeforeEachMeasure();
                    for (const [k, v] of Object.entries(mockedReportActionsMap)) cache.set(k, v);
                },
            });
        });
    });

    describe('merge', () => {
        const populateCache = () => {
            resetCacheBeforeEachMeasure();
            for (const [key, value] of Object.entries(mockedReportActionsMap)) cache.set(key, value);
        };

        test('one call merging 10k keys', async () => {
            const changedReportActions = Object.fromEntries(
                Object.entries(mockedReportActionsMap).map(([k, v]) => [k, createRandomReportAction(Number(v.reportActionID))] as const),
            ) as GenericCollection;

            await measureFunction(() => cache.merge(changedReportActions), {
                beforeEach: populateCache,
            });
        });

        test('one call merging a small change across 10k keys', async () => {
            const changes = Object.fromEntries(mockedReportActionsKeys.map((key) => [key, {pendingAction: 'update'}]));
            await measureFunction(() => cache.merge(changes), {
                beforeEach: populateCache,
            });
        });

        test('one call merging deep-equal values across 10k keys', async () => {
            const changes = structuredClone(mockedReportActionsMap);
            await measureFunction(() => cache.merge(changes), {
                beforeEach: populateCache,
            });
        });

        test('one call updating and removing fields on a 20k-field value', async () => {
            const key = mockedReportActionsKeys[0];
            const value = Object.fromEntries(Array.from({length: 20000}, (_, index) => [`field_${index}`, index]));
            const changes = {[key]: {field_1: 2, field_0: null}};

            await measureFunction(() => cache.merge(changes), {
                beforeEach: () => {
                    resetCacheBeforeEachMeasure();
                    cache.set(key, value);
                },
            });
        });
    });

    describe('hasPendingTask', () => {
        test('one call checking one task', async () => {
            await measureFunction(() => cache.hasPendingTask(`${TASK.GET}:${mockedReportActionsKeys[0]}`), {
                beforeEach: async () => {
                    resetCacheBeforeEachMeasure();
                    cache.captureTask(`${TASK.GET}:${mockedReportActionsKeys[0]}`, Promise.resolve());
                },
            });
        });
    });

    describe('getTaskPromise', () => {
        test('one call checking one task', async () => {
            await measureAsyncFunction(() => cache.getTaskPromise(`${TASK.GET}:${mockedReportActionsKeys[0]}`) as Promise<unknown>, {
                beforeEach: async () => {
                    resetCacheBeforeEachMeasure();
                    cache.captureTask(`${TASK.GET}:${mockedReportActionsKeys[0]}`, Promise.resolve());
                },
            });
        });
    });

    describe('captureTask', () => {
        test('one call capturing one task', async () => {
            await measureAsyncFunction(() => cache.captureTask(`${TASK.GET}:${mockedReportActionsKeys[0]}`, Promise.resolve()), {
                beforeEach: resetCacheBeforeEachMeasure,
            });
        });
    });

    describe('hasValueChanged', () => {
        const key = mockedReportActionsKeys[0];
        const reportAction = mockedReportActionsMap[key];
        const changedReportAction = createRandomReportAction(Number(reportAction.reportActionID));

        test('one call checking one key', async () => {
            await measureFunction(() => cache.hasValueChanged(key, changedReportAction), {
                beforeEach: async () => {
                    resetCacheBeforeEachMeasure();
                    cache.set(key, reportAction);
                },
            });
        });
    });
});
