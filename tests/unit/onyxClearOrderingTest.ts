import waitForPromisesToResolve from '../utils/waitForPromisesToResolve';
import StorageMock from '../../lib/storage';
import Onyx from '../../lib/Onyx';
import cache from '../../lib/OnyxCache';
import type {Connection} from '../../lib/Onyx';
import type {OnStorageKeysChanged} from '../../lib/storage/providers/types';

const ONYX_KEYS = {
    SESSION: 'session',
    REGULAR_KEY: 'regularKey',
};
const OLD_SESSION = {authToken: 'old'};
const NEW_SESSION = {authToken: 'new'};
const DEFAULT_SESSION = {loading: false};

describe('Onyx.clear takes its place in the order of writes', () => {
    let connections: Connection[] = [];
    let sessionValue: unknown;
    let regularValue: unknown;
    let finishRemoveItems: () => void = () => {};
    let deliverValuesFromOtherTab: OnStorageKeysChanged;

    beforeEach(() => {
        Onyx.init({
            keys: ONYX_KEYS,
            initialKeyStates: {[ONYX_KEYS.SESSION]: DEFAULT_SESSION},
            snapshotMergeKeys: [],
            shouldSyncMultipleInstances: true,
        });
        const onStorageKeysChanged = jest.mocked(StorageMock.keepInstancesSync)?.mock.calls.at(-1)?.[0];
        if (!onStorageKeysChanged) {
            throw new Error('Onyx.init did not subscribe to cross-tab sync');
        }
        deliverValuesFromOtherTab = onStorageKeysChanged;
        connections = [
            Onyx.connectWithoutView({key: ONYX_KEYS.SESSION, callback: (value) => (sessionValue = value)}),
            Onyx.connectWithoutView({key: ONYX_KEYS.REGULAR_KEY, callback: (value) => (regularValue = value)}),
        ];
        return waitForPromisesToResolve();
    });

    afterEach(() => {
        for (const connection of connections) {
            connection.unsubscribe();
        }
        return Onyx.clear();
    });

    // Models a slow storage that applies operations in the order they are issued, as IndexedDB and SQLite do:
    // the removal takes effect at once, but the clear only learns it finished when the test says so.
    function slowNextRemoveItems() {
        const removeItemsMock = jest.mocked(StorageMock.removeItems);
        const originalImplementation = removeItemsMock.getMockImplementation();
        removeItemsMock.mockImplementationOnce((keys) => {
            const removal = originalImplementation?.(keys) ?? Promise.resolve();
            return new Promise((resolve) => {
                finishRemoveItems = () => resolve(removal);
            });
        });
    }

    async function readAll(key: string) {
        return {cache: cache.get(key), storage: await StorageMock.getItem(key)};
    }

    describe('call order', () => {
        it('should remove what an update wrote when a separate clear is called right after it', async () => {
            // Given a key with a value
            await Onyx.set(ONYX_KEYS.REGULAR_KEY, {a: 1});

            // When an update merges into it and a clear follows in the same tick
            const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.REGULAR_KEY, value: {b: 2}}]);
            const clearPromise = Onyx.clear();
            await Promise.all([clearPromise, updatePromise]);
            await waitForPromisesToResolve();

            // Then the clear, called last, wins in the cache, in storage and for subscribers
            expect(await readAll(ONYX_KEYS.REGULAR_KEY)).toEqual({cache: undefined, storage: null});
            expect(regularValue).toBeUndefined();
        });

        it('should give subscribers the reset values before storage finishes clearing', async () => {
            // Given a signed-in session that a non-React subscriber holds, as NetworkStore does
            await Onyx.set(ONYX_KEYS.SESSION, OLD_SESSION);
            expect(sessionValue).toEqual(OLD_SESSION);

            // When a clear starts and storage is still working
            slowNextRemoveItems();
            const clearPromise = Onyx.clear();
            await waitForPromisesToResolve();
            const sessionSeenWhileStorageClears = sessionValue;
            finishRemoveItems();
            await clearPromise;

            // Then the subscriber already had the default session, so it stopped using the old token
            expect(sessionSeenWhileStorageClears).toEqual(DEFAULT_SESSION);
        });

        it('should keep a session written by an update while a clear is still in its storage step', async () => {
            // Given a signed-in session and a sign-out clear that is waiting on storage
            await Onyx.set(ONYX_KEYS.SESSION, OLD_SESSION);
            slowNextRemoveItems();
            const clearPromise = Onyx.clear();
            await waitForPromisesToResolve();

            // When a sign-in response writes the new session before storage finishes
            const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.SESSION, value: NEW_SESSION}]);
            await waitForPromisesToResolve();
            const sessionSeenWhileStorageClears = sessionValue;
            finishRemoveItems();
            await Promise.all([clearPromise, updatePromise]);
            await waitForPromisesToResolve();

            // Then the new session is kept everywhere, and it did not have to wait for storage
            expect(await readAll(ONYX_KEYS.SESSION)).toEqual({cache: {...DEFAULT_SESSION, ...NEW_SESSION}, storage: {...DEFAULT_SESSION, ...NEW_SESSION}});
            expect(sessionValue).toEqual({...DEFAULT_SESSION, ...NEW_SESSION});
            expect(sessionSeenWhileStorageClears).toEqual({...DEFAULT_SESSION, ...NEW_SESSION});
        });

        it('should apply the writes of an update holding a clear before storage finishes clearing', async () => {
            // Given a signed-in session and a storage that is slow to clear
            await Onyx.set(ONYX_KEYS.SESSION, OLD_SESSION);
            slowNextRemoveItems();

            // When one update clears and writes a new session, the shape of a sign-in that replaces another account
            const updatePromise = Onyx.update([
                {onyxMethod: Onyx.METHOD.CLEAR, key: '', value: undefined},
                {onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.SESSION, value: NEW_SESSION},
            ]);
            await waitForPromisesToResolve();
            const sessionSeenWhileStorageClears = sessionValue;
            finishRemoveItems();
            await updatePromise;
            await waitForPromisesToResolve();

            // Then subscribers got the new session without waiting for storage, and it is kept everywhere
            expect(sessionSeenWhileStorageClears).toEqual({...DEFAULT_SESSION, ...NEW_SESSION});
            expect(await readAll(ONYX_KEYS.SESSION)).toEqual({cache: {...DEFAULT_SESSION, ...NEW_SESSION}, storage: {...DEFAULT_SESSION, ...NEW_SESSION}});
        });

        it('should remove a session written between two clears', async () => {
            // Given a first clear that is waiting on storage and a session written during it
            await Onyx.set(ONYX_KEYS.SESSION, OLD_SESSION);
            slowNextRemoveItems();
            const firstClear = Onyx.clear();
            await waitForPromisesToResolve();
            const finishFirstRemoveItems = finishRemoveItems;
            Onyx.set(ONYX_KEYS.SESSION, NEW_SESSION);
            await waitForPromisesToResolve();

            // When a second clear is called after that write
            const secondClear = Onyx.clear();
            await waitForPromisesToResolve();
            finishFirstRemoveItems();
            await Promise.all([firstClear, secondClear]);
            await waitForPromisesToResolve();

            // Then the second clear wins, because it was called after the write
            expect(await readAll(ONYX_KEYS.SESSION)).toEqual({cache: DEFAULT_SESSION, storage: DEFAULT_SESSION});
            expect(sessionValue).toEqual(DEFAULT_SESSION);
        });

        it('should keep a session written after two overlapping clears', async () => {
            // Given two clears that overlap, as when several expired requests each sign the user out
            await Onyx.set(ONYX_KEYS.SESSION, OLD_SESSION);
            slowNextRemoveItems();
            const firstClear = Onyx.clear();
            await waitForPromisesToResolve();
            const finishFirstRemoveItems = finishRemoveItems;
            slowNextRemoveItems();
            const secondClear = Onyx.clear();
            await waitForPromisesToResolve();
            const finishSecondRemoveItems = finishRemoveItems;

            // When the new session is written after both were called, and the clears finish one after the other
            const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.SESSION, value: NEW_SESSION}]);
            await waitForPromisesToResolve();
            finishFirstRemoveItems();
            await firstClear;
            await waitForPromisesToResolve();
            finishSecondRemoveItems();
            await Promise.all([secondClear, updatePromise]);
            await waitForPromisesToResolve();

            // Then the new session is kept everywhere
            expect(await readAll(ONYX_KEYS.SESSION)).toEqual({cache: {...DEFAULT_SESSION, ...NEW_SESSION}, storage: {...DEFAULT_SESSION, ...NEW_SESSION}});
            expect(sessionValue).toEqual({...DEFAULT_SESSION, ...NEW_SESSION});
        });
    });

    describe('another tab', () => {
        it('should keep a session another tab saved while this tab was clearing', async () => {
            // Given this tab holds the old session and starts a sign-out clear on a slow storage
            await Onyx.set(ONYX_KEYS.SESSION, OLD_SESSION);
            slowNextRemoveItems();
            const clearPromise = Onyx.clear();
            await waitForPromisesToResolve();

            // When another tab signs in meanwhile: it saves the session to the shared storage, and the value reaches this tab
            await StorageMock.setItem(ONYX_KEYS.SESSION, NEW_SESSION);
            deliverValuesFromOtherTab([[ONYX_KEYS.SESSION, NEW_SESSION]]);
            await waitForPromisesToResolve();
            finishRemoveItems();
            await clearPromise;
            await waitForPromisesToResolve();

            // Then the clear does not overwrite the new session in storage, the cache or subscribers
            expect(await readAll(ONYX_KEYS.SESSION)).toEqual({cache: NEW_SESSION, storage: NEW_SESSION});
            expect(sessionValue).toEqual(NEW_SESSION);
        });
    });
});
