/**
 * The InstancesSync object provides data-changed events like the ones that exist
 * when using LocalStorage APIs in the browser. These events are great because multiple tabs can listen for when
 * data changes and then stay up-to-date with everything happening in Onyx.
 */
import * as Logger from '../../Logger';
import type {OnyxKey} from '../../types';
import NoopProvider from '../providers/NoopProvider';
import type {StorageKeyList, OnStorageKeysChanged, OnRamOnlyMessage, RamOnlyMessage} from '../providers/types';
import type StorageProvider from '../providers/types';

const SYNC_ONYX = 'SYNC_ONYX';

// localStorage stores values as UTF-16 (~2 bytes/char). The per-origin quota isn't fixed by the spec —
// it's user-agent dependent and commonly ~5MB — so we keep each SYNC_ONYX payload conservatively small
// (and pair it with a try/catch in emitSyncEvent). This way a large key batch (e.g. Onyx.clear() on a
// heavy account, or a bulk import) is split across several events instead of throwing QuotaExceededError.
// See https://developer.mozilla.org/en-US/docs/Web/API/Web_Storage_API/Using_the_Web_Storage_API
const MAX_SYNC_PAYLOAD_LENGTH = 1_000_000;

const RAM_ONLY_CHANNEL_NAME = 'onyx-ram-only-sync';

// RAM-only values travel over a BroadcastChannel, which has no ordering with storage events. A marker key in the
// storage event stream records where each message was sent, so a tab applies it after the persisted writes before it.
const RAM_ONLY_MARKER_PREFIX = '__onyx_ram_only_sync__:';

// How long a message and its marker wait for each other before giving up on the missing half.
const RAM_ONLY_MESSAGE_TIMEOUT_MS = 1000;

type RamOnlyChannelPayload = {id: string; message: RamOnlyMessage};

/**
 * Parses the SYNC_ONYX storage event value.
 * The payload is a JSON array of the changed keys (a batch). It falls back to treating the raw
 * value as a single key for backwards compatibility with the previous one-key-per-event format.
 */
function parseSyncOnyxStorageEventValue(value: string): StorageKeyList {
    let onyxKeys: StorageKeyList;
    try {
        const parsed = JSON.parse(value) as StorageKeyList | string;
        onyxKeys = Array.isArray(parsed) ? parsed : [value];
    } catch {
        onyxKeys = [value];
    }

    return onyxKeys;
}

/**
 * Emit a single SYNC_ONYX storage event. Wrapped so a failed cross-tab signal
 * degrades gracefully — other tabs simply miss this update until their next organic sync/reload — instead
 * of throwing an uncaught rejection in the writing tab.
 */
function emitSyncEvent(value: string) {
    try {
        global.localStorage.setItem(SYNC_ONYX, value);
        global.localStorage.removeItem(SYNC_ONYX);
    } catch (error) {
        Logger.logAlert(`[InstanceSync] Failed to raise storage sync event: ${error}`);
    }
}

/**
 * Raise cross-tab event(s) for a batch of changed keys. Sending keys together (instead of one event per
 * key) preserves the write's batch boundary across tabs, so the receiving tab notifies collection
 * subscribers once for the whole batch — matching the local mergeCollection behavior — instead of
 * re-delivering the whole collection once per member (O(N^2), which can crash the tab). Large batches are
 * chunked so no single payload approaches the localStorage quota.
 */
function raiseStorageSyncManyKeysEvent(onyxKeys: StorageKeyList) {
    if (onyxKeys.length === 0) {
        return;
    }

    let chunk: StorageKeyList = [];
    let chunkLength = 2; // accounts for the surrounding `[]`
    for (const onyxKey of onyxKeys) {
        const keyLength = onyxKey.length + 3; // quotes + comma separator
        if (chunk.length > 0 && chunkLength + keyLength > MAX_SYNC_PAYLOAD_LENGTH) {
            emitSyncEvent(JSON.stringify(chunk));
            chunk = [];
            chunkLength = 2;
        }
        chunk.push(onyxKey);
        chunkLength += keyLength;
    }
    if (chunk.length > 0) {
        emitSyncEvent(JSON.stringify(chunk));
    }
}

/**
 * Raise an event through `localStorage` to let other tabs know a single key changed.
 *
 * This intentionally emits the raw key (the legacy, pre-batching format) rather than a JSON array, so a
 * tab still running the previous bundle during a deploy keeps receiving single-key updates (a new message,
 * a pin, a rename, etc.). Only multi-key writes use the batched JSON-array format; the receiver here
 * understands both. The mixed-version gap is therefore limited to bulk collection writes, which resolve on reload.
 */
function raiseStorageSyncEvent(onyxKey: OnyxKey) {
    emitSyncEvent(onyxKey);
}

let storage = NoopProvider;

const instanceID = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
let ramOnlyMessageCount = 0;
let ramOnlyChannel: BroadcastChannel | null = null;

function isRamOnlyMarker(key: OnyxKey): boolean {
    return key.startsWith(RAM_ONLY_MARKER_PREFIX);
}

/**
 * Send a RAM-only change to other tabs. The caller must wait until the persisted writes it depends on are
 * stored first, so their storage events are raised before this message's marker.
 */
function sendRamOnlyMessage(message: RamOnlyMessage) {
    if (!ramOnlyChannel) {
        return;
    }

    const id = `${instanceID}:${ramOnlyMessageCount++}`;
    try {
        ramOnlyChannel.postMessage({id, message} satisfies RamOnlyChannelPayload);
    } catch (error) {
        Logger.logAlert(`[InstanceSync] Failed to send RAM-only update: ${String(error)}`);
        return;
    }
    raiseStorageSyncEvent(`${RAM_ONLY_MARKER_PREFIX}${id}`);
}

const InstanceSync = {
    shouldBeUsed: true,
    /**
     * @param {Function} onStorageKeysChanged Storage synchronization mechanism keeping all opened tabs in sync
     */
    init: (onStorageKeysChanged: OnStorageKeysChanged, store: StorageProvider<unknown>, onRamOnlyMessage?: OnRamOnlyMessage) => {
        storage = store;

        const receivedMessages = new Map<string, RamOnlyMessage>();
        const markersInOrder: string[] = [];
        const appliedWithoutMarker = new Set<string>();
        // Markers whose storage event arrived but which still wait behind earlier reads.
        const markersBehindReads = new Set<string>();
        let headMarkerTimeout: ReturnType<typeof setTimeout> | null = null;

        // Applies messages in the order their markers came through the storage events.
        const applyReadyMessages = () => {
            if (headMarkerTimeout) {
                clearTimeout(headMarkerTimeout);
                headMarkerTimeout = null;
            }
            while (markersInOrder.length > 0) {
                const id = markersInOrder[0];
                if (appliedWithoutMarker.delete(id)) {
                    markersInOrder.shift();
                    continue;
                }
                const message = receivedMessages.get(id);
                if (!message) {
                    headMarkerTimeout = setTimeout(() => {
                        if (markersInOrder[0] === id) {
                            markersInOrder.shift();
                        }
                        applyReadyMessages();
                    }, RAM_ONLY_MESSAGE_TIMEOUT_MS);
                    return;
                }
                markersInOrder.shift();
                receivedMessages.delete(id);
                onRamOnlyMessage?.(message);
            }
        };

        if (onRamOnlyMessage && typeof BroadcastChannel !== 'undefined') {
            ramOnlyChannel = new BroadcastChannel(RAM_ONLY_CHANNEL_NAME);
            ramOnlyChannel.onmessage = (event: MessageEvent<RamOnlyChannelPayload>) => {
                const {id, message} = event.data;
                receivedMessages.set(id, message);
                applyReadyMessages();

                // A lost marker would hold the message forever, so apply it late rather than never.
                setTimeout(() => {
                    if (!receivedMessages.has(id) || markersInOrder.includes(id) || markersBehindReads.has(id)) {
                        return;
                    }
                    receivedMessages.delete(id);
                    appliedWithoutMarker.add(id);
                    onRamOnlyMessage(message);

                    // A marker that never arrives would otherwise leave its id here for the life of the tab.
                    setTimeout(() => appliedWithoutMarker.delete(id), RAM_ONLY_MESSAGE_TIMEOUT_MS);
                }, RAM_ONLY_MESSAGE_TIMEOUT_MS);
            };
        }

        // Batches are applied in the order they were received, so a marker never overtakes an earlier read.
        let applyQueue: Promise<void> = Promise.resolve();

        // Coalesce storage events into one dispatch per tick: a per-key sender would otherwise re-run
        // the whole notification pipeline once per key and can flood the receiving tab into unresponsiveness.
        let pendingSyncKeys: Set<OnyxKey> | null = null;

        // This listener will only be triggered by events coming from other tabs
        global.addEventListener('storage', (event) => {
            // Ignore events that don't originate from the SYNC_ONYX logic
            if (event.key !== SYNC_ONYX || !event.newValue) {
                return;
            }

            const onyxKeys = parseSyncOnyxStorageEventValue(event.newValue);

            if (pendingSyncKeys) {
                for (const onyxKey of onyxKeys) {
                    pendingSyncKeys.add(onyxKey);
                }
                return;
            }

            pendingSyncKeys = new Set(onyxKeys);
            setTimeout(() => {
                const batch = Array.from(pendingSyncKeys ?? []);
                pendingSyncKeys = null;

                const markers: string[] = [];
                const keys: StorageKeyList = [];
                for (const key of batch) {
                    if (isRamOnlyMarker(key)) {
                        const marker = key.slice(RAM_ONLY_MARKER_PREFIX.length);
                        markers.push(marker);
                        markersBehindReads.add(marker);
                    } else {
                        keys.push(key);
                    }
                }

                const read = keys.length > 0 ? storage.multiGet(keys) : Promise.resolve([]);
                applyQueue = applyQueue
                    .then(() => read)
                    .then(
                        (pairs) => {
                            if (keys.length > 0) {
                                onStorageKeysChanged(pairs);
                            }
                        },
                        (error) => Logger.logAlert(`[InstanceSync] Failed to read keys changed in another tab: ${error}`),
                    )
                    .then(() => {
                        if (markers.length === 0) {
                            return;
                        }
                        for (const marker of markers) {
                            markersBehindReads.delete(marker);
                        }
                        markersInOrder.push(...markers);
                        applyReadyMessages();
                    });
            }, 0);
        });
    },
    setItem: raiseStorageSyncEvent,
    removeItem: raiseStorageSyncEvent,
    removeItems: raiseStorageSyncManyKeysEvent,
    multiMerge: raiseStorageSyncManyKeysEvent,
    multiSet: raiseStorageSyncManyKeysEvent,
    mergeItem: raiseStorageSyncEvent,
    sendRamOnlyMessage,
    clear: (clearImplementation: () => void) => {
        let allKeys: StorageKeyList;

        // The keys must be retrieved before storage is cleared or else the list of keys would be empty
        return storage
            .getAllKeys()
            .then((keys: StorageKeyList) => {
                allKeys = keys;
            })
            .then(() => clearImplementation())
            .then(() => {
                // Now that storage is cleared, the storage sync event can happen which is a more atomic action
                // for other browser tabs
                raiseStorageSyncManyKeysEvent(allKeys);
            });
    },
};

export default InstanceSync;
