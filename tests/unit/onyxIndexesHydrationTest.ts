import Onyx from '../../lib';
import StorageMock from '../../lib/storage';

const ONYXKEYS = {
    COLLECTION: {
        REPORT: 'report_',
    },
    INDEXES: {
        REPORT_IDS_BY_POLICY_ID: 'reportIDsByPolicyID_',
    },
};

describe('Onyx indexes hydration', () => {
    it('should build the index from stored data and ignore a stored copy of the index', async () => {
        // Given reports in storage, plus a stale index group left there by mistake
        await StorageMock.multiSet([
            [`${ONYXKEYS.COLLECTION.REPORT}1`, {reportID: '1', policyID: 'A'}],
            [`${ONYXKEYS.COLLECTION.REPORT}2`, {reportID: '2', policyID: 'A'}],
            [`${ONYXKEYS.COLLECTION.REPORT}3`, {reportID: '3', policyID: 'B'}],
            [`${ONYXKEYS.INDEXES.REPORT_IDS_BY_POLICY_ID}A`, ['stale']],
        ]);

        // When Onyx starts with an index over reports
        Onyx.init({
            keys: ONYXKEYS,
            indexes: {
                [ONYXKEYS.INDEXES.REPORT_IDS_BY_POLICY_ID]: {
                    sourceCollection: ONYXKEYS.COLLECTION.REPORT,
                    getGroupKey: (report) => {
                        const policyID: unknown = typeof report === 'object' && report !== null ? Reflect.get(report, 'policyID') : undefined;
                        return typeof policyID === 'string' ? policyID : undefined;
                    },
                },
            },
        });

        // Then the first read has the groups of the stored reports, because the index is rebuilt from its source
        expect(await Onyx.get(ONYXKEYS.INDEXES.REPORT_IDS_BY_POLICY_ID)).toEqual({
            [`${ONYXKEYS.INDEXES.REPORT_IDS_BY_POLICY_ID}A`]: ['1', '2'],
            [`${ONYXKEYS.INDEXES.REPORT_IDS_BY_POLICY_ID}B`]: ['3'],
        });

        // When a stored report changes policy after startup
        await Onyx.merge(`${ONYXKEYS.COLLECTION.REPORT}3`, {policyID: 'A'});

        // Then the index follows, and nothing of it reaches storage
        expect(await Onyx.get(`${ONYXKEYS.INDEXES.REPORT_IDS_BY_POLICY_ID}A`)).toEqual(['1', '2', '3']);
        expect(await StorageMock.getItem(`${ONYXKEYS.INDEXES.REPORT_IDS_BY_POLICY_ID}B`)).toBeFalsy();
    });
});
