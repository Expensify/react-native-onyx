import type {OnyxKey, OnyxValue} from './types';

import OnyxStateView from './OnyxStateView';
import type {OnyxState} from './OnyxStateView';

/** The keys a run read, with the value each one had when it was read. */
type TrackedReads = Map<OnyxKey, OnyxValue<OnyxKey>>;

/** An `OnyxStateView` that records the keys read through it while `track` runs. Reading it at any other time throws. */
class DependencyTrackingOnyxStateView {
    private activeReads: TrackedReads | null = null;

    private readonly view = new OnyxStateView((key, value) => {
        if (this.activeReads === null) {
            throw new Error(`OnyxStateView: "${key}" was read from the state view outside a selector. Read every key while the selector runs.`);
        }
        this.activeReads.set(key, value);
    });

    /** Runs `run` with the view, and returns its output with the keys it read. */
    track<TOutput>(run: (state: OnyxState) => TOutput): {output: TOutput; reads: TrackedReads} {
        const reads: TrackedReads = new Map();
        const outerReads = this.activeReads;
        this.activeReads = reads;
        try {
            return {output: run(this.view.state), reads};
        } finally {
            this.activeReads = outerReads;
        }
    }
}

export default DependencyTrackingOnyxStateView;
export type {TrackedReads};
