import Onyx, {createCollectionSelector} from '../../lib';
import type {OnyxCollection, OnyxEntry} from '../../lib';
import cache from '../../lib/OnyxCache';
import waitForPromisesToResolve from '../utils/waitForPromisesToResolve';

type Item = {id: string; owner: string; isArchived?: boolean};

const ONYX_KEYS = {
    COLLECTION: {
        ITEM: 'item_',
    },
};

function createItems(count: number): Readonly<NonNullable<OnyxCollection<Item>>> {
    const items: NonNullable<OnyxCollection<Item>> = {};
    for (let index = 0; index < count; index++) {
        items[`item${index}`] = {id: `${index}`, owner: 'someone@example.com'};
    }
    // Onyx hands out frozen snapshots, and only those are cached
    return Object.freeze(items);
}

function hasAnyTrueMemberResult(memberResults: ReadonlyMap<string, boolean>): boolean {
    return [...memberResults.values()].some(Boolean);
}

function createOwnsAnySelector() {
    const selectMember = jest.fn((item: OnyxEntry<Item>, login: string) => item?.owner === login);
    const combine = jest.fn(hasAnyTrueMemberResult);
    return {selectMember, combine, selector: createCollectionSelector({selectMember, combine})};
}

function createArchivedMapSelector() {
    const selectMember = jest.fn((item: OnyxEntry<Item>) => !!item?.isArchived);
    const combine = jest.fn((isArchivedByKey: ReadonlyMap<string, boolean>) => Object.fromEntries(isArchivedByKey));
    return {selectMember, combine, selector: createCollectionSelector({selectMember, combine})};
}

function isItem(value: unknown): value is Item {
    return typeof value === 'object' && value !== null && 'owner' in value;
}

/** Onyx snapshots in these tests are untyped, so this selector checks each member's shape */
function createOnyxOwnsAnySelector() {
    const selectMember = jest.fn((member: unknown, login: string) => isItem(member) && member.owner === login);
    return {selectMember, selector: createCollectionSelector({selectMember, combine: hasAnyTrueMemberResult})};
}

function getItemSnapshot() {
    return cache.getCollectionData(ONYX_KEYS.COLLECTION.ITEM);
}

describe('createCollectionSelector', () => {
    beforeAll(() => Onyx.init({keys: ONYX_KEYS}));

    afterEach(() => Onyx.clear());

    it('should rerun selectMember only for members a write replaced', () => {
        // Given a selector that has seen a 100-member collection
        const {selectMember, selector} = createOwnsAnySelector();
        const items = createItems(100);
        selector(items, 'me@example.com');
        selectMember.mockClear();

        // When one member gets a new reference, as Onyx does on a write
        const next = Object.freeze({...items, item5: {id: '5', owner: 'me@example.com'}});
        const result = selector(next, 'me@example.com');

        // Then only that member is checked again and the result reflects it
        expect(selectMember).toHaveBeenCalledTimes(1);
        expect(result).toBe(true);
    });

    it('should skip combine and keep the result when no member part changed', () => {
        // Given an archived map built from a collection
        const {combine, selector} = createArchivedMapSelector();
        const items = createItems(10);
        const first = selector(items);

        // When a write changes a member without touching its archived flag
        const second = selector(Object.freeze({...items, item3: {id: '3', owner: 'other@example.com'}}));

        // Then the map is not rebuilt and keeps its reference
        expect(combine).toHaveBeenCalledTimes(1);
        expect(second).toBe(first);
    });

    it('should handle added and removed members', () => {
        // Given an archived map built from two members
        const {selector} = createArchivedMapSelector();
        selector(Object.freeze({itemA: {id: 'a', owner: 'x'}, itemB: {id: 'b', owner: 'x'}}));

        // When one member is removed and an archived one is added
        const result = selector(Object.freeze({itemA: {id: 'a', owner: 'x'}, itemC: {id: 'c', owner: 'x', isArchived: true}}));

        // Then the result holds exactly the current members
        expect(result).toEqual({itemA: false, itemC: true});
    });

    it('should hand combine the members in snapshot order after a member is removed and added back', () => {
        // Given an archived map built from three members
        const {selector} = createArchivedMapSelector();
        const itemA = {id: 'a', owner: 'x'};
        const itemB = {id: 'b', owner: 'x'};
        const itemC = {id: 'c', owner: 'x'};
        selector(Object.freeze({itemA, itemB, itemC}));

        // When the first member is removed and comes back at the start of a later snapshot
        selector(Object.freeze({itemB, itemC}));
        const result = selector(Object.freeze({itemA: {...itemA}, itemB, itemC}));

        // Then the result follows the snapshot order, the same as a fresh build would
        expect(Object.keys(result)).toEqual(['itemA', 'itemB', 'itemC']);
    });

    it('should treat a missing collection as empty', () => {
        // Given a selector that has seen members
        const {selector} = createArchivedMapSelector();
        selector(createItems(3));

        // When the collection is cleared
        const result = selector(undefined);

        // Then the result is empty
        expect(result).toEqual({});
    });

    it('should keep separate parts per params combination', () => {
        // Given a yes/no selector parametrized by login, which keeps one combination by default
        const {selector} = createOwnsAnySelector();
        const items = Object.freeze({itemA: {id: 'a', owner: 'me@example.com'}});

        // When it is called with two logins in turn
        const forMe = selector(items, 'me@example.com');
        const forOther = selector(items, 'other@example.com');

        // Then each login gets its own answer
        expect(forMe).toBe(true);
        expect(forOther).toBe(false);
        expect(selector(items, 'me@example.com')).toBe(true);
    });

    it('should not cache a collection that is not frozen', () => {
        // Given a collection its owner can still change after the call, unlike an Onyx snapshot
        const {selectMember, selector} = createOwnsAnySelector();
        const items: NonNullable<OnyxCollection<Item>> = {itemA: {id: 'a', owner: 'me@example.com'}};
        selector(items, 'me@example.com');

        // When it is changed in place and read again
        items.itemA = {id: 'a', owner: 'other@example.com'};
        const result = selector(items, 'me@example.com');

        // Then it is checked again instead of serving a stale answer
        expect(selectMember).toHaveBeenCalledTimes(2);
        expect(result).toBe(false);
    });

    it('should check only the written members of an Onyx snapshot', async () => {
        // Given a selector that has seen an Onyx collection snapshot
        const {selectMember, selector} = createOnyxOwnsAnySelector();
        await Onyx.mergeCollection(ONYX_KEYS.COLLECTION.ITEM, {
            item_1: {id: '1', owner: 'someone@example.com'},
            item_2: {id: '2', owner: 'someone@example.com'},
            item_3: {id: '3', owner: 'someone@example.com'},
        });
        const previousSnapshot = getItemSnapshot();
        selector(previousSnapshot, 'me@example.com');
        selectMember.mockClear();

        // When one member is written and another removed
        await Onyx.multiSet({item_2: {id: '2', owner: 'me@example.com'}, item_3: null});
        await waitForPromisesToResolve();
        const snapshot = getItemSnapshot();
        const result = selector(snapshot, 'me@example.com');

        // Then Onyx recorded both changes against the snapshot the selector saw, and only the written member is checked
        expect(cache.getCollectionSnapshotChanges(snapshot)).toEqual({previous: previousSnapshot, changedKeys: ['item_2', 'item_3']});
        expect(selectMember).toHaveBeenCalledTimes(1);
        expect(result).toBe(true);
    });

    it('should keep a change record only for the newest snapshot of a collection', async () => {
        // Given a collection that went through two writes
        await Onyx.set('item_1', {id: '1', owner: 'someone@example.com'});
        await Onyx.set('item_2', {id: '2', owner: 'someone@example.com'});
        const second = getItemSnapshot();

        // When a third write lands
        await Onyx.set('item_1', {id: '1', owner: 'me@example.com'});
        const third = getItemSnapshot();

        // Then only the newest snapshot links back, so older snapshots are not kept alive by a chain
        expect(cache.getCollectionSnapshotChanges(second)).toBeUndefined();
        expect(cache.getCollectionSnapshotChanges(third)).toEqual({previous: second, changedKeys: ['item_1']});
    });

    it('should recompute after combine threw instead of serving the old result', () => {
        // Given a selector that has seen a collection, whose combine throws once on the next change
        const {combine, selector} = createOwnsAnySelector();
        selector(Object.freeze({itemA: {id: 'a', owner: 'someone@example.com'}}), 'me@example.com');
        combine.mockImplementationOnce(() => {
            throw new Error('combine failed');
        });
        const changed = Object.freeze({itemA: {id: 'a', owner: 'me@example.com'}});

        // When the changed collection is read, throws, and is read again
        expect(() => selector(changed, 'me@example.com')).toThrow('combine failed');
        const result = selector(changed, 'me@example.com');

        // Then the second read returns the answer for the changed collection
        expect(result).toBe(true);
    });

    it('should pass members to combine in snapshot order after a member is removed and added back', () => {
        // Given a selector that has seen three members
        const {combine, selector} = createArchivedMapSelector();
        const itemA = {id: 'a', owner: 'someone@example.com'};
        const itemB = {id: 'b', owner: 'someone@example.com'};
        const itemC = {id: 'c', owner: 'someone@example.com', isArchived: true};
        selector(Object.freeze({itemA, itemB, itemC}));

        // When the middle member is removed and then added back with a change
        selector(Object.freeze({itemA, itemC}));
        selector(Object.freeze({itemA, itemB: {...itemB, isArchived: true}, itemC}));

        // Then combine sees the members in the order of the snapshot, as a fresh build would
        expect([...(combine.mock.lastCall?.[0].keys() ?? [])]).toEqual(['itemA', 'itemB', 'itemC']);
    });
});
