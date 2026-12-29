import utils from '../../lib/utils';
import type {GenericDeepRecord} from '../types';

type DeepObject = GenericDeepRecord | unknown[];

const testObject: DeepObject = {
    a: 'a',
    b: {
        c: 'c',
        d: {
            e: 'e',
            f: 'f',
        },
        g: 'g',
    },
};

const testObjectWithNullishValues: DeepObject = {
    a: undefined,
    b: {
        c: {
            h: 'h',
        },
        d: {
            e: null,
        },
    },
};

const testObjectWithNullValuesRemoved: DeepObject = {
    b: {
        c: {
            h: 'h',
        },
        d: {},
    },
};

const testMergeChanges: DeepObject[] = [
    {
        b: {
            d: {
                h: 'h',
            },
        },
    },
    {
        b: {
            d: null,
            h: 'h',
        },
    },
];

const KEEP_EQUAL_ARRAYS = {shouldKeepEqualArrays: true};

describe('utils', () => {
    describe('fastMerge', () => {
        describe('primitives', () => {
            it('should replace strings', () => {
                const result = utils.fastMerge('old', 'new');
                expect(result.result).toEqual('new');
            });

            it('should replace numbers', () => {
                const result = utils.fastMerge(1000, 1001);
                expect(result.result).toEqual(1001);
            });

            it('should replace booleans', () => {
                const result = utils.fastMerge(true, false);
                expect(result.result).toEqual(false);
            });
        });

        describe('arrays', () => {
            it('should replace arrays', () => {
                const result = utils.fastMerge(['a', 1, true], ['b', false]);
                expect(result.result).toEqual(['b', false]);
            });
        });

        describe('objects', () => {
            it('should merge an object with another object and remove nested null values', () => {
                const result = utils.fastMerge(testObject, testObjectWithNullishValues, {shouldRemoveNestedNulls: true});

                expect(result.result).toEqual({
                    a: 'a',
                    b: {
                        c: {
                            h: 'h',
                        },
                        d: {
                            f: 'f',
                        },
                        g: 'g',
                    },
                });
            });

            it('should merge an object with another object and not remove nested null values', () => {
                const result = utils.fastMerge(testObject, testObjectWithNullishValues);

                expect(result.result).toEqual({
                    a: 'a',
                    b: {
                        c: {
                            h: 'h',
                        },
                        d: {
                            e: null,
                            f: 'f',
                        },
                        g: 'g',
                    },
                });
            });

            it('should merge an object with an empty object and remove deeply nested null values', () => {
                const result = utils.fastMerge({}, testObjectWithNullishValues, {
                    shouldRemoveNestedNulls: true,
                });

                expect(result.result).toEqual(testObjectWithNullValuesRemoved);
            });

            it('should replace Date objects', () => {
                const oldDate = new Date('2024-01-01');
                const newDate = new Date('2025-01-01');
                const result = utils.fastMerge(oldDate, newDate);
                expect(result.result).toEqual(newDate);
            });

            it('should replace RegExp objects', () => {
                const oldRegex = /old/gi;
                const newRegex = /new/i;
                const result = utils.fastMerge(oldRegex, newRegex);
                expect(result.result).toEqual(newRegex);
            });

            it('should add the "ONYX_INTERNALS__REPLACE_OBJECT_MARK" flag to the merged object when the change is set to null and "objectRemovalMode" is set to "mark"', () => {
                const result = utils.fastMerge(testMergeChanges[1], testMergeChanges[0], {
                    shouldRemoveNestedNulls: true,
                    objectRemovalMode: 'mark',
                });

                expect(result.result).toEqual({
                    b: {
                        d: {
                            h: 'h',
                            [utils.ONYX_INTERNALS__REPLACE_OBJECT_MARK]: true,
                        },
                        h: 'h',
                    },
                });
                expect(result.replaceNullPatches).toEqual([[['b', 'd'], {h: 'h'}]]);
            });

            it('should completely replace the target object with its source when the source has the "ONYX_INTERNALS__REPLACE_OBJECT_MARK" flag and "objectRemovalMode" is set to "replace"', () => {
                const result = utils.fastMerge(
                    testObject,
                    {
                        b: {
                            d: {
                                h: 'h',
                                [utils.ONYX_INTERNALS__REPLACE_OBJECT_MARK]: true,
                            },
                            h: 'h',
                        },
                    },
                    {
                        shouldRemoveNestedNulls: true,
                        objectRemovalMode: 'replace',
                    },
                );

                expect(result.result).toEqual({
                    a: 'a',
                    b: {
                        c: 'c',
                        d: {
                            h: 'h',
                        },
                        h: 'h',
                        g: 'g',
                    },
                });
            });

            it('should remove nested nulls from the replacing object only when "shouldRemoveNestedNulls" is true', () => {
                const source = {b: {d: {[utils.ONYX_INTERNALS__REPLACE_OBJECT_MARK]: true, h: 'h', i: null, j: {k: null}}}};

                const withRemoval = utils.fastMerge(testObject, source, {shouldRemoveNestedNulls: true, objectRemovalMode: 'replace'});
                expect(withRemoval.result).toStrictEqual({a: 'a', b: {c: 'c', d: {h: 'h', j: {}}, g: 'g'}});

                const withoutRemoval = utils.fastMerge(testObject, source, {objectRemovalMode: 'replace'});
                expect(withoutRemoval.result).toStrictEqual({a: 'a', b: {c: 'c', d: {h: 'h', i: null, j: {k: null}}, g: 'g'}});
            });

            test.each([
                ['a string', 'value'],
                ['a number', 1000],
                ['a boolean', true],
                ['an array', []],
            ])('should replace an object with %s', (_label, expected) => {
                const result = utils.fastMerge<unknown>(testObject, expected);
                expect(result.result).toEqual(expected);
            });

            test.each([
                ['a string', 'value'],
                ['a number', 1000],
                ['a boolean', true],
                ['an array', []],
                ['null', null],
                ['undefined', undefined],
            ])('should replace %s with an object', (_label, data) => {
                const result = utils.fastMerge<unknown>(data, testObject);
                expect(result.result).toEqual(testObject);
            });
        });

        describe('reference stability', () => {
            it('should return the same reference when source values match target', () => {
                const target = {a: 1, b: 'hello', c: true};
                const source = {a: 1, b: 'hello'};
                const result = utils.fastMerge(target, source);
                expect(result.result).toBe(target);
            });

            it('should return a new reference when source adds a key', () => {
                const target = {a: 1};
                const source = {a: 1, b: 2};
                const result = utils.fastMerge(target, source);
                expect(result.result).not.toBe(target);
                expect(result.result).toEqual({a: 1, b: 2});
            });

            it('should return a new reference when source changes a value', () => {
                const target = {a: 1, b: 2};
                const source = {b: 3};
                const result = utils.fastMerge(target, source);
                expect(result.result).not.toBe(target);
                expect(result.result).toEqual({a: 1, b: 3});
            });

            it('should preserve nested object references when unchanged', () => {
                const nested = {x: 1, y: 2};
                const target = {a: 'hello', b: nested};
                const source = {a: 'hello'};
                const result = utils.fastMerge<GenericDeepRecord>(target, source);
                expect(result.result).toBe(target);
                expect(result.result.b).toBe(nested);
            });

            it('should preserve unchanged nested references when sibling changes', () => {
                const nested = {x: 1, y: 2};
                const target = {a: nested, b: 'old'};
                const source = {b: 'new'};
                const result = utils.fastMerge<GenericDeepRecord>(target, source);
                expect(result.result).not.toBe(target);
                expect(result.result.a).toBe(nested);
            });

            it('should return a new reference when nested object changes', () => {
                const target = {a: {x: 1, y: 2}, b: 'hello'};
                const source = {a: {x: 99}};
                const result = utils.fastMerge(target, source);
                expect(result.result).not.toBe(target);
                expect(result.result.a).not.toBe(target.a);
                expect(result.result.a).toEqual({x: 99, y: 2});
            });

            it('should return a new reference when shouldRemoveNestedNulls removes a key', () => {
                const target = {a: 1, b: null};
                const source = {a: 1};
                const result = utils.fastMerge(target, source, {shouldRemoveNestedNulls: true});
                expect(result.result).not.toBe(target);
                expect(result.result).toEqual({a: 1});
            });

            it('should return the same reference when merging with empty source keys', () => {
                const target = {a: 1, b: 2};
                const source = {};
                const result = utils.fastMerge(target, source);
                expect(result.result).toBe(target);
            });

            it('should skip undefined source values and preserve target reference', () => {
                const target = {a: 1, b: 2};
                const source = {a: undefined};
                const result = utils.fastMerge<GenericDeepRecord>(target, source);
                expect(result.result).toBe(target);
            });

            it('should preserve references through deeply nested merges (3+ levels)', () => {
                const deepNested = {x: 1};
                const target = {a: {b: {c: deepNested}}, d: 'hello'};
                const source = {d: 'hello'};
                const result = utils.fastMerge<GenericDeepRecord>(target, source);
                expect(result.result).toBe(target);
                expect(result.result.a.b.c).toBe(deepNested);
            });

            it('should return a new reference at each changed level in a deep merge', () => {
                const target = {a: {b: {c: 1, d: 2}}, e: 'unchanged'};
                const source = {a: {b: {c: 99}}};
                const result = utils.fastMerge<GenericDeepRecord>(target, source);
                expect(result.result).not.toBe(target);
                expect(result.result.a).not.toBe(target.a);
                expect(result.result.a.b).not.toBe(target.a.b);
                expect(result.result.a.b).toEqual({c: 99, d: 2});
            });

            it('should return the source array when "shouldKeepEqualArrays" is not set', () => {
                const source = [1, 2];
                expect(utils.fastMerge([1, 2], source).result).toBe(source);

                const nestedSource = {a: [1]};
                const result = utils.fastMerge<GenericDeepRecord>({a: [1]}, nestedSource);
                expect(result.result.a).toBe(nestedSource.a);
            });

            it('should return the target array when the source array is deep-equal', () => {
                const target = [1, 2];
                const result = utils.fastMerge(target, [1, 2], KEEP_EQUAL_ARRAYS);
                expect(result.result).toBe(target);
            });

            it('should return the source array when the source array differs', () => {
                const target = [1, 2];
                const source = [1, 3];
                const result = utils.fastMerge(target, source, KEEP_EQUAL_ARRAYS);
                expect(result.result).toBe(source);
            });

            it('should return the target array when merging an empty array into an empty array', () => {
                const target: unknown[] = [];
                const result = utils.fastMerge(target, [], KEEP_EQUAL_ARRAYS);
                expect(result.result).toBe(target);
            });

            it('should return the target object when a nested array is deep-equal', () => {
                const nestedArray = [{x: 1}];
                const target = {a: nestedArray, b: 1};
                const source = {a: [{x: 1}]};
                const result = utils.fastMerge<GenericDeepRecord>(target, source, KEEP_EQUAL_ARRAYS);
                expect(result.result).toBe(target);
                expect(result.result.a).toBe(nestedArray);
            });

            it.each([
                ['before', {b: 2, a: [1]}],
                ['after', {a: [1], b: 2}],
            ])('should not compare a nested array when a sibling %s it changes', (_, source) => {
                const target = {a: [1], b: 1};
                const result = utils.fastMerge<GenericDeepRecord>(target, source, KEEP_EQUAL_ARRAYS);
                expect(result.result).toEqual({a: [1], b: 2});
                expect(result.result.a).toBe(source.a);
            });

            it('should not compare a nested array when a target key is removed', () => {
                const target = {a: [1], b: 1};
                const source = {a: [1], b: null};
                const result = utils.fastMerge<GenericDeepRecord>(target, source, {...KEEP_EQUAL_ARRAYS, shouldRemoveNestedNulls: true});
                expect(result.result).toEqual({a: [1]});
                expect(result.result.a).toBe(source.a);
            });

            it('should preserve a nested object with deep-equal arrays when a sibling of that object changes', () => {
                const nestedObject = {a: [1]};
                const target = {x: nestedObject, b: 1};
                const source = {x: {a: [1]}, b: 2};
                const result = utils.fastMerge<GenericDeepRecord>(target, source, KEEP_EQUAL_ARRAYS);
                expect(result.result).not.toBe(target);
                expect(result.result.x).toBe(nestedObject);
            });

            it('should return a new object when one of several nested arrays differs', () => {
                const target = {a: [1], b: [2], c: 'c'};
                const source = {a: [1], b: [3]};
                const result = utils.fastMerge<GenericDeepRecord>(target, source, KEEP_EQUAL_ARRAYS);
                expect(result.result).not.toBe(target);
                expect(result.result).toEqual({a: [1], b: [3], c: 'c'});
            });

            it('should return the target object when several nested arrays are deep-equal', () => {
                const target = {a: [1], b: [{c: 2}], d: 'd'};
                const result = utils.fastMerge<GenericDeepRecord>(target, {a: [1], b: [{c: 2}], d: 'd'}, KEEP_EQUAL_ARRAYS);
                expect(result.result).toBe(target);
            });

            it('should return the source array when a nested array differs', () => {
                const target = {a: [{x: 1}], b: 1};
                const source = {a: [{x: 2}]};
                const result = utils.fastMerge<GenericDeepRecord>(target, source, KEEP_EQUAL_ARRAYS);
                expect(result.result).not.toBe(target);
                expect(result.result.a).toBe(source.a);
            });

            it('should treat arrays of objects with a different key order as deep-equal', () => {
                const target = [{a: 1, b: 2}];
                const result = utils.fastMerge<unknown[]>(target, [{b: 2, a: 1}], KEEP_EQUAL_ARRAYS);
                expect(result.result).toBe(target);
            });

            it('should compare null elements inside arrays as they are', () => {
                const target = [null, {a: null}];
                expect(utils.fastMerge<unknown[]>(target, [null, {a: null}], {...KEEP_EQUAL_ARRAYS, shouldRemoveNestedNulls: true}).result).toBe(target);

                const source = [null, {a: 1}];
                expect(utils.fastMerge<unknown[]>(target, source, {...KEEP_EQUAL_ARRAYS, shouldRemoveNestedNulls: true}).result).toBe(source);
            });

            it.each([
                ['an extra key in the source', [{a: 1}], [{a: 1, b: 2}]],
                ['a missing key in the source', [{a: 1, b: 2}], [{a: 1}]],
                ['an undefined value instead of a missing key', [{a: 1}], [{a: 1, b: undefined}]],
                ['a different key with the same key count', [{a: 1}], [{b: 1}]],
                ['a different nested array length', [{a: [1, 2]}], [{a: [1]}]],
                ['an array instead of an object', [{0: 1}], [[1]]],
                ['a different primitive type', [1], ['1']],
                ['a different Date', [new Date(1)], [new Date(2)]],
                ['a different Map', [new Map([['a', 1]])], [new Map([['a', 2]])]],
            ])('should return the source array when the arrays differ by %s', (_, target, source) => {
                expect(utils.fastMerge<unknown[]>(target, source, KEEP_EQUAL_ARRAYS).result).toBe(source);
            });

            it.each([
                ['nested arrays and objects', [{a: [1, {b: [2, 3]}], c: {d: 'e'}}], [{a: [1, {b: [2, 3]}], c: {d: 'e'}}]],
                ['objects without a prototype', [Object.assign(Object.create(null) as object, {a: 1})], [{a: 1}]],
                ['Dates', [new Date(1)], [new Date(1)]],
                ['Maps', [new Map([['a', {b: 1}]])], [new Map([['a', {b: 1}]])]],
                ['booleans, strings and nulls', [true, 'a', null], [true, 'a', null]],
            ])('should return the target array when the arrays contain deep-equal %s', (_, target, source) => {
                expect(utils.fastMerge<unknown[]>(target, source, KEEP_EQUAL_ARRAYS).result).toBe(target);
            });

            it('should replace an array with an object and an object with an array', () => {
                const arraySource = [1];
                const objectSource = {0: 1};
                expect(utils.fastMerge<unknown>({0: 1}, arraySource).result).toBe(arraySource);
                expect(utils.fastMerge<unknown>([1], objectSource).result).toEqual({0: 1});
            });
        });
    });

    describe('needsNormalization', () => {
        it('should return false for nullish and primitive values', () => {
            expect(utils.needsNormalization(null)).toBe(false);
            expect(utils.needsNormalization(undefined)).toBe(false);
            expect(utils.needsNormalization('a')).toBe(false);
            expect(utils.needsNormalization(0)).toBe(false);
            expect(utils.needsNormalization(false)).toBe(false);
        });

        it('should return false for an empty object', () => {
            expect(utils.needsNormalization({})).toBe(false);
        });

        it('should return false for an object without nullish values or the replace-object mark', () => {
            expect(utils.needsNormalization(testObject)).toBe(false);
        });

        it('should return true for an object with a nullish value at the top level', () => {
            expect(utils.needsNormalization({a: 'a', b: null})).toBe(true);
            expect(utils.needsNormalization({a: 'a', b: undefined})).toBe(true);
        });

        it('should return true for an object with a nullish value nested deeply', () => {
            expect(utils.needsNormalization(testObjectWithNullishValues)).toBe(true);
            expect(utils.needsNormalization({a: {b: {c: {d: null}}}})).toBe(true);
        });

        it('should return true for an object marked with the replace-object mark at the top level', () => {
            expect(utils.needsNormalization({[utils.ONYX_INTERNALS__REPLACE_OBJECT_MARK]: true})).toBe(true);
        });

        it('should return true for an object marked with the replace-object mark nested deeply', () => {
            expect(utils.needsNormalization({a: {b: {[utils.ONYX_INTERNALS__REPLACE_OBJECT_MARK]: true, c: 'c'}}})).toBe(true);
        });

        it('should return false for arrays, since arrays are stored as-is and are not normalized', () => {
            expect(utils.needsNormalization([])).toBe(false);
            expect(utils.needsNormalization([1, 2, 3])).toBe(false);
            expect(utils.needsNormalization([null, undefined])).toBe(false);
        });

        it('should not look inside nested arrays', () => {
            expect(utils.needsNormalization({a: [null, undefined]})).toBe(false);
            expect(utils.needsNormalization({a: [{b: null}]})).toBe(false);
        });

        it('should return false for Date and RegExp values, which have no enumerable properties', () => {
            expect(utils.needsNormalization({a: new Date()})).toBe(false);
            expect(utils.needsNormalization({a: /abc/})).toBe(false);
        });
    });

    describe('removeNestedNullValues', () => {
        it('should remove null values by merging two identical objects with fastMerge', () => {
            const result = utils.removeNestedNullValues(testObjectWithNullishValues);

            expect(result).toEqual(testObjectWithNullValuesRemoved);
        });

        it('should pass through primitives unchanged', () => {
            expect(utils.removeNestedNullValues('hello')).toBe('hello');
            expect(utils.removeNestedNullValues(42)).toBe(42);
            expect(utils.removeNestedNullValues(true)).toBe(true);
            expect(utils.removeNestedNullValues(null)).toBe(null);
            expect(utils.removeNestedNullValues(undefined)).toBe(undefined);
        });

        it('should return the same array reference', () => {
            const arr = [1, 2, 3];
            const result = utils.removeNestedNullValues(arr);
            expect(result).toBe(arr);
        });

        it('should return a new reference when a null property is removed', () => {
            const value = {a: 1, b: null};
            const result = utils.removeNestedNullValues(value);
            expect(result).not.toBe(value);
            expect(result).toEqual({a: 1});
        });

        it('should return a new reference when an undefined property is removed', () => {
            const value = {a: 1, b: undefined};
            const result = utils.removeNestedNullValues(value);
            expect(result).not.toBe(value);
            expect(result).toEqual({a: 1});
        });

        it('should return a new reference when a deeply nested null is removed', () => {
            const value = {a: {b: {c: null, d: 1}}};
            const result = utils.removeNestedNullValues(value);
            expect(result).not.toBe(value);
            expect(result).toEqual({a: {b: {d: 1}}});
        });

        it('should return a new empty object when all properties are null/undefined', () => {
            const value = {a: null, b: undefined, c: null};
            const result = utils.removeNestedNullValues(value);
            expect(result).not.toBe(value);
            expect(result).toEqual({});
        });

        describe('reference stability', () => {
            it('should return the same reference when no nulls exist', () => {
                const value = {a: 1, b: 'hello', c: true};
                const result = utils.removeNestedNullValues(value);
                expect(result).toBe(value);
            });

            it('should return the same reference for nested objects without nulls', () => {
                const nested = {x: 1, y: 2};
                const value = {a: 'hello', b: nested};
                const result = utils.removeNestedNullValues(value);
                expect(result).toBe(value);
                expect((result as Record<string, unknown>).b).toBe(nested);
            });

            it('should preserve sibling references when a nested null is removed', () => {
                const sibling = {x: 1};
                const value = {a: sibling, b: {c: null}};
                const result = utils.removeNestedNullValues(value);
                expect(result).not.toBe(value);
                expect((result as Record<string, unknown>).a).toBe(sibling);
            });

            it('should return the same reference for objects containing arrays', () => {
                const arr = ['a', 'b'];
                const value = {items: arr, count: 2};
                const result = utils.removeNestedNullValues(value);
                expect(result).toBe(value);
                expect((result as Record<string, unknown>).items).toBe(arr);
            });

            it('should return the same reference for an empty object', () => {
                const value = {};
                const result = utils.removeNestedNullValues(value);
                expect(result).toBe(value);
            });

            it('should only copy the objects along the path of a removed null', () => {
                const untouched = {x: {y: 1}};
                const sibling = {z: 2};
                const value = {a: untouched, b: {c: {d: null, e: sibling}}, f: [null]};
                const result = utils.removeNestedNullValues(value) as GenericDeepRecord;
                expect(result).toStrictEqual({a: {x: {y: 1}}, b: {c: {e: {z: 2}}}, f: [null]});
                expect(result.a).toBe(untouched);
                expect((result.b as GenericDeepRecord).c).not.toBe(value.b.c);
                expect(((result.b as GenericDeepRecord).c as GenericDeepRecord).e).toBe(sibling);
                expect(result.f).toBe(value.f);
                expect(value.b.c).toHaveProperty('d', null);
            });

            it('should keep the key order when the first removal happens after other keys', () => {
                const value = {a: 1, b: {c: 1}, d: null, e: 'e', f: undefined, g: {h: null}};
                const result = utils.removeNestedNullValues(value);
                expect(Object.keys(result)).toEqual(['a', 'b', 'e', 'g']);
                expect(result).toStrictEqual({a: 1, b: {c: 1}, e: 'e', g: {}});
                expect((result as GenericDeepRecord).b).toBe(value.b);
            });
        });

        describe('nullFreeReference', () => {
            it('should return the value as is when it is the reference itself', () => {
                const value = {a: {b: 1}};
                expect(utils.removeNestedNullValues(value, value)).toBe(value);
            });

            it('should not traverse subtrees that are shared with the reference', () => {
                let reads = 0;
                const shared = {
                    get x() {
                        reads++;
                        return 1;
                    },
                };
                const value = {a: shared, b: null, c: {d: null}};
                const result = utils.removeNestedNullValues(value, {a: shared, c: {}}) as GenericDeepRecord;
                expect(reads).toBe(0);
                expect(result.a).toBe(shared);
                expect(Object.keys(result)).toEqual(['a', 'c']);
                expect(result.c).toStrictEqual({});
            });

            it('should still remove nulls from nested subtrees that differ from the reference', () => {
                const sharedD = {e: 1};
                const reference = {a: {b: {c: 1}, d: sharedD}, f: 1};
                const value = {a: {b: {c: null, g: 2}, d: sharedD}, f: null};
                const result = utils.removeNestedNullValues(value, reference) as GenericDeepRecord;
                expect(result).toStrictEqual({a: {b: {g: 2}, d: {e: 1}}});
                expect((result.a as GenericDeepRecord).d).toBe(sharedD);
            });

            it('should ignore references that are not plain objects', () => {
                const value = {0: {a: null}};
                expect(utils.removeNestedNullValues(value, [value[0]])).toStrictEqual({0: {}});
                expect(utils.removeNestedNullValues(value, 'string')).toStrictEqual({0: {}});
                expect(utils.removeNestedNullValues(value, null)).toStrictEqual({0: {}});
            });
        });
    });

    describe('hasTopLevelPrimitiveChange', () => {
        it('should report a change when a top-level primitive property differs', () => {
            // Given objects that differ only in one top-level primitive, a property missing on one side, or null vs a value
            // Then the pre-check finds the difference without a deep comparison
            expect(utils.hasTopLevelPrimitiveChange({a: 1, b: {c: 1}}, {a: 2, b: {c: 1}})).toBe(true);
            expect(utils.hasTopLevelPrimitiveChange({a: 1, b: 'x'}, {a: 1})).toBe(true);
            expect(utils.hasTopLevelPrimitiveChange({a: null}, {a: 'x'})).toBe(true);
        });

        it('should not report a change it cannot see, leaving it to the deep comparison', () => {
            // Given differences that are nested, only in extra keys of the second object, or between primitive and object
            // Then the pre-check returns false ("unknown"), since only the full comparison can decide these
            expect(utils.hasTopLevelPrimitiveChange({a: 1, b: {c: 1}}, {a: 1, b: {c: 2}})).toBe(false);
            expect(utils.hasTopLevelPrimitiveChange({a: 1}, {a: 1, b: 2})).toBe(false);
            expect(utils.hasTopLevelPrimitiveChange({a: 1}, {a: {}})).toBe(false);
            expect(utils.hasTopLevelPrimitiveChange([1, 2], [1, 3])).toBe(false);
            expect(utils.hasTopLevelPrimitiveChange('a', 'b')).toBe(false);
            expect(utils.hasTopLevelPrimitiveChange(undefined, {a: 1})).toBe(false);
        });

        it('should never report a change for deep-equal values', () => {
            // Given deep-equal values, including NaN and -0, which deepEqual treats as equal to NaN and 0
            // Then the pre-check agrees with deepEqual, so it can never turn an unchanged value into a changed one
            expect(utils.hasTopLevelPrimitiveChange({a: NaN, b: -0, c: {d: [1]}, e: undefined}, {a: NaN, b: 0, c: {d: [1]}, e: undefined})).toBe(false);
        });
    });

    describe('chunkArray', () => {
        it('should return an empty array when given an empty array', () => {
            expect(utils.chunkArray([], 3)).toEqual([]);
        });

        it('should return a single chunk when the array length is less than maxChunkSize', () => {
            const items = [1, 2];
            const result = utils.chunkArray(items, 3);

            expect(result).toEqual([[1, 2]]);
            expect(result[0]).toBe(items);
        });

        it('should return a single chunk when the array length equals maxChunkSize', () => {
            const items = [1, 2, 3];
            const result = utils.chunkArray(items, 3);

            expect(result).toEqual([[1, 2, 3]]);
            expect(result[0]).toBe(items);
        });

        it('should split the array into evenly sized chunks', () => {
            expect(utils.chunkArray([1, 2, 3, 4, 5, 6], 3)).toEqual([
                [1, 2, 3],
                [4, 5, 6],
            ]);
        });

        it('should include a smaller final chunk when the array length is not divisible by maxChunkSize', () => {
            expect(utils.chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
        });

        it('should create one item per chunk when maxChunkSize is 1', () => {
            expect(utils.chunkArray(['a', 'b', 'c'], 1)).toEqual([['a'], ['b'], ['c']]);
        });

        it('should work with readonly arrays and preserve element types', () => {
            const items = Object.freeze(['x', 'y', 'z', 'w']) as readonly string[];
            const result = utils.chunkArray(items, 2);

            expect(result).toEqual([
                ['x', 'y'],
                ['z', 'w'],
            ]);
        });
    });

    describe('isEmptyObject', () => {
        it('should return true for an empty object', () => {
            expect(utils.isEmptyObject({})).toBe(true);
        });

        it('should return true for null', () => {
            expect(utils.isEmptyObject(null)).toBe(true);
        });

        it('should return false for undefined', () => {
            expect(utils.isEmptyObject(undefined)).toBe(false);
        });

        it('should return false for an object with properties', () => {
            expect(utils.isEmptyObject({a: 1})).toBe(false);
        });

        it('should return false for non-object types', () => {
            expect(utils.isEmptyObject('hello')).toBe(false);
            expect(utils.isEmptyObject(42)).toBe(false);
            expect(utils.isEmptyObject(true)).toBe(false);
        });

        it('should return true for an empty array', () => {
            expect(utils.isEmptyObject([])).toBe(true);
        });

        it('should return false for a non-empty array', () => {
            expect(utils.isEmptyObject([1, 2])).toBe(false);
        });
    });
});

/** Small deterministic PRNG so failures are reproducible. */
function createRandom(seed: number) {
    let state = seed % 4294967296 || 1;
    return () => {
        state = (state * 1664525 + 1013904223) % 4294967296;
        return state / 4294967296;
    };
}

type Value = unknown;

function randomLeaf(random: () => number): Value {
    const roll = random();
    if (roll < 0.25) {
        return Math.floor(random() * 100);
    }
    if (roll < 0.5) {
        return `s${Math.floor(random() * 100)}`;
    }
    if (roll < 0.65) {
        return [Math.floor(random() * 10), null, {a: null}];
    }
    if (roll < 0.8) {
        return random() < 0.5;
    }
    return null;
}

function randomObject(random: () => number, depth: number): Record<string, Value> {
    const object: Record<string, Value> = {};
    const size = 1 + Math.floor(random() * 6);
    for (let i = 0; i < size; i++) {
        object[`k${Math.floor(random() * 8)}`] = depth > 0 && random() < 0.4 ? randomObject(random, depth - 1) : randomLeaf(random);
    }
    return object;
}

/** Builds a value that shares random subtrees (by reference) with `reference`, plus random new or changed parts. */
function deriveValue(random: () => number, reference: Record<string, Value>, depth: number): Record<string, Value> {
    const value: Record<string, Value> = {};
    for (const key of Object.keys(reference)) {
        const roll = random();
        const referenceProperty = reference[key];
        if (roll < 0.5) {
            value[key] = referenceProperty;
        } else if (roll < 0.7 && depth > 0 && referenceProperty && typeof referenceProperty === 'object' && !Array.isArray(referenceProperty)) {
            value[key] = deriveValue(random, referenceProperty as Record<string, Value>, depth - 1);
        } else if (roll < 0.9) {
            value[key] = depth > 0 && random() < 0.4 ? randomObject(random, depth - 1) : randomLeaf(random);
        }
    }
    if (random() < 0.5) {
        value[`n${Math.floor(random() * 5)}`] = depth > 0 && random() < 0.5 ? randomObject(random, depth - 1) : randomLeaf(random);
    }
    return value;
}

describe('removeNestedNullValues with a null-free reference', () => {
    it('returns the same result as without a reference for any null-free reference', () => {
        // Given 5000 random values that share random subtrees with a null-free reference (like a cached value)
        const random = createRandom(42);
        for (let i = 0; i < 5000; i++) {
            const reference = utils.removeNestedNullValues(randomObject(random, 3)) as Record<string, Value>;
            const value = deriveValue(random, reference, 3);

            // When nulls are removed with and without the reference
            const withReference = utils.removeNestedNullValues(value as never, reference);
            const withoutReference = utils.removeNestedNullValues(value as never);

            // Then the content is identical, because skipping a shared subtree must never skip a null
            expect(withReference).toStrictEqual(withoutReference);
        }
    });
});

describe('applyMergePatch', () => {
    const CACHE_OPTIONS = {shouldRemoveNestedNulls: true, objectRemovalMode: 'replace', shouldKeepEqualArrays: true} as const;
    const MARK = utils.ONYX_INTERNALS__REPLACE_OBJECT_MARK;

    function isRecord(value: Value): value is Record<string, Value> {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function getProperty(value: Value, key: string): Value {
        return isRecord(value) ? value[key] : undefined;
    }

    /** Fails the merge if it writes to either input. */
    function deepFreeze(value: Value): void {
        if (value && typeof value === 'object' && !Object.isFrozen(value)) {
            Object.freeze(value);
            for (const property of Object.values(value)) {
                deepFreeze(property);
            }
        }
    }

    /** Records each object's key order and whether its reference came from the source or target. */
    function describeReferences(result: Value, target: Value, source: Value, path = ''): string[] {
        if (!result || typeof result !== 'object') {
            return [];
        }
        const line = `${path}|${Object.keys(result).join(',')}|${result === target}|${result === source}`;
        if (Array.isArray(result)) {
            return [line];
        }
        return [line, ...Object.keys(result).flatMap((key) => describeReferences(getProperty(result, key), getProperty(target, key), getProperty(source, key), `${path}.${key}`))];
    }

    it('returns the same content, key order and references as the regular merge', () => {
        const random = createRandom(7);
        for (let i = 0; i < 20000; i++) {
            const target = utils.removeNestedNullValues(randomObject(random, 3));
            const source = random() < 0.2 ? structuredClone(target) : deriveValue(random, target, 3);
            const markedKey = Object.keys(source).find((key) => source[key] !== target[key] && isRecord(source[key]));
            const markedValue = markedKey ? source[markedKey] : undefined;
            if (markedKey && isRecord(markedValue) && random() < 0.2) {
                source[markedKey] = {...markedValue, [MARK]: true};
            }
            if (random() < 0.2) {
                source.undefinedKey = undefined;
            }
            deepFreeze(target);
            deepFreeze(source);

            const expected = utils.fastMerge(target, source, CACHE_OPTIONS).result;
            const actual = utils.applyMergePatch(target, source);

            expect(actual).toStrictEqual(expected);
            expect(describeReferences(actual, target, source)).toStrictEqual(describeReferences(expected, target, source));
        }
    });

    it('returns the target when the source changes nothing', () => {
        const target = {a: 1, b: {c: [1, {d: 2}]}};
        expect(utils.applyMergePatch(target, {a: 1, b: {c: [1, {d: 2}]}, missing: null, ignored: undefined})).toBe(target);
    });

    it('leaves untouched nullish fields alone and honors explicit removals', () => {
        const target = {count: 1, old: null, missing: undefined};
        expect(utils.applyMergePatch(target, {count: 1})).toBe(target);
        expect(utils.applyMergePatch(target, {count: 2})).toStrictEqual({count: 2, old: null, missing: undefined});
        expect(utils.applyMergePatch(target, {old: null})).toStrictEqual({count: 1, missing: undefined});
    });

    it('takes the source array without comparing it when a sibling changes or is removed', () => {
        const target = {a: [1], b: 1};
        const changed = {a: [1], b: 2};
        const removed = {a: [1], b: null};
        expect(getProperty(utils.applyMergePatch(target, changed), 'a')).toBe(changed.a);
        expect(getProperty(utils.applyMergePatch(target, removed), 'a')).toBe(removed.a);
    });

    it('replaces a marked object and drops the mark and nested nulls', () => {
        const result = utils.applyMergePatch({a: {old: 1}, b: 1}, {a: {[MARK]: true, x: 1, y: {z: null}}});
        expect(result).toStrictEqual({a: {x: 1, y: {}}, b: 1});
    });

    it('replaces a marked object even when the source shares its parent reference', () => {
        const target = {a: {x: {[MARK]: true, y: 1}}};
        const result = utils.applyMergePatch(target, {a: target.a});
        expect(result).toStrictEqual({a: {x: {y: 1}}});
        expect(getProperty(result, 'a')).not.toBe(target.a);
    });

    it('uses the source sign for zero only when another field changes', () => {
        const target = {a: -0, b: 1};
        expect(utils.applyMergePatch(target, {a: 0, b: 1})).toBe(target);
        expect(getProperty(utils.applyMergePatch(target, {a: 0, b: 2}), 'a')).toBe(0);
    });

    it('keeps a trailing signed-zero update when updating and removing other fields', () => {
        const target = {update: 1, remove: 3, zero: -0};
        const source = {update: 2, remove: null, zero: 0};

        expect(utils.applyMergePatch(target, source)).toStrictEqual({update: 2, zero: 0});
    });

    it('copies only enumerable string keys when the target changes', () => {
        const symbol = Symbol('other');
        const target = {a: 1, [symbol]: 2};
        expect(utils.applyMergePatch(target, {a: 1})).toBe(target);
        expect(utils.applyMergePatch(target, {a: 2})).toStrictEqual({a: 2});
    });

    it('reads a newly added field only once when looking ahead for removals', () => {
        const target = {existing: 1, remove: 3};
        let reads = 0;
        const source = {
            existing: 2,
            get added() {
                reads++;
                return reads;
            },
            remove: null,
        };

        expect(utils.applyMergePatch(target, source)).toStrictEqual({existing: 2, added: 1});
        expect(reads).toBe(1);
    });

    it('does not put the source object itself in the result', () => {
        const source = {a: {b: 1}};
        const result = utils.applyMergePatch({}, source);
        expect(getProperty(result, 'a')).toStrictEqual(source.a);
        expect(getProperty(result, 'a')).not.toBe(source.a);
    });
});
