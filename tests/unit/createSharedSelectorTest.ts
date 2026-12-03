import Onyx, {createSharedSelector} from '../../lib';

const ONYX_KEYS = {
    SINGLE_KEY: 'single',
};

type Source = {values: number[]};

describe('createSharedSelector', () => {
    beforeAll(() => Onyx.init({keys: ONYX_KEYS}));

    it('should compute once per source and params for every caller', () => {
        // Given a shared selector and one source
        const compute = jest.fn((source: Source, multiplier: number) => source.values.map((value) => value * multiplier));
        const selector = createSharedSelector(compute);
        const source = {values: [1, 2]};

        // When several subscribers ask the same question
        const first = selector(source, 2);
        const second = selector(source, 2);

        // Then the work runs once and every caller gets the same reference
        expect(compute).toHaveBeenCalledTimes(1);
        expect(second).toBe(first);
    });

    it('should keep the previous result reference when a new source gives an equal result', () => {
        // Given a selector that has a result for one source
        const selector = createSharedSelector((source: Source) => source.values.filter((value) => value > 1));
        const first = selector({values: [1, 2]});

        // When a write produces a new source with the same answer
        const second = selector({values: [0, 2]});

        // Then the reference stays, so subscribers comparing it don't rerender
        expect(second).toBe(first);
    });

    it('should return a new result when it differs', () => {
        // Given a selector that has a result for one source
        const selector = createSharedSelector((source: Source) => source.values.filter((value) => value > 1));
        const first = selector({values: [1, 2]});

        // When a write changes the answer
        const second = selector({values: [2, 3]});

        // Then the new answer is returned
        expect(second).not.toBe(first);
        expect(second).toEqual([2, 3]);
    });

    it('should keep one entry per params tuple up to maxSize', () => {
        // Given a selector that keeps two params tuples
        const compute = jest.fn((source: Source, offset: number) => source.values.map((value) => value + offset));
        const selector = createSharedSelector(compute, {maxSize: 2});
        const source = {values: [1]};

        // When it is asked with two params in turn, then with the first again
        selector(source, 1);
        selector(source, 2);
        selector(source, 1);

        // Then both answers stay cached
        expect(compute).toHaveBeenCalledTimes(2);
    });

    it('should drop cached results on Onyx.clear', async () => {
        // Given a selector that has a result
        const compute = jest.fn((source: Source) => source.values.length);
        const selector = createSharedSelector(compute);
        const source = {values: [1]};
        selector(source);

        // When Onyx is cleared and the same source is read again
        await Onyx.clear();
        selector(source);

        // Then the answer is computed again
        expect(compute).toHaveBeenCalledTimes(2);
    });
});
