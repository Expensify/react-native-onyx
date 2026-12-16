import cache from './OnyxCache';
import OnyxKeys from './OnyxKeys';
import PendingWrites from './PendingWrites';
import Storage from './storage';
import type {RamOnlyMessage} from './storage/providers/types';
import type {OnyxKey, OnyxValue} from './types';

let isEnabled = false;
let keysExcludedFromSync = new Set<OnyxKey>();
let keysNotToSend: Set<OnyxKey> | null = null;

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
    // A write notifies its subscribers before it is registered as pending, so the write that queued these keys is only visible now.
    const pendingWrites = new Set([...writesToWaitFor, ...PendingWrites.getAllPendingWrites()]);
    queuedKeys = new Set();
    writesToWaitFor = new Set();
    sendAfterPendingWrites(pendingWrites, () => ({type: 'set', pairs}));
}

/**
 * Called for every key whose subscribers are notified. RAM-only keys that are not excluded are sent
 * to other tabs, batched per microtask.
 */
function queueChangedKeys(keys: OnyxKey[]): void {
    if (!isEnabled) {
        return;
    }

    // Only the first notification of a key is the one being applied. A later one is a write made by a subscriber, which other tabs need.
    const keysToSync = keys.filter((key) => shouldSyncKey(key) && !keysNotToSend?.delete(key));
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
 * Sends the current value of `keys` to other tabs, e.g. after a clear message that reset them there.
 */
function sendKeys(keys: OnyxKey[]): void {
    queueChangedKeys(keys);
}

/**
 * Runs `callback` without sending its notifications of `keys`, e.g. while applying another tab's message.
 */
function withoutSending(keys: OnyxKey[], callback: () => void): void {
    const previousKeysNotToSend = keysNotToSend;
    keysNotToSend = new Set(keys);
    try {
        callback();
    } finally {
        keysNotToSend = previousKeysNotToSend;
    }
}

function reset(): void {
    queuedKeys = new Set();
    writesToWaitFor = new Set();
    sendQueue = Promise.resolve();
    keysNotToSend = null;
}

export default {
    setKeysExcludedFromSync,
    setIsEnabled,
    shouldSyncKey,
    queueChangedKeys,
    sendClear,
    sendKeys,
    withoutSending,
    reset,
};
