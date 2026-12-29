import {measureAsyncFunction} from 'reassure';
import IDBKeyValProvider from '../../lib/storage/providers/IDBKeyValProvider';
import MemoryOnlyProvider from '../../lib/storage/providers/MemoryOnlyProvider';
import type {StorageKeyValuePair} from '../../lib/storage/providers/types';
import {getRandomReportActions} from '../utils/collections/reportActions';

const records: StorageKeyValuePair[] = Object.entries(getRandomReportActions('reportAction_', 1000));
const smallChanges: StorageKeyValuePair[] = records.map(([key]) => [key, {pendingAction: 'update'}]);
const noOpChanges: StorageKeyValuePair[] = structuredClone(records);

describe.each([
    {name: 'IndexedDB', provider: IDBKeyValProvider},
    {name: 'MemoryOnly', provider: MemoryOnlyProvider},
])('$name storage merge', ({provider}) => {
    beforeAll(() => provider.init());

    const seedRecords = async () => {
        await provider.clear();
        await provider.multiSet(records);
    };

    test('small changes across 1k stored objects', async () => {
        await measureAsyncFunction(() => provider.multiMerge(smallChanges), {beforeEach: seedRecords});
    });

    test('deep-equal updates across 1k stored objects', async () => {
        await measureAsyncFunction(() => provider.multiMerge(noOpChanges), {beforeEach: seedRecords});
    });
});
