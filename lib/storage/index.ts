import * as Logger from '../Logger';

import PlatformStorage from './platforms';
import InstanceSync from './InstanceSync';
import MemoryOnlyProvider from './providers/MemoryOnlyProvider';
import {StorageErrorClass} from './errors';
import type StorageProvider from './providers/types';
import type {StorageKeyValuePair, StorageWriteOperation} from './providers/types';
import scheduleWriteFlush from './scheduleWriteFlush';
import type {OnyxKey} from '../types';

let provider = PlatformStorage as StorageProvider<unknown>;

/**
 * Held separately from `provider` so `degradePerformance` swapping it for `MemoryOnlyProvider`
 * doesn't erase the class of the error that caused the swap.
 */
const classifyStorageError = provider.classifyError;

let shouldKeepInstancesSync = false;
let finishInitalization: (value?: unknown) => void;
const initPromise = new Promise((resolve) => {
    finishInitalization = resolve;
});

type Storage = {
    getStorageProvider: () => StorageProvider<unknown>;
    degradeToMemoryOnly: (error: unknown) => void;
} & Omit<StorageProvider<unknown>, 'name' | 'store' | 'batchWrite'>;

type QueuedWrite = {
    operations: StorageWriteOperation[];
    write: () => Promise<void>;
    resolve: () => void;
    reject: (error: unknown) => void;
};

let queuedWrites: QueuedWrite[] = [];
const queuedKeys = new Set<OnyxKey>();
let isFlushScheduled = false;

/**
 * Degrade performance by removing the storage provider and only using cache
 */
function degradePerformance(error: Error) {
    if (provider === MemoryOnlyProvider) {
        return;
    }

    let causeMessage = '';
    if (error.cause instanceof Error) {
        causeMessage = error.cause.message;
    } else if (typeof error.cause === 'string') {
        causeMessage = error.cause;
    }
    Logger.logHmmm(`Error while using ${provider.name}. Falling back to only using cache and dropping storage.\n Error: ${error.message}\n Stack: ${error.stack}\n Cause: ${causeMessage}`);
    console.error(error);
    provider = MemoryOnlyProvider;
}

/**
 * Whether an error means the storage engine itself is unusable, which is what justifies dropping it.
 */
function shouldDegradeOn(error: unknown): error is Error {
    // catch the error if DB connection can not be established/DB can not be created
    return error instanceof Error && (error.message.includes('IDBKeyVal store could not be created') || classifyStorageError(error) === StorageErrorClass.UNAVAILABLE);
}

/**
 * Runs a piece of code and degrades performance if certain errors are thrown
 */
function tryOrDegradePerformance<T>(fn: () => Promise<T> | T, waitForInitialization = true): Promise<T> {
    const initialization = waitForInitialization ? initPromise : Promise.resolve();
    return initialization
        .then(() => fn())
        .catch((error: unknown) => {
            if (shouldDegradeOn(error)) {
                degradePerformance(error);
            }
            return Promise.reject(error);
        });
}

/**
 * Folds the queued writes into one ordered list where a `set` or `remove` drops the earlier operations of its key.
 */
function collapseOperations(writes: QueuedWrite[]): StorageWriteOperation[] {
    const operationsByKey = new Map<OnyxKey, StorageWriteOperation[]>();
    for (const write of writes) {
        for (const operation of write.operations) {
            const keyOperations = operationsByKey.get(operation.key);
            if (keyOperations && operation.type === 'merge') {
                keyOperations.push(operation);
            } else {
                operationsByKey.set(operation.key, [operation]);
            }
        }
    }
    return Array.from(operationsByKey.values()).flat();
}

/**
 * Sends every queued write to the provider: a single write goes through its own provider method,
 * several go as one `batchWrite`. A failed batch is replayed write by write so each caller gets its own result.
 */
function flushQueuedWrites() {
    if (queuedWrites.length === 0) {
        return;
    }

    const writes = queuedWrites;
    queuedWrites = [];
    queuedKeys.clear();

    const writeOneByOne = () => {
        for (const queuedWrite of writes) {
            tryOrDegradePerformance(queuedWrite.write).then(queuedWrite.resolve, queuedWrite.reject);
        }
    };

    if (writes.length === 1) {
        writeOneByOne();
        return;
    }

    const operations = collapseOperations(writes);
    tryOrDegradePerformance(() => {
        const promise = provider.batchWrite(operations);

        if (!shouldKeepInstancesSync) {
            return promise;
        }

        return promise.then(() => {
            const keys = Array.from(new Set(operations.map((operation) => operation.key)));
            if (keys.length === 1) {
                InstanceSync.setItem(keys[0]);
                return;
            }
            InstanceSync.multiSet(keys);
        });
    }).then(
        () => {
            for (const queuedWrite of writes) {
                queuedWrite.resolve();
            }
        },
        (error: unknown) => {
            Logger.logInfo(`Batched storage write failed, replaying ${writes.length} writes one by one. Error: ${error instanceof Error ? error.message : String(error)}`);
            writeOneByOne();
        },
    );
}

/**
 * Queues a write and flushes the queue once per task, so the writes of one `Onyx.update` reach the provider together.
 */
function enqueueWrite(operations: StorageWriteOperation[], write: () => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
        queuedWrites.push({operations, write, resolve, reject});
        for (const operation of operations) {
            queuedKeys.add(operation.key);
        }

        if (isFlushScheduled) {
            return;
        }
        isFlushScheduled = true;
        scheduleWriteFlush(() => {
            isFlushScheduled = false;
            flushQueuedWrites();
        });
    });
}

/**
 * Reads must see the writes issued before them, so a read of a queued key sends the queue to the provider first.
 */
function flushBeforeRead(keys?: OnyxKey[]) {
    if (queuedKeys.size === 0 || (keys && !keys.some((key) => queuedKeys.has(key)))) {
        return;
    }
    flushQueuedWrites();
}

const storage: Storage = {
    /**
     * Returns the storage provider currently in use
     */
    getStorageProvider() {
        return provider;
    },

    degradeToMemoryOnly: (error) => degradePerformance(error instanceof Error ? error : new Error(String(error))),

    /**
     * Classifies a write error using the platform provider's own classifier. Synchronous and pure —
     * never wrapped in tryOrDegradePerformance.
     */
    classifyError: (error) => classifyStorageError(error),

    /**
     * Initializes all providers in the list of storage providers
     * and enables fallback providers if necessary
     *
     * The rejection is consumed here: an unconsumed one would fire the app's global unhandled-rejection handler.
     */
    init() {
        tryOrDegradePerformance(provider.init, false).then(finishInitalization, (error: unknown) => {
            finishInitalization();
            if (!shouldDegradeOn(error)) {
                Logger.logAlert(`Storage initialization failed. Original error: ${error instanceof Error ? error.message : String(error)}`);
            }
        });
    },

    /**
     * Get the value of a given key or return `null` if it's not available
     */
    getItem: (key) => {
        flushBeforeRead([key]);
        return tryOrDegradePerformance(() => provider.getItem(key));
    },

    /**
     * Get multiple key-value pairs for the give array of keys in a batch
     */
    multiGet: (keys) => {
        flushBeforeRead(keys);
        return tryOrDegradePerformance(() => provider.multiGet(keys));
    },

    /**
     * Sets the value for a given key. The only requirement is that the value should be serializable to JSON string
     */
    setItem: (key, value) =>
        enqueueWrite([{type: 'set', key, value}], () => {
            const promise = provider.setItem(key, value);

            if (shouldKeepInstancesSync) {
                return promise.then(() => InstanceSync.setItem(key));
            }

            return promise;
        }),

    /**
     * Stores multiple key-value pairs in a batch
     */
    multiSet: (pairs) =>
        enqueueWrite(
            pairs.map(([key, value]) => ({type: 'set', key, value})),
            () => {
                const promise = provider.multiSet(pairs);

                if (shouldKeepInstancesSync) {
                    return promise.then(() => InstanceSync.multiSet(pairs.map((pair) => pair[0])));
                }

                return promise;
            },
        ),

    /**
     * Merging an existing value with a new one
     */
    mergeItem: (key, change, replaceNullPatches) =>
        enqueueWrite([{type: 'merge', key, change, replaceNullPatches}], () => {
            const promise = provider.mergeItem(key, change, replaceNullPatches);

            if (shouldKeepInstancesSync) {
                return promise.then(() => InstanceSync.mergeItem(key));
            }

            return promise;
        }),

    /**
     * Multiple merging of existing and new values in a batch
     * This function also removes all nested null values from an object.
     */
    multiMerge: (pairs) =>
        enqueueWrite(
            pairs.map(([key, change, replaceNullPatches]) => ({type: 'merge', key, change, replaceNullPatches})),
            () => {
                const promise = provider.multiMerge(pairs);

                if (shouldKeepInstancesSync) {
                    return promise.then(() => InstanceSync.multiMerge(pairs.map((pair) => pair[0])));
                }

                return promise;
            },
        ),

    /**
     * Removes given key and its value
     */
    removeItem: (key) =>
        enqueueWrite([{type: 'remove', key}], () => {
            const promise = provider.removeItem(key);

            if (shouldKeepInstancesSync) {
                return promise.then(() => InstanceSync.removeItem(key));
            }

            return promise;
        }),

    /**
     * Remove given keys and their values
     */
    removeItems: (keys) =>
        enqueueWrite(
            keys.map((key) => ({type: 'remove', key})),
            () => {
                const promise = provider.removeItems(keys);

                if (shouldKeepInstancesSync) {
                    return promise.then(() => InstanceSync.removeItems(keys));
                }

                return promise;
            },
        ),

    /**
     * Clears everything
     */
    clear: () => {
        flushQueuedWrites();
        return tryOrDegradePerformance(() => {
            if (shouldKeepInstancesSync) {
                return InstanceSync.clear(() => provider.clear());
            }

            return provider.clear();
        });
    },

    /**
     * Returns all available keys
     */
    getAllKeys: () => {
        flushBeforeRead();
        return tryOrDegradePerformance(() => provider.getAllKeys());
    },

    /**
     * Returns all key-value pairs from storage in a single batch operation
     */
    getAll: () => {
        flushBeforeRead();
        return tryOrDegradePerformance(() => provider.getAll());
    },

    /**
     * Gets the total bytes of the store
     */
    getDatabaseSize: () => tryOrDegradePerformance(() => provider.getDatabaseSize()),

    /**
     * @param onStorageKeysChanged - Storage synchronization mechanism keeping all opened tabs in sync (web only)
     */
    keepInstancesSync(onStorageKeysChanged) {
        // If InstanceSync shouldn't be used, it means we're on a native platform and we don't need to keep instances in sync
        if (!InstanceSync.shouldBeUsed) return;

        shouldKeepInstancesSync = true;
        InstanceSync.init((pairs: StorageKeyValuePair[]) => {
            if (provider === MemoryOnlyProvider) {
                return;
            }
            onStorageKeysChanged(pairs);
        }, this);
    },
};

export default storage;
