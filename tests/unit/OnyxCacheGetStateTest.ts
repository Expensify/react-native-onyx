/**
 * Not in onyxCacheTest.tsx: that file calls jest.resetModules() before each test, so its cache
 * is a different instance than the one Onyx uses, and these tests need Onyx and the cache to share one.
 */
import type {OnyxKey} from '../../lib';
import Onyx from '../../lib';
import cache from '../../lib/OnyxCache';
import * as Logger from '../../lib/Logger';
import OnyxKeys from '../../lib/OnyxKeys';
import StorageMock from '../../lib/storage';
import createDeferredTask from '../../lib/createDeferredTask';
import waitForPromisesToResolve from '../utils/waitForPromisesToResolve';

const ONYXKEYS = {
    TEST_KEY: 'test',
    OTHER_TEST: 'otherTest',
    COLLECTION: {
        TEST_KEY: 'test_',
    },
};

const COLLECTION = ONYXKEYS.COLLECTION.TEST_KEY;
const MEMBER_1 = `${COLLECTION}1`;
const MEMBER_2 = `${COLLECTION}2`;

Onyx.init({
    keys: ONYXKEYS,
    shouldSyncMultipleInstances: true,
});

beforeEach(() => Onyx.clear());

describe('OnyxCache.getState', () => {
    beforeEach(() => {
        cache.resetCacheMissReports();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('getState', () => {
        it('should return the cached value for a single key', () => {
            cache.set(ONYXKEYS.TEST_KEY, 'hello');

            expect(cache.getState(ONYXKEYS.TEST_KEY)).toBe('hello');
        });

        it('should return undefined for a single key that is not in the cache', () => {
            expect(cache.getState(ONYXKEYS.OTHER_TEST)).toBeUndefined();
        });

        it('should return the collection object for a collection key', () => {
            const collectionData = {[MEMBER_1]: {id: 1}, [MEMBER_2]: {id: 2}};
            jest.spyOn(cache, 'getCollectionData').mockReturnValue(collectionData);

            expect(cache.getState(COLLECTION)).toBe(collectionData);
        });

        it('should return undefined without throwing for an undefined key', () => {
            expect(cache.getState(undefined as unknown as OnyxKey)).toBeUndefined();
        });
    });

    describe('cache miss reporting', () => {
        let logHmmmSpy: jest.SpyInstance;

        beforeEach(() => {
            logHmmmSpy = jest.spyOn(Logger, 'logHmmm');
        });

        const forgetValueButKeepKey = (key: string) => {
            cache.drop(key);
            cache.clearNullishStorageKeys();
            cache.setAllKeys([key]);
        };

        // The handler Onyx.init registered for changes another tab wrote to storage.
        const getSyncCallback = (): ((pairs: Array<[OnyxKey, unknown]>) => void) => {
            const syncCallback = (StorageMock.keepInstancesSync as jest.Mock).mock.calls.at(-1)?.[0] as ((pairs: Array<[OnyxKey, unknown]>) => void) | undefined;
            expect(syncCallback).toBeDefined();
            return syncCallback as (pairs: Array<[OnyxKey, unknown]>) => void;
        };

        it('should report once when the cache has no value but storage does', async () => {
            await StorageMock.setItem(ONYXKEYS.TEST_KEY, 'from-storage');
            forgetValueButKeepKey(ONYXKEYS.TEST_KEY);

            expect(cache.getState(ONYXKEYS.TEST_KEY)).toBeUndefined();
            cache.getState(ONYXKEYS.TEST_KEY);
            await waitForPromisesToResolve();

            expect(logHmmmSpy).toHaveBeenCalledTimes(1);
            expect(logHmmmSpy).toHaveBeenCalledWith(expect.stringContaining(ONYXKEYS.TEST_KEY));
        });

        it('should report again after Onyx.clear, which ends the session the report belonged to', async () => {
            await StorageMock.setItem(ONYXKEYS.TEST_KEY, 'from-storage');
            forgetValueButKeepKey(ONYXKEYS.TEST_KEY);
            cache.getState(ONYXKEYS.TEST_KEY);
            await waitForPromisesToResolve();
            expect(logHmmmSpy).toHaveBeenCalledTimes(1);

            await Onyx.clear();
            await StorageMock.setItem(ONYXKEYS.TEST_KEY, 'from-storage');
            forgetValueButKeepKey(ONYXKEYS.TEST_KEY);
            cache.getState(ONYXKEYS.TEST_KEY);
            await waitForPromisesToResolve();

            expect(logHmmmSpy).toHaveBeenCalledTimes(2);
        });

        it('should report the collection prefix rather than the member key', async () => {
            await StorageMock.setItem(MEMBER_1, {id: 1});
            forgetValueButKeepKey(MEMBER_1);

            cache.getState(MEMBER_1);
            await waitForPromisesToResolve();

            expect(logHmmmSpy).toHaveBeenCalledWith(expect.stringContaining(COLLECTION));
            expect(logHmmmSpy).not.toHaveBeenCalledWith(expect.stringContaining(MEMBER_1));
        });

        it('should not report when storage has no value either', async () => {
            forgetValueButKeepKey(ONYXKEYS.TEST_KEY);

            cache.getState(ONYXKEYS.TEST_KEY);
            await waitForPromisesToResolve();

            expect(logHmmmSpy).not.toHaveBeenCalled();
        });

        it('should report when a merge lands on the lost value before storage answers', async () => {
            await StorageMock.setItem(ONYXKEYS.TEST_KEY, {a: 1, b: 2});
            forgetValueButKeepKey(ONYXKEYS.TEST_KEY);

            // Park the diagnostic's storage read so the merge below lands on the empty cache before it answers.
            const getItemMock = jest.mocked(StorageMock.getItem);
            const readStorage = getItemMock.getMockImplementation();
            const storageAnswer = createDeferredTask();
            getItemMock.mockImplementationOnce((key) => {
                const storedValue = readStorage?.(key);
                return storageAnswer.promise.then(() => storedValue);
            });

            cache.getState(ONYXKEYS.TEST_KEY);
            await Onyx.merge(ONYXKEYS.TEST_KEY, {c: 3});
            storageAnswer.resolve();
            await waitForPromisesToResolve();

            // The merge built on nothing, so {a, b} is gone from cache and storage. The log is the only trace.
            expect(cache.get(ONYXKEYS.TEST_KEY)).toEqual({c: 3});
            expect(await StorageMock.getItem(ONYXKEYS.TEST_KEY)).toEqual({c: 3});
            expect(logHmmmSpy).toHaveBeenCalledTimes(1);
        });

        it('should not read storage or report for a key another tab removed', async () => {
            const syncCallback = getSyncCallback();
            const getItemMock = jest.mocked(StorageMock.getItem);

            await Onyx.set(MEMBER_1, {id: 1});
            await StorageMock.removeItem(MEMBER_1);
            getItemMock.mockClear();
            syncCallback([[MEMBER_1, undefined]]);

            expect(cache.getState(MEMBER_1)).toBeUndefined();
            await waitForPromisesToResolve();

            expect(getItemMock).not.toHaveBeenCalled();
            expect(logHmmmSpy).not.toHaveBeenCalled();
        });

        it('should still report a real miss on a collection after another tab removed one of its members', async () => {
            const syncCallback = getSyncCallback();

            await Onyx.set(MEMBER_1, {id: 1});
            await StorageMock.removeItem(MEMBER_1);
            syncCallback([[MEMBER_1, undefined]]);
            cache.getState(MEMBER_1);
            await waitForPromisesToResolve();

            await StorageMock.setItem(MEMBER_2, {id: 2});
            forgetValueButKeepKey(MEMBER_2);
            cache.getState(MEMBER_2);
            await waitForPromisesToResolve();

            expect(logHmmmSpy).toHaveBeenCalledTimes(1);
            expect(logHmmmSpy).toHaveBeenCalledWith(expect.stringContaining(COLLECTION));
        });

        it('should not report when another tab removes a key and writes it back before this tab reads it', async () => {
            // Given another tab removed a key and this tab applied that removal
            const syncCallback = getSyncCallback();
            await Onyx.set(ONYXKEYS.TEST_KEY, 'first');
            await StorageMock.removeItem(ONYXKEYS.TEST_KEY);
            syncCallback([[ONYXKEYS.TEST_KEY, undefined]]);

            // When that tab writes the key back, and this tab reads it before the sync for that write arrives
            await StorageMock.setItem(ONYXKEYS.TEST_KEY, 'second');
            cache.getState(ONYXKEYS.TEST_KEY);
            await waitForPromisesToResolve();

            // Then nothing is reported, because nothing was lost
            expect(logHmmmSpy).not.toHaveBeenCalled();
        });

        it('should report a key lost after another tab removed it and it got a value again', async () => {
            // Given a key another tab removed, which then got a value again
            const syncCallback = getSyncCallback();
            await Onyx.set(ONYXKEYS.TEST_KEY, 'first');
            await StorageMock.removeItem(ONYXKEYS.TEST_KEY);
            syncCallback([[ONYXKEYS.TEST_KEY, undefined]]);
            await Onyx.set(ONYXKEYS.TEST_KEY, 'second');

            // When the cache then has no value for it while storage still does
            jest.spyOn(cache, 'get').mockReturnValueOnce(undefined);
            expect(cache.getState(ONYXKEYS.TEST_KEY)).toBeUndefined();
            await waitForPromisesToResolve();

            // Then this is a real miss, and the old removal doesn't hide it
            expect(logHmmmSpy).toHaveBeenCalledTimes(1);
        });

        it('should not report a key whose removal and re-add by another tab straddle a clear that keeps it', async () => {
            // Given a key another tab removed
            const syncCallback = getSyncCallback();
            await Onyx.set(ONYXKEYS.TEST_KEY, 'first');
            await StorageMock.removeItem(ONYXKEYS.TEST_KEY);
            syncCallback([[ONYXKEYS.TEST_KEY, undefined]]);

            // When that tab writes it back, and this tab clears while keeping the key before that sync arrives
            await StorageMock.setItem(ONYXKEYS.TEST_KEY, 'second');
            await Onyx.clear([ONYXKEYS.TEST_KEY]);
            cache.getState(ONYXKEYS.TEST_KEY);
            await waitForPromisesToResolve();

            // Then the pending write-back isn't reported as a lost value
            expect(logHmmmSpy).not.toHaveBeenCalled();
        });

        it('should not report a key the index does not know, which means init has not loaded it', async () => {
            await StorageMock.setItem(ONYXKEYS.TEST_KEY, 'from-storage');
            cache.drop(ONYXKEYS.TEST_KEY);
            cache.clearNullishStorageKeys();

            cache.getState(ONYXKEYS.TEST_KEY);
            await waitForPromisesToResolve();

            expect(logHmmmSpy).not.toHaveBeenCalled();
        });

        it('should not report a key marked nullish, whose value is absent by definition', async () => {
            await StorageMock.setItem(ONYXKEYS.TEST_KEY, 'from-storage');
            forgetValueButKeepKey(ONYXKEYS.TEST_KEY);
            cache.addNullishStorageKey(ONYXKEYS.TEST_KEY);

            cache.getState(ONYXKEYS.TEST_KEY);
            await waitForPromisesToResolve();

            expect(logHmmmSpy).not.toHaveBeenCalled();
        });

        it('should not report a RAM-only key, whose stored data is deliberately ignored', async () => {
            OnyxKeys.setRamOnlyKeys(new Set([ONYXKEYS.TEST_KEY]));
            await StorageMock.setItem(ONYXKEYS.TEST_KEY, 'stale');
            forgetValueButKeepKey(ONYXKEYS.TEST_KEY);

            cache.getState(ONYXKEYS.TEST_KEY);
            await waitForPromisesToResolve();

            expect(logHmmmSpy).not.toHaveBeenCalled();

            OnyxKeys.setRamOnlyKeys(new Set());
        });
    });
});
