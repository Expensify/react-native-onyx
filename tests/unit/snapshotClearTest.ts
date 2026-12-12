import type {OnyxKey, OnyxUpdate} from '../../lib/types';
import Onyx from '../../lib';
import waitForPromisesToResolve from '../utils/waitForPromisesToResolve';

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

    it('does not merge the old snapshot shape into a snapshot written while the clear runs', async () => {
        // When a clearing batch updates the cat while another update replaces the snapshot with one that only holds the dog
        const replacement = {search: {count: 2}, data: {[dog]: {name: 'Rex'}}};
        await Promise.all([Onyx.update([setCat, clearEntry]), Onyx.update([setSnapshot(replacement)])]);
        await waitForPromisesToResolve();

        // Then the replacement keeps only its own data, because the cat was never part of it
        expect(await Onyx.get(snapshot)).toEqual(replacement);
    });

    it('syncs a snapshot written while the clear runs using its own fields', async () => {
        // When the replacement snapshot holds the cat with a different field than the old snapshot did
        await Promise.all([Onyx.update([setCat, clearEntry]), Onyx.update([setSnapshot({search: {count: 2}, data: {[cat]: {avatarURL: 'old'}}})])]);
        await waitForPromisesToResolve();

        // Then only the field the replacement holds is updated, the old snapshot's fields are not added
        expect(await Onyx.get(snapshot)).toEqual({search: {count: 2}, data: {[cat]: {avatarURL: 'url'}}});
    });

    it.each([
        ['the clearing batch runs first', () => [Onyx.update([setCat, clearEntry]), Onyx.update([setCat])]],
        ['the clearing batch runs second', () => [Onyx.update([setCat]), Onyx.update([setCat, clearEntry])]],
        ['a separate clear runs first', () => [Onyx.clear(), Onyx.update([setCat])]],
        ['a separate clear runs second', () => [Onyx.update([setCat]), Onyx.clear()]],
    ])('does not bring a cleared snapshot back when %s', async (_, run) => {
        // When an update of the cat overlaps a clear from another call
        await Promise.all(run());
        await waitForPromisesToResolve();

        // Then the snapshot stays cleared instead of coming back as data without its search info
        expect(await Onyx.get(snapshot)).toBeUndefined();
    });
});
