import cache from './OnyxCache';
import type {OnyxCollection} from './types';
import createParamsCache from './paramsCache';
import type {ParamsCache} from './paramsCache';

type MappedCollection<TResult> = Readonly<Record<string, TResult>>;

type MemberMapper<TMember, TParams extends readonly unknown[], TResult> = (member: TMember, memberKey: string, ...params: TParams) => TResult | undefined;

type MemberResult<TResult> = {
    memberKey: string;
    result: TResult | undefined;
};

type MapperState<TResult> = {
    memberResults: WeakMap<WeakKey, MemberResult<TResult>>;
    outputs: WeakMap<WeakKey, MappedCollection<TResult>>;
    lastOutput: MappedCollection<TResult>;
};

const MAX_PARAMS_PER_MAPPER = 8;

const EMPTY_OUTPUT: MappedCollection<never> = Object.freeze({});

const statesByMapper = new WeakMap<MemberMapper<never, never, unknown>, ParamsCache<readonly unknown[], MapperState<unknown>>>();

function getState<TResult>(mapMember: MemberMapper<never, never, unknown>, params: readonly unknown[]): MapperState<TResult> {
    let states = statesByMapper.get(mapMember);
    if (!states) {
        states = createParamsCache(MAX_PARAMS_PER_MAPPER);
        statesByMapper.set(mapMember, states);
    }
    let state = states.get(params);
    if (!state) {
        state = {memberResults: new WeakMap(), outputs: new WeakMap(), lastOutput: EMPTY_OUTPUT};
        states.add(params, state);
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- every state under this mapper holds its results
    return state as MapperState<TResult>;
}

function hasSameEntries<TResult>(output: Record<string, TResult>, outputSize: number, previous: MappedCollection<TResult>): boolean {
    const previousKeys = Object.keys(previous);
    if (previousKeys.length !== outputSize) {
        return false;
    }
    for (const key of previousKeys) {
        if (!(key in output) || !Object.is(output[key], previous[key])) {
            return false;
        }
    }
    return true;
}

function mapWithoutCache<TMember, TParams extends readonly unknown[], TResult>(
    collection: NonNullable<OnyxCollection<TMember>>,
    mapMember: MemberMapper<TMember, TParams, TResult>,
    params: TParams,
): MappedCollection<TResult> {
    const output: Record<string, TResult> = {};
    for (const memberKey of Object.keys(collection)) {
        const member = collection[memberKey];
        if (member === undefined) {
            continue;
        }
        const result = mapMember(member, memberKey, ...params);
        if (result !== undefined) {
            output[memberKey] = result;
        }
    }
    return Object.freeze(output);
}

function mapCollection<TMember, TParams extends readonly unknown[], TResult>(
    collection: OnyxCollection<TMember>,
    mapMember: MemberMapper<TMember, TParams, TResult>,
    ...params: TParams
): MappedCollection<TResult> {
    if (!collection) {
        return EMPTY_OUTPUT;
    }
    // The cache lookup goes first: Object.isFrozen walks every key of a large collection, so only a miss pays for it
    const state = getState<TResult>(mapMember, params);
    const cachedOutput = state.outputs.get(collection);
    if (cachedOutput) {
        return cachedOutput;
    }
    if (!Object.isFrozen(collection)) {
        return mapWithoutCache(collection, mapMember, params);
    }

    const nextOutput = patchLastOutput(state, collection, mapMember, params) ?? mapAllMembers(state, collection, mapMember, params);
    state.lastOutput = nextOutput;
    state.outputs.set(collection, nextOutput);
    return nextOutput;
}

function getMemberResult<TMember, TParams extends readonly unknown[], TResult>(
    state: MapperState<TResult>,
    member: TMember,
    memberKey: string,
    mapMember: MemberMapper<TMember, TParams, TResult>,
    params: TParams,
): TResult | undefined {
    if (typeof member !== 'object' || member === null) {
        return mapMember(member, memberKey, ...params);
    }
    const cachedResult = state.memberResults.get(member);
    if (cachedResult?.memberKey === memberKey) {
        return cachedResult.result;
    }
    const result = mapMember(member, memberKey, ...params);
    state.memberResults.set(member, {memberKey, result});
    return result;
}

function patchLastOutput<TMember, TParams extends readonly unknown[], TResult>(
    state: MapperState<TResult>,
    collection: NonNullable<OnyxCollection<TMember>>,
    mapMember: MemberMapper<TMember, TParams, TResult>,
    params: TParams,
): MappedCollection<TResult> | undefined {
    const changes = cache.getCollectionSnapshotChanges(collection);
    const lastOutput = changes ? state.outputs.get(changes.previous) : undefined;
    if (!changes || !lastOutput) {
        return undefined;
    }

    let output: Record<string, TResult> | undefined;
    for (const memberKey of changes.changedKeys) {
        const member = collection[memberKey];
        const result = member === undefined ? undefined : getMemberResult(state, member, memberKey, mapMember, params);
        const isInLastOutput = memberKey in lastOutput;
        if (isInLastOutput && Object.is(result, lastOutput[memberKey])) {
            continue;
        }
        if (result === undefined) {
            if (isInLastOutput) {
                // Removing a key makes a copy slow to read, so a member that leaves the output rebuilds it
                return undefined;
            }
            continue;
        }
        if (!isInLastOutput && changes.previous[memberKey] !== undefined) {
            return undefined;
        }
        output ??= {...lastOutput};
        output[memberKey] = result;
    }
    return output ? Object.freeze(output) : lastOutput;
}

function mapAllMembers<TMember, TParams extends readonly unknown[], TResult>(
    state: MapperState<TResult>,
    collection: NonNullable<OnyxCollection<TMember>>,
    mapMember: MemberMapper<TMember, TParams, TResult>,
    params: TParams,
): MappedCollection<TResult> {
    const output: Record<string, TResult> = {};
    let outputSize = 0;
    for (const memberKey of Object.keys(collection)) {
        const member = collection[memberKey];
        if (member === undefined) {
            continue;
        }
        const result = getMemberResult(state, member, memberKey, mapMember, params);
        if (result !== undefined) {
            output[memberKey] = result;
            outputSize++;
        }
    }

    if (outputSize === 0) {
        return EMPTY_OUTPUT;
    }
    if (hasSameEntries(output, outputSize, state.lastOutput)) {
        return state.lastOutput;
    }
    return Object.freeze(output);
}

export default mapCollection;
export type {MappedCollection, MemberMapper};
