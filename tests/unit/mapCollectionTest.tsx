import {act, renderHook} from '@testing-library/react-native';

import type {OnyxCollection} from '../../lib';

import Onyx, {mapCollection, useOnyx, useOnyxState} from '../../lib';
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

describe('mapCollection', () => {
    it('should map every member and leave out members mapped to undefined', async () => {
        // Given a collection with one active and one inactive item
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: false}});
        const activeItem = (item: Item) => (item.active ? item : undefined);

        // When it is mapped with a filter-style mapper
        const output = mapCollection(getItems(), activeItem);

        // Then only the active item is kept, under its member key, and the output is frozen
        expect(output).toEqual({[ITEM_1]: {id: 1, active: true}});
        expect(Object.isFrozen(output)).toBe(true);
    });

    it('should map again only the member whose reference changed', async () => {
        // Given a mapped collection of three items
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: true}, [ITEM_3]: {id: 3, active: true}});
        const itemID = jest.fn((item: Item) => item.id);
        mapCollection(getItems(), itemID);
        itemID.mockClear();

        // When one item changes and the new snapshot is mapped
        await act(async () => Onyx.merge(ITEM_2, {id: 20}));
        const output = mapCollection(getItems(), itemID);

        // Then only the changed item ran through the mapper
        expect(itemID).toHaveBeenCalledTimes(1);
        expect(itemID).toHaveBeenCalledWith({id: 20, active: true}, ITEM_2);
        expect(output).toEqual({[ITEM_1]: 1, [ITEM_2]: 20, [ITEM_3]: 3});
    });

    it('should return the same output to every caller of one snapshot', async () => {
        // Given a collection snapshot
        await setItems({[ITEM_1]: {id: 1, active: true}});
        const itemID = jest.fn((item: Item) => item.id);

        // When two callers map the same snapshot
        const first = mapCollection(getItems(), itemID);
        const second = mapCollection(getItems(), itemID);

        // Then the second caller got the first caller's output without mapping anything
        expect(second).toBe(first);
        expect(itemID).toHaveBeenCalledTimes(1);
    });

    it('should return the previous output when a new snapshot maps to the same entries', async () => {
        // Given a filtered collection where item 2 is filtered out
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: false}});
        const activeItem = (item: Item) => (item.active ? item : undefined);
        const before = mapCollection(getItems(), activeItem);

        // When the filtered-out item changes, which gives the collection a new reference
        await act(async () => Onyx.merge(ITEM_2, {id: 20}));
        const after = mapCollection(getItems(), activeItem);

        // Then the output keeps its reference, so consumers compare it with ===
        expect(after).toBe(before);
    });

    it('should keep separate results for different params', async () => {
        // Given items owned by two users
        await setItems({[ITEM_1]: {id: 1, active: true, owner: 'a'}, [ITEM_2]: {id: 2, active: true, owner: 'b'}});
        const ownedBy = (item: Item, _memberKey: string, owner: string) => (item.owner === owner ? item.id : undefined);

        // When the same mapper runs with each owner
        const ownedByA = mapCollection(getItems(), ownedBy, 'a');
        const ownedByB = mapCollection(getItems(), ownedBy, 'b');

        // Then each owner gets its own result
        expect(ownedByA).toEqual({[ITEM_1]: 1});
        expect(ownedByB).toEqual({[ITEM_2]: 2});
    });

    it('should keep collection order when a filtered-out member starts passing', async () => {
        // Given three items where the middle one is filtered out
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: false}, [ITEM_3]: {id: 3, active: true}});
        const activeItemID = (item: Item) => (item.active ? item.id : undefined);
        mapCollection(getItems(), activeItemID);

        // When the middle item becomes active
        await act(async () => Onyx.merge(ITEM_2, {active: true}));
        const output = mapCollection(getItems(), activeItemID);

        // Then it sits between the other two, as in the collection
        expect(Object.keys(output)).toEqual([ITEM_1, ITEM_2, ITEM_3]);
    });

    it('should leave out a member removed from the collection', async () => {
        // Given two mapped items
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: true}});
        const itemID = (item: Item) => item.id;
        mapCollection(getItems(), itemID);

        // When one item is removed
        await act(async () => Onyx.set(ITEM_1, null));
        const output = mapCollection(getItems(), itemID);

        // Then only the other one is left
        expect(output).toEqual({[ITEM_2]: 2});
    });

    it('should add a new member and map only that member', async () => {
        // Given two mapped items
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: true}});
        const itemID = jest.fn((item: Item) => item.id);
        mapCollection(getItems(), itemID);
        itemID.mockClear();

        // When a third item is added
        await act(async () => Onyx.set(ITEM_3, {id: 3, active: true}));
        const output = mapCollection(getItems(), itemID);

        // Then only the new item ran through the mapper, and it comes last
        expect(itemID).toHaveBeenCalledTimes(1);
        expect(Object.keys(output)).toEqual([ITEM_1, ITEM_2, ITEM_3]);
    });

    it('should follow collection order when a member is removed and added again before the next read', async () => {
        // Given three mapped items
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: true}, [ITEM_3]: {id: 3, active: true}});
        const itemID = (item: Item) => item.id;
        mapCollection(getItems(), itemID);

        // When the first item is removed and set again in the same tick, which moves it to the end of the collection
        await act(async () => {
            Onyx.set(ITEM_1, null);
            await Onyx.set(ITEM_1, {id: 1, active: true});
        });
        const output = mapCollection(getItems(), itemID);

        // Then the output has the collection's new order, as a first call on this snapshot would give
        expect(Object.keys(output)).toEqual(Object.keys(getItems() ?? {}));
        expect(Object.keys(output)).toEqual([ITEM_2, ITEM_3, ITEM_1]);
    });

    it('should map a collection that is not frozen in full on every call', () => {
        // Given a plain object that its owner can still change
        const items: Record<string, Item> = {[ITEM_1]: {id: 1, active: true}};
        const itemID = jest.fn((item: Item) => item.id);

        // When it is mapped twice
        mapCollection(items, itemID);
        mapCollection(items, itemID);

        // Then nothing was cached
        expect(itemID).toHaveBeenCalledTimes(2);
    });

    it('should return one frozen empty output for a missing or empty result', async () => {
        // Given a collection where nothing passes the filter
        await setItems({[ITEM_1]: {id: 1, active: false}});
        const activeItem = (item: Item) => (item.active ? item : undefined);

        // When the collection is missing and when nothing passes
        const fromMissing = mapCollection(undefined, activeItem);
        const fromFiltered = mapCollection(getItems(), activeItem);

        // Then both give the same frozen empty object
        expect(fromMissing).toBe(fromFiltered);
        expect(fromMissing).toEqual({});
        expect(Object.isFrozen(fromMissing)).toBe(true);
    });

    it('should map a member again after the mapper threw on it', async () => {
        // Given a mapper that throws once
        await setItems({[ITEM_1]: {id: 1, active: true}});
        let shouldThrow = true;
        const itemID = jest.fn((item: Item) => {
            if (shouldThrow) {
                throw new Error('failed');
            }
            return item.id;
        });
        expect(() => mapCollection(getItems(), itemID)).toThrow('failed');

        // When the same snapshot is mapped again
        shouldThrow = false;
        const output = mapCollection(getItems(), itemID);

        // Then the member was mapped again instead of reading a missing result
        expect(output).toEqual({[ITEM_1]: 1});
    });

    it('should map a changed member once for every useOnyx and useOnyxState caller', async () => {
        // Given four mounted hooks that map the collection with the same mapper
        await setItems({[ITEM_1]: {id: 1, active: true}, [ITEM_2]: {id: 2, active: true}});
        const itemID = jest.fn((item: Item) => item.id);
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the test collection holds only items
        const selectItemIDs = (items: unknown) => mapCollection(items as OnyxCollection<Item>, itemID);
        const hooks = [
            renderHook(() => useOnyx(COLLECTION, {selector: selectItemIDs})),
            renderHook(() => useOnyx(COLLECTION, {selector: selectItemIDs})),
            // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the test collection holds only items
            renderHook(() => useOnyxState((state) => mapCollection(state[COLLECTION] as OnyxCollection<Item>, itemID))),
            // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the test collection holds only items
            renderHook(() => useOnyxState((state) => mapCollection(state[COLLECTION] as OnyxCollection<Item>, itemID))),
        ];
        await act(async () => waitForPromisesToResolve());
        itemID.mockClear();

        // When one item changes
        await act(async () => Onyx.merge(ITEM_1, {id: 10}));

        // Then the mapper ran once for the changed item, and every hook got the same output
        expect(itemID).toHaveBeenCalledTimes(1);
        const [first, second] = hooks.map((hook) => hook.result.current);
        const outputs = [Array.isArray(first) ? first[0] : first, Array.isArray(second) ? second[0] : second, hooks[2].result.current, hooks[3].result.current];
        expect(outputs[0]).toEqual({[ITEM_1]: 10, [ITEM_2]: 2});
        for (const output of outputs) {
            expect(output).toBe(outputs[0]);
        }
    });
});
