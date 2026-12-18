import cache from './OnyxCache';
import type {OnyxCollection} from './types';
import createParamsCache from './paramsCache';
import type {ParamsCache} from './paramsCache';

type MappedCollection<TResult> = Readonly<Record<string, TResult>>;

type MemberMapper<TMember, TParams extends readonly unknown[], TResult> = (member: TMember, memberKey: string, ...params: TParams) => TResult | undefined;

type MapperState<TMember, TParams extends readonly unknown[], TResult> = {
    mapMember: MemberMapper<TMember, TParams, TResult>;
    params: TParams;
    resultsByMember: WeakMap<WeakKey, {memberKey: string; result: TResult | undefined}>;
    outputsBySnapshot: WeakMap<WeakKey, MappedCollection<TResult>>;
    lastOutput: MappedCollection<TResult>;
};

const MAX_PARAMS_PER_MAPPER = 8;

const EMPTY_OUTPUT: MappedCollection<never> = Object.freeze({});

const statesByMapper = new WeakMap<MemberMapper<never, never, unknown>, ParamsCache<readonly unknown[], unknown>>();

function getState<TMember, TParams extends readonly unknown[], TResult>(mapMember: MemberMapper<TMember, TParams, TResult>, params: TParams): MapperState<TMember, TParams, TResult> {
    let states = statesByMapper.get(mapMember);
    if (!states) {
        states = createParamsCache(MAX_PARAMS_PER_MAPPER);
        statesByMapper.set(mapMember, states);
    }
    let state = states.get(params);
    if (!state) {
        state = {mapMember, params, resultsByMember: new WeakMap(), outputsBySnapshot: new WeakMap(), lastOutput: EMPTY_OUTPUT} satisfies MapperState<TMember, TParams, TResult>;
        states.add(params, state);
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- every state under this mapper was created for it above
    return state as MapperState<TMember, TParams, TResult>;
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

function mapCachedMember<TMember, TParams extends readonly unknown[], TResult>(state: MapperState<TMember, TParams, TResult>, member: TMember, memberKey: string): TResult | undefined {
    if (typeof member !== 'object' || member === null) {
        return state.mapMember(member, memberKey, ...state.params);
    }
    const cached = state.resultsByMember.get(member);
    if (cached?.memberKey === memberKey) {
        return cached.result;
    }
    const result = state.mapMember(member, memberKey, ...state.params);
    state.resultsByMember.set(member, {memberKey, result});
    return result;
}

function patchPreviousOutput<TMember, TParams extends readonly unknown[], TResult>(
    state: MapperState<TMember, TParams, TResult>,
    collection: NonNullable<OnyxCollection<TMember>>,
): MappedCollection<TResult> | undefined {
    const changes = cache.getCollectionSnapshotChanges(collection);
    const previousOutput = changes ? state.outputsBySnapshot.get(changes.previous) : undefined;
    if (!changes || !previousOutput) {
        return undefined;
    }

    let output: Record<string, TResult> | undefined;
    for (const memberKey of changes.changedKeys) {
        const member = collection[memberKey];
        const result = member === undefined ? undefined : mapCachedMember(state, member, memberKey);
        const wasInOutput = memberKey in previousOutput;

        if (result === undefined) {
            if (wasInOutput) {
                // Removing a key makes a copy slow to read, so a member that leaves the output rebuilds it
                return undefined;
            }
            continue;
        }
        if (wasInOutput && Object.is(result, previousOutput[memberKey])) {
            continue;
        }

        const isNewMember = changes.previous[memberKey] === undefined;
        const wouldBreakCollectionOrder = !wasInOutput && !isNewMember;
        if (wouldBreakCollectionOrder) {
            return undefined;
        }
        output ??= {...previousOutput};
        output[memberKey] = result;
    }
    return output ? Object.freeze(output) : previousOutput;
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

function mapAllMembers<TMember, TParams extends readonly unknown[], TResult>(
    state: MapperState<TMember, TParams, TResult>,
    collection: NonNullable<OnyxCollection<TMember>>,
): MappedCollection<TResult> {
    const output: Record<string, TResult> = {};
    let outputSize = 0;
    for (const memberKey of Object.keys(collection)) {
        const member = collection[memberKey];
        if (member === undefined) {
            continue;
        }
        const result = mapCachedMember(state, member, memberKey);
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

function mapCollection<TMember, TParams extends readonly unknown[], TResult>(
    collection: OnyxCollection<TMember>,
    mapMember: MemberMapper<TMember, TParams, TResult>,
    ...params: TParams
): MappedCollection<TResult> {
    if (!collection) {
        return EMPTY_OUTPUT;
    }

    // The cache lookup goes first: Object.isFrozen walks every key of a large collection, so only a miss pays for it
    const state = getState(mapMember, params);
    const cachedOutput = state.outputsBySnapshot.get(collection);
    if (cachedOutput) {
        return cachedOutput;
    }
    if (!Object.isFrozen(collection)) {
        return mapWithoutCache(collection, mapMember, params);
    }

    const output = patchPreviousOutput(state, collection) ?? mapAllMembers(state, collection);
    state.lastOutput = output;
    state.outputsBySnapshot.set(collection, output);
    return output;
}

export default mapCollection;
export type {MappedCollection, MemberMapper};
