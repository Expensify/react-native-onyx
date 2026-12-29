import {act, renderHook} from '@testing-library/react-native';

import Onyx, {useOnyx, useOnyxState} from '../../lib';
import cache from '../../lib/OnyxCache';
import waitForPromisesToResolve from '../utils/waitForPromisesToResolve';

const ONYXKEYS = {
    SESSION: 'session',
    COLLECTION: {
        REPORT: 'report_',
        TRANSACTION: 'transactions_',
    },
    INDEXES: {
        REPORT_IDS_BY_POLICY_ID: 'reportIDsByPolicyID_',
        TRANSACTION_IDS_BY_REPORT_ID: 'transactionIDsByReportID_',
    },
};

const REPORTS_BY_POLICY = ONYXKEYS.INDEXES.REPORT_IDS_BY_POLICY_ID;

function readField(value: unknown, field: string): string | undefined {
    if (typeof value !== 'object' || value === null) {
        return undefined;
    }
    const fieldValue: unknown = Reflect.get(value, field);
    return typeof fieldValue === 'string' ? fieldValue : undefined;
}

Onyx.init({
    keys: ONYXKEYS,
    indexes: {
        [ONYXKEYS.INDEXES.REPORT_IDS_BY_POLICY_ID]: {
            sourceCollection: ONYXKEYS.COLLECTION.REPORT,
            getGroupKey: (report) => readField(report, 'policyID'),
        },
        [ONYXKEYS.INDEXES.TRANSACTION_IDS_BY_REPORT_ID]: {
            sourceCollection: ONYXKEYS.COLLECTION.TRANSACTION,
            getGroupKey: (transaction) => readField(transaction, 'reportID'),
        },
    },
});

beforeEach(() => Onyx.clear());

describe('Onyx indexes', () => {
    it('should group source members written one by one', async () => {
        // Given two reports of one policy and one report of another
        await Onyx.set(`${ONYXKEYS.COLLECTION.REPORT}1`, {reportID: '1', policyID: 'A'});
        await Onyx.set(`${ONYXKEYS.COLLECTION.REPORT}2`, {reportID: '2', policyID: 'A'});
        await Onyx.set(`${ONYXKEYS.COLLECTION.REPORT}3`, {reportID: '3', policyID: 'B'});

        // When the index is read as a whole and by group
        const index = await Onyx.get(REPORTS_BY_POLICY);
        const groupA = await Onyx.get(`${REPORTS_BY_POLICY}A`);

        // Then each group holds the IDs of its members, because Onyx maintains the grouping
        expect(index).toEqual({[`${REPORTS_BY_POLICY}A`]: ['1', '2'], [`${REPORTS_BY_POLICY}B`]: ['3']});
        expect(groupA).toEqual(['1', '2']);
    });

    it('should keep the references of groups an unrelated edit does not touch', async () => {
        // Given an indexed report
        await Onyx.mergeCollection(ONYXKEYS.COLLECTION.REPORT, {
            [`${ONYXKEYS.COLLECTION.REPORT}1`]: {reportID: '1', policyID: 'A', reportName: 'one'},
            [`${ONYXKEYS.COLLECTION.REPORT}2`]: {reportID: '2', policyID: 'B', reportName: 'two'},
        });
        const indexBefore = await Onyx.get(REPORTS_BY_POLICY);
        const groupBefore = await Onyx.get(`${REPORTS_BY_POLICY}A`);

        // When a field that does not decide the group changes
        await Onyx.merge(`${ONYXKEYS.COLLECTION.REPORT}1`, {reportName: 'renamed'});

        // Then the index and the group are the same objects, so nothing that reads them re-renders
        expect(await Onyx.get(REPORTS_BY_POLICY)).toBe(indexBefore);
        expect(await Onyx.get(`${REPORTS_BY_POLICY}A`)).toBe(groupBefore);
    });

    it('should update only the old and the new group when a member moves', async () => {
        // Given three policies with one report each
        await Onyx.mergeCollection(ONYXKEYS.COLLECTION.REPORT, {
            [`${ONYXKEYS.COLLECTION.REPORT}1`]: {reportID: '1', policyID: 'A'},
            [`${ONYXKEYS.COLLECTION.REPORT}2`]: {reportID: '2', policyID: 'B'},
            [`${ONYXKEYS.COLLECTION.REPORT}3`]: {reportID: '3', policyID: 'C'},
        });
        const groupC = await Onyx.get(`${REPORTS_BY_POLICY}C`);

        // When a report moves from policy A to policy B
        await Onyx.merge(`${ONYXKEYS.COLLECTION.REPORT}1`, {policyID: 'B'});

        // Then A is gone, B has both reports, and C keeps its reference because it was not involved
        expect(await Onyx.get(`${REPORTS_BY_POLICY}A`)).toBeUndefined();
        expect(await Onyx.get(`${REPORTS_BY_POLICY}B`)).toEqual(['2', '1']);
        expect(await Onyx.get(`${REPORTS_BY_POLICY}C`)).toBe(groupC);
    });

    it('should remove a member from its group when it is deleted or loses its group key', async () => {
        // Given two reports in one policy
        await Onyx.mergeCollection(ONYXKEYS.COLLECTION.REPORT, {
            [`${ONYXKEYS.COLLECTION.REPORT}1`]: {reportID: '1', policyID: 'A'},
            [`${ONYXKEYS.COLLECTION.REPORT}2`]: {reportID: '2', policyID: 'A'},
        });

        // When one is deleted and the other loses its policy
        await Onyx.set(`${ONYXKEYS.COLLECTION.REPORT}1`, null);
        await Onyx.merge(`${ONYXKEYS.COLLECTION.REPORT}2`, {policyID: null});

        // Then the group no longer exists, because a group with no members is not kept
        expect(await Onyx.get(`${REPORTS_BY_POLICY}A`)).toBeUndefined();
        expect(await Onyx.get(REPORTS_BY_POLICY)).toEqual({});
    });

    it('should show the source write and the index change together', async () => {
        // Given a subscriber that reads the index every time a report changes
        await Onyx.set(`${ONYXKEYS.COLLECTION.REPORT}1`, {reportID: '1', policyID: 'A'});
        const seenGroups: unknown[] = [];
        const connection = Onyx.connectWithoutView({
            key: ONYXKEYS.COLLECTION.REPORT,
            callback: () => seenGroups.push(cache.getState(`${REPORTS_BY_POLICY}B`)),
        });
        await waitForPromisesToResolve();
        seenGroups.length = 0;

        // When a report moves to policy B
        Onyx.set(`${ONYXKEYS.COLLECTION.REPORT}1`, {reportID: '1', policyID: 'B'});
        const groupRightAfterWrite = cache.getState(`${REPORTS_BY_POLICY}B`);
        await waitForPromisesToResolve();

        // Then the index already has it when the report subscriber runs, and synchronously after the write
        expect(groupRightAfterWrite).toEqual(['1']);
        expect(seenGroups).toEqual([['1']]);
        connection.unsubscribe();
    });

    it('should follow an optimistic write and its rollback in one Onyx.update each', async () => {
        // Given a report and a transaction on it
        await Onyx.set(`${ONYXKEYS.COLLECTION.TRANSACTION}t1`, {transactionID: 't1', reportID: '1'});
        const groupBefore = await Onyx.get(`${ONYXKEYS.INDEXES.TRANSACTION_IDS_BY_REPORT_ID}1`);

        // When an optimistic transaction is added and then removed by the failure data
        await Onyx.update([{onyxMethod: Onyx.METHOD.MERGE, key: `${ONYXKEYS.COLLECTION.TRANSACTION}t2`, value: {transactionID: 't2', reportID: '1'}}]);
        const groupOptimistic = await Onyx.get(`${ONYXKEYS.INDEXES.TRANSACTION_IDS_BY_REPORT_ID}1`);
        await Onyx.update([{onyxMethod: Onyx.METHOD.SET, key: `${ONYXKEYS.COLLECTION.TRANSACTION}t2`, value: null}]);

        // Then the group gains the optimistic member and returns to its previous content after the rollback
        expect(groupOptimistic).toEqual(['t1', 't2']);
        expect(await Onyx.get(`${ONYXKEYS.INDEXES.TRANSACTION_IDS_BY_REPORT_ID}1`)).toEqual(groupBefore);
    });

    it('should empty the index when the source is cleared, and keep it for preserved sources', async () => {
        // Given indexed reports and transactions
        await Onyx.set(`${ONYXKEYS.COLLECTION.REPORT}1`, {reportID: '1', policyID: 'A'});
        await Onyx.set(`${ONYXKEYS.COLLECTION.TRANSACTION}t1`, {transactionID: 't1', reportID: '1'});

        // When Onyx is cleared but the report collection is preserved
        await Onyx.clear([ONYXKEYS.COLLECTION.REPORT]);

        // Then the transaction index is empty and the report index still matches its preserved source
        expect(await Onyx.get(ONYXKEYS.INDEXES.TRANSACTION_IDS_BY_REPORT_ID)).toEqual({});
        expect(await Onyx.get(`${REPORTS_BY_POLICY}A`)).toEqual(['1']);
    });

    it('should notify Onyx.connect subscribers of a group and of the whole index', async () => {
        // Given subscribers of one group and of the whole index
        const groupCallback = jest.fn();
        const indexCallback = jest.fn();
        const groupConnection = Onyx.connectWithoutView({key: `${REPORTS_BY_POLICY}A`, callback: groupCallback});
        const indexConnection = Onyx.connectWithoutView({key: REPORTS_BY_POLICY, callback: indexCallback});
        await waitForPromisesToResolve();
        groupCallback.mockClear();
        indexCallback.mockClear();

        // When a report joins another policy, then one joins the watched policy
        await Onyx.set(`${ONYXKEYS.COLLECTION.REPORT}1`, {reportID: '1', policyID: 'B'});
        await Onyx.set(`${ONYXKEYS.COLLECTION.REPORT}2`, {reportID: '2', policyID: 'A'});

        // Then the group subscriber fires once, for its own group, and the index subscriber for both
        expect(groupCallback).toHaveBeenCalledTimes(1);
        expect(groupCallback).toHaveBeenCalledWith(['2'], `${REPORTS_BY_POLICY}A`);
        expect(indexCallback).toHaveBeenCalledTimes(2);
        groupConnection.unsubscribe();
        indexConnection.unsubscribe();
    });

    it('should re-render a useOnyx group reader only when its group changes', async () => {
        // Given a component that reads one group
        await Onyx.set(`${ONYXKEYS.COLLECTION.REPORT}1`, {reportID: '1', policyID: 'A'});
        let renderCount = 0;
        const {result} = renderHook(() => {
            renderCount++;
            return useOnyx(`${REPORTS_BY_POLICY}A`)[0];
        });
        await act(async () => waitForPromisesToResolve());
        const rendersAfterMount = renderCount;

        // When a report is renamed and another policy gets a report
        await act(async () => Onyx.merge(`${ONYXKEYS.COLLECTION.REPORT}1`, {reportName: 'renamed'}));
        await act(async () => Onyx.set(`${ONYXKEYS.COLLECTION.REPORT}2`, {reportID: '2', policyID: 'B'}));

        // Then the component does not render again, because its group kept its reference
        expect(renderCount).toBe(rendersAfterMount);

        // When a report joins its group
        await act(async () => Onyx.set(`${ONYXKEYS.COLLECTION.REPORT}3`, {reportID: '3', policyID: 'A'}));

        // Then it renders with the new member
        expect(result.current).toEqual(['1', '3']);
    });

    it('should let a useOnyxState selector join a group with its source records', async () => {
        // Given a selector that reads a group and then only the reports in it
        await Onyx.mergeCollection(ONYXKEYS.COLLECTION.REPORT, {
            [`${ONYXKEYS.COLLECTION.REPORT}1`]: {reportID: '1', policyID: 'A', reportName: 'one'},
            [`${ONYXKEYS.COLLECTION.REPORT}2`]: {reportID: '2', policyID: 'B', reportName: 'two'},
        });
        let selectorRuns = 0;
        const selector = (state: Record<string, unknown>) => {
            selectorRuns++;
            const group = state[`${REPORTS_BY_POLICY}A`];
            const reportIDs = Array.isArray(group) ? group.filter((reportID): reportID is string => typeof reportID === 'string') : [];
            return reportIDs.map((reportID) => readField(state[`${ONYXKEYS.COLLECTION.REPORT}${reportID}`], 'reportName'));
        };
        const {result} = renderHook(() => useOnyxState(selector));
        await act(async () => waitForPromisesToResolve());
        const runsAfterMount = selectorRuns;

        // When a report of another policy changes
        await act(async () => Onyx.merge(`${ONYXKEYS.COLLECTION.REPORT}2`, {reportName: 'two renamed'}));

        // Then the selector does not run, because it subscribed only to its group and that group's reports
        expect(selectorRuns).toBe(runsAfterMount);

        // When a report moves into the group
        await act(async () => Onyx.merge(`${ONYXKEYS.COLLECTION.REPORT}2`, {policyID: 'A'}));

        // Then the output includes it
        expect(result.current).toEqual(['one', 'two renamed']);
    });
});
