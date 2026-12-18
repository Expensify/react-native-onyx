type CacheNode = {
    byObject: WeakMap<WeakKey, CacheNode>;
    byPrimitive: Map<unknown, CacheNode>;
    hasResult: boolean;
    result?: unknown;
};

type CacheRoot = {
    node: CacheNode;
    hasLastResult: boolean;
    lastResult?: unknown;
};

const NULL_KEY = Object.freeze({});
const UNDEFINED_KEY = Object.freeze({});

type SingleArgRoot = {
    results: WeakMap<WeakKey, {result: unknown}>;
    hasLastResult: boolean;
    lastResult?: unknown;

    lastKey?: WeakKey;
};

type SharedFunction = (...args: never[]) => unknown;

const singleArgRoots = new WeakMap<SharedFunction, SingleArgRoot>();

const rootsByFunction = new WeakMap<SharedFunction, Map<number, CacheRoot>>();

const MAX_CACHED_ARGS = 16;

function createNode(): CacheNode {
    return {byObject: new WeakMap(), byPrimitive: new Map(), hasResult: false};
}

function toObjectKey(arg: unknown): WeakKey | undefined {
    if (arg === null) {
        return NULL_KEY;
    }
    if (arg === undefined) {
        return UNDEFINED_KEY;
    }
    if (typeof arg === 'object' || typeof arg === 'function') {
        return arg;
    }
    return undefined;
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

function childOf(node: CacheNode, arg: unknown): CacheNode {
    const objectKey = toObjectKey(arg);
    if (objectKey) {
        let child = node.byObject.get(objectKey);
        if (!child) {
            child = createNode();
            node.byObject.set(objectKey, child);
        }
        return child;
    }

    let child = node.byPrimitive.get(arg);
    if (!child) {
        child = createNode();
        node.byPrimitive.set(arg, child);
    }
    return child;
}

function pickStableResult(hasLastResult: boolean, lastResult: unknown, args: readonly unknown[], result: unknown): unknown {
    return hasLastResult && !args.includes(result) && isShallowEqual(result, lastResult) ? lastResult : result;
}

function isObjectArgAt(objectArgBits: number, index: number): boolean {
    return Math.floor(objectArgBits / 2 ** index) % 2 === 1;
}

function sharedSingleArg<TArgs extends readonly unknown[], TResult>(fn: (...args: TArgs) => TResult, args: TArgs, key: WeakKey): TResult {
    let root = singleArgRoots.get(fn);
    if (!root) {
        root = {results: new WeakMap(), hasLastResult: false};
        singleArgRoots.set(fn, root);
    }
    if (root.lastKey === key) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the root only holds results of this fn
        return root.lastResult as TResult;
    }
    const cached = root.results.get(key);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the root only holds results of this fn
    const result = (cached ? cached.result : pickStableResult(root.hasLastResult, root.lastResult, args, fn(...args))) as TResult;
    if (!cached) {
        root.results.set(key, {result});
    }
    root.lastKey = key;
    root.lastResult = result;
    root.hasLastResult = true;
    return result;
}

function shared<TArgs extends readonly unknown[], TResult>(fn: (...args: TArgs) => TResult, ...args: TArgs): TResult {
    if (args.length === 1) {
        const key = toObjectKey(args[0]);
        return key ? sharedSingleArg(fn, args, key) : fn(...args);
    }
    if (args.length > MAX_CACHED_ARGS) {
        return fn(...args);
    }

    let objectArgBits = 0;
    let hasReleasableArg = false;
    let hasPrimitiveArg = false;
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (toObjectKey(arg) === undefined) {
            hasPrimitiveArg = true;
            continue;
        }
        objectArgBits += 2 ** index;
        hasReleasableArg ||= arg !== null && arg !== undefined;
    }
    if (!hasReleasableArg && hasPrimitiveArg) {
        return fn(...args);
    }

    let roots = rootsByFunction.get(fn);
    if (!roots) {
        roots = new Map();
        rootsByFunction.set(fn, roots);
    }
    const shape = args.length * 2 ** MAX_CACHED_ARGS + objectArgBits;
    let root = roots.get(shape);
    if (!root) {
        root = {node: createNode(), hasLastResult: false};
        roots.set(shape, root);
    }
    let node = root.node;
    for (let index = 0; index < args.length; index++) {
        if (isObjectArgAt(objectArgBits, index)) {
            node = childOf(node, args[index]);
        }
    }
    for (let index = 0; index < args.length; index++) {
        if (!isObjectArgAt(objectArgBits, index)) {
            node = childOf(node, args[index]);
        }
    }

    if (node.hasResult) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the node only holds results of this fn
        return node.result as TResult;
    }
    const result = pickStableResult(root.hasLastResult, root.lastResult, args, fn(...args));
    root.lastResult = result;
    root.hasLastResult = true;
    node.result = result;
    node.hasResult = true;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- pickStableResult returns this result or an earlier one of the same fn
    return result as TResult;
}

export default shared;
