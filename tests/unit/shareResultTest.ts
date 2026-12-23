import {shareResult} from '../../lib';

describe('shareResult', () => {
    it('should call the function once for the same arguments', () => {
        // Given a function over an object and a primitive
        const pick = jest.fn((items: Record<string, number>, key: string) => items[key]);
        const items = {a: 1, b: 2};

        // When two callers pass the same arguments
        const first = shareResult(pick, items, 'a');
        const second = shareResult(pick, items, 'a');

        // Then the function ran once and both got its result
        expect(first).toBe(1);
        expect(second).toBe(1);
        expect(pick).toHaveBeenCalledTimes(1);
    });

    it('should call the function again when an object argument changes', () => {
        // Given a cached result for one snapshot
        const count = jest.fn((items: Record<string, number>) => Object.keys(items).length);
        shareResult(count, {a: 1});

        // When a new snapshot is passed
        const result = shareResult(count, {a: 1, b: 2});

        // Then the function ran for the new snapshot
        expect(result).toBe(2);
        expect(count).toHaveBeenCalledTimes(2);
    });

    it('should keep results apart for different primitive arguments', () => {
        // Given one snapshot read with two keys
        const pick = jest.fn((items: Record<string, number>, key: string) => items[key]);
        const items = {a: 1, b: 2};

        // When each key is read twice
        const results = [shareResult(pick, items, 'a'), shareResult(pick, items, 'b'), shareResult(pick, items, 'a'), shareResult(pick, items, 'b')];

        // Then each key ran once and got its own result
        expect(results).toEqual([1, 2, 1, 2]);
        expect(pick).toHaveBeenCalledTimes(2);
    });

    it('should key results by argument position, not only by the arguments', () => {
        // Given a function whose result depends on which argument is the object
        const describeArgs = (first: unknown, second: unknown) => `${typeof first}-${typeof second}`;
        const items = {};

        // When the same values are passed in both orders
        const objectFirst = shareResult(describeArgs, items, 'a');
        const objectSecond = shareResult(describeArgs, 'a', items);

        // Then the two calls did not share a result
        expect(objectFirst).toBe('object-string');
        expect(objectSecond).toBe('string-object');
    });

    it('should cache calls with missing arguments', () => {
        // Given a function that handles missing inputs
        const merge = jest.fn((first?: Record<string, number>, second?: Record<string, number>) => ({...first, ...second}));

        // When it is called twice with nothing loaded yet
        const first = shareResult(merge, undefined, undefined);
        const second = shareResult(merge, undefined, undefined);

        // Then the empty result is shared too
        expect(second).toBe(first);
        expect(merge).toHaveBeenCalledTimes(1);
    });

    it('should not cache a call whose arguments are all primitives', () => {
        // Given a function of a string only
        const upper = jest.fn((value: string) => value.toUpperCase());

        // When it is called twice with the same string
        shareResult(upper, 'a');
        shareResult(upper, 'a');

        // Then it ran both times, since nothing would ever release that entry
        expect(upper).toHaveBeenCalledTimes(2);
    });

    it('should cache nothing when the function throws', () => {
        // Given a function that throws once
        let shouldThrow = true;
        const read = jest.fn((items: Record<string, number>) => {
            if (shouldThrow) {
                throw new Error('failed');
            }
            return items.a;
        });
        const items = {a: 1};
        expect(() => shareResult(read, items)).toThrow('failed');

        // When it is called again with the same arguments
        shouldThrow = false;
        const result = shareResult(read, items);

        // Then it ran again and returned its result
        expect(result).toBe(1);
        expect(read).toHaveBeenCalledTimes(2);
    });

    it('should return the last result when new arguments give the same references', () => {
        // Given a filter whose first snapshot keeps one member
        const kept = {id: 1};
        const keepFirst = jest.fn((items: Record<string, {id: number}>) => ({first: items.first}));
        const before = shareResult(keepFirst, {first: kept, second: {id: 2}});

        // When a new snapshot changes only the member the filter drops
        const after = shareResult(keepFirst, {first: kept, second: {id: 20}});

        // Then the function ran again but its equal result kept the earlier reference
        expect(keepFirst).toHaveBeenCalledTimes(2);
        expect(after).toBe(before);
    });

    it('should return a new result when a value under a key changes', () => {
        // Given a result built from one snapshot
        const pickAll = (items: Record<string, {id: number}>) => ({...items});
        const before = shareResult(pickAll, {first: {id: 1}});

        // When the member under the same key is replaced
        const after = shareResult(pickAll, {first: {id: 10}});

        // Then the result is a new object with the new member
        expect(after).not.toBe(before);
        expect(after).toEqual({first: {id: 10}});
    });

    it('should not treat a Map with other entries as equal to the last Map', () => {
        // Given a function that returns a Map
        const toMap = (items: Record<string, number>) => new Map(Object.entries(items));
        const before = shareResult(toMap, {a: 1});

        // When the next snapshot gives a Map with different entries
        const after = shareResult(toMap, {b: 2});

        // Then the new Map is returned, since only arrays and plain objects are compared by their entries
        expect(after).not.toBe(before);
        expect(after.get('b')).toBe(2);
    });

    it('should return an argument passed through as it is', () => {
        // Given a function that hands back its input, first called with one snapshot
        const passThrough = (items: Record<string, number>) => items;
        shareResult(passThrough, {a: 1});

        // When it gets a new snapshot with the same content
        const next = {a: 1};
        const result = shareResult(passThrough, next);

        // Then it returns the new snapshot, whose reference already says whether it changed
        expect(result).toBe(next);
    });
});
