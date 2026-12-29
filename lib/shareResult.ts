type SharedFunction = (...args: never[]) => unknown;

type SingleArgCache = {
    results: WeakMap<WeakKey, {result: unknown}>;
    lastKey: WeakKey | undefined;
    lastResult: unknown;
};

type ArgsTrieNode = {
    byReference: WeakMap<WeakKey, ArgsTrieNode>;
    byValue: Map<unknown, ArgsTrieNode>;
    hasResult: boolean;
    result: unknown;
};

type MultiArgCache = {
    root: ArgsTrieNode;
    lastResult: unknown;
};

const MAX_CACHED_ARGS = 16;

const NULL_KEY = Object.freeze({});
const UNDEFINED_KEY = Object.freeze({});

const singleArgCaches = new WeakMap<SharedFunction, SingleArgCache>();

const multiArgCaches = new WeakMap<SharedFunction, Map<number, MultiArgCache>>();

function isObjectOrFunction(arg: unknown): arg is WeakKey {
    return (typeof arg === 'object' && arg !== null) || typeof arg === 'function';
}

function toReferenceKey(arg: unknown): WeakKey | undefined {
    if (arg === null) {
        return NULL_KEY;
    }
    if (arg === undefined) {
        return UNDEFINED_KEY;
    }
    return isObjectOrFunction(arg) ? arg : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function isShallowEqual(first: unknown, second: unknown): boolean {
    if (Object.is(first, second)) {
        return true;
    }
    if (Array.isArray(first) || Array.isArray(second)) {
        return Array.isArray(first) && Array.isArray(second) && first.length === second.length && first.every((value, index) => Object.is(value, second[index]));
    }
    if (!isPlainRecord(first) || !isPlainRecord(second)) {
        return false;
    }
    const firstKeys = Object.keys(first);
    if (firstKeys.length !== Object.keys(second).length) {
        return false;
    }
    return firstKeys.every((key) => key in second && Object.is(first[key], second[key]));
}

function keepLastResultIfEqual(lastResult: unknown, args: readonly unknown[], result: unknown): unknown {
    const isPassedThroughArg = args.includes(result);
    return !isPassedThroughArg && isShallowEqual(result, lastResult) ? lastResult : result;
}

function shareResultSingleArg<TArgs extends readonly unknown[], TResult>(fn: (...args: TArgs) => TResult, args: TArgs, key: WeakKey): TResult {
    let cache = singleArgCaches.get(fn);
    if (!cache) {
        cache = {results: new WeakMap(), lastKey: undefined, lastResult: undefined};
        singleArgCaches.set(fn, cache);
    }

    if (cache.lastKey !== key) {
        let cached = cache.results.get(key);
        if (!cached) {
            cached = {result: keepLastResultIfEqual(cache.lastResult, args, fn(...args))};
            cache.results.set(key, cached);
        }
        cache.lastKey = key;
        cache.lastResult = cached.result;
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the cache only holds results of this fn
    return cache.lastResult as TResult;
}

function createNode(): ArgsTrieNode {
    return {byReference: new WeakMap(), byValue: new Map(), hasResult: false, result: undefined};
}

function getArgsShape(args: readonly unknown[]): number | undefined {
    if (args.length > MAX_CACHED_ARGS) {
        return undefined;
    }

    let shape = 1;
    let hasObjectArg = false;
    let hasValueArg = false;
    for (const arg of args) {
        const isKeyedByReference = toReferenceKey(arg) !== undefined;
        shape = shape * 2 + (isKeyedByReference ? 1 : 0);
        hasObjectArg ||= isObjectOrFunction(arg);
        hasValueArg ||= !isKeyedByReference;
    }

    const wouldNeverBeReleased = hasValueArg && !hasObjectArg;
    return wouldNeverBeReleased ? undefined : shape;
}

function getMultiArgCache(fn: SharedFunction, shape: number): MultiArgCache {
    let cachesByShape = multiArgCaches.get(fn);
    if (!cachesByShape) {
        cachesByShape = new Map();
        multiArgCaches.set(fn, cachesByShape);
    }
    let cache = cachesByShape.get(shape);
    if (!cache) {
        cache = {root: createNode(), lastResult: undefined};
        cachesByShape.set(shape, cache);
    }
    return cache;
}

function getOrCreateChildByReference(node: ArgsTrieNode, key: WeakKey): ArgsTrieNode {
    let child = node.byReference.get(key);
    if (!child) {
        child = createNode();
        node.byReference.set(key, child);
    }
    return child;
}

function getOrCreateChildByValue(node: ArgsTrieNode, value: unknown): ArgsTrieNode {
    let child = node.byValue.get(value);
    if (!child) {
        child = createNode();
        node.byValue.set(value, child);
    }
    return child;
}

function getOrCreateNode(root: ArgsTrieNode, args: readonly unknown[]): ArgsTrieNode {
    let node = root;
    for (const arg of args) {
        const key = toReferenceKey(arg);
        if (key) {
            node = getOrCreateChildByReference(node, key);
        }
    }
    for (const arg of args) {
        if (toReferenceKey(arg) === undefined) {
            node = getOrCreateChildByValue(node, arg);
        }
    }
    return node;
}

function shareResultMultiArg<TArgs extends readonly unknown[], TResult>(fn: (...args: TArgs) => TResult, args: TArgs, shape: number): TResult {
    const cache = getMultiArgCache(fn, shape);
    const node = getOrCreateNode(cache.root, args);

    if (!node.hasResult) {
        node.result = keepLastResultIfEqual(cache.lastResult, args, fn(...args));
        node.hasResult = true;
        cache.lastResult = node.result;
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the node only holds results of this fn
    return node.result as TResult;
}

function shareResult<TArgs extends readonly unknown[], TResult>(fn: (...args: TArgs) => TResult, ...args: TArgs): TResult {
    if (args.length === 1) {
        const key = toReferenceKey(args[0]);
        return key ? shareResultSingleArg(fn, args, key) : fn(...args);
    }

    const shape = getArgsShape(args);
    return shape === undefined ? fn(...args) : shareResultMultiArg(fn, args, shape);
}

export default shareResult;
