import Onyx from '../../lib';
import {clearOnyxUtilsInternals, resetDeferredInitTask} from '../../lib/OnyxUtils';
import Storage from '../../lib/storage';
import type {OnRamOnlyMessage} from '../../lib/storage/providers/types';
import waitForPromisesToResolve from '../utils/waitForPromisesToResolve';

const ONYX_KEYS = {
    PERSISTED_KEY: 'persistedKey',
    RAM_ONLY_KEY: 'ramOnlyKey',
    OTHER_RAM_ONLY_KEY: 'otherRamOnlyKey',
    RAM_ONLY_WITH_DEFAULT: 'ramOnlyWithDefault',
    TAB_LOCAL_KEY: 'tabLocalKey',
    COLLECTION: {
        RAM_ONLY: 'ramOnlyCollection_',
        TAB_LOCAL: 'tabLocalCollection_',
    },
};

const sendRamOnlyMessage = jest.mocked(Storage.sendRamOnlyMessage);

const INIT_OPTIONS = {
    keys: ONYX_KEYS,
    initialKeyStates: {[ONYX_KEYS.RAM_ONLY_WITH_DEFAULT]: false},
    ramOnlyKeys: [
        ONYX_KEYS.RAM_ONLY_KEY,
        ONYX_KEYS.OTHER_RAM_ONLY_KEY,
        ONYX_KEYS.RAM_ONLY_WITH_DEFAULT,
        ONYX_KEYS.TAB_LOCAL_KEY,
        ONYX_KEYS.COLLECTION.RAM_ONLY,
        ONYX_KEYS.COLLECTION.TAB_LOCAL,
    ],
    ramOnlyKeysExcludedFromSync: [ONYX_KEYS.TAB_LOCAL_KEY, ONYX_KEYS.COLLECTION.TAB_LOCAL],
    shouldSyncMultipleInstances: true,
};

function getReceiver(): OnRamOnlyMessage {
    const onRamOnlyMessage = jest.mocked(Storage).keepInstancesSync?.mock.calls.at(-1)?.[1];
    if (!onRamOnlyMessage) {
        throw new Error('Onyx did not register a receiver for RAM-only messages');
    }
    return onRamOnlyMessage;
}

describe('RAM-only keys sync across tabs', () => {
    beforeEach(async () => {
        Onyx.init(INIT_OPTIONS);
        await waitForPromisesToResolve();
        sendRamOnlyMessage.mockClear();
    });

    afterEach(async () => {
        await Onyx.clear();
        clearOnyxUtilsInternals();
        jest.clearAllMocks();
    });

    it('sends a RAM-only change to other tabs without writing it to storage', async () => {
        // When a RAM-only key and a RAM-only collection member change
        await Onyx.set(ONYX_KEYS.RAM_ONLY_KEY, 'value');
        await Onyx.merge(`${ONYX_KEYS.COLLECTION.RAM_ONLY}1`, {id: 1});
        await waitForPromisesToResolve();

        // Then other tabs get the values, and storage still has neither of them
        expect(sendRamOnlyMessage).toHaveBeenCalledWith({type: 'set', pairs: [[ONYX_KEYS.RAM_ONLY_KEY, 'value']]});
        expect(sendRamOnlyMessage).toHaveBeenCalledWith({type: 'set', pairs: [[`${ONYX_KEYS.COLLECTION.RAM_ONLY}1`, {id: 1}]]});
        expect(await Storage.getAllKeys()).toEqual([]);
    });

    it('holds a RAM-only change until the persisted writes made before it are stored', async () => {
        // Given a persisted write that is still being stored
        let finishStorageWrite: () => void = () => undefined;
        jest.mocked(Storage.setItem).mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finishStorageWrite = resolve;
                }),
        );
        Onyx.set(ONYX_KEYS.PERSISTED_KEY, 'completed');

        // When a RAM-only key changes right after it
        Onyx.set(ONYX_KEYS.RAM_ONLY_KEY, true);
        await waitForPromisesToResolve();

        // Then the change is held, since another tab must not read the new RAM-only value next to the old persisted value
        expect(sendRamOnlyMessage).not.toHaveBeenCalled();

        finishStorageWrite();
        await waitForPromisesToResolve();
        expect(sendRamOnlyMessage).toHaveBeenCalledWith({type: 'set', pairs: [[ONYX_KEYS.RAM_ONLY_KEY, true]]});
    });

    it('keeps excluded keys in the tab that wrote them', async () => {
        // When an excluded key and an excluded collection member change
        await Onyx.set(ONYX_KEYS.TAB_LOCAL_KEY, true);
        await Onyx.set(`${ONYX_KEYS.COLLECTION.TAB_LOCAL}1`, {id: 1});
        await waitForPromisesToResolve();

        // Then nothing is sent
        expect(sendRamOnlyMessage).not.toHaveBeenCalled();
    });

    it('applies a change from another tab without sending it back', async () => {
        // Given a subscriber to a RAM-only key
        const callback = jest.fn();
        const connection = Onyx.connect({key: ONYX_KEYS.RAM_ONLY_KEY, callback});
        await waitForPromisesToResolve();

        // When another tab sends a value for it, along with keys this tab must not take from a message
        getReceiver()({
            type: 'set',
            pairs: [
                [ONYX_KEYS.RAM_ONLY_KEY, 'fromOtherTab'],
                [ONYX_KEYS.PERSISTED_KEY, 'fromOtherTab'],
                [ONYX_KEYS.TAB_LOCAL_KEY, 'fromOtherTab'],
            ],
        });
        await waitForPromisesToResolve();

        // Then only the synced RAM-only key is applied, and it is not echoed back to other tabs
        expect(callback).toHaveBeenLastCalledWith('fromOtherTab', ONYX_KEYS.RAM_ONLY_KEY);
        expect(await Onyx.get(ONYX_KEYS.PERSISTED_KEY)).toBeUndefined();
        expect(await Onyx.get(ONYX_KEYS.TAB_LOCAL_KEY)).toBeUndefined();
        expect(sendRamOnlyMessage).not.toHaveBeenCalled();
        connection.unsubscribe();
    });

    it('sends one clear message instead of one change per reset key', async () => {
        // Given RAM-only keys with values
        await Onyx.set(ONYX_KEYS.RAM_ONLY_KEY, 'value');
        await Onyx.set(ONYX_KEYS.RAM_ONLY_WITH_DEFAULT, true);
        await waitForPromisesToResolve();
        sendRamOnlyMessage.mockClear();

        // When Onyx is cleared
        await Onyx.clear([ONYX_KEYS.PERSISTED_KEY]);
        await waitForPromisesToResolve();

        // Then other tabs get a single clear message
        expect(sendRamOnlyMessage).toHaveBeenCalledTimes(1);
        expect(sendRamOnlyMessage).toHaveBeenCalledWith({type: 'clear', keysToPreserve: [ONYX_KEYS.PERSISTED_KEY]});
    });

    it('resets every RAM-only key, excluded ones too, when another tab clears', async () => {
        // Given RAM-only values in this tab, one of them preserved by the clear
        await Onyx.set(ONYX_KEYS.RAM_ONLY_KEY, 'value');
        await Onyx.set(ONYX_KEYS.RAM_ONLY_WITH_DEFAULT, true);
        await Onyx.set(ONYX_KEYS.TAB_LOCAL_KEY, 'value');
        await Onyx.set(`${ONYX_KEYS.COLLECTION.RAM_ONLY}1`, {id: 1});
        await waitForPromisesToResolve();
        sendRamOnlyMessage.mockClear();

        // When another tab clears Onyx, e.g. on sign-out
        getReceiver()({type: 'clear', keysToPreserve: [ONYX_KEYS.RAM_ONLY_KEY]});
        await waitForPromisesToResolve();

        // Then this tab drops the old session's RAM-only data too, keeping preserved keys and defaults
        expect(await Onyx.get(ONYX_KEYS.RAM_ONLY_KEY)).toBe('value');
        expect(await Onyx.get(ONYX_KEYS.RAM_ONLY_WITH_DEFAULT)).toBe(false);
        expect(await Onyx.get(ONYX_KEYS.TAB_LOCAL_KEY)).toBeFalsy();
        expect(await Onyx.get(`${ONYX_KEYS.COLLECTION.RAM_ONLY}1`)).toBeFalsy();
        expect(sendRamOnlyMessage).not.toHaveBeenCalled();
    });

    it('holds a RAM-only change until the persisted keys written in the same call are stored', async () => {
        // Given storage that is still writing
        let finishStorageWrite: () => void = () => undefined;
        jest.mocked(Storage.multiSet).mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finishStorageWrite = resolve;
                }),
        );

        // When one call writes a persisted key and a RAM-only key
        Onyx.multiSet({[ONYX_KEYS.PERSISTED_KEY]: 'completed', [ONYX_KEYS.RAM_ONLY_KEY]: true});
        await waitForPromisesToResolve();

        // Then the change is held, because the write notifies its subscribers before it counts as in flight
        expect(sendRamOnlyMessage).not.toHaveBeenCalled();

        finishStorageWrite();
        await waitForPromisesToResolve();
        expect(sendRamOnlyMessage).toHaveBeenCalledWith({type: 'set', pairs: [[ONYX_KEYS.RAM_ONLY_KEY, true]]});
    });

    it('sends a value written during a clear again after the clear message', async () => {
        // Given a clear that is still removing keys from storage
        await Onyx.set(ONYX_KEYS.RAM_ONLY_KEY, 'old');
        await waitForPromisesToResolve();
        sendRamOnlyMessage.mockClear();
        let finishRemoval: () => void = () => undefined;
        jest.mocked(Storage.removeItems).mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finishRemoval = resolve;
                }),
        );
        const clearPromise = Onyx.clear();
        await waitForPromisesToResolve();

        // When a RAM-only key is written before the clear finishes, e.g. by a sign-in that overlaps a sign-out
        Onyx.set(ONYX_KEYS.RAM_ONLY_KEY, 'new');
        await waitForPromisesToResolve();
        finishRemoval();
        await clearPromise;
        await waitForPromisesToResolve();

        // Then the value is the last thing other tabs get, since the clear message resets it there while this tab keeps it
        expect(await Onyx.get(ONYX_KEYS.RAM_ONLY_KEY)).toBe('new');
        const messages = sendRamOnlyMessage.mock.calls.map(([message]) => message);
        expect(messages.at(-1)).toEqual({type: 'set', pairs: [[ONYX_KEYS.RAM_ONLY_KEY, 'new']]});
        expect(messages.findIndex((message) => message.type === 'clear')).toBeLessThan(messages.length - 1);
    });

    it('sends a write that a subscriber makes while a change from another tab is applied', async () => {
        // Given a subscriber that writes another RAM-only key when its key changes
        const connection = Onyx.connect({
            key: ONYX_KEYS.RAM_ONLY_KEY,
            callback: (value: unknown) => {
                if (value !== 'fromOtherTab') {
                    return;
                }
                Onyx.set(ONYX_KEYS.OTHER_RAM_ONLY_KEY, 'reaction');
            },
        });
        await waitForPromisesToResolve();
        sendRamOnlyMessage.mockClear();

        // When another tab changes the key
        getReceiver()({type: 'set', pairs: [[ONYX_KEYS.RAM_ONLY_KEY, 'fromOtherTab']]});
        await waitForPromisesToResolve();

        // Then the subscriber's own write reaches other tabs, and the change that came from them is still not echoed
        expect(sendRamOnlyMessage).toHaveBeenCalledTimes(1);
        expect(sendRamOnlyMessage).toHaveBeenCalledWith({type: 'set', pairs: [[ONYX_KEYS.OTHER_RAM_ONLY_KEY, 'reaction']]});
        connection.unsubscribe();
    });

    it('applies a change that arrives while Onyx is still initializing after the default key states', async () => {
        // Given a tab that has just started initializing
        await Onyx.clear();
        clearOnyxUtilsInternals();
        resetDeferredInitTask();
        Onyx.init(INIT_OPTIONS);

        // When another tab changes a RAM-only key that has a default
        getReceiver()({type: 'set', pairs: [[ONYX_KEYS.RAM_ONLY_WITH_DEFAULT, true]]});
        await waitForPromisesToResolve();

        // Then the change is kept, because the default would otherwise overwrite it and no tab sends it again
        expect(await Onyx.get(ONYX_KEYS.RAM_ONLY_WITH_DEFAULT)).toBe(true);
    });
});
