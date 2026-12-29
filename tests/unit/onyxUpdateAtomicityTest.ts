import type {Connection} from '../../lib/Onyx';
import type {OnyxKey, OnyxUpdate} from '../../lib/types';

import Onyx from '../../lib';
import cache from '../../lib/OnyxCache';
import OnyxUtils from '../../lib/OnyxUtils';
import Storage from '../../lib/storage';
import waitForPromisesToResolve from '../utils/waitForPromisesToResolve';

const ONYX_KEYS = {
    FIRST: 'first',
    SECOND: 'second',
    UNSET: 'unset',
    COLLECTION: {
        REPORT: 'report_',
        POLICY: 'policy_',
        TRANSACTION: 'transaction_',
        SNAPSHOT: 'snapshot_',
    },
};

const REPORT_1 = `${ONYX_KEYS.COLLECTION.REPORT}1`;
const REPORT_2 = `${ONYX_KEYS.COLLECTION.REPORT}2`;
const POLICY_1 = `${ONYX_KEYS.COLLECTION.POLICY}1`;
const POLICY_2 = `${ONYX_KEYS.COLLECTION.POLICY}2`;
const TRANSACTION_1 = `${ONYX_KEYS.COLLECTION.TRANSACTION}1`;
const TRANSACTION_2 = `${ONYX_KEYS.COLLECTION.TRANSACTION}2`;
const SNAPSHOT_1 = `${ONYX_KEYS.COLLECTION.SNAPSHOT}1`;

/**
 * Connects to every key in `keys` and, on each notification, records whether every key in
 * `expected` already holds its expected value in the cache.
 */
function recordCacheStateOnNotify(keys: OnyxKey[], expected: Record<OnyxKey, unknown>) {
    const observations: Array<{key: OnyxKey; missing: OnyxKey[]}> = [];
    let isRecording = false;
    const connections = keys.map((key) =>
        Onyx.connect({
            key,
            callback: () => {
                if (!isRecording) {
                    return;
                }
                const missing = Object.keys(expected).filter((expectedKey) => JSON.stringify(cache.get(expectedKey)) !== JSON.stringify(expected[expectedKey]));
                observations.push({key, missing});
            },
        }),
    );

    return {
        observations,
        start: () => {
            isRecording = true;
        },
        stop: () => {
            isRecording = false;
            for (const connection of connections) {
                connection.unsubscribe();
            }
        },
    };
}

describe('Onyx.update atomicity', () => {
    let connections: Connection[] = [];

    beforeAll(() => {
        Onyx.init({
            keys: ONYX_KEYS,
            snapshotMergeKeys: ['pendingAction'],
        });
    });

    afterEach(() => {
        for (const connection of connections) {
            connection.unsubscribe();
        }
        connections = [];
        return Onyx.clear();
    });

    it('should apply every key of an update to the cache before notifying any subscriber', async () => {
        // Given existing values for keys written by every update path: single-key set and merge, a
        // mergeCollection, two merges into the same collection (grouped into one mergeCollection), a set into
        // another collection (grouped into a partial setCollection), and a merge into a key with no value yet
        await Onyx.multiSet({
            [ONYX_KEYS.FIRST]: {value: 0},
            [ONYX_KEYS.SECOND]: {value: 0},
            [REPORT_1]: {value: 0},
            [REPORT_2]: {value: 0},
            [POLICY_1]: {value: 0},
            [POLICY_2]: {value: 0},
            [TRANSACTION_1]: {value: 0},
            [TRANSACTION_2]: {value: 0},
        });
        await waitForPromisesToResolve();

        const expected = {
            [ONYX_KEYS.FIRST]: {value: 1},
            [ONYX_KEYS.SECOND]: {value: 1},
            [ONYX_KEYS.UNSET]: {value: 1},
            [REPORT_1]: {value: 1},
            [REPORT_2]: {value: 1},
            [POLICY_1]: {value: 1},
            [POLICY_2]: {value: 1},
            [TRANSACTION_1]: {value: 1},
            [TRANSACTION_2]: {value: 1},
        };
        const recorder = recordCacheStateOnNotify(
            [ONYX_KEYS.FIRST, ONYX_KEYS.SECOND, ONYX_KEYS.UNSET, ONYX_KEYS.COLLECTION.REPORT, POLICY_1, POLICY_2, TRANSACTION_1, ONYX_KEYS.COLLECTION.TRANSACTION],
            expected,
        );
        await waitForPromisesToResolve();
        recorder.start();

        // When one update writes all of them
        await Onyx.update([
            {onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.FIRST, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.SECOND, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.UNSET, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.MERGE_COLLECTION, key: ONYX_KEYS.COLLECTION.REPORT, value: {[REPORT_1]: {value: 1}, [REPORT_2]: {value: 1}}},
            {onyxMethod: Onyx.METHOD.MERGE, key: POLICY_1, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.MERGE, key: POLICY_2, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.SET, key: TRANSACTION_1, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.SET, key: TRANSACTION_2, value: {value: 1}},
        ] as Array<OnyxUpdate<OnyxKey>>);
        recorder.stop();

        // Then every subscriber was notified, and each notification saw the whole update already in the cache
        expect(recorder.observations.map(({key}) => key).sort()).toEqual(
            [ONYX_KEYS.FIRST, ONYX_KEYS.SECOND, ONYX_KEYS.UNSET, ONYX_KEYS.COLLECTION.REPORT, POLICY_1, POLICY_2, TRANSACTION_1, ONYX_KEYS.COLLECTION.TRANSACTION].sort(),
        );
        expect(recorder.observations.filter(({missing}) => missing.length > 0)).toEqual([]);
    });

    it('should apply a setCollection and the snapshot merges of an update together with its other keys', async () => {
        // Given a snapshot that holds a report, an existing single key and an existing policy collection
        await Onyx.multiSet({
            [ONYX_KEYS.FIRST]: {value: 0},
            [REPORT_1]: {value: 0},
            [POLICY_1]: {value: 0},
            [SNAPSHOT_1]: {data: {[REPORT_1]: {value: 0}}},
        });
        await waitForPromisesToResolve();

        const expected = {
            [ONYX_KEYS.FIRST]: {value: 1},
            [REPORT_1]: {value: 1, pendingAction: 'update'},
            [POLICY_2]: {value: 1},
            [SNAPSHOT_1]: {data: {[REPORT_1]: {value: 1, pendingAction: 'update'}}},
        };
        const recorder = recordCacheStateOnNotify([ONYX_KEYS.FIRST, REPORT_1, ONYX_KEYS.COLLECTION.POLICY, SNAPSHOT_1], expected);
        await waitForPromisesToResolve();
        recorder.start();

        // When one update merges the single key and the report the snapshot mirrors, and replaces the policy collection
        await Onyx.update([
            {onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.FIRST, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.MERGE, key: REPORT_1, value: {value: 1, pendingAction: 'update'}},
            {onyxMethod: Onyx.METHOD.SET_COLLECTION, key: ONYX_KEYS.COLLECTION.POLICY, value: {[POLICY_2]: {value: 1}}},
        ] as Array<OnyxUpdate<OnyxKey>>);
        recorder.stop();

        // Then the snapshot, the collection, the report and the single key were all applied before any notification
        expect(recorder.observations.map(({key}) => key).sort()).toEqual([ONYX_KEYS.FIRST, REPORT_1, ONYX_KEYS.COLLECTION.POLICY, SNAPSHOT_1].sort());
        expect(recorder.observations.filter(({missing}) => missing.length > 0)).toEqual([]);
        expect(cache.get(POLICY_1)).toBeUndefined();
    });

    it('should add new collection members in the same key order regardless of the update path that writes them', async () => {
        // Given a collection with no members yet, and a single key
        await waitForPromisesToResolve();

        // When one update merges two new members, sets two more, sets an unrelated key and replaces another collection
        await Onyx.update([
            {onyxMethod: Onyx.METHOD.MERGE, key: REPORT_1, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.MERGE, key: REPORT_2, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.SET, key: `${ONYX_KEYS.COLLECTION.REPORT}3`, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.SET, key: `${ONYX_KEYS.COLLECTION.REPORT}4`, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.MERGE, key: TRANSACTION_1, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.SET_COLLECTION, key: ONYX_KEYS.COLLECTION.POLICY, value: {[POLICY_1]: {value: 1}}},
        ] as Array<OnyxUpdate<OnyxKey>>);

        // Then the set members come before the merged ones, as they did when the update applied in separate waves, so
        // code that reads collections in key order sees the same order as before
        expect(Object.keys(cache.getCollectionData(ONYX_KEYS.COLLECTION.REPORT) ?? {})).toEqual([`${ONYX_KEYS.COLLECTION.REPORT}3`, `${ONYX_KEYS.COLLECTION.REPORT}4`, REPORT_1, REPORT_2]);
    });

    it('should notify a collection subscriber once for an update that writes the collection through several paths', async () => {
        // Given a subscriber to the report collection
        await Onyx.multiSet({[REPORT_1]: {value: 0}, [REPORT_2]: {value: 0}});
        await waitForPromisesToResolve();
        const callback = jest.fn();
        connections.push(Onyx.connect({key: ONYX_KEYS.COLLECTION.REPORT, callback}));
        await waitForPromisesToResolve();
        callback.mockClear();

        // When one update writes the collection both as a single-member set and through a mergeCollection
        // into a different member, which take different internal paths
        await Onyx.update([
            {onyxMethod: Onyx.METHOD.SET, key: REPORT_1, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.MERGE_COLLECTION, key: ONYX_KEYS.COLLECTION.REPORT, value: {[REPORT_2]: {value: 1}}},
        ] as Array<OnyxUpdate<OnyxKey>>);

        // Then the collection subscriber fires once, with both members updated
        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenLastCalledWith({[REPORT_1]: {value: 1}, [REPORT_2]: {value: 1}}, ONYX_KEYS.COLLECTION.REPORT);
    });

    it('should apply updates in call order when an earlier one waits for a pending clear', async () => {
        // Given a key with a value and an Onyx.clear still running, so the next update has to wait for it
        await Onyx.set(ONYX_KEYS.SECOND, {value: 0});
        await waitForPromisesToResolve();
        Onyx.clear();

        // When an update sets the key while the clear runs, and a later update in the same tick sets it again
        const firstUpdate = Onyx.update([{onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.SECOND, value: {value: 'first update'}}] as Array<OnyxUpdate<OnyxKey>>);
        const secondUpdate = Onyx.update([{onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.SECOND, value: {value: 'second update'}}] as Array<OnyxUpdate<OnyxKey>>);
        await Promise.all([firstUpdate, secondUpdate]);

        // Then the later update wins, even though the earlier one waited for the clear before applying
        expect(cache.get(ONYX_KEYS.SECOND)).toEqual({value: 'second update'});
    });

    it('should deliver the reset of a CLEAR in the update together with the update writes', async () => {
        // Given a key with a value and a subscriber recording what it reads on each notification
        await Onyx.set(ONYX_KEYS.FIRST, {value: 0});
        await waitForPromisesToResolve();
        const readValues: unknown[] = [];
        connections.push(Onyx.connect({key: ONYX_KEYS.FIRST, callback: () => readValues.push(cache.get(ONYX_KEYS.FIRST))}));
        await waitForPromisesToResolve();
        readValues.length = 0;

        // When one update clears Onyx and sets the key again
        await Onyx.update([
            {onyxMethod: Onyx.METHOD.CLEAR, key: ''},
            {onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.FIRST, value: {value: 1}},
        ] as Array<OnyxUpdate<OnyxKey>>);
        await waitForPromisesToResolve();

        // Then the subscriber never sees the cleared value, only the value the whole update leaves
        expect(readValues).toEqual([{value: 1}]);
    });

    it('should apply an Onyx.merge called right after an update that waits for a pending clear on top of it', async () => {
        // Given a key with a value and an Onyx.clear still running, so the update has to wait for it
        await Onyx.set(ONYX_KEYS.FIRST, {value: 0});
        await waitForPromisesToResolve();
        Onyx.clear();

        // When an update merges the key and an Onyx.merge to the same field is called right after
        const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.FIRST, value: {value: 1, fromUpdate: true}}] as Array<OnyxUpdate<OnyxKey>>);
        const mergePromise = Onyx.merge(ONYX_KEYS.FIRST, {value: 2});
        await Promise.all([updatePromise, mergePromise]);
        await waitForPromisesToResolve();

        // Then the later merge wins, and the update's other fields survive
        expect(cache.get(ONYX_KEYS.FIRST)).toEqual({value: 2, fromUpdate: true});
    });

    it('should keep an Onyx.merge called right after an update that sets the key', async () => {
        // Given an existing value
        await Onyx.set(ONYX_KEYS.FIRST, {value: 0});
        await waitForPromisesToResolve();

        // When an update sets the key and an Onyx.merge to another field is called right after, in the same tick
        const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.FIRST, value: {value: 1}}] as Array<OnyxUpdate<OnyxKey>>);
        const mergePromise = Onyx.merge(ONYX_KEYS.FIRST, {fromMerge: true});
        await Promise.all([updatePromise, mergePromise]);
        await waitForPromisesToResolve();

        // Then the merge applies on top of the set instead of being dropped
        expect(cache.get(ONYX_KEYS.FIRST)).toEqual({value: 1, fromMerge: true});
    });

    it('should apply an Onyx.merge called right after an update that removes the key onto nothing', async () => {
        // Given an existing value
        await Onyx.set(ONYX_KEYS.FIRST, {value: 0, old: true});
        await waitForPromisesToResolve();

        // When an update removes the key and an Onyx.merge is called right after, in the same tick
        const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.FIRST, value: null}] as Array<OnyxUpdate<OnyxKey>>);
        const mergePromise = Onyx.merge(ONYX_KEYS.FIRST, {value: 1});
        await Promise.all([updatePromise, mergePromise]);
        await waitForPromisesToResolve();

        // Then the merge does not bring back the value it read before the update removed it
        expect(cache.get(ONYX_KEYS.FIRST)).toEqual({value: 1});
    });

    it('should apply the rest of an update when one of its writes throws', async () => {
        // Given two keys with values, and a set that throws once
        await Onyx.multiSet({[ONYX_KEYS.FIRST]: {value: 0}, [ONYX_KEYS.SECOND]: {value: 0}});
        await waitForPromisesToResolve();
        const setSpy = jest.spyOn(OnyxUtils, 'setWithRetry').mockImplementationOnce(() => {
            throw new Error('failed');
        });

        // When one update sets the first key and merges the second
        await Onyx.update([
            {onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.FIRST, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.SECOND, value: {value: 1}},
        ] as Array<OnyxUpdate<OnyxKey>>);
        setSpy.mockRestore();

        // Then the failing set is skipped and the merge still applies
        expect(cache.get(ONYX_KEYS.FIRST)).toEqual({value: 0});
        expect(cache.get(ONYX_KEYS.SECOND)).toEqual({value: 1});
    });

    it('should apply an Onyx.merge queued before the update first, keeping call order', async () => {
        // Given existing values for a single key and a collection member that the update will group
        await Onyx.multiSet({[ONYX_KEYS.FIRST]: {value: 0}, [POLICY_1]: {value: 0}});
        await waitForPromisesToResolve();

        // When an Onyx.merge to each key is still queued as the update starts, and the update then writes the same fields
        Onyx.merge(ONYX_KEYS.FIRST, {value: 1, fromMerge: true});
        Onyx.merge(POLICY_1, {value: 1, fromMerge: true});
        await Onyx.update([
            {onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.FIRST, value: {value: 2}},
            {onyxMethod: Onyx.METHOD.MERGE, key: POLICY_1, value: {value: 2}},
            {onyxMethod: Onyx.METHOD.MERGE, key: POLICY_2, value: {value: 2}},
        ] as Array<OnyxUpdate<OnyxKey>>);
        await waitForPromisesToResolve();

        // Then the earlier merge landed first: the update's value wins and the merge's other fields survive
        expect(cache.get(ONYX_KEYS.FIRST)).toEqual({value: 2, fromMerge: true});
        expect(cache.get(POLICY_1)).toEqual({value: 2, fromMerge: true});
    });

    it('should land an Onyx.merge called before the update first, then notifies all of the update together', async () => {
        // Given a subscriber to a single key and a second key it reads
        await Onyx.multiSet({[ONYX_KEYS.FIRST]: {value: 0}, [ONYX_KEYS.SECOND]: {value: 0}});
        await waitForPromisesToResolve();
        const expected = {[ONYX_KEYS.FIRST]: {value: 1, fromMerge: true}, [ONYX_KEYS.SECOND]: {value: 1}};
        const recorder = recordCacheStateOnNotify([ONYX_KEYS.FIRST, ONYX_KEYS.SECOND], expected);
        await waitForPromisesToResolve();
        recorder.start();

        // When an Onyx.merge is called for the first key and an update then writes both keys
        Onyx.merge(ONYX_KEYS.FIRST, {fromMerge: true});
        await Onyx.update([
            {onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.FIRST, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.SECOND, value: {value: 1}},
        ] as Array<OnyxUpdate<OnyxKey>>);
        await waitForPromisesToResolve();
        recorder.stop();

        // Then the merge notifies on its own before the update has applied, and the update's notifications both
        // see the merge and the whole update applied
        expect(recorder.observations).toHaveLength(3);
        expect(recorder.observations.at(0)).toEqual({key: ONYX_KEYS.FIRST, missing: [ONYX_KEYS.FIRST, ONYX_KEYS.SECOND]});
        expect(recorder.observations.slice(1)).toEqual(
            expect.arrayContaining([
                {key: ONYX_KEYS.FIRST, missing: []},
                {key: ONYX_KEYS.SECOND, missing: []},
            ]),
        );
    });

    it('should apply an Onyx.merge called right after the update on top of it', async () => {
        // Given an existing value
        await Onyx.set(ONYX_KEYS.FIRST, {value: 0});
        await waitForPromisesToResolve();

        // When an update merges the key and an Onyx.merge to the same field is called right after, in the same tick
        const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.FIRST, value: {value: 1, fromUpdate: true}}] as Array<OnyxUpdate<OnyxKey>>);
        Onyx.merge(ONYX_KEYS.FIRST, {value: 2});
        await updatePromise;
        await waitForPromisesToResolve();

        // Then the later merge wins, and the update's other fields survive
        expect(cache.get(ONYX_KEYS.FIRST)).toEqual({value: 2, fromUpdate: true});
    });

    it('should apply the update after the call returns, so code right after the call reads the previous values', async () => {
        // Given an existing value and a subscriber to it
        await Onyx.set(ONYX_KEYS.FIRST, {value: 0});
        await waitForPromisesToResolve();
        const callback = jest.fn();
        connections.push(Onyx.connect({key: ONYX_KEYS.FIRST, callback}));
        await waitForPromisesToResolve();
        callback.mockClear();

        // When an update is called
        const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.FIRST, value: {value: 1}}] as Array<OnyxUpdate<OnyxKey>>);

        // Then nothing has changed yet when the call returns
        expect(cache.get(ONYX_KEYS.FIRST)).toEqual({value: 0});
        expect(callback).not.toHaveBeenCalled();

        // Then the update has applied once it resolves
        await updatePromise;
        expect(cache.get(ONYX_KEYS.FIRST)).toEqual({value: 1});
        expect(callback).toHaveBeenCalledTimes(1);
    });

    it('should apply an update that follows an Onyx.clear after the clear, so the clear does not wipe it', async () => {
        // Given an existing value
        await Onyx.set(ONYX_KEYS.FIRST, {value: 0});
        await waitForPromisesToResolve();

        // When Onyx.clear is called and an update is issued before the clear finishes
        Onyx.clear();
        await Onyx.update([
            {onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.FIRST, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.SECOND, value: {value: 1}},
        ] as Array<OnyxUpdate<OnyxKey>>);
        await waitForPromisesToResolve();

        // Then the update's values survive the clear
        expect(cache.get(ONYX_KEYS.FIRST)).toEqual({value: 1});
        expect(cache.get(ONYX_KEYS.SECOND)).toEqual({value: 1});
    });

    it('should notify subscribers of an Onyx.multiSet only after every key is in the cache', async () => {
        // Given existing values for two single keys and a collection member
        await Onyx.multiSet({[ONYX_KEYS.FIRST]: {value: 0}, [ONYX_KEYS.SECOND]: {value: 0}, [REPORT_1]: {value: 0}});
        await waitForPromisesToResolve();
        const expected = {[ONYX_KEYS.FIRST]: {value: 1}, [ONYX_KEYS.SECOND]: {value: 1}, [REPORT_1]: {value: 1}};
        const recorder = recordCacheStateOnNotify([ONYX_KEYS.FIRST, ONYX_KEYS.SECOND, REPORT_1], expected);
        await waitForPromisesToResolve();
        recorder.start();

        // When one multiSet writes all of them
        await Onyx.multiSet(expected);
        recorder.stop();

        // Then no notification saw a key that the multiSet had not written yet
        expect(recorder.observations.map(({key}) => key).sort()).toEqual([ONYX_KEYS.FIRST, ONYX_KEYS.SECOND, REPORT_1].sort());
        expect(recorder.observations.filter(({missing}) => missing.length > 0)).toEqual([]);
    });

    it('should deliver the latest cached value when a subscriber writes to a key of the batch while it is being notified', async () => {
        // Given a subscriber to the first key that writes the second key when notified
        await Onyx.multiSet({[ONYX_KEYS.FIRST]: {value: 0}, [ONYX_KEYS.SECOND]: {value: 0}});
        await waitForPromisesToResolve();
        let hasWritten = false;
        connections.push(
            Onyx.connect({
                key: ONYX_KEYS.FIRST,
                callback: (value) => {
                    if (hasWritten || typeof value !== 'object' || value === null || !('value' in value) || value.value !== 1) {
                        return;
                    }
                    hasWritten = true;
                    Onyx.set(ONYX_KEYS.SECOND, {value: 'fromCallback'});
                },
            }),
        );
        const secondValues: unknown[] = [];
        connections.push(Onyx.connect({key: ONYX_KEYS.SECOND, callback: (value) => secondValues.push(value)}));
        await waitForPromisesToResolve();
        secondValues.length = 0;

        // When one update writes both keys
        await Onyx.update([
            {onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.FIRST, value: {value: 1}},
            {onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.SECOND, value: {value: 1}},
        ] as Array<OnyxUpdate<OnyxKey>>);
        await waitForPromisesToResolve();

        // Then the second key's subscriber ends on the value written by the callback, not the update's stale one
        expect(secondValues.at(-1)).toEqual({value: 'fromCallback'});
        expect(cache.get(ONYX_KEYS.SECOND)).toEqual({value: 'fromCallback'});
    });

    it('should apply an Onyx.merge called between two updates that wait for a pending clear before the second update', async () => {
        // Given an Onyx.clear still running, so updates called now wait for it
        await Onyx.set(ONYX_KEYS.FIRST, {value: 0});
        await waitForPromisesToResolve();
        Onyx.clear();

        // When an update is called, then an Onyx.merge, then an update writing the same field as the merge
        const firstUpdate = Onyx.update([{onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.SECOND, value: {value: 1}}] as Array<OnyxUpdate<OnyxKey>>);
        const mergePromise = Onyx.merge(ONYX_KEYS.FIRST, {value: 'merge'});
        const secondUpdate = Onyx.update([{onyxMethod: Onyx.METHOD.MERGE, key: ONYX_KEYS.FIRST, value: {value: 'second update'}}] as Array<OnyxUpdate<OnyxKey>>);
        await Promise.all([firstUpdate, mergePromise, secondUpdate]);
        await waitForPromisesToResolve();

        // Then the writes applied in call order, so the second update wins
        expect(cache.get(ONYX_KEYS.FIRST)).toEqual({value: 'second update'});
    });

    it.each([
        ['set', () => Onyx.set(REPORT_1, {value: 'later write'})],
        ['multiSet', () => Onyx.multiSet({[REPORT_1]: {value: 'later write'}})],
        ['mergeCollection', () => Onyx.mergeCollection(ONYX_KEYS.COLLECTION.REPORT, {[REPORT_1]: {value: 'later write'}})],
        ['setCollection', () => Onyx.setCollection(ONYX_KEYS.COLLECTION.REPORT, {[REPORT_1]: {value: 'later write'}})],
    ])('should apply an Onyx.%s called after an update that waits for a pending clear on top of it', async (_name, write) => {
        // Given an Onyx.clear still running, so the update called now waits for it
        await Onyx.set(REPORT_1, {value: 0});
        await waitForPromisesToResolve();
        Onyx.clear();

        // When an update sets the key, and a direct write to the same key is called a few microtasks later
        const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.SET, key: REPORT_1, value: {value: 'update'}}] as Array<OnyxUpdate<OnyxKey>>);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        const writePromise = write();
        await Promise.all([updatePromise, writePromise]);
        await waitForPromisesToResolve();

        // Then the later write wins instead of being overwritten by the update
        expect(cache.get(REPORT_1)).toEqual({value: 'later write'});
    });

    it('should still apply an update that waits for an Onyx.clear when the clear fails', async () => {
        // Given an Onyx.clear whose storage removal fails
        await waitForPromisesToResolve();
        jest.spyOn(Storage, 'removeItems').mockRejectedValueOnce(new Error('failed'));
        const clearPromise = Onyx.clear().catch(() => undefined);

        // When an update is called while the clear runs
        const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.SECOND, value: {value: 1}}] as Array<OnyxUpdate<OnyxKey>>);
        await Promise.all([clearPromise, updatePromise]);

        // Then the update still applies, as it did not depend on the clear succeeding
        expect(cache.get(ONYX_KEYS.SECOND)).toEqual({value: 1});
    });

    it('should notify the reset of a CLEAR in the update even when the update fails to apply', async () => {
        // Given a key with a value, a subscriber to it, and snapshot handling that throws once
        await Onyx.set(ONYX_KEYS.FIRST, {value: 0});
        await waitForPromisesToResolve();
        const callback = jest.fn();
        connections.push(Onyx.connect({key: ONYX_KEYS.FIRST, callback}));
        await waitForPromisesToResolve();
        callback.mockClear();
        const updateSnapshotsSpy = jest.spyOn(OnyxUtils, 'updateSnapshots').mockImplementationOnce(() => {
            throw new Error('failed');
        });

        // When an update clears Onyx and its writes then fail to apply
        await expect(
            Onyx.update([
                {onyxMethod: Onyx.METHOD.CLEAR, key: ''},
                {onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.SECOND, value: {value: 1}},
            ] as Array<OnyxUpdate<OnyxKey>>),
        ).rejects.toThrow('failed');
        updateSnapshotsSpy.mockRestore();
        await waitForPromisesToResolve();

        // Then the subscriber still learns the key was cleared, instead of keeping the value from before the clear
        expect(cache.get(ONYX_KEYS.FIRST)).toBeUndefined();
        expect(callback).toHaveBeenLastCalledWith(undefined, ONYX_KEYS.FIRST);
    });

    it('should not merge snapshot changes into a snapshot that the same update replaces', async () => {
        // Given a snapshot that holds a report
        await Onyx.multiSet({[REPORT_1]: {value: 0}, [SNAPSHOT_1]: {data: {[REPORT_1]: {value: 0}}}});
        await waitForPromisesToResolve();

        // When one update replaces the snapshot with one that no longer holds the report, and merges the report
        await Onyx.update([
            {onyxMethod: Onyx.METHOD.SET, key: SNAPSHOT_1, value: {data: {[REPORT_2]: {value: 5}}}},
            {onyxMethod: Onyx.METHOD.MERGE, key: REPORT_1, value: {value: 2, pendingAction: 'update'}},
        ] as Array<OnyxUpdate<OnyxKey>>);
        await waitForPromisesToResolve();

        // Then the snapshot is what the update set, without the report brought back by the snapshot merge
        expect(cache.get(SNAPSHOT_1)).toEqual({data: {[REPORT_2]: {value: 5}}});
        expect(cache.get(REPORT_1)).toEqual({value: 2, pendingAction: 'update'});
    });

    it('should keep a member that the update sets after a SET_COLLECTION of its collection', async () => {
        // Given a collection with no members yet
        await waitForPromisesToResolve();

        // When one update replaces the collection and then sets a member it did not include
        await Onyx.update([
            {onyxMethod: Onyx.METHOD.SET_COLLECTION, key: ONYX_KEYS.COLLECTION.REPORT, value: {[REPORT_1]: {value: 1}}},
            {onyxMethod: Onyx.METHOD.SET, key: REPORT_2, value: {value: 2}},
        ] as Array<OnyxUpdate<OnyxKey>>);
        await waitForPromisesToResolve();

        // Then both members are kept, because the SET_COLLECTION applies first, as it did before updates applied atomically
        expect(cache.get(REPORT_1)).toEqual({value: 1});
        expect(cache.get(REPORT_2)).toEqual({value: 2});
        expect(await Storage.getItem(REPORT_2)).toEqual({value: 2});
    });

    it('should remove a member merged right before an update whose SET_COLLECTION leaves it out while the key index is empty', async () => {
        // Given a store whose key index is empty, so the update has to read it from storage before applying
        await waitForPromisesToResolve();
        cache.setAllKeys([]);

        // When a member is merged and, in the same tick, an update replaces the collection without that member
        Onyx.merge(REPORT_2, {value: 2});
        await Onyx.update([{onyxMethod: Onyx.METHOD.SET_COLLECTION, key: ONYX_KEYS.COLLECTION.REPORT, value: {[REPORT_1]: {value: 1}}}] as Array<OnyxUpdate<OnyxKey>>);
        await waitForPromisesToResolve();

        // Then the merged member is removed, because the merge was called first and the SET_COLLECTION replaces the whole collection
        expect(cache.get(REPORT_1)).toEqual({value: 1});
        expect(cache.get(REPORT_2)).toBeUndefined();
        expect(await Storage.getItem(REPORT_2)).toBeNull();
    });

    it('should apply an Onyx.merge called after an update that waits for a pending clear on top of it when it joins an earlier merge of the key', async () => {
        // Given a snapshot holding a report, and an Onyx.clear that keeps the snapshot still running
        await Onyx.set(REPORT_1, {value: 0});
        await Onyx.set(SNAPSHOT_1, {search: {count: 1}, data: {[REPORT_1]: {value: 0}}});
        await waitForPromisesToResolve();
        const clearPromise = Onyx.clear([SNAPSHOT_1]);

        // When the snapshot is merged, an update that waits for the clear sets the report, and the snapshot is merged again a microtask later
        const earlierMerge = Onyx.merge(SNAPSHOT_1, {data: {[REPORT_1]: {value: 'earlier merge'}}});
        const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.SET, key: REPORT_1, value: {value: 'update'}}] as Array<OnyxUpdate<OnyxKey>>);
        await Promise.resolve();
        const laterMerge = Onyx.merge(SNAPSHOT_1, {data: {[REPORT_1]: {value: 'later merge'}}});
        await Promise.all([clearPromise, earlierMerge, updatePromise, laterMerge]);
        await waitForPromisesToResolve();

        // Then the later merge wins over the snapshot data the update synced, because it was called after the update
        expect(cache.get(SNAPSHOT_1)).toEqual({search: {count: 1}, data: {[REPORT_1]: {value: 'later merge'}}});
    });

    it('should drop the writes of an update that waits for a pending clear when an Onyx.clear called after it resets their keys', async () => {
        // Given a snapshot holding a report, and an Onyx.clear that keeps the snapshot still running
        await Onyx.set(REPORT_1, {value: 0});
        await Onyx.set(SNAPSHOT_1, {search: {count: 1}, data: {[REPORT_1]: {value: 0}}});
        await waitForPromisesToResolve();
        const firstClear = Onyx.clear([SNAPSHOT_1]);

        // When an update that sets the report and merges the snapshot waits for that clear, and a full clear starts as soon as the first one ends
        const secondClear = firstClear.then(() => Onyx.clear());
        const updatePromise = Onyx.update([
            {onyxMethod: Onyx.METHOD.SET, key: REPORT_1, value: {value: 'update'}},
            {onyxMethod: Onyx.METHOD.MERGE, key: SNAPSHOT_1, value: {data: {[REPORT_1]: {value: 'update'}}}},
        ] as Array<OnyxUpdate<OnyxKey>>);
        await Promise.all([firstClear, secondClear, updatePromise]);
        await waitForPromisesToResolve();

        // Then the full clear removes both keys for good, because the update was called before it, so the snapshot does not come back as data without its search info
        expect(cache.get(SNAPSHOT_1)).toBeUndefined();
        expect(cache.get(REPORT_1)).toBeUndefined();
        expect(await Storage.getItem(SNAPSHOT_1)).toBeNull();
        expect(await Storage.getItem(REPORT_1)).toBeNull();
    });

    it.each([
        ['Onyx.set', () => Onyx.set(REPORT_1, {value: 'late'})],
        ['Onyx.multiSet', () => Onyx.multiSet({[REPORT_1]: {value: 'late'}})],
        ['Onyx.mergeCollection', () => Onyx.mergeCollection(ONYX_KEYS.COLLECTION.REPORT, {[REPORT_1]: {value: 'late'}})],
        ['Onyx.setCollection', () => Onyx.setCollection(ONYX_KEYS.COLLECTION.REPORT, {[REPORT_1]: {value: 'late'}})],
    ])('should drop an %s that waits behind a delayed update when an Onyx.clear called after it resets its key', async (_method, write) => {
        // Given an Onyx.clear still running, a full clear that starts as soon as it ends, and an update that waits for the first clear
        await waitForPromisesToResolve();
        const firstClear = Onyx.clear();
        const secondClear = firstClear.then(() => Onyx.clear());
        const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.FIRST, value: 'update'}] as Array<OnyxUpdate<OnyxKey>>);

        // When the write is called while the update is still waiting
        const writePromise = write();
        await Promise.all([firstClear, secondClear, updatePromise, writePromise]);
        await waitForPromisesToResolve();

        // Then the full clear removes the key for good, because the write was called before it
        expect(cache.get(REPORT_1)).toBeUndefined();
        expect(await Storage.getItem(REPORT_1)).toBeNull();
    });

    it('should drop the SET_COLLECTION of an update that waits for a pending clear when an Onyx.clear called after it resets the collection', async () => {
        // Given an Onyx.clear still running
        await waitForPromisesToResolve();
        const firstClear = Onyx.clear();

        // When an update that replaces a collection waits for that clear, and a full clear starts as soon as the first one ends
        const secondClear = firstClear.then(() => Onyx.clear());
        const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.SET_COLLECTION, key: ONYX_KEYS.COLLECTION.REPORT, value: {[REPORT_1]: {value: 'update'}}}] as Array<OnyxUpdate<OnyxKey>>);
        await Promise.all([firstClear, secondClear, updatePromise]);
        await waitForPromisesToResolve();

        // Then the full clear removes the member for good, because the update was called before it
        expect(cache.get(REPORT_1)).toBeUndefined();
        expect(await Storage.getItem(REPORT_1)).toBeNull();
    });

    it.each([
        ['an Onyx.setCollection that waits behind a delayed update', () => Onyx.setCollection(ONYX_KEYS.COLLECTION.REPORT, {[REPORT_1]: {value: 'late'}, [REPORT_2]: {value: 'late'}})],
        [
            'the SET_COLLECTION of an update that waits for a pending clear',
            () =>
                Onyx.update([{onyxMethod: Onyx.METHOD.SET_COLLECTION, key: ONYX_KEYS.COLLECTION.REPORT, value: {[REPORT_1]: {value: 'late'}, [REPORT_2]: {value: 'late'}}}] as Array<
                    OnyxUpdate<OnyxKey>
                >),
        ],
    ])('should keep the member that an Onyx.clear called later preserves for %s', async (_write, write) => {
        // Given an Onyx.clear still running, a clear preserving one member that starts as soon as it ends, and an update that waits for the first clear
        await waitForPromisesToResolve();
        const firstClear = Onyx.clear();
        const secondClear = firstClear.then(() => Onyx.clear([REPORT_1]));
        const updatePromise = Onyx.update([{onyxMethod: Onyx.METHOD.SET, key: ONYX_KEYS.FIRST, value: 'update'}] as Array<OnyxUpdate<OnyxKey>>);

        // When the collection is replaced while the update is still waiting
        const writePromise = write();
        await Promise.all([firstClear, secondClear, updatePromise, writePromise]);
        await waitForPromisesToResolve();

        // Then only the member the second clear reset is dropped, because the clear keeps what it was asked to preserve
        expect(cache.get(REPORT_1)).toEqual({value: 'late'});
        expect(cache.get(REPORT_2)).toBeUndefined();
    });
});
