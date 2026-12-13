import type * as Timers from 'timers';
import type * as NitroSQLiteMock from 'react-native-nitro-sqlite/mock';
import {measureAsyncFunction} from 'reassure';
import type {OnyxUpdate} from '../../lib';
import Onyx from '../../lib';
import type * as OnyxMergeNativeModule from '../../lib/OnyxMerge/index.native';
import type * as NativePlatformModule from '../../lib/storage/platforms/index.native';

// `jestSetup.js` mocks the storage layer; these tests measure the real one on SQLite.
jest.unmock('../../lib/storage');
// Node rounds a zero timeout up to 1 ms. Devices and browsers flush right after the current task, as setImmediate does here.
jest.mock('../../lib/storage/scheduleWriteFlush', () => ({
    __esModule: true,
    default: (callback: () => void) => jest.requireActual<typeof Timers>('timers').setImmediate(callback),
}));
jest.mock('../../lib/storage/platforms', () => jest.requireActual<typeof NativePlatformModule>('../../lib/storage/platforms/index.native'));
jest.mock('../../lib/OnyxMerge', () => jest.requireActual<typeof OnyxMergeNativeModule>('../../lib/OnyxMerge/index.native'));
jest.mock('react-native-nitro-sqlite', () => jest.requireActual<typeof NitroSQLiteMock>('react-native-nitro-sqlite/mock'));

const {resetAllDatabases} = jest.requireActual<typeof NitroSQLiteMock>('react-native-nitro-sqlite/mock');

const COLLECTION_COUNT = 9;
const COLLECTIONS = Array.from({length: COLLECTION_COUNT}, (_, index) => `storageWrites${index}_`);
const ONYXKEYS = {
    COLLECTION: Object.fromEntries(COLLECTIONS.map((collectionKey) => [collectionKey, collectionKey])),
};

const createValue = (id: number) => ({id, name: `name ${id}`, amount: id * 100, nested: {created: '2026-12-02', tags: ['a', 'b', 'c']}});

const existingValues = Object.fromEntries(COLLECTIONS.flatMap((collectionKey) => Array.from({length: 10}, (_, id) => [`${collectionKey}${id}`, createValue(id)])));

// The shape of an expense submit: 54 operations spread over 9 collections.
const expenseSubmitUpdate = COLLECTIONS.flatMap((collectionKey) => [
    {onyxMethod: Onyx.METHOD.MERGE, key: `${collectionKey}0`, value: {amount: 1}},
    {onyxMethod: Onyx.METHOD.MERGE, key: `${collectionKey}1`, value: {nested: {created: '2026-12-03'}}},
    {onyxMethod: Onyx.METHOD.MERGE, key: `${collectionKey}2`, value: {name: 'renamed'}},
    {onyxMethod: Onyx.METHOD.SET, key: `${collectionKey}100`, value: createValue(100)},
    {onyxMethod: Onyx.METHOD.SET, key: `${collectionKey}101`, value: createValue(101)},
    {
        onyxMethod: Onyx.METHOD.MERGE_COLLECTION,
        key: collectionKey,
        value: {[`${collectionKey}3`]: {amount: 3}, [`${collectionKey}4`]: {amount: 4}, [`${collectionKey}200`]: createValue(200)},
    },
]) as Array<OnyxUpdate<string>>;

// The shape of a Pusher update: a few merges over two collections.
const pusherUpdate = [
    {onyxMethod: Onyx.METHOD.MERGE, key: `${COLLECTIONS[0]}0`, value: {amount: 1}},
    {onyxMethod: Onyx.METHOD.MERGE, key: `${COLLECTIONS[0]}1`, value: {amount: 2}},
    {onyxMethod: Onyx.METHOD.MERGE, key: `${COLLECTIONS[1]}0`, value: {name: 'renamed'}},
    {onyxMethod: Onyx.METHOD.SET, key: `${COLLECTIONS[1]}100`, value: createValue(100)},
] as Array<OnyxUpdate<string>>;

const resetStorage = async () => {
    await Onyx.clear();
    await Onyx.multiSet(existingValues);
};

describe('storage writes on SQLite', () => {
    beforeAll(async () => {
        Onyx.init({keys: ONYXKEYS, shouldSyncMultipleInstances: false, enableDevTools: false});
        await resetStorage();
    });

    afterAll(async () => {
        await Onyx.clear();
        resetAllDatabases();
    });

    test('one Onyx.update with 54 operations over 9 collections', async () => {
        await measureAsyncFunction(() => Onyx.update(expenseSubmitUpdate), {afterEach: resetStorage});
    });

    test('one Onyx.update with 4 operations over 2 collections', async () => {
        await measureAsyncFunction(() => Onyx.update(pusherUpdate), {afterEach: resetStorage});
    });

    test('90 Onyx.merge calls on different keys in one task', async () => {
        await measureAsyncFunction(() => Promise.all(Object.keys(existingValues).map((key) => Onyx.merge(key, {amount: 1}))), {afterEach: resetStorage});
    });

    test('90 Onyx.set calls on different keys in one task', async () => {
        await measureAsyncFunction(() => Promise.all(Object.keys(existingValues).map((key) => Onyx.set(key, createValue(500)))), {afterEach: resetStorage});
    });
});
