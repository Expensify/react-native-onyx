<!---These docs were automatically generated. Do not edit them directly run `npm run build:docs` script-->

# Internal API Reference

## Members

<dl>
<dt><a href="#preservePendingMergesDepth">preservePendingMergesDepth</a></dt>
<dd><p>Depth of <code>preservePendingMerges</code> calls currently running.</p>
</dd>
<dt><a href="#lastDelayedUpdate">lastDelayedUpdate</a></dt>
<dd><p>The latest <code>Onyx.update</code> still waiting to apply because it, or an update before it, had to load from storage first.</p>
</dd>
</dl>

## Constants

<dl>
<dt><a href="#DISK_PRESSURE_LOG_INTERVAL_MS">DISK_PRESSURE_LOG_INTERVAL_MS</a></dt>
<dd><p>Minimum interval between disk-pressure alerts. One disk-pressure burst fails every queued operation
with the identical error, so per-operation logging would amplify the very storm it reports.</p>
</dd>
<dt><a href="#NOT_DELIVERED">NOT_DELIVERED</a></dt>
<dd><p>Sentinel for &quot;nothing delivered yet&quot; in <code>connect()</code>&#39;s per-subscription dedup. A Symbol
can&#39;t collide with any real Onyx value, so the first <code>Object.is</code> check never matches and
the initial fire runs even when a key&#39;s genuine first value is <code>undefined</code>. It only needs
to be distinct from real values, not unique per subscription, so one module-level instance
is reused by every connection.</p>
</dd>
</dl>

## Functions

<dl>
<dt><a href="#resetDiskPressureLogThrottle">resetDiskPressureLogThrottle()</a></dt>
<dd><p>Test-only: clears the disk-pressure log throttle so each test observes its own alert.</p>
</dd>
<dt><a href="#getMergeQueue">getMergeQueue()</a></dt>
<dd><p>Getter - returns the merge queue.</p>
</dd>
<dt><a href="#getMergeQueuePromise">getMergeQueuePromise()</a></dt>
<dd><p>Getter - returns the merge queue promise.</p>
</dd>
<dt><a href="#getDefaultKeyStates">getDefaultKeyStates()</a></dt>
<dd><p>Getter - returns the default key states.</p>
</dd>
<dt><a href="#getNullFreeDefaultKeyState">getNullFreeDefaultKeyState()</a></dt>
<dd><p>Getter - returns the default key state without nested nulls, cached so clear() reuses the same references.</p>
</dd>
<dt><a href="#getDeferredInitTask">getDeferredInitTask()</a></dt>
<dd><p>Getter - returns the deffered init task.</p>
</dd>
<dt><a href="#scheduleHydrationNotification">scheduleHydrationNotification()</a></dt>
<dd><p>Signals a subscriber once after pending hydration, which fills the cache without notifying subscribers.</p>
</dd>
<dt><a href="#afterInit">afterInit(action)</a> ⇒</dt>
<dd><p>Executes an action after Onyx has been initialized.
If Onyx is already initialized, the action is executed immediately.
Otherwise, it waits for initialization to complete before executing.</p>
</dd>
<dt><a href="#getSkippableCollectionMemberIDs">getSkippableCollectionMemberIDs()</a></dt>
<dd><p>Getter - returns the skippable collection member IDs.</p>
</dd>
<dt><a href="#getSnapshotMergeKeys">getSnapshotMergeKeys()</a></dt>
<dd><p>Getter - returns the snapshot merge keys allowlist.</p>
</dd>
<dt><a href="#setSkippableCollectionMemberIDs">setSkippableCollectionMemberIDs()</a></dt>
<dd><p>Setter - sets the skippable collection member IDs.</p>
</dd>
<dt><a href="#setSnapshotMergeKeys">setSnapshotMergeKeys()</a></dt>
<dd><p>Setter - sets the snapshot merge keys allowlist.</p>
</dd>
<dt><a href="#isSkippableCollectionMember">isSkippableCollectionMember()</a></dt>
<dd><p>Whether <code>key</code> is a member of a collection whose member ID is configured as skippable, so writes to it are ignored.</p>
</dd>
<dt><a href="#initStoreValues">initStoreValues(keys, initialKeyStates, evictableKeys)</a></dt>
<dd><p>Sets the initial values for the Onyx store</p>
</dd>
<dt><a href="#reduceCollectionWithSelector">reduceCollectionWithSelector()</a></dt>
<dd><p>Takes a collection of items (eg. {testKey_1:{a:&#39;a&#39;}, testKey_2:{b:&#39;b&#39;}})
and runs it through a reducer function to return a subset of the data according to a selector.
The resulting collection will only contain items that are returned by the selector.</p>
</dd>
<dt><a href="#get">get()</a></dt>
<dd><p>Get some data from the store</p>
</dd>
<dt><a href="#tupleGet">tupleGet()</a></dt>
<dd><p>This helper exists to map an array of Onyx keys such as <code>[&#39;report_&#39;, &#39;conciergeReportID&#39;]</code>
to the values for those keys (correctly typed) such as <code>[OnyxCollection&lt;Report&gt;, OnyxEntry&lt;string&gt;]</code></p>
<p>Note: just using <code>.map</code>, you&#39;d end up with <code>Array&lt;OnyxCollection&lt;Report&gt;|OnyxEntry&lt;string&gt;&gt;</code>, which is not what we want. This preserves the order of the keys provided.</p>
</dd>
<dt><a href="#getAllKeys">getAllKeys()</a></dt>
<dd><p>Returns current key names stored in persisted storage</p>
</dd>
<dt><a href="#notifyKey">notifyKey()</a></dt>
<dd><p>Notify subscribers of a single-key write. Wrapper over <code>onyxSubscriptionManager.notifyKey()</code>
that also performs LRU bookkeeping for eviction.</p>
</dd>
<dt><a href="#notifyCollection">notifyCollection()</a></dt>
<dd><p>Notify subscribers of a batch collection update. Wrapper over
<code>onyxSubscriptionManager.notifyCollection()</code> that also performs LRU bookkeeping per
changed member.</p>
</dd>
<dt><a href="#remove">remove()</a></dt>
<dd><p>Remove a key from Onyx and update the subscribers.</p>
</dd>
<dt><a href="#retryOperation">retryOperation()</a></dt>
<dd><p>Handles storage operation failures based on the error class (see lib/storage/errors.ts).
The connection layer (createStore) owns connection/transport recovery; this operation layer owns
capacity recovery (eviction) so that a given failure is retried by exactly one layer:</p>
<ul>
<li>INVALID_DATA: logs an alert and throws (the same data will always fail).</li>
<li>TRANSIENT / FATAL: the connection layer already retried (transient) or spent a heal attempt
(fatal). Retrying here would only re-amplify, so we skip the write quietly.</li>
<li>CAPACITY: evicts the least recently accessed evictable key and retries, under a session-level
circuit breaker (see lib/StorageCircuitBreaker.ts) that halts the loop once eviction stops making
progress or failures storm — the per-operation budget alone cannot stop a session-wide storm.</li>
<li>DISK_PRESSURE: the device disk itself is full (or the database files are unreadable), so neither
retries nor in-DB eviction can free space — the write is dropped (cache stays authoritative) with
a single throttled alert + quota snapshot per burst.</li>
<li>UNAVAILABLE: the storage engine does not exist in this environment or its heal budget ran out, so
the storage layer has already degraded to the in-memory provider. No retry.</li>
<li>UNKNOWN: the provider couldn&#39;t classify it — log the full error shape (name + message +
provider) once so it&#39;s visible, then bounded retry without eviction.</li>
</ul>
</dd>
<dt><a href="#broadcastUpdate">broadcastUpdate()</a></dt>
<dd><p>Notifies subscribers and writes current value to cache</p>
</dd>
<dt><a href="#preservePendingMerges">preservePendingMerges()</a></dt>
<dd><p>Runs <code>applyWrites</code> so the writes it makes keep the merges queued for their keys instead of cancelling them.
<code>Onyx.update</code> uses it: a merge still queued when the update applies was called after it, so it must apply on top.
The queued merge then reads the value the update left, not the one it read before.</p>
</dd>
<dt><a href="#prepareKeyValuePairsForStorage">prepareKeyValuePairsForStorage()</a></dt>
<dd><p>Storage expects array like: [[&quot;@MyApp_user&quot;, value_1], [&quot;@MyApp_key&quot;, value_2]]
This method transforms an object like {&#39;@MyApp_user&#39;: myUserValue, &#39;@MyApp_key&#39;: myKeyValue}
to an array of key-value pairs in the above format, and collects the keys of null values into
<code>keysToRemove</code> for the caller to delete as one batch (cache drop + notification + batched storage removal).</p>
</dd>
<dt><a href="#mergeChanges">mergeChanges(changes, existingValue)</a></dt>
<dd><p>Merges an array of changes with an existing value or creates a single change.</p>
</dd>
<dt><a href="#mergeAndMarkChanges">mergeAndMarkChanges(changes, existingValue)</a></dt>
<dd><p>Merges an array of changes with an existing value or creates a single change.
It will also mark deep nested objects that need to be entirely replaced during the merge.</p>
</dd>
<dt><a href="#mergeInternal">mergeInternal(changes, existingValue)</a></dt>
<dd><p>Merges an array of changes with an existing value or creates a single change.</p>
</dd>
<dt><a href="#initializeWithDefaultKeyStates">initializeWithDefaultKeyStates()</a></dt>
<dd><p>Merge user provided default key value pairs.</p>
</dd>
<dt><a href="#isValidNonEmptyCollectionForMerge">isValidNonEmptyCollectionForMerge()</a></dt>
<dd><p>Validate the collection is not empty and has a correct type before applying mergeCollection()</p>
</dd>
<dt><a href="#doAllCollectionItemsBelongToSameParent">doAllCollectionItemsBelongToSameParent()</a></dt>
<dd><p>Verify if all the collection keys belong to the same parent</p>
</dd>
<dt><a href="#setWithRetry">setWithRetry(params, retryAttempt)</a></dt>
<dd><p>Writes a value to our store with the given key.
Serves as core implementation for <code>Onyx.set()</code> public function, the difference being
that this internal function allows passing an additional <code>retryAttempt</code> parameter to retry on failure.</p>
</dd>
<dt><a href="#getLastDelayedUpdate">getLastDelayedUpdate()</a></dt>
<dd><p>Resolves once the latest delayed <code>Onyx.update</code> has applied, or <code>undefined</code> when none is waiting.</p>
</dd>
<dt><a href="#scheduleUpdate">scheduleUpdate()</a></dt>
<dd><p>Schedules an <code>Onyx.update</code> to apply its writes once <code>preparation</code> settles, or a microtask after the call when there
is nothing to prepare. Updates apply in call order: while an earlier update is still waiting, later ones wait
behind it instead of overtaking it. Resolves when the promise returned by <code>applyUpdate</code> does.</p>
</dd>
<dt><a href="#multiSetWithRetry">multiSetWithRetry(data, retryAttempt)</a></dt>
<dd><p>Sets multiple keys and values.
Serves as core implementation for <code>Onyx.multiSet()</code> public function, the difference being
that this internal function allows passing an additional <code>retryAttempt</code> parameter to retry on failure.</p>
</dd>
<dt><a href="#setCollectionWithRetry">setCollectionWithRetry(params, retryAttempt)</a></dt>
<dd><p>Sets a collection by replacing all existing collection members with new values.
Any existing collection members not included in the new data will be removed.
Serves as core implementation for <code>Onyx.setCollection()</code> public function, the difference being
that this internal function allows passing an additional <code>retryAttempt</code> parameter to retry on failure.</p>
</dd>
<dt><a href="#mergeCollectionWithPatches">mergeCollectionWithPatches(params, retryAttempt)</a></dt>
<dd><p>Merges a collection based on their keys.
Serves as core implementation for <code>Onyx.mergeCollection()</code> public function, the difference being
that this internal function allows passing an additional <code>mergeReplaceNullPatches</code> parameter and retries on failure.</p>
</dd>
<dt><a href="#partialSetCollection">partialSetCollection(params, retryAttempt)</a></dt>
<dd><p>Sets keys in a collection by replacing all targeted collection members with new values.
Any existing collection members not included in the new data will not be removed.
Retries on failure.</p>
</dd>
<dt><a href="#resetDeferredInitTask">resetDeferredInitTask()</a></dt>
<dd><p>Put Onyx back to &quot;not initialised&quot; state, useful for tests that need a cold start.</p>
</dd>
<dt><a href="#clearOnyxUtilsInternals">clearOnyxUtilsInternals()</a></dt>
<dd><p>Clear internal variables used in this file, useful in test environments.</p>
</dd>
</dl>

<a name="preservePendingMergesDepth"></a>

## preservePendingMergesDepth
Depth of `preservePendingMerges` calls currently running.

**Kind**: global variable  
<a name="lastDelayedUpdate"></a>

## lastDelayedUpdate
The latest `Onyx.update` still waiting to apply because it, or an update before it, had to load from storage first.

**Kind**: global variable  
<a name="DISK_PRESSURE_LOG_INTERVAL_MS"></a>

## DISK\_PRESSURE\_LOG\_INTERVAL\_MS
Minimum interval between disk-pressure alerts. One disk-pressure burst fails every queued operation
with the identical error, so per-operation logging would amplify the very storm it reports.

**Kind**: global constant  
<a name="NOT_DELIVERED"></a>

## NOT\_DELIVERED
Sentinel for "nothing delivered yet" in `connect()`'s per-subscription dedup. A Symbol
can't collide with any real Onyx value, so the first `Object.is` check never matches and
the initial fire runs even when a key's genuine first value is `undefined`. It only needs
to be distinct from real values, not unique per subscription, so one module-level instance
is reused by every connection.

**Kind**: global constant  
<a name="resetDiskPressureLogThrottle"></a>

## resetDiskPressureLogThrottle()
Test-only: clears the disk-pressure log throttle so each test observes its own alert.

**Kind**: global function  
<a name="getMergeQueue"></a>

## getMergeQueue()
Getter - returns the merge queue.

**Kind**: global function  
<a name="getMergeQueuePromise"></a>

## getMergeQueuePromise()
Getter - returns the merge queue promise.

**Kind**: global function  
<a name="getDefaultKeyStates"></a>

## getDefaultKeyStates()
Getter - returns the default key states.

**Kind**: global function  
<a name="getNullFreeDefaultKeyState"></a>

## getNullFreeDefaultKeyState()
Getter - returns the default key state without nested nulls, cached so clear() reuses the same references.

**Kind**: global function  
<a name="getDeferredInitTask"></a>

## getDeferredInitTask()
Getter - returns the deffered init task.

**Kind**: global function  
<a name="scheduleHydrationNotification"></a>

## scheduleHydrationNotification()
Signals a subscriber once after pending hydration, which fills the cache without notifying subscribers.

**Kind**: global function  
<a name="afterInit"></a>

## afterInit(action) ⇒
Executes an action after Onyx has been initialized.
If Onyx is already initialized, the action is executed immediately.
Otherwise, it waits for initialization to complete before executing.

**Kind**: global function  
**Returns**: The result of the action  

| Param | Description |
| --- | --- |
| action | The action to execute after initialization |

<a name="getSkippableCollectionMemberIDs"></a>

## getSkippableCollectionMemberIDs()
Getter - returns the skippable collection member IDs.

**Kind**: global function  
<a name="getSnapshotMergeKeys"></a>

## getSnapshotMergeKeys()
Getter - returns the snapshot merge keys allowlist.

**Kind**: global function  
<a name="setSkippableCollectionMemberIDs"></a>

## setSkippableCollectionMemberIDs()
Setter - sets the skippable collection member IDs.

**Kind**: global function  
<a name="setSnapshotMergeKeys"></a>

## setSnapshotMergeKeys()
Setter - sets the snapshot merge keys allowlist.

**Kind**: global function  
<a name="isSkippableCollectionMember"></a>

## isSkippableCollectionMember()
Whether `key` is a member of a collection whose member ID is configured as skippable, so writes to it are ignored.

**Kind**: global function  
<a name="initStoreValues"></a>

## initStoreValues(keys, initialKeyStates, evictableKeys)
Sets the initial values for the Onyx store

**Kind**: global function  

| Param | Description |
| --- | --- |
| keys | `ONYXKEYS` constants object from Onyx.init() |
| initialKeyStates | initial data to set when `init()` and `clear()` are called |
| evictableKeys | This is an array of keys (individual or collection patterns) that when provided to Onyx are flagged as "safe" for removal. |

<a name="reduceCollectionWithSelector"></a>

## reduceCollectionWithSelector()
Takes a collection of items (eg. {testKey_1:{a:'a'}, testKey_2:{b:'b'}})
and runs it through a reducer function to return a subset of the data according to a selector.
The resulting collection will only contain items that are returned by the selector.

**Kind**: global function  
<a name="get"></a>

## get()
Get some data from the store

**Kind**: global function  
<a name="tupleGet"></a>

## tupleGet()
This helper exists to map an array of Onyx keys such as `['report_', 'conciergeReportID']`
to the values for those keys (correctly typed) such as `[OnyxCollection<Report>, OnyxEntry<string>]`

Note: just using `.map`, you'd end up with `Array<OnyxCollection<Report>|OnyxEntry<string>>`, which is not what we want. This preserves the order of the keys provided.

**Kind**: global function  
<a name="getAllKeys"></a>

## getAllKeys()
Returns current key names stored in persisted storage

**Kind**: global function  
<a name="notifyKey"></a>

## notifyKey()
Notify subscribers of a single-key write. Wrapper over `onyxSubscriptionManager.notifyKey()`
that also performs LRU bookkeeping for eviction.

**Kind**: global function  
<a name="notifyCollection"></a>

## notifyCollection()
Notify subscribers of a batch collection update. Wrapper over
`onyxSubscriptionManager.notifyCollection()` that also performs LRU bookkeeping per
changed member.

**Kind**: global function  
<a name="remove"></a>

## remove()
Remove a key from Onyx and update the subscribers.

**Kind**: global function  
<a name="retryOperation"></a>

## retryOperation()
Handles storage operation failures based on the error class (see lib/storage/errors.ts).
The connection layer (createStore) owns connection/transport recovery; this operation layer owns
capacity recovery (eviction) so that a given failure is retried by exactly one layer:
- INVALID_DATA: logs an alert and throws (the same data will always fail).
- TRANSIENT / FATAL: the connection layer already retried (transient) or spent a heal attempt
  (fatal). Retrying here would only re-amplify, so we skip the write quietly.
- CAPACITY: evicts the least recently accessed evictable key and retries, under a session-level
  circuit breaker (see lib/StorageCircuitBreaker.ts) that halts the loop once eviction stops making
  progress or failures storm — the per-operation budget alone cannot stop a session-wide storm.
- DISK_PRESSURE: the device disk itself is full (or the database files are unreadable), so neither
  retries nor in-DB eviction can free space — the write is dropped (cache stays authoritative) with
  a single throttled alert + quota snapshot per burst.
- UNAVAILABLE: the storage engine does not exist in this environment or its heal budget ran out, so
  the storage layer has already degraded to the in-memory provider. No retry.
- UNKNOWN: the provider couldn't classify it — log the full error shape (name + message +
  provider) once so it's visible, then bounded retry without eviction.

**Kind**: global function  
<a name="broadcastUpdate"></a>

## broadcastUpdate()
Notifies subscribers and writes current value to cache

**Kind**: global function  
<a name="preservePendingMerges"></a>

## preservePendingMerges()
Runs `applyWrites` so the writes it makes keep the merges queued for their keys instead of cancelling them.
`Onyx.update` uses it: a merge still queued when the update applies was called after it, so it must apply on top.
The queued merge then reads the value the update left, not the one it read before.

**Kind**: global function  
<a name="prepareKeyValuePairsForStorage"></a>

## prepareKeyValuePairsForStorage()
Storage expects array like: [["@MyApp_user", value_1], ["@MyApp_key", value_2]]
This method transforms an object like {'@MyApp_user': myUserValue, '@MyApp_key': myKeyValue}
to an array of key-value pairs in the above format, and collects the keys of null values into
`keysToRemove` for the caller to delete as one batch (cache drop + notification + batched storage removal).

**Kind**: global function  
<a name="mergeChanges"></a>

## mergeChanges(changes, existingValue)
Merges an array of changes with an existing value or creates a single change.

**Kind**: global function  

| Param | Description |
| --- | --- |
| changes | Array of changes that should be merged |
| existingValue | The existing value that should be merged with the changes |

<a name="mergeAndMarkChanges"></a>

## mergeAndMarkChanges(changes, existingValue)
Merges an array of changes with an existing value or creates a single change.
It will also mark deep nested objects that need to be entirely replaced during the merge.

**Kind**: global function  

| Param | Description |
| --- | --- |
| changes | Array of changes that should be merged |
| existingValue | The existing value that should be merged with the changes |

<a name="mergeInternal"></a>

## mergeInternal(changes, existingValue)
Merges an array of changes with an existing value or creates a single change.

**Kind**: global function  

| Param | Description |
| --- | --- |
| changes | Array of changes that should be merged |
| existingValue | The existing value that should be merged with the changes |

<a name="initializeWithDefaultKeyStates"></a>

## initializeWithDefaultKeyStates()
Merge user provided default key value pairs.

**Kind**: global function  
<a name="isValidNonEmptyCollectionForMerge"></a>

## isValidNonEmptyCollectionForMerge()
Validate the collection is not empty and has a correct type before applying mergeCollection()

**Kind**: global function  
<a name="doAllCollectionItemsBelongToSameParent"></a>

## doAllCollectionItemsBelongToSameParent()
Verify if all the collection keys belong to the same parent

**Kind**: global function  
<a name="setWithRetry"></a>

## setWithRetry(params, retryAttempt)
Writes a value to our store with the given key.
Serves as core implementation for `Onyx.set()` public function, the difference being
that this internal function allows passing an additional `retryAttempt` parameter to retry on failure.

**Kind**: global function  

| Param | Description |
| --- | --- |
| params | set parameters |
| params.key | ONYXKEY to set |
| params.value | value to store |
| params.options | optional configuration object |
| retryAttempt | retry attempt |

<a name="getLastDelayedUpdate"></a>

## getLastDelayedUpdate()
Resolves once the latest delayed `Onyx.update` has applied, or `undefined` when none is waiting.

**Kind**: global function  
<a name="scheduleUpdate"></a>

## scheduleUpdate()
Schedules an `Onyx.update` to apply its writes once `preparation` settles, or a microtask after the call when there
is nothing to prepare. Updates apply in call order: while an earlier update is still waiting, later ones wait
behind it instead of overtaking it. Resolves when the promise returned by `applyUpdate` does.

**Kind**: global function  
<a name="multiSetWithRetry"></a>

## multiSetWithRetry(data, retryAttempt)
Sets multiple keys and values.
Serves as core implementation for `Onyx.multiSet()` public function, the difference being
that this internal function allows passing an additional `retryAttempt` parameter to retry on failure.

**Kind**: global function  

| Param | Description |
| --- | --- |
| data | object keyed by ONYXKEYS and the values to set |
| retryAttempt | retry attempt |

<a name="setCollectionWithRetry"></a>

## setCollectionWithRetry(params, retryAttempt)
Sets a collection by replacing all existing collection members with new values.
Any existing collection members not included in the new data will be removed.
Serves as core implementation for `Onyx.setCollection()` public function, the difference being
that this internal function allows passing an additional `retryAttempt` parameter to retry on failure.

**Kind**: global function  

| Param | Description |
| --- | --- |
| params | collection parameters |
| params.collectionKey | e.g. `ONYXKEYS.COLLECTION.REPORT` |
| params.collection | Object collection keyed by individual collection member keys and values |
| retryAttempt | retry attempt |

<a name="mergeCollectionWithPatches"></a>

## mergeCollectionWithPatches(params, retryAttempt)
Merges a collection based on their keys.
Serves as core implementation for `Onyx.mergeCollection()` public function, the difference being
that this internal function allows passing an additional `mergeReplaceNullPatches` parameter and retries on failure.

**Kind**: global function  

| Param | Description |
| --- | --- |
| params | mergeCollection parameters |
| params.collectionKey | e.g. `ONYXKEYS.COLLECTION.REPORT` |
| params.collection | Object collection keyed by individual collection member keys and values |
| params.mergeReplaceNullPatches | Record where the key is a collection member key and the value is a list of tuples that we'll use to replace the nested objects of that collection member record with something else. |
| retryAttempt | retry attempt |

<a name="partialSetCollection"></a>

## partialSetCollection(params, retryAttempt)
Sets keys in a collection by replacing all targeted collection members with new values.
Any existing collection members not included in the new data will not be removed.
Retries on failure.

**Kind**: global function  

| Param | Description |
| --- | --- |
| params | collection parameters |
| params.collectionKey | e.g. `ONYXKEYS.COLLECTION.REPORT` |
| params.collection | Object collection keyed by individual collection member keys and values |
| retryAttempt | retry attempt |

<a name="resetDeferredInitTask"></a>

## resetDeferredInitTask()
Put Onyx back to "not initialised" state, useful for tests that need a cold start.

**Kind**: global function  
<a name="clearOnyxUtilsInternals"></a>

## clearOnyxUtilsInternals()
Clear internal variables used in this file, useful in test environments.

**Kind**: global function  
