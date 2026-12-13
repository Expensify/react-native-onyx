import type storageModule from '../../../lib/storage';
import type StorageProvider from '../../../lib/storage/providers/types';

// `jestSetup.js` globally mocks `lib/storage`; this suite tests the real implementation.
jest.unmock('../../../lib/storage');

type Storage = typeof storageModule;
type MockedProvider = jest.Mocked<StorageProvider<unknown>>;

/**
 * Loads a fresh `lib/storage` so the write queue of one test never leaks into the next,
 * and clears the call history of the platform provider mock it runs on.
 */
function loadIsolatedStorage(): {storage: Storage; provider: MockedProvider} {
    let storage!: Storage;

    jest.isolateModules(() => {
        storage = jest.requireActual<{default: Storage}>('../../../lib/storage').default;
    });
    storage.init();

    const provider: MockedProvider = jest.mocked(storage.getStorageProvider());
    for (const method of [provider.setItem, provider.multiSet, provider.mergeItem, provider.multiMerge, provider.removeItem, provider.removeItems, provider.batchWrite]) {
        method.mockClear();
    }

    return {storage, provider};
}

describe('storage write coalescing', () => {
    beforeAll(() => jest.useRealTimers());

    afterEach(() => jest.restoreAllMocks());

    it('should send all writes issued in one task to the provider as a single batch', async () => {
        // Given a storage with no pending writes
        const {storage, provider} = loadIsolatedStorage();

        // When several different write methods are called in the same task
        await Promise.all([
            storage.setItem('a', {value: 1}),
            storage.multiSet([
                ['b', {value: 2}],
                ['c', {value: 3}],
            ]),
            storage.mergeItem('d', {x: 1}),
            storage.multiMerge([['e', {y: 1}]]),
            storage.removeItem('f'),
            storage.removeItems(['g', 'h']),
        ]);

        // Then the provider receives one batch that holds every operation, because one transaction is cheaper than six
        expect(provider.batchWrite).toHaveBeenCalledTimes(1);
        expect(provider.batchWrite).toHaveBeenCalledWith([
            {type: 'set', key: 'a', value: {value: 1}},
            {type: 'set', key: 'b', value: {value: 2}},
            {type: 'set', key: 'c', value: {value: 3}},
            {type: 'merge', key: 'd', change: {x: 1}, replaceNullPatches: undefined},
            {type: 'merge', key: 'e', change: {y: 1}, replaceNullPatches: undefined},
            {type: 'remove', key: 'f'},
            {type: 'remove', key: 'g'},
            {type: 'remove', key: 'h'},
        ]);
        expect(provider.setItem).not.toHaveBeenCalled();
        expect(provider.multiSet).not.toHaveBeenCalled();
        expect(provider.removeItems).not.toHaveBeenCalled();
    });

    it('should send a lone write through its own provider method', async () => {
        // Given a storage with no pending writes
        const {storage, provider} = loadIsolatedStorage();

        // When a single write is issued in a task
        await storage.multiSet([
            ['a', {value: 1}],
            ['b', {value: 2}],
        ]);

        // Then it reaches the provider exactly as before, because there is nothing to combine it with
        expect(provider.multiSet).toHaveBeenCalledWith([
            ['a', {value: 1}],
            ['b', {value: 2}],
        ]);
        expect(provider.batchWrite).not.toHaveBeenCalled();
    });

    it('should keep only the operations that still matter when one key is written several times', async () => {
        // Given a storage with no pending writes
        const {storage, provider} = loadIsolatedStorage();

        // When the same keys are written repeatedly in one task
        await Promise.all([
            storage.mergeItem('a', {first: true}),
            storage.setItem('a', {second: true}),
            storage.mergeItem('a', {third: true}),
            storage.setItem('b', {value: 1}),
            storage.removeItem('b'),
            storage.removeItem('c'),
            storage.setItem('c', {value: 2}),
            storage.mergeItem('d', {first: true}),
            storage.mergeItem('d', {second: true}),
        ]);

        // Then a set or remove drops the earlier operations of its key and later merges stay in call order,
        // because that is the shortest list that leaves storage in the same state
        expect(provider.batchWrite).toHaveBeenCalledWith([
            {type: 'set', key: 'a', value: {second: true}},
            {type: 'merge', key: 'a', change: {third: true}, replaceNullPatches: undefined},
            {type: 'remove', key: 'b'},
            {type: 'set', key: 'c', value: {value: 2}},
            {type: 'merge', key: 'd', change: {first: true}, replaceNullPatches: undefined},
            {type: 'merge', key: 'd', change: {second: true}, replaceNullPatches: undefined},
        ]);
        await expect(storage.getItem('a')).resolves.toEqual({second: true, third: true});
        await expect(storage.getItem('b')).resolves.toBeNull();
        await expect(storage.getItem('c')).resolves.toEqual({value: 2});
        await expect(storage.getItem('d')).resolves.toEqual({first: true, second: true});
    });

    it('should replay the writes one by one when the batch fails so only the broken write rejects', async () => {
        // Given a provider whose batch fails and whose single write of key "bad" fails
        const {storage, provider} = loadIsolatedStorage();
        const batchError = new Error('batch failed');
        const badKeyError = new Error('bad key failed');
        const realSetItem = provider.setItem.getMockImplementation();
        provider.batchWrite.mockImplementationOnce(() => Promise.reject(batchError));
        provider.setItem.mockImplementation((key, value) => (key === 'bad' ? Promise.reject(badKeyError) : (realSetItem?.(key, value) ?? Promise.resolve())));

        // When a good and a bad write are issued in the same task
        const goodWrite = storage.setItem('good', {value: 1});
        const badWrite = storage.setItem('bad', {value: 2});

        // Then each caller gets the result of its own write, because the retry logic above storage classifies errors per operation
        await expect(goodWrite).resolves.toBeUndefined();
        await expect(badWrite).rejects.toBe(badKeyError);
        await expect(storage.getItem('good')).resolves.toEqual({value: 1});

        provider.setItem.mockImplementation(realSetItem);
    });

    it('should send queued writes to the provider before a read of a queued key', async () => {
        // Given two writes that are still queued
        const {storage, provider} = loadIsolatedStorage();
        storage.setItem('a', {value: 1});
        storage.setItem('b', {value: 2});
        expect(provider.batchWrite).not.toHaveBeenCalled();

        // When one of the queued keys is read in the same task
        const value = await storage.getItem('a');

        // Then the read sees the write, because a read must never return a value older than a write issued before it
        expect(value).toEqual({value: 1});
        expect(provider.batchWrite).toHaveBeenCalledTimes(1);
    });

    it('should keep the queue open when an unrelated key is read', async () => {
        // Given a queued write
        const {storage, provider} = loadIsolatedStorage();
        const firstWrite = storage.setItem('a', {value: 1});

        // When another key is read and one more write is issued after the read resolves
        await storage.getItem('unrelated');
        const secondWrite = storage.setItem('b', {value: 2});
        await Promise.all([firstWrite, secondWrite]);

        // Then both writes still share one batch, because the read could not observe either of them
        expect(provider.batchWrite).toHaveBeenCalledTimes(1);
        expect(provider.setItem).not.toHaveBeenCalled();
    });
});
