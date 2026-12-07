import type {CollectionKeyBase, KeyValueMapping, OnyxCollection, OnyxKey, OnyxValue} from './types';

import cache from './OnyxCache';

/** Every key, mapped to what `getState` returns for it. */
type OnyxKeysState = {
    readonly [K in OnyxKey]: OnyxValue<K>;
};

/**
 * What a read through `OnyxStateView.state` returns: the frozen snapshot for a collection key, the
 * cached value for a single key, `undefined` when absent.
 *
 * Collection roots are declared on top of `OnyxKeysState`. Without them TypeScript types a root such
 * as `report_` as a single member. With no `CustomTypeOptions` every key is `unknown`, so the roots
 * are skipped.
 */
type OnyxState = string extends CollectionKeyBase
    ? OnyxKeysState
    : OnyxKeysState & {
          readonly [K in CollectionKeyBase]: OnyxCollection<KeyValueMapping[K]>;
      };

/** Called with every key read through the view and the value it read. */
type OnReadCallback = (key: OnyxKey, value: OnyxValue<OnyxKey>) => void;

/** A key list cannot be recorded as a read, so enumerating would answer once and never update. */
function throwOnEnumeration(): never {
    throw new Error('OnyxStateView: the state view cannot be enumerated. Read keys by name, or read a collection key to get all its members.');
}

function throwOnMutation(): never {
    throw new Error('OnyxStateView: the state view is read-only. Write to Onyx with Onyx.set or Onyx.merge instead.');
}

/** Read-only Proxy over the Onyx cache. Every read goes through `onRead`; writing to or enumerating the view throws. */
class OnyxStateView {
    readonly state: OnyxState;

    constructor(onRead: OnReadCallback) {
        const read = (key: OnyxKey): OnyxValue<OnyxKey> => {
            const value = cache.getState(key);
            onRead(key, value);
            return value;
        };

        this.state = new Proxy<Record<string, never>>(
            {},
            {
                get(_target, prop) {
                    if (typeof prop !== 'string') {
                        return undefined;
                    }
                    return read(prop);
                },
                has(_target, prop) {
                    if (typeof prop !== 'string') {
                        return false;
                    }
                    return read(prop) !== undefined;
                },
                set: throwOnMutation,
                deleteProperty: throwOnMutation,
                defineProperty: throwOnMutation,
                ownKeys: throwOnEnumeration,
                getOwnPropertyDescriptor: throwOnEnumeration,
            },
        );
    }
}

export default OnyxStateView;
export type {OnReadCallback, OnyxState};
