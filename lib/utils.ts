import {deepEqual} from 'fast-equals';
import type {OnyxInput, OnyxKey} from './types';
import * as Logger from './Logger';

type EmptyObject = Record<string, never>;
type EmptyValue = EmptyObject | null | undefined;

/**
 * A tuple where the first value is the path to the nested object that contains the
 * internal `ONYX_INTERNALS__REPLACE_OBJECT_MARK` flag, and the second value is the data we want to replace
 * in that path.
 *
 * This tuple will be used in SQLiteProvider to replace the nested object using `JSON_REPLACE`.
 * */
type FastMergeReplaceNullPatch = [string[], unknown];

type FastMergeOptions = {
    /** If true, null object values will be removed. */
    shouldRemoveNestedNulls?: boolean;

    /**
     * If set to "mark", we will mark objects that are set to null instead of simply removing them,
     * so that we can batch changes together, without losing information about the object removal.
     * If set to "replace", we will completely replace the marked objects with the new value instead of merging them.
     */
    objectRemovalMode?: 'mark' | 'replace' | 'none';

    /**
     * If true, a source array deep-equal to the target array keeps the target reference, so unchanged merges return the target.
     * Arrays inside an object are only compared when nothing else in it changed. Costs a deep comparison per array.
     */
    shouldKeepEqualArrays?: boolean;
};

type FastMergeMetadata = {
    /** The list of tuples that will be used in SQLiteProvider to replace the nested objects using `JSON_REPLACE`. */
    replaceNullPatches: FastMergeReplaceNullPatch[];
};

type FastMergeResult<TValue> = {
    /** The result of the merge. */
    result: TValue;

    /** The list of tuples that will be used in SQLiteProvider to replace the nested objects using `JSON_REPLACE`. */
    replaceNullPatches: FastMergeReplaceNullPatch[];
};

const ONYX_INTERNALS__REPLACE_OBJECT_MARK = 'ONYX_INTERNALS__REPLACE_OBJECT_MARK';
const OBJECT_CONSTRUCTOR_SOURCE = Function.prototype.toString.call(Object);
const APPLY_PATCH_FALLBACK_OPTIONS: FastMergeOptions = {
    shouldRemoveNestedNulls: true,
    objectRemovalMode: 'replace',
    shouldKeepEqualArrays: true,
};

/**
 * Merges two objects and removes null values if "shouldRemoveNestedNulls" is set to true
 *
 * We generally want to remove null values from objects written to disk and cache, because it decreases the amount of data stored in memory and on disk.
 */
function fastMerge<TValue>(target: TValue, source: TValue, options?: FastMergeOptions, metadata?: FastMergeMetadata, basePath: string[] = []): FastMergeResult<TValue> {
    if (!metadata) {
        // eslint-disable-next-line no-param-reassign
        metadata = {
            replaceNullPatches: [],
        };
    }

    // We have to ignore arrays, primitives and nullish values here,
    // otherwise "mergeObject" will throw an error,
    // because it expects an object as "source"
    if (!isMergeableObject(source)) {
        // Arrays are replaced, not merged, but a deep-equal source array keeps the target reference.
        const result = options?.shouldKeepEqualArrays && areDeepEqualArrays(target, source) ? target : source;
        return {result, replaceNullPatches: metadata.replaceNullPatches};
    }

    const mergedValue = mergeObject(
        target,
        source,
        {
            shouldRemoveNestedNulls: options?.shouldRemoveNestedNulls ?? false,
            objectRemovalMode: options?.objectRemovalMode ?? 'none',
            shouldKeepEqualArrays: options?.shouldKeepEqualArrays ?? false,
        },
        metadata,
        basePath,
    );

    return {result: mergedValue, replaceNullPatches: metadata.replaceNullPatches};
}

/**
 * Merges the source object into the target object.
 * @param target - The target object.
 * @param source - The source object.
 * @param options - The options for the merge.
 * @param metadata - The metadata for the merge.
 * @param basePath - The base path for the merge.
 * @returns - The merged object.
 */
function mergeObject<TObject extends Record<string, unknown>>(
    target: TObject | unknown | null | undefined,
    source: TObject,
    options: FastMergeOptions,
    metadata: FastMergeMetadata,
    basePath: string[],
): TObject {
    const destination: Record<string, unknown> = {};

    const targetObject = isMergeableObject(target) ? target : undefined;

    // Track whether the merge actually changed anything compared to target.
    // If nothing changed, we return the original target reference for reference stability.
    let hasChanged = !targetObject;

    // Keys whose array was replaced. Compared at the end, and only if nothing else changed,
    // since any other change gives the object a new reference anyway.
    let replacedArrayKeys: string[] | undefined;

    // First we want to copy over all keys from the target into the destination object,
    // in case "target" is a mergable object.
    // If "shouldRemoveNestedNulls" is true, we want to remove null values from the merged object
    // and therefore we need to omit keys where either the source or target value is null.
    if (targetObject) {
        for (const key of Object.keys(targetObject)) {
            const targetProperty = targetObject?.[key];
            const sourceProperty = source?.[key];

            // If "shouldRemoveNestedNulls" is true, we want to remove (nested) null values from the merged object.
            // If either the source or target value is null, we want to omit the key from the merged object.
            const shouldOmitNullishProperty = options.shouldRemoveNestedNulls && (targetProperty === null || sourceProperty === null);

            if (targetProperty === undefined || shouldOmitNullishProperty) {
                hasChanged = true;
                continue;
            }

            destination[key] = targetProperty;
        }
    }

    // After copying over all keys from the target object, we want to merge the source object into the destination object.
    for (const key of Object.keys(source)) {
        let targetProperty = targetObject?.[key];
        const sourceProperty = source?.[key] as Record<string, unknown>;

        // If "shouldRemoveNestedNulls" is true, we want to remove (nested) null values from the merged object.
        // If the source value is null, we want to omit the key from the merged object.
        const shouldOmitNullishProperty = options.shouldRemoveNestedNulls && sourceProperty === null;

        if (sourceProperty === undefined || shouldOmitNullishProperty) {
            continue;
        }

        // If the source value is not a mergable object, we need to set the key directly.
        if (!isMergeableObject(sourceProperty)) {
            const destinationProperty = destination[key];
            if (destinationProperty !== sourceProperty) {
                if (options.shouldKeepEqualArrays && !hasChanged && Array.isArray(destinationProperty) && Array.isArray(sourceProperty)) {
                    replacedArrayKeys ??= [];
                    replacedArrayKeys.push(key);
                } else {
                    hasChanged = true;
                }
            }
            destination[key] = sourceProperty;
            continue;
        }

        // If a batch recreates a deleted object, keep the replacement instruction for patch application.
        if (options.objectRemovalMode === 'mark' && targetProperty === null) {
            hasChanged = true;
            targetProperty = {[ONYX_INTERNALS__REPLACE_OBJECT_MARK]: true};
            metadata.replaceNullPatches.push([[...basePath, key], {...sourceProperty}]);
        }

        // Later, when merging the batched changes with the Onyx value, if a nested object of the batched changes
        // has the internal flag set, we replace the entire destination object with the source one and remove
        // the flag.
        if (options.objectRemovalMode === 'replace' && sourceProperty[ONYX_INTERNALS__REPLACE_OBJECT_MARK]) {
            hasChanged = true;
            // We do a spread here in order to have a new object reference and allow us to delete the internal flag
            // of the merged object only.
            const sourcePropertyWithoutMark = {...sourceProperty};
            delete sourcePropertyWithoutMark.ONYX_INTERNALS__REPLACE_OBJECT_MARK;
            // Built in "mark" mode, so it can still hold nested nulls.
            destination[key] = options.shouldRemoveNestedNulls ? removeNestedNullValues(sourcePropertyWithoutMark) : sourcePropertyWithoutMark;
            continue;
        }

        const merged = fastMerge(targetProperty, sourceProperty, options, metadata, [...basePath, key]).result;
        if (merged !== targetProperty) {
            hasChanged = true;
        }
        destination[key] = merged;
    }

    if (hasChanged) {
        return destination as TObject;
    }

    // Only arrays were replaced. If they are all deep-equal, the merge is a no-op.
    if (replacedArrayKeys) {
        for (const key of replacedArrayKeys) {
            if (!deepEqual(targetObject?.[key], destination[key])) {
                return destination as TObject;
            }
        }
    }

    return targetObject as TObject;
}

/** Copies the same enumerable string keys as mergeObject, omitting removals. */
function copyMergeTarget(target: Record<string, unknown>, removedKeys?: ReadonlySet<string>): Record<string, unknown> {
    if (!removedKeys && Object.getOwnPropertySymbols(target).length === 0) {
        return {...target};
    }

    // Skipping keys while copying preserves fast property access without deleting from the copy.
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(target)) {
        if (!removedKeys?.has(key)) {
            copy[key] = target[key];
        }
    }
    return copy;
}

/** Compares the array fields after the rest of the patch has proved to be a no-op. */
function areArrayFieldsEqual(target: Record<string, unknown>, source: Record<string, unknown>, keys: string[]): boolean {
    for (const key of keys) {
        if (!deepEqual(target[key], source[key])) {
            return false;
        }
    }
    return true;
}

/** Applies a patch without visiting untouched fields, reusing the target when the patch changes nothing. */
function applyMergePatch(target: unknown, source: unknown): unknown {
    if (!isMergeableObject(source)) {
        return areDeepEqualArrays(target, source) ? target : source;
    }

    return applyObjectPatch(target, source);
}

/** Patches a plain object, copying it only on a change. */
function applyObjectPatch(target: unknown, source: Record<string, unknown>): unknown {
    if (!isPlainObject(target)) {
        return fastMerge(target, source, APPLY_PATCH_FALLBACK_OPTIONS).result;
    }

    const sourceKeys = Object.keys(source);
    let result: Record<string, unknown> | undefined;
    let remainingValues: unknown[] | undefined;
    let remainingStart = 0;
    let removedKeys: Set<string> | undefined;
    // A different sign of zero only affects the output if another change creates a copy.
    let signedZeroUpdates: Array<[string, number]> | undefined;
    // Deep-compare arrays only if there were no other changes at this level.
    let replacedArrayKeys: string[] | undefined;

    for (let index = 0; index < sourceKeys.length; index++) {
        const key = sourceKeys[index];
        const sourceProperty = remainingValues ? remainingValues[index - remainingStart] : source[key];

        if (sourceProperty === undefined) {
            continue;
        }
        if (sourceProperty === null) {
            if (!result && Object.hasOwn(target, key)) {
                removedKeys ??= new Set();
                removedKeys.add(key);
            }
            continue;
        }

        const targetProperty = target[key];
        let mergedProperty: unknown = sourceProperty;
        if (isMergeableObject(sourceProperty)) {
            if (sourceProperty[ONYX_INTERNALS__REPLACE_OBJECT_MARK]) {
                const sourcePropertyWithoutMark = {...sourceProperty};
                delete sourcePropertyWithoutMark[ONYX_INTERNALS__REPLACE_OBJECT_MARK];
                // A marked replacement can still hold nulls.
                mergedProperty = removeNestedNullValues(sourcePropertyWithoutMark);
            } else {
                mergedProperty = applyObjectPatch(targetProperty, sourceProperty);
                if (mergedProperty === targetProperty) {
                    continue;
                }
            }
        } else if (sourceProperty === targetProperty) {
            // The regular merge treats signed zeros as equal when deciding whether to reuse
            // the target, but uses the source's sign if a sibling changes.
            if (sourceProperty === 0 && !Object.is(sourceProperty, targetProperty)) {
                if (!result) {
                    signedZeroUpdates ??= [];
                    signedZeroUpdates.push([key, sourceProperty]);
                } else {
                    result[key] = sourceProperty;
                }
            }
            continue;
        } else if (!result && !removedKeys && Array.isArray(targetProperty) && Array.isArray(sourceProperty)) {
            replacedArrayKeys ??= [];
            replacedArrayKeys.push(key);
            continue;
        }

        if (!result) {
            // Find removals before the one target copy, and keep the values for the rest of the merge.
            remainingStart = index + 1;
            if (remainingStart < sourceKeys.length) {
                remainingValues = [];
                for (let nextIndex = remainingStart; nextIndex < sourceKeys.length; nextIndex++) {
                    const nextKey = sourceKeys[nextIndex];
                    const value = source[nextKey];
                    remainingValues.push(value);
                    if (value === null && Object.hasOwn(target, nextKey)) {
                        removedKeys ??= new Set();
                        removedKeys.add(nextKey);
                    }
                }
            }
            result = copyMergeTarget(target, removedKeys);
        }
        result[key] = mergedProperty;
    }

    if (replacedArrayKeys) {
        if (!result && !removedKeys && areArrayFieldsEqual(target, source, replacedArrayKeys)) {
            return target;
        }

        result ??= copyMergeTarget(target, removedKeys);
        for (const key of replacedArrayKeys) {
            result[key] = source[key];
        }
    }

    if (!result && !removedKeys) {
        return target;
    }

    result ??= copyMergeTarget(target, removedKeys);
    if (signedZeroUpdates) {
        for (const [key, value] of signedZeroUpdates) {
            result[key] = value;
        }
    }
    return result;
}

/** Batches patches while preserving null deletions and marking objects recreated after a deletion. */
function combineMergePatches<TChange>(changes: TChange[]): FastMergeResult<TChange>;
function combineMergePatches(changes: unknown[]): FastMergeResult<unknown> {
    const lastChange = changes.at(-1);
    const metadata: FastMergeMetadata = {replaceNullPatches: []};
    if (Array.isArray(lastChange) || !changes.some((change) => change && typeof change === 'object')) {
        return {result: lastChange, replaceNullPatches: metadata.replaceNullPatches};
    }

    const options: FastMergeOptions = {objectRemovalMode: 'mark'};
    let result: unknown = {};
    for (const change of changes) {
        result = fastMerge(result, change, options, metadata).result;
    }
    return {result, replaceNullPatches: metadata.replaceNullPatches};
}

/** Checks whether the given object is an object and not null/undefined. */
function isEmptyObject<T>(obj: T | EmptyValue): obj is EmptyValue {
    if (typeof obj !== 'object') {
        return false;
    }

    // Use for-in loop to avoid an unnecessary array allocation from Object.keys()
    // oxlint-disable-next-line core/no-restricted-syntax
    for (const key in obj) {
        if (Object.hasOwn(obj, key)) {
            return false;
        }
    }

    return true;
}

/**
 * Checks whether the given value can be merged. It has to be an object, but not an array, RegExp or Date.
 * Mostly copied from https://medium.com/@lubaka.a/how-to-remove-lodash-performance-improvement-b306669ad0e1.
 */
function isMergeableObject<TObject extends Record<string, unknown>>(value: unknown): value is TObject {
    return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof RegExp) && !(value instanceof Date);
}

/** Recognizes plain records, including values cloned in another realm by storage. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object') {
        return false;
    }

    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === null || prototype === Object.prototype) {
        return true;
    }

    if (typeof prototype !== 'object' || Object.getPrototypeOf(prototype) !== null) {
        return false;
    }

    const constructor: unknown = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
    return typeof constructor === 'function' && Function.prototype.toString.call(constructor) === OBJECT_CONSTRUCTOR_SOURCE;
}

/** Checks whether both values are arrays with deep-equal contents. */
function areDeepEqualArrays(a: unknown, b: unknown): boolean {
    return Array.isArray(a) && Array.isArray(b) && deepEqual(a, b);
}

/** Checks whether the value is a non-null object that isn't an array. */
function isNonArrayObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Cheap pre-check for a deep comparison: reports whether two plain objects differ in a top-level primitive property.
 * It allocates nothing and returns at the first difference, so a value that really changed usually skips the full
 * `deepEqual()` (which allocates both objects' key lists before comparing anything). `true` always means "not deep-equal";
 * `false` means "unknown", so the caller still has to run the full comparison.
 */
function hasTopLevelPrimitiveChange(a: unknown, b: unknown): boolean {
    if (!isNonArrayObject(a) || !isNonArrayObject(b)) {
        return false;
    }

    // oxlint-disable-next-line core/no-restricted-syntax, guard-for-in
    for (const key in a) {
        const valueA = a[key];
        const valueB = b[key];
        if (valueA === valueB || (typeof valueA === 'object' && valueA !== null) || (typeof valueB === 'object' && valueB !== null)) {
            continue;
        }
        // Both are primitives (or nullish) and differ. Two NaNs count as equal, matching `deepEqual()`.
        // oxlint-disable-next-line no-self-compare
        if (valueA === valueA || valueB === valueB) {
            return true;
        }
    }

    return false;
}

/**
 * Reports whether a value needs cleaning (nested null/undefined, or the replace-object mark) before it's
 * safe to store by reference. Read-only, non-allocating.
 */
function needsNormalization(value: unknown): boolean {
    if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }

    // Use for-in loop to avoid an unnecessary array allocation from Object.keys()
    // oxlint-disable-next-line core/no-restricted-syntax, guard-for-in
    for (const key in value) {
        if (key === ONYX_INTERNALS__REPLACE_OBJECT_MARK) {
            return true;
        }

        const propertyValue = (value as Record<string, unknown>)[key];

        if (propertyValue === null || propertyValue === undefined) {
            return true;
        }

        if (typeof propertyValue === 'object' && !Array.isArray(propertyValue) && needsNormalization(propertyValue)) {
            return true;
        }
    }

    return false;
}

/**
 * Deep removes nested null values from the given value, leaving arrays as they are. Returns the original reference if no nulls were found.
 *
 * Objects that are the same reference as the object at the same path in `nullFreeReference` are returned without being traversed,
 * so `nullFreeReference` must hold no nested nulls outside arrays (pass the live cache value).
 */
function removeNestedNullValues<TValue extends OnyxInput<OnyxKey> | null>(value: TValue, nullFreeReference?: unknown): TValue {
    if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) {
        return value;
    }

    if (value === nullFreeReference) {
        if (process.env.NODE_ENV === 'development' && needsNormalization(value)) {
            Logger.logAlert('removeNestedNullValues skipped a cached subtree that holds nested null values. Onyx values must not be mutated in place.');
        }
        return value;
    }

    const reference = nullFreeReference !== null && typeof nullFreeReference === 'object' && !Array.isArray(nullFreeReference) ? (nullFreeReference as Record<string, unknown>) : undefined;
    let hasChanged = false;
    const result: Record<string, unknown> = {};

    // oxlint-disable-next-line core/no-restricted-syntax, guard-for-in
    for (const key in value) {
        const propertyValue = value[key];

        if (propertyValue === null || propertyValue === undefined) {
            hasChanged = true;
            continue;
        }

        if (typeof propertyValue === 'object' && !Array.isArray(propertyValue)) {
            const cleaned = removeNestedNullValues(propertyValue, reference?.[key]);
            if (cleaned !== propertyValue) {
                hasChanged = true;
            }
            result[key] = cleaned;
        } else {
            result[key] = propertyValue;
        }
    }

    return hasChanged ? (result as TValue) : value;
}

/** Formats the action name by uppercasing and adding the key if provided. */
function formatActionName(method: string, key?: OnyxKey): string {
    return key ? `${method.toUpperCase()}/${key}` : method.toUpperCase();
}

/** validate that the update and the existing value are compatible */
function checkCompatibilityWithExistingValue(
    value: unknown,
    existingValue: unknown,
): {isCompatible: boolean; existingValueType?: string; newValueType?: string; isEmptyArrayCoercion?: boolean} {
    if (!existingValue || !value) {
        return {
            isCompatible: true,
        };
    }

    // PHP's associative arrays cannot distinguish between an empty list and an
    // empty object, so it encodes both as []. A key that should hold an
    // object may arrive from the server as [] and be stored that way. If
    // we then try to MERGE an object into that key, the array-vs-object type check
    // would normally block it. Since an empty array carries no data worth
    // preserving, we treat it as compatible with an object update and coerce it.
    const isObjectValue = typeof value === 'object' && !Array.isArray(value);
    if (Array.isArray(existingValue) && existingValue.length === 0 && isObjectValue) {
        return {isCompatible: true, isEmptyArrayCoercion: true};
    }

    const existingValueType = Array.isArray(existingValue) ? 'array' : 'non-array';
    const newValueType = Array.isArray(value) ? 'array' : 'non-array';
    if (existingValueType !== newValueType) {
        return {
            isCompatible: false,
            existingValueType,
            newValueType,
        };
    }
    return {
        isCompatible: true,
    };
}

/**
 * Filters an object based on a condition and an inclusion flag.
 *
 * @param obj - The object to filter.
 * @param condition - The condition to apply.
 * @param include - If true, include entries that match the condition; otherwise, exclude them.
 * @returns The filtered object.
 */
function filterObject<TValue>(obj: Record<string, TValue>, condition: string | string[] | ((entry: [string, TValue]) => boolean), include: boolean): Record<string, TValue> {
    const result: Record<string, TValue> = {};
    const entries = Object.entries(obj);

    for (const [key, value] of entries) {
        let shouldInclude: boolean;

        if (Array.isArray(condition)) {
            shouldInclude = condition.includes(key);
        } else if (typeof condition === 'string') {
            shouldInclude = key === condition;
        } else {
            shouldInclude = condition([key, value]);
        }

        if (include ? shouldInclude : !shouldInclude) {
            result[key] = value;
        }
    }

    return result;
}

/**
 * Picks entries from an object based on a condition.
 *
 * @param obj - The object to pick entries from.
 * @param condition - The condition to determine which entries to pick.
 * @returns The object containing only the picked entries.
 */
function pick<TValue>(obj: Record<string, TValue>, condition: string | string[] | ((entry: [string, TValue]) => boolean)): Record<string, TValue> {
    return filterObject(obj, condition, true);
}

/**
 * Omits entries from an object based on a condition.
 *
 * @param obj - The object to omit entries from.
 * @param condition - The condition to determine which entries to omit.
 * @returns The object containing only the remaining entries after omission.
 */
function omit<TValue>(obj: Record<string, TValue>, condition: string | string[] | ((entry: [string, TValue]) => boolean)): Record<string, TValue> {
    return filterObject(obj, condition, false);
}

/**
 * Splits an array into chunks no larger than maxChunkSize.
 */
function chunkArray<T>(items: readonly T[], maxChunkSize: number): T[][] {
    if (items.length === 0) {
        return [];
    }

    if (items.length <= maxChunkSize) {
        return [items as T[]];
    }

    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += maxChunkSize) {
        chunks.push(items.slice(i, i + maxChunkSize));
    }
    return chunks;
}

export default {
    fastMerge,
    applyMergePatch,
    combineMergePatches,
    isEmptyObject,
    formatActionName,
    removeNestedNullValues,
    needsNormalization,
    hasTopLevelPrimitiveChange,
    checkCompatibilityWithExistingValue,
    pick,
    omit,
    chunkArray,
    ONYX_INTERNALS__REPLACE_OBJECT_MARK,
};
export type {FastMergeResult, FastMergeReplaceNullPatch, FastMergeOptions};
