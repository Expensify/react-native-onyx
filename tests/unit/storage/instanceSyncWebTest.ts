import InstanceSync from '../../../lib/storage/InstanceSync/index.web';
import type StorageProvider from '../../../lib/storage/providers/types';
import type {OnRamOnlyMessage, OnStorageKeysChanged, RamOnlyMessage} from '../../../lib/storage/providers/types';
import waitForPromisesToResolve from '../../utils/waitForPromisesToResolve';

const SYNC_ONYX = 'SYNC_ONYX';

// Mirrors MAX_SYNC_PAYLOAD_LENGTH in lib/storage/InstanceSync/index.web.ts (not exported).
const MAX_SYNC_PAYLOAD_LENGTH = 1_000_000;

class FakeBroadcastChannel {
    static instances: FakeBroadcastChannel[] = [];

    onmessage: ((event: {data: unknown}) => void) | null = null;

    postMessage = jest.fn<void, [{id: string; message: RamOnlyMessage}]>();

    constructor() {
        FakeBroadcastChannel.instances.push(this);
    }
}

type StorageEventHandler = (event: {key: string | null; newValue: string | null}) => void;

/** Starts InstanceSync on a fake storage provider and returns its storage event listener. */
function initInstanceSync(onStorageKeysChanged: OnStorageKeysChanged, multiGet: jest.Mock, onRamOnlyMessage?: OnRamOnlyMessage): StorageEventHandler {
    const addEventListenerSpy = jest.spyOn(global, 'addEventListener').mockImplementation(() => undefined);
    InstanceSync.init(onStorageKeysChanged, {multiGet} as unknown as StorageProvider<unknown>, onRamOnlyMessage);

    const storageCall = addEventListenerSpy.mock.calls.find(([type]) => type === 'storage');
    return storageCall?.[1] as unknown as StorageEventHandler;
}

/** Returns the SYNC_ONYX payloads written to localStorage, in write order. */
function getSyncPayloads(setItemSpy: jest.SpyInstance): string[] {
    return setItemSpy.mock.calls.filter(([key]) => key === SYNC_ONYX).map(([, value]) => value as string);
}

describe('InstanceSync (web)', () => {
    let setItemSpy: jest.SpyInstance;

    beforeEach(() => {
        setItemSpy = jest.spyOn(Storage.prototype, 'setItem');
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('event payload chunking', () => {
        it('emits a single event when the batch fits within the payload limit', () => {
            const keys = ['test_1', 'test_2', 'test_3'];
            InstanceSync.multiSet(keys);

            const payloads = getSyncPayloads(setItemSpy);
            expect(payloads).toHaveLength(1);
            expect(JSON.parse(payloads[0])).toEqual(keys);
        });

        it('splits a batch larger than the payload limit into multiple events without losing keys', () => {
            // Three keys of ~400k chars each: the first two fit in one payload, the third starts a new one.
            const keys = [1, 2, 3].map((i) => `test_${i}_${'x'.repeat(400_000)}`);
            InstanceSync.multiSet(keys);

            const payloads = getSyncPayloads(setItemSpy);
            expect(payloads).toHaveLength(2);
            for (const payload of payloads) {
                expect(payload.length).toBeLessThanOrEqual(MAX_SYNC_PAYLOAD_LENGTH);
            }

            // All keys must arrive, in order, with no duplicates.
            const receivedKeys = payloads.flatMap((payload) => JSON.parse(payload) as string[]);
            expect(receivedKeys).toEqual(keys);
        });

        it('emits an oversized single key as its own event instead of dropping it', () => {
            const hugeKey = `test_huge_${'x'.repeat(MAX_SYNC_PAYLOAD_LENGTH + 1000)}`;
            InstanceSync.multiSet([hugeKey]);

            const payloads = getSyncPayloads(setItemSpy);
            expect(payloads).toHaveLength(1);
            expect(JSON.parse(payloads[0])).toEqual([hugeKey]);
        });

        it('emits no event for an empty batch', () => {
            InstanceSync.multiSet([]);

            expect(getSyncPayloads(setItemSpy)).toHaveLength(0);
        });
    });

    describe('storage event parsing', () => {
        let onStorageKeysChanged: jest.Mock;
        let multiGet: jest.Mock;
        let storageEventHandler: StorageEventHandler;

        beforeEach(() => {
            onStorageKeysChanged = jest.fn();
            multiGet = jest.fn((keys: string[]) => Promise.resolve(keys.map((key) => [key, `value_of_${key}`])));

            storageEventHandler = initInstanceSync(onStorageKeysChanged, multiGet);
            expect(storageEventHandler).toBeDefined();
        });

        it('parses a JSON-array payload as a batch of keys', async () => {
            storageEventHandler({key: SYNC_ONYX, newValue: JSON.stringify(['test_1', 'test_2'])});
            await waitForPromisesToResolve();

            expect(multiGet).toHaveBeenCalledWith(['test_1', 'test_2']);
            expect(onStorageKeysChanged).toHaveBeenCalledWith([
                ['test_1', 'value_of_test_1'],
                ['test_2', 'value_of_test_2'],
            ]);
        });

        it('treats a legacy raw-key payload as a single key for backwards compatibility', async () => {
            storageEventHandler({key: SYNC_ONYX, newValue: 'test_1'});
            await waitForPromisesToResolve();

            expect(multiGet).toHaveBeenCalledWith(['test_1']);
            expect(onStorageKeysChanged).toHaveBeenCalledWith([['test_1', 'value_of_test_1']]);
        });

        it('treats a raw key that parses as non-array JSON as a single key', async () => {
            // A key like "123" is valid JSON but not an array; the raw string must be kept as the key.
            storageEventHandler({key: SYNC_ONYX, newValue: '123'});
            await waitForPromisesToResolve();

            expect(multiGet).toHaveBeenCalledWith(['123']);
        });

        it('coalesces a burst of storage events into one multiGet and one dispatch', async () => {
            // A tab running an older bundle emits one event per key; the burst must collapse into one batch.
            storageEventHandler({key: SYNC_ONYX, newValue: 'test_1'});
            storageEventHandler({key: SYNC_ONYX, newValue: JSON.stringify(['test_2', 'test_3'])});
            storageEventHandler({key: SYNC_ONYX, newValue: 'test_2'});
            await waitForPromisesToResolve();

            expect(multiGet).toHaveBeenCalledTimes(1);
            expect(multiGet).toHaveBeenCalledWith(['test_1', 'test_2', 'test_3']);
            expect(onStorageKeysChanged).toHaveBeenCalledTimes(1);
            expect(onStorageKeysChanged).toHaveBeenCalledWith([
                ['test_1', 'value_of_test_1'],
                ['test_2', 'value_of_test_2'],
                ['test_3', 'value_of_test_3'],
            ]);
        });

        it('dispatches separate batches for separate bursts', async () => {
            storageEventHandler({key: SYNC_ONYX, newValue: 'test_1'});
            await waitForPromisesToResolve();
            storageEventHandler({key: SYNC_ONYX, newValue: 'test_2'});
            await waitForPromisesToResolve();

            expect(multiGet).toHaveBeenCalledTimes(2);
            expect(multiGet).toHaveBeenNthCalledWith(1, ['test_1']);
            expect(multiGet).toHaveBeenNthCalledWith(2, ['test_2']);
        });

        it('ignores storage events that are not SYNC_ONYX', async () => {
            storageEventHandler({key: 'someOtherKey', newValue: 'test_1'});
            storageEventHandler({key: SYNC_ONYX, newValue: null});
            await waitForPromisesToResolve();

            expect(multiGet).not.toHaveBeenCalled();
            expect(onStorageKeysChanged).not.toHaveBeenCalled();
        });
    });

    describe('RAM-only messages', () => {
        const message: RamOnlyMessage = {type: 'set', pairs: [['ramOnlyKey', {secret: 'value'}]]};

        let onStorageKeysChanged: jest.Mock;
        let onRamOnlyMessage: jest.Mock;
        let resolveRead: () => void;
        let storageEventHandler: StorageEventHandler;
        let channel: FakeBroadcastChannel;
        let originalBroadcastChannel: unknown;

        beforeEach(() => {
            originalBroadcastChannel = Reflect.get(global, 'BroadcastChannel');
            Reflect.set(global, 'BroadcastChannel', FakeBroadcastChannel);
            FakeBroadcastChannel.instances = [];

            onStorageKeysChanged = jest.fn();
            onRamOnlyMessage = jest.fn();
            const multiGet = jest.fn(
                (keys: string[]) =>
                    new Promise((resolve) => {
                        resolveRead = () => resolve(keys.map((key) => [key, `value_of_${key}`]));
                    }),
            );

            storageEventHandler = initInstanceSync(onStorageKeysChanged, multiGet, onRamOnlyMessage);
            channel = FakeBroadcastChannel.instances[0];
        });

        afterEach(() => {
            Reflect.set(global, 'BroadcastChannel', originalBroadcastChannel);
        });

        it('sends the value over the channel and only a marker through localStorage', () => {
            // When a RAM-only message is sent
            InstanceSync.sendRamOnlyMessage(message);

            // Then the value goes over the channel, and localStorage never sees it
            expect(channel.postMessage.mock.calls[0][0].message).toEqual(message);
            const payloads = getSyncPayloads(setItemSpy);
            expect(payloads).toHaveLength(1);
            expect(payloads[0]).not.toContain('secret');
        });

        it('applies a message only after the persisted keys raised before its marker are read and applied', async () => {
            // Given another tab that wrote a persisted key and then a RAM-only key, whose message arrives before any storage event
            InstanceSync.sendRamOnlyMessage(message);
            const {id} = channel.postMessage.mock.calls[0][0];
            const marker = getSyncPayloads(setItemSpy)[0];
            channel.onmessage?.({data: {id, message}});

            // When the storage events for the persisted key and the marker arrive, and the persisted read is still in flight
            storageEventHandler({key: SYNC_ONYX, newValue: 'persistedKey'});
            storageEventHandler({key: SYNC_ONYX, newValue: marker});
            await waitForPromisesToResolve();

            // Then the RAM-only message waits for the read, because applying it first would let subscribers see the new
            // RAM-only value next to the old persisted value
            expect(onRamOnlyMessage).not.toHaveBeenCalled();

            resolveRead();
            await waitForPromisesToResolve();

            expect(onStorageKeysChanged).toHaveBeenCalledWith([['persistedKey', 'value_of_persistedKey']]);
            expect(onRamOnlyMessage).toHaveBeenCalledWith(message);
            expect(onStorageKeysChanged.mock.invocationCallOrder[0]).toBeLessThan(onRamOnlyMessage.mock.invocationCallOrder[0]);
        });

        it('keeps a message behind a persisted read that takes longer than the lost-marker timeout', async () => {
            // Given a message and its marker that both arrived, with the persisted key raised before the marker still being read
            InstanceSync.sendRamOnlyMessage(message);
            const {id} = channel.postMessage.mock.calls[0][0];
            const marker = getSyncPayloads(setItemSpy)[0];
            channel.onmessage?.({data: {id, message}});
            storageEventHandler({key: SYNC_ONYX, newValue: 'persistedKey'});
            storageEventHandler({key: SYNC_ONYX, newValue: marker});

            // When the read outlasts the timeout that covers a lost marker
            await new Promise((resolve) => {
                setTimeout(resolve, 1100);
            });

            // Then the message still waits, because its marker was not lost, only queued behind the read
            expect(onRamOnlyMessage).not.toHaveBeenCalled();

            resolveRead();
            await waitForPromisesToResolve();
            expect(onStorageKeysChanged.mock.invocationCallOrder[0]).toBeLessThan(onRamOnlyMessage.mock.invocationCallOrder[0]);
        });

        it('applies a message whose marker was lost after the timeout, and only once if the marker arrives late', async () => {
            jest.useFakeTimers();
            try {
                // Given a message that arrived without its marker
                InstanceSync.sendRamOnlyMessage(message);
                const {id} = channel.postMessage.mock.calls[0][0];
                const marker = getSyncPayloads(setItemSpy)[0];
                channel.onmessage?.({data: {id, message}});

                // When the marker is still missing just before the timeout, the message is held, because the marker may only be late
                jest.advanceTimersByTime(999);
                expect(onRamOnlyMessage).not.toHaveBeenCalled();

                // Then it is applied once the timeout passes, because a lost marker must not hold the value forever
                jest.advanceTimersByTime(1);
                expect(onRamOnlyMessage).toHaveBeenCalledTimes(1);
                expect(onRamOnlyMessage).toHaveBeenCalledWith(message);

                // When the marker arrives after all
                storageEventHandler({key: SYNC_ONYX, newValue: marker});
                await jest.advanceTimersByTimeAsync(0);

                // Then the message is not applied a second time
                expect(onRamOnlyMessage).toHaveBeenCalledTimes(1);

                // When the next message and its marker arrive
                const nextMessage: RamOnlyMessage = {type: 'set', pairs: [['ramOnlyKey', {secret: 'next'}]]};
                InstanceSync.sendRamOnlyMessage(nextMessage);
                const {id: nextID} = channel.postMessage.mock.calls[1][0];
                channel.onmessage?.({data: {id: nextID, message: nextMessage}});
                storageEventHandler({key: SYNC_ONYX, newValue: getSyncPayloads(setItemSpy)[1]});
                await jest.advanceTimersByTimeAsync(0);

                // Then it is applied right away, because the late marker is known to be handled and does not hold the queue for the timeout
                expect(onRamOnlyMessage).toHaveBeenCalledTimes(2);
                expect(onRamOnlyMessage).toHaveBeenLastCalledWith(nextMessage);
            } finally {
                jest.useRealTimers();
            }
        });

        it('applies a message whose marker arrived first as soon as the message arrives', async () => {
            // Given a marker that reached this tab before its message
            InstanceSync.sendRamOnlyMessage(message);
            const {id} = channel.postMessage.mock.calls[0][0];
            storageEventHandler({key: SYNC_ONYX, newValue: getSyncPayloads(setItemSpy)[0]});
            await waitForPromisesToResolve();
            expect(onRamOnlyMessage).not.toHaveBeenCalled();

            // When the message arrives
            channel.onmessage?.({data: {id, message}});

            // Then it is applied right away
            expect(onRamOnlyMessage).toHaveBeenCalledWith(message);
        });

        it('applies messages in the order their markers arrived', async () => {
            // Given two messages whose markers arrived in order, but whose values arrive in reverse order
            const secondMessage: RamOnlyMessage = {type: 'clear', keysToPreserve: []};
            InstanceSync.sendRamOnlyMessage(message);
            InstanceSync.sendRamOnlyMessage(secondMessage);
            const [first, second] = channel.postMessage.mock.calls.map(([payload]) => payload);
            const [firstMarker, secondMarker] = getSyncPayloads(setItemSpy);
            storageEventHandler({key: SYNC_ONYX, newValue: firstMarker});
            storageEventHandler({key: SYNC_ONYX, newValue: secondMarker});
            await waitForPromisesToResolve();

            // When the second value arrives before the first
            channel.onmessage?.({data: {id: second.id, message: secondMessage}});
            expect(onRamOnlyMessage).not.toHaveBeenCalled();
            channel.onmessage?.({data: {id: first.id, message}});

            // Then both are applied in the order they were sent
            expect(onRamOnlyMessage).toHaveBeenNthCalledWith(1, message);
            expect(onRamOnlyMessage).toHaveBeenNthCalledWith(2, secondMessage);
        });
    });
});
