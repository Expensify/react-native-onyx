import {act} from '@testing-library/react-native';

import type {OnyxCollection} from '../../lib';

import Onyx, {filterCollection} from '../../lib';
import cache from '../../lib/OnyxCache';
import waitForPromisesToResolve from '../utils/waitForPromisesToResolve';

type Item = {id: number; active: boolean; owner?: string};

const ONYXKEYS = {
    COLLECTION: {
        ITEM: 'item_',
    },
};

const COLLECTION = ONYXKEYS.COLLECTION.ITEM;
const ITEM_1 = `${COLLECTION}1`;
const ITEM_2 = `${COLLECTION}2`;
const ITEM_3 = `${COLLECTION}3`;

Onyx.init({keys: ONYXKEYS});

beforeEach(() => Onyx.clear());

function getItems(): OnyxCollection<Item> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the test collection holds only items
    return cache.getState(COLLECTION) as OnyxCollection<Item>;
}

async function setItems(items: Record<string, Item>) {
    await Onyx.mergeCollection(COLLECTION, items);
    await waitForPromisesToResolve();
}

const isActive = (item: Item) => item.active;

describe('filterCollection', () => {
    it('should list the members that pass, in collection order', async () => {
        // Given three items where the middle one is inactive
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: false}, [ITEM_3]: {id: 3, active: true}});

        // When the collection is filtered
        const list = filterCollection(getItems(), isActive);

        // Then the active items are listed in order, in a frozen array
        expect(list.map((item) => item.id)).toEqual([1, 3]);
        expect(Object.isFrozen(list)).toBe(true);
    });

    it('should check again only the member whose reference changed', async () => {
        // Given a filtered collection of three items
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: true}, [ITEM_3]: {id: 3, active: true}});
        const predicate = jest.fn(isActive);
        filterCollection(getItems(), predicate);
        predicate.mockClear();

        // When one listed item changes
        await act(async () => Onyx.merge(ITEM_2, {id: 20}));
        const list = filterCollection(getItems(), predicate);

        // Then only that item was checked, and the list holds its new version in the same place
        expect(predicate).toHaveBeenCalledTimes(1);
        expect(list.map((item) => item.id)).toEqual([1, 20, 3]);
    });

    it('should return the same array to every caller of one snapshot', async () => {
        // Given a collection snapshot
        await setItems({[ITEM_1]: {id: 1, active: true}});

        // When two callers filter it
        const first = filterCollection(getItems(), isActive);
        const second = filterCollection(getItems(), isActive);

        // Then they get the same array
        expect(second).toBe(first);
    });

    it('should return the previous array when a member outside the list changes', async () => {
        // Given a list that leaves out item 2
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: false}});
        const before = filterCollection(getItems(), isActive);

        // When item 2 changes but stays inactive
        await act(async () => Onyx.merge(ITEM_2, {id: 20}));
        const after = filterCollection(getItems(), isActive);

        // Then the list keeps its reference
        expect(after).toBe(before);
    });

    it('should keep collection order when a member starts passing', async () => {
        // Given a list that leaves out the middle item
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: false}, [ITEM_3]: {id: 3, active: true}});
        filterCollection(getItems(), isActive);

        // When the middle item becomes active
        await act(async () => Onyx.merge(ITEM_2, {active: true}));
        const list = filterCollection(getItems(), isActive);

        // Then it is listed between the other two
        expect(list.map((item) => item.id)).toEqual([1, 2, 3]);
    });

    it('should drop a member that stops passing or is removed', async () => {
        // Given three listed items
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: true}, [ITEM_3]: {id: 3, active: true}});
        filterCollection(getItems(), isActive);

        // When one item becomes inactive and another is removed
        await act(async () => Onyx.merge(ITEM_1, {active: false}));
        await act(async () => Onyx.set(ITEM_3, null));
        const list = filterCollection(getItems(), isActive);

        // Then only the remaining active item is listed
        expect(list.map((item) => item.id)).toEqual([2]);
    });

    it('should follow collection order when a member is removed and added again before the next read', async () => {
        // Given three listed items
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: true}, [ITEM_3]: {id: 3, active: true}});
        filterCollection(getItems(), isActive);

        // When the first item is removed and set again in the same tick, which moves it to the end of the collection
        await act(async () => {
            Onyx.set(ITEM_1, null);
            await Onyx.set(ITEM_1, {id: 1, active: true});
        });
        const list = filterCollection(getItems(), isActive);

        // Then the list has the collection's new order, as a first call on this snapshot would give
        expect(list.map((item) => item.id)).toEqual([2, 3, 1]);
    });

    it('should keep separate lists for different params', async () => {
        // Given items owned by two users
        await setItems({[ITEM_1]: {id: 1, active: true, owner: 'a'}, [ITEM_2]: {id: 2, active: true, owner: 'b'}});
        const isOwnedBy = (item: Item, memberKey: string, owner: string) => item.owner === owner;

        // When the same predicate runs with each owner
        const ownedByA = filterCollection(getItems(), isOwnedBy, 'a');
        const ownedByB = filterCollection(getItems(), isOwnedBy, 'b');

        // Then each owner gets its own list
        expect(ownedByA.map((item) => item.id)).toEqual([1]);
        expect(ownedByB.map((item) => item.id)).toEqual([2]);
    });

    it('should filter a collection that is not frozen in full on every call', () => {
        // Given a plain object that its owner can still change
        const items: Record<string, Item> = {[ITEM_1]: {id: 1, active: true}};
        const predicate = jest.fn(isActive);

        // When it is filtered twice
        filterCollection(items, predicate);
        filterCollection(items, predicate);

        // Then nothing was cached
        expect(predicate).toHaveBeenCalledTimes(2);
    });

    it('should return a frozen array for a collection that is not frozen', () => {
        // Given a plain object that its owner can still change
        const items: Record<string, Item> = {[ITEM_1]: {id: 1, active: true}};

        // When it is filtered
        const list = filterCollection(items, isActive);

        // Then the array is frozen like the cached ones, so no caller can change a list that others may hold
        expect(Object.isFrozen(list)).toBe(true);
    });

    it('should return one frozen empty array for a missing or fully filtered collection', async () => {
        // Given a collection where nothing passes
        await setItems({[ITEM_1]: {id: 1, active: false}});

        // When the collection is missing and when nothing passes
        const fromMissing = filterCollection(undefined, isActive);
        const fromFiltered = filterCollection(getItems(), isActive);

        // Then both give the same frozen empty array
        expect(fromMissing).toBe(fromFiltered);
        expect(fromMissing).toEqual([]);
    });
});
