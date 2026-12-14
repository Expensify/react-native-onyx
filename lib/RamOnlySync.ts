import cache from './OnyxCache';
import OnyxKeys from './OnyxKeys';
import PendingWrites from './PendingWrites';
import Storage from './storage';
import type {RamOnlyMessage} from './storage/providers/types';
import type {OnyxKey, OnyxValue} from './types';

let isEnabled = false;
let keysExcludedFromSync = new Set<OnyxKey>();
let isSendingPaused = false;

let queuedKeys = new Set<OnyxKey>();
let writesToWaitFor = new Set<Promise<unknown>>();
let sendQueue: Promise<void> = Promise.resolve();

function setKeysExcludedFromSync(keys: Set<OnyxKey>): void {
    keysExcludedFromSync = keys;
}

function setIsEnabled(enabled: boolean): void {
    isEnabled = enabled;
}

function isExcludedFromSync(key: OnyxKey): boolean {
    return keysExcludedFromSync.has(key) || keysExcludedFromSync.has(OnyxKeys.getCollectionKey(key) ?? '');
}

function shouldSyncKey(key: OnyxKey): boolean {
    return OnyxKeys.isRamOnlyKey(key) && !isExcludedFromSync(key);
}

/**
 * Sends the message once every write in flight now has been stored. Another tab could otherwise
 * see a RAM-only value before the persisted values it was written together with.
 */
function sendAfterPendingWrites(pendingWrites: Iterable<Promise<unknown>>, message: () => RamOnlyMessage): void {
    const writes = [...pendingWrites].map((pendingWrite) => pendingWrite.catch(() => undefined));
    sendQueue = sendQueue.then(() => Promise.all(writes)).then(() => Storage.sendRamOnlyMessage(message()));
}

function flushQueuedKeys(): void {
    const pairs = [...queuedKeys].map((key): [OnyxKey, OnyxValue<OnyxKey>] => [key, cache.get(key) ?? null]);
    const pendingWrites = writesToWaitFor;
    queuedKeys = new Set();
    writesToWaitFor = new Set();
    sendAfterPendingWrites(pendingWrites, () => ({type: 'set', pairs}));
}

/**
 * Called for every key whose subscribers are notified. RAM-only keys that are not excluded are sent
 * to other tabs, batched per microtask.
 */
function queueChangedKeys(keys: OnyxKey[]): void {
    if (!isEnabled || isSendingPaused) {
        return;
    }

    const keysToSync = keys.filter(shouldSyncKey);
    if (keysToSync.length === 0) {
        return;
    }

    if (queuedKeys.size === 0) {
        Promise.resolve().then(flushQueuedKeys);
    }
    for (const key of keysToSync) {
        queuedKeys.add(key);
    }
    for (const pendingWrite of PendingWrites.getAllPendingWrites()) {
        writesToWaitFor.add(pendingWrite);
    }
}

function sendClear(keysToPreserve: OnyxKey[]): void {
    if (!isEnabled) {
        return;
    }
    sendAfterPendingWrites(PendingWrites.getAllPendingWrites(), () => ({type: 'clear', keysToPreserve}));
}

/**
 * Runs `callback` without sending the RAM-only keys it notifies, e.g. while applying another tab's message.
 */
function withoutSending(callback: () => void): void {
    const wasPaused = isSendingPaused;
    isSendingPaused = true;
    try {
        callback();
    } finally {
        isSendingPaused = wasPaused;
    }
}

function reset(): void {
    queuedKeys = new Set();
    writesToWaitFor = new Set();
    sendQueue = Promise.resolve();
    isSendingPaused = false;
}

export default {
    setKeysExcludedFromSync,
    setIsEnabled,
    shouldSyncKey,
    queueChangedKeys,
    sendClear,
    withoutSending,
    reset,
};
