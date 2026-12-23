import type {OnyxKey, OnyxUpdate} from '../../lib/types';
import Onyx from '../../lib';
import Storage from '../../lib/storage';

const ONYX_KEYS = {COLLECTION: {ANIMALS: 'animals_', SNAPSHOT: 'snapshot_'}};
const cat = `${ONYX_KEYS.COLLECTION.ANIMALS}cat`;
const dog = `${ONYX_KEYS.COLLECTION.ANIMALS}dog`;
const snapshot = `${ONYX_KEYS.COLLECTION.SNAPSHOT}1`;
const clearEntry: OnyxUpdate<OnyxKey> = {onyxMethod: Onyx.METHOD.CLEAR, key: cat};
const setCat = {onyxMethod: Onyx.METHOD.SET, key: cat, value: {name: 'Kitty', avatarURL: 'url'}} as OnyxUpdate<OnyxKey>;
const setSnapshot = (value: unknown) => ({onyxMethod: Onyx.METHOD.SET, key: snapshot, value}) as OnyxUpdate<OnyxKey>;

describe('snapshot updates around a clear', () => {
    beforeAll(() => Onyx.init({keys: ONYX_KEYS}));

    beforeEach(async () => {
        // Given a snapshot that holds the cat
        await Onyx.clear();
        await Onyx.set(cat, {name: 'Fluffy'});
        await Onyx.set(snapshot, {search: {count: 1}, data: {[cat]: {name: 'Fluffy'}}});
    });

    it('does not recreate a cleared snapshot when the same update batch also clears Onyx', async () => {
        // When one batch updates the cat and clears Onyx, like a CloseAccount response
        await Onyx.update([setCat, clearEntry]);

        // Then the snapshot stays cleared instead of coming back as data without its search info
        expect(await Onyx.get(snapshot)).toBeUndefined();
        expect(await Storage.getItem(snapshot)).toBeNull();
        // And the batch's own update still lands after the clear
        expect(await Onyx.get(cat)).toEqual({name: 'Kitty', avatarURL: 'url'});
    });

    it('does not merge the old snapshot shape into a snapshot written while the clear runs', async () => {
        // When a clearing batch updates the cat while another update replaces the snapshot with one that only holds the dog
        const replacement = {search: {count: 2}, data: {[dog]: {name: 'Rex'}}};
        await Promise.all([Onyx.update([setCat, clearEntry]), Onyx.update([setSnapshot(replacement)])]);

        // Then the replacement keeps only its own data, because the cat was never part of it
        expect(await Onyx.get(snapshot)).toEqual(replacement);
    });
});
