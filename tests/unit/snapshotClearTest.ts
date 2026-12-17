import type {OnyxKey, OnyxUpdate} from '../../lib/types';
import Onyx from '../../lib';
import Storage from '../../lib/storage';
import createDeferredTask from '../../lib/createDeferredTask';
import type DevToolsModule from '../../lib/DevTools';

const ONYX_KEYS = {COLLECTION: {ANIMALS: 'animals_', SNAPSHOT: 'snapshot_'}};
const cat = `${ONYX_KEYS.COLLECTION.ANIMALS}cat`;
const dog = `${ONYX_KEYS.COLLECTION.ANIMALS}dog`;
const snapshot = `${ONYX_KEYS.COLLECTION.SNAPSHOT}1`;
const clearEntry: OnyxUpdate<OnyxKey> = {onyxMethod: Onyx.METHOD.CLEAR, key: cat};
const setCat = {onyxMethod: Onyx.METHOD.SET, key: cat, value: {name: 'Kitty', avatarURL: 'url'}} as OnyxUpdate<OnyxKey>;
const setSnapshot = (value: unknown) => ({onyxMethod: Onyx.METHOD.SET, key: snapshot, value}) as OnyxUpdate<OnyxKey>;
const mergeSnapshot = (value: unknown) => ({onyxMethod: Onyx.METHOD.MERGE, key: snapshot, value}) as OnyxUpdate<OnyxKey>;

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

        // Then the replacement keeps only its own data, because the cat was never part of it
        expect(await Onyx.get(snapshot)).toEqual(replacement);
    });

    it('syncs a snapshot written while the clear runs using its own fields', async () => {
        // When the replacement snapshot holds the cat with a different field than the old snapshot did
        await Promise.all([Onyx.update([setCat, clearEntry]), Onyx.update([setSnapshot({search: {count: 2}, data: {[cat]: {avatarURL: 'old'}}})])]);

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

        // Then the snapshot stays cleared instead of coming back as data without its search info
        expect(await Onyx.get(snapshot)).toBeUndefined();
    });

    it('still syncs snapshots preserved by a separate clear', async () => {
        await Promise.all([Onyx.clear([snapshot]), Onyx.update([setCat])]);

        expect(await Onyx.get(snapshot)).toEqual({search: {count: 1}, data: {[cat]: {name: 'Kitty'}}});
    });

    it('does not reject an unrelated update when a separate clear fails', async () => {
        jest.mocked(Storage.removeItems).mockRejectedValueOnce(new Error('clear failed'));

        await Promise.all([
            expect(Onyx.clear()).rejects.toThrow('clear failed'),
            expect(Onyx.update([{onyxMethod: Onyx.METHOD.SET, key: dog, value: {name: 'Rex'}}])).resolves.toBeUndefined(),
        ]);
    });

    it('keeps a snapshot set after an update that overlaps a separate clear', async () => {
        // When an update of the cat, a clear and a newer snapshot are issued in that order
        const replacement = {search: {count: 1}, data: {[cat]: {name: 'New account'}}};
        await Promise.all([Onyx.update([setCat]), Onyx.clear(), Onyx.update([setSnapshot(replacement)])]);

        // Then the newer snapshot wins, as a set always replaces the snapshot merges queued before it
        expect(await Onyx.get(snapshot)).toEqual(replacement);
    });

    it('does not bring a cleared snapshot back when a second clear follows one that preserved it', async () => {
        // When a clear that keeps the snapshot is followed by a full clear while the cat is updated
        const first = Onyx.clear([snapshot]);
        const second = first.then(() => Onyx.clear());
        await Promise.all([first, second, Onyx.update([setCat])]);

        // Then the full clear removes the snapshot for good
        expect(await Onyx.get(snapshot)).toBeUndefined();
    });

    it.each([
        ['merge', mergeSnapshot({data: {[cat]: {name: 'Server result'}}})],
        ['set', setSnapshot({search: {count: 9}, data: {[cat]: {name: 'Server result'}}})],
    ])('lets an explicit snapshot %s in the batch win over the synced data while a clear keeps the snapshot', async (_, snapshotUpdate) => {
        // When a batch updates the cat and writes the snapshot itself while a clear that keeps the snapshot runs
        await Promise.all([Onyx.clear([snapshot]), Onyx.update([setCat, snapshotUpdate])]);

        // Then the batch's own snapshot value wins, because the synced data is queued before the batch's writes
        expect(await Onyx.get(snapshot)).toMatchObject({data: {[cat]: {name: 'Server result'}}});
    });

    it('does not bring a cleared snapshot back when another update lands between two clears', async () => {
        // When a clear keeps the snapshot, then another update of the cat and a full clear start while the first update is queued
        const first = Onyx.clear([snapshot]);
        const second = first.then(() => Promise.all([Onyx.update([setCat]), Onyx.clear()]));
        await Promise.all([first, second, Onyx.update([setCat])]);

        // Then the full clear removes the snapshot for good, because both syncs are planned from the snapshot they apply to
        expect(await Onyx.get(snapshot)).toBeUndefined();
    });

    it('keeps a snapshot merged while a second clear runs', async () => {
        // When an update of the cat is queued across a full clear, and a fresh snapshot is merged right after a second clear starts
        const fresh = {search: {count: 1}, data: {[cat]: {name: 'New account'}}};
        const first = Onyx.clear();
        const second = first.then(() => Promise.all([Onyx.clear(), Onyx.merge(snapshot, fresh)]));
        await Promise.all([first, second, Onyx.update([setCat])]);

        // Then the fresh snapshot is kept, as Onyx keeps writes issued after a clear starts
        expect(await Onyx.get(snapshot)).toEqual(fresh);
    });

    it('keeps a snapshot removed earlier in the same merge queue removed while a clear runs', async () => {
        // When a clear keeps the snapshot, but the snapshot is merged to null before an update of the cat is queued after it
        await Promise.all([Onyx.clear([snapshot]), Onyx.merge(snapshot, null), Onyx.update([setCat])]);

        // Then the snapshot stays removed, because the sync is planned from the snapshot the null left
        expect(await Onyx.get(snapshot)).toBeUndefined();
    });

    it('syncs a snapshot merged earlier in the same merge queue while a clear runs', async () => {
        // When a fresh snapshot is merged during a full clear, before an update of the cat is queued after it
        await Promise.all([Onyx.clear(), Onyx.merge(snapshot, {search: {count: 2}, data: {[cat]: {name: 'Fresh'}}}), Onyx.update([setCat])]);

        // Then the fresh snapshot gets the cat update, because the sync is planned from the snapshot the fresh merge left
        expect(await Onyx.get(snapshot)).toEqual({search: {count: 2}, data: {[cat]: {name: 'Kitty'}}});
    });

    it('does not copy a pre-clear field into a fresh snapshot merged after the clear starts', async () => {
        // Given the old snapshot only contains name, not avatarURL
        const oldUpdate = {
            onyxMethod: Onyx.METHOD.SET,
            key: cat,
            value: {avatarURL: 'old-account'},
        } as OnyxUpdate<OnyxKey>;

        const fresh = {
            search: {count: 2},
            data: {[cat]: {avatarURL: 'new-account'}},
        };

        // When a fresh snapshot merge is issued after a clear starts
        // but before the previous update dispatches its snapshot sync
        await Promise.all([Onyx.update([oldUpdate]), Onyx.clear(), Onyx.merge(snapshot, fresh)]);

        // Then the old live write was cleared and cannot modify the fresh snapshot
        expect(await Onyx.get(cat)).toBeUndefined();
        expect(await Onyx.get(snapshot)).toEqual(fresh);
        expect(await Storage.getItem(snapshot)).toEqual(fresh);
    });

    it('sends the resolved snapshot delta to DevTools without the source batch', async () => {
        // Given a DevTools observer and an update containing unrelated data
        const devTools = jest.requireActual<{default: typeof DevToolsModule}>('../../lib/DevTools').default;
        const register = jest.spyOn(devTools, 'registerAction');

        const setDog = {
            onyxMethod: Onyx.METHOD.SET,
            key: dog,
            value: {name: 'Unrelated'},
        } as OnyxUpdate<OnyxKey>;

        try {
            // When a snapshot sync is deferred by a preserving clear
            await Promise.all([Onyx.clear([snapshot]), Onyx.update([setCat, setDog])]);

            // Then the snapshot action describes only the delta that was applied
            const action = register.mock.calls.find(([type]) => type === `MERGE/${snapshot}`);

            expect(action).toBeDefined();
            expect(action?.[1]).toEqual({
                data: {[cat]: {name: 'Kitty'}},
            });
        } finally {
            register.mockRestore();
        }
    });

    it('ignores an incompatible queued change when resolving a later snapshot sync', async () => {
        // Given a preserved object snapshot and an incompatible array merge
        const incompatible: Parameters<typeof Onyx.merge>[1] = [];

        // When a valid cat update is queued behind the incompatible change
        await Promise.all([Onyx.clear([snapshot]), Onyx.merge(snapshot, incompatible), Onyx.update([setCat])]);

        // Then rejecting the array must not discard the valid synchronization
        expect(await Onyx.get(snapshot)).toEqual({
            search: {count: 1},
            data: {[cat]: {name: 'Kitty'}},
        });
    });

    it('keeps an explicit snapshot set issued after a separate clear reset the cache', async () => {
        // Given a separate clear that has reset the cache and is still removing keys from storage
        const removeItems = jest.mocked(Storage.removeItems);
        const removeOriginal = removeItems.getMockImplementation();
        const removalStarted = createDeferredTask();
        const releaseRemoval = createDeferredTask();
        removeItems.mockImplementationOnce(async (keys) => {
            removalStarted.resolve();
            await releaseRemoval.promise;
            return removeOriginal?.(keys);
        });
        const clearing = Onyx.clear();
        await removalStarted.promise;

        // When one batch updates the cat and sets the snapshot itself before the clear finishes
        const explicit = {search: {count: 1}, data: {[cat]: {name: 'Explicit'}}};
        const update = Onyx.update([setCat, setSnapshot(explicit)]);
        releaseRemoval.resolve();
        await Promise.all([clearing, update]);

        // Then the batch's own snapshot wins, as the synced data is queued before it
        expect(await Onyx.get(snapshot)).toEqual(explicit);
    });
});
