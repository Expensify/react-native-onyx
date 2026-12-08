import type * as LoggerModule from '../../../lib/Logger';
import type storageModule from '../../../lib/storage';
import {StorageErrorClass} from '../../../lib/storage/errors';
import waitForPromisesToResolve from '../../utils/waitForPromisesToResolve';

// `jestSetup.js` globally mocks `lib/storage`; this suite tests the real implementation.
jest.unmock('../../../lib/storage');

type Storage = typeof storageModule;
type Logger = typeof LoggerModule;
type LoggerCallback = Parameters<Logger['registerLogger']>[0];
type LogData = Parameters<LoggerCallback>[0];

type IsolatedModules = {
    storage: Storage;
    Logger: Logger;
};

type CapturedLog = {level: string; message: string};

/**
 * Load a fresh copy of `lib/storage` (and its `Logger` dependency) in an isolated
 * module registry so the module-private `provider` state in `lib/storage/index.ts`
 * does not leak between tests.
 */
function loadIsolatedStorage(): IsolatedModules {
    let storage!: Storage;
    let Logger!: Logger;

    jest.isolateModules(() => {
        Logger = require('../../../lib/Logger');
        storage = require('../../../lib/storage').default;
    });

    return {storage, Logger};
}

function noop() {
    // intentionally empty
}

describe('storage/tryOrDegradePerformance', () => {
    // Fake timers cause the init promise chain to hang.
    beforeAll(() => jest.useRealTimers());

    let consoleErrorSpy: jest.SpyInstance;

    beforeEach(() => {
        // `degradePerformance` calls `console.error` — silence it to keep test output clean.
        consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(noop);
    });

    afterEach(() => {
        consoleErrorSpy.mockRestore();
    });

    it('falls back to MemoryOnlyProvider when a storage op rejects asynchronously with "IDBKeyVal store could not be created"', async () => {
        const {storage, Logger} = loadIsolatedStorage();
        const capturedLogs: CapturedLog[] = [];
        Logger.registerLogger((data: LogData) => capturedLogs.push({level: data.level, message: data.message}));

        storage.init();

        const originalProvider = storage.getStorageProvider();
        const targetError = new Error('IDBKeyVal store could not be created');
        originalProvider.getAllKeys = jest.fn().mockReturnValue(Promise.reject(targetError));

        await expect(storage.getAllKeys()).rejects.toBe(targetError);

        expect(capturedLogs.some((log) => log.level === 'hmmm' && log.message.includes('Falling back to only using cache'))).toBe(true);
        expect(storage.getStorageProvider().name).toBe('MemoryOnlyProvider');
    });

    it('serializes Error.cause as a readable string in the degrade log', async () => {
        const {storage, Logger} = loadIsolatedStorage();
        const capturedLogs: CapturedLog[] = [];
        Logger.registerLogger((data: LogData) => capturedLogs.push({level: data.level, message: data.message}));

        storage.init();

        const originalProvider = storage.getStorageProvider();
        const targetError = new Error('IDBKeyVal store could not be created', {cause: new Error('underlying disk is full')});
        originalProvider.getAllKeys = jest.fn().mockReturnValue(Promise.reject(targetError));

        await expect(storage.getAllKeys()).rejects.toBe(targetError);

        const degradeLog = capturedLogs.find((log) => log.level === 'hmmm' && log.message.includes('Falling back to only using cache'));
        expect(degradeLog?.message).toContain('Cause: underlying disk is full');
        expect(degradeLog?.message).not.toContain('[object Object]');
    });

    it('should fall back to MemoryOnlyProvider when the active provider classifies the error as UNAVAILABLE', async () => {
        const {storage, Logger} = loadIsolatedStorage();
        const capturedLogs: CapturedLog[] = [];
        Logger.registerLogger((data: LogData) => capturedLogs.push({level: data.level, message: data.message}));

        storage.init();

        const originalProvider = storage.getStorageProvider();
        const targetError = new ReferenceError("Can't find variable: indexedDB");
        originalProvider.getAllKeys = jest.fn().mockReturnValue(Promise.reject(targetError));

        await expect(storage.getAllKeys()).rejects.toBe(targetError);

        expect(capturedLogs.some((log) => log.level === 'hmmm' && log.message.includes('Falling back to only using cache'))).toBe(true);
        expect(storage.getStorageProvider().name).toBe('MemoryOnlyProvider');
    });

    it('should fall back to MemoryOnlyProvider once the IndexedDB heal budget is exhausted', async () => {
        const {storage} = loadIsolatedStorage();

        storage.init();

        const targetError = Object.assign(new Error('IndexedDB heal budget exhausted: Internal error.', {cause: new DOMException('Internal error.', 'UnknownError')}), {
            name: 'IDBHealExhaustedError',
        });
        storage.getStorageProvider().setItem = jest.fn().mockImplementation(() => Promise.reject(targetError));

        await expect(storage.setItem('key', {test: 'data'})).rejects.toBe(targetError);

        expect(storage.getStorageProvider().name).toBe('MemoryOnlyProvider');
        await storage.setItem('key', {test: 'data'});
        await expect(storage.getItem('key')).resolves.toEqual({test: 'data'});
    });

    it('should fall back to MemoryOnlyProvider when degradeToMemoryOnly is called', () => {
        const {storage} = loadIsolatedStorage();

        storage.degradeToMemoryOnly(new DOMException('Internal error.', 'UnknownError'));

        expect(storage.getStorageProvider().name).toBe('MemoryOnlyProvider');
    });

    it('should log the degrade only once when degradeToMemoryOnly is called repeatedly', () => {
        const {storage, Logger} = loadIsolatedStorage();
        const capturedLogs: CapturedLog[] = [];
        Logger.registerLogger((data: LogData) => capturedLogs.push({level: data.level, message: data.message}));

        storage.degradeToMemoryOnly(new DOMException('Internal error.', 'UnknownError'));
        storage.degradeToMemoryOnly(new DOMException('Internal error.', 'UnknownError'));

        expect(capturedLogs.filter((log) => log.message.includes('Falling back to only using cache'))).toHaveLength(1);
        expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    });

    it('should keep the message of a non-Error value passed to degradeToMemoryOnly in the degrade log', () => {
        const {storage, Logger} = loadIsolatedStorage();
        const capturedLogs: CapturedLog[] = [];
        Logger.registerLogger((data: LogData) => capturedLogs.push({level: data.level, message: data.message}));

        storage.degradeToMemoryOnly('Internal error opening backing store');

        const degradeLog = capturedLogs.find((log) => log.message.includes('Falling back to only using cache'));
        expect(degradeLog?.message).toContain('Error: Internal error opening backing store');
        expect(degradeLog?.message).not.toContain('Stack: undefined');
        expect(storage.getStorageProvider().name).toBe('MemoryOnlyProvider');
    });

    it('should still classify the error as UNAVAILABLE after degrading to MemoryOnlyProvider', async () => {
        const {storage} = loadIsolatedStorage();

        storage.init();

        const targetError = new ReferenceError("Can't find variable: indexedDB");
        storage.getStorageProvider().getAllKeys = jest.fn().mockReturnValue(Promise.reject(targetError));

        await expect(storage.getAllKeys()).rejects.toBe(targetError);

        // The degrade swaps the provider, but classification must keep working: `OnyxUtils.retryOperation`
        // classifies this same error afterwards to decide not to retry it.
        expect(storage.getStorageProvider().name).toBe('MemoryOnlyProvider');
        expect(storage.classifyError(targetError)).toBe(StorageErrorClass.UNAVAILABLE);
    });

    it('should stop rejecting after degrading, so a missing storage engine cannot produce a rejection loop', async () => {
        const {storage} = loadIsolatedStorage();

        storage.init();

        const originalProvider = storage.getStorageProvider();
        const targetError = new ReferenceError("Can't find variable: indexedDB");
        const getAllKeys = jest.fn().mockReturnValue(Promise.reject(targetError));
        originalProvider.getAllKeys = getAllKeys;

        await expect(storage.getAllKeys()).rejects.toBe(targetError);

        await expect(storage.getAllKeys()).resolves.toEqual([]);
        await expect(storage.getAllKeys()).resolves.toEqual([]);
        expect(getAllKeys).toHaveBeenCalledTimes(1);
    });

    it('should consume a failing initialization so the memory-only fallback does not raise an unhandled rejection', async () => {
        const {storage} = loadIsolatedStorage();

        const unhandled: unknown[] = [];
        const onUnhandledRejection = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandledRejection);

        try {
            storage.getStorageProvider().init = () => {
                throw new Error('IDBKeyVal store could not be created: indexedDB is not available in this environment');
            };
            storage.init();

            // Node reports a rejection as unhandled once the microtask queue drains, so yield to the
            // macrotask queue before asserting.
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });

            expect(unhandled).toEqual([]);
            // The degrade still happened, and initialization still completed so callers are not left waiting.
            expect(storage.getStorageProvider().name).toBe('MemoryOnlyProvider');
            await expect(storage.getAllKeys()).resolves.toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandledRejection);
        }
    });

    describe('cross-tab sync', () => {
        let storage: Storage;
        let onStorageKeysChanged: jest.Mock;
        let storageEventHandler: (event: {key: string; newValue: string}) => void;

        beforeEach(() => {
            const addEventListenerSpy = jest.spyOn(global, 'addEventListener').mockImplementation(noop);
            jest.isolateModules(() => {
                jest.doMock('../../../lib/storage/InstanceSync', () => require('../../../lib/storage/InstanceSync/index.web'));
                storage = require('../../../lib/storage').default;
            });

            onStorageKeysChanged = jest.fn();
            storage.init();
            storage.keepInstancesSync?.(onStorageKeysChanged);

            const storageCall = addEventListenerSpy.mock.calls.find(([type]) => type === 'storage');
            storageEventHandler = storageCall?.[1] as unknown as typeof storageEventHandler;
        });

        afterEach(() => {
            jest.restoreAllMocks();
        });

        it("should forward another tab's changes while persistent storage is in use", async () => {
            storageEventHandler({key: 'SYNC_ONYX', newValue: 'test_1'});
            await waitForPromisesToResolve();

            expect(onStorageKeysChanged).toHaveBeenCalledTimes(1);
        });

        it("should ignore another tab's changes after degrading to MemoryOnlyProvider", async () => {
            storage.degradeToMemoryOnly(new DOMException('Internal error.', 'UnknownError'));

            storageEventHandler({key: 'SYNC_ONYX', newValue: 'test_1'});
            await waitForPromisesToResolve();

            expect(onStorageKeysChanged).not.toHaveBeenCalled();
        });
    });

    it('propagates async rejections with unrelated messages without falling back', async () => {
        const {storage, Logger} = loadIsolatedStorage();
        const capturedLogs: CapturedLog[] = [];
        Logger.registerLogger((data: LogData) => capturedLogs.push({level: data.level, message: data.message}));

        storage.init();

        const originalProvider = storage.getStorageProvider();
        const originalProviderName = originalProvider.name;
        const unrelatedError = new Error('Some unrelated storage failure');
        originalProvider.getAllKeys = jest.fn().mockReturnValue(Promise.reject(unrelatedError));

        await expect(storage.getAllKeys()).rejects.toBe(unrelatedError);

        expect(capturedLogs.some((log) => log.level === 'hmmm' && log.message.includes('Falling back to only using cache'))).toBe(false);
        expect(storage.getStorageProvider().name).toBe(originalProviderName);
    });

    it('falls back to MemoryOnlyProvider when a storage op throws synchronously with "IDBKeyVal store could not be created"', async () => {
        const {storage, Logger} = loadIsolatedStorage();
        const capturedLogs: CapturedLog[] = [];
        Logger.registerLogger((data: LogData) => capturedLogs.push({level: data.level, message: data.message}));

        storage.init();

        const originalProvider = storage.getStorageProvider();
        const targetError = new Error('IDBKeyVal store could not be created');
        originalProvider.getAllKeys = jest.fn().mockImplementation(() => {
            throw targetError;
        });

        await expect(storage.getAllKeys()).rejects.toBe(targetError);

        expect(capturedLogs.some((log) => log.level === 'hmmm' && log.message.includes('Falling back to only using cache'))).toBe(true);
        expect(storage.getStorageProvider().name).toBe('MemoryOnlyProvider');
    });

    it('propagates sync throws with unrelated messages without falling back', async () => {
        const {storage, Logger} = loadIsolatedStorage();
        const capturedLogs: CapturedLog[] = [];
        Logger.registerLogger((data: LogData) => capturedLogs.push({level: data.level, message: data.message}));

        storage.init();

        const originalProvider = storage.getStorageProvider();
        const originalProviderName = originalProvider.name;
        const unrelatedError = new Error('Some unrelated storage failure');
        originalProvider.getAllKeys = jest.fn().mockImplementation(() => {
            throw unrelatedError;
        });

        await expect(storage.getAllKeys()).rejects.toBe(unrelatedError);

        expect(capturedLogs.some((log) => log.level === 'hmmm' && log.message.includes('Falling back to only using cache'))).toBe(false);
        expect(storage.getStorageProvider().name).toBe(originalProviderName);
    });
});
