<!---These docs were automatically generated. Do not edit them directly run `npm run build:docs` script-->

# API Reference

## Functions

<dl>
<dt><a href="#applyPairsFromOtherInstance">applyPairsFromOtherInstance()</a></dt>
<dd><p>Applies values that another tab changed. They are grouped so each affected collection is notified once
(mirroring the local mergeCollection batching) instead of re-delivering the whole collection per member.</p>
</dd>
<dt><a href="#applyRamOnlyMessage">applyRamOnlyMessage()</a></dt>
<dd><p>Applies a RAM-only change from another tab. Keys excluded from sync stay tab-local, but a clear resets
them too so a sign-out in one tab leaves nothing from the old session in the others.</p>
</dd>
<dt><a href="#init">init()</a></dt>
<dd><p>Initialize the store with actions and listening for storage events</p>
</dd>
<dt><a href="#connect">connect(connectOptions)</a> ⇒</dt>
<dd><p>Connects to an Onyx key given the options passed and listens to its changes.
This method will be deprecated soon. Please use <code>Onyx.connectWithoutView()</code> instead.</p>
</dd>
<dt><a href="#connectWithoutView">connectWithoutView(connectOptions)</a> ⇒</dt>
<dd><p>Connects to an Onyx key given the options passed and listens to its changes.</p>
</dd>
<dt><a href="#trackClearResets">trackClearResets()</a></dt>
<dd><p>Records every <code>Onyx.clear</code> that runs while a write is waiting. <code>wasReset(key)</code> tells whether one of them reset <code>key</code>
instead of preserving it, so the waiting write can be dropped. Call <code>stop</code> once the write runs.</p>
</dd>
<dt><a href="#afterDelayedUpdates">afterDelayedUpdates()</a></dt>
<dd><p>Runs <code>write</code> right away, or after the delayed <code>Onyx.update</code> calls when one is still waiting, so it cannot land before an update called earlier.
A write that waited gets <code>wasReset</code>, which tells whether an <code>Onyx.clear</code> called after it reset a key, so it can skip that key.</p>
</dd>
<dt><a href="#withoutResetKeys">withoutResetKeys()</a></dt>
<dd><p>Returns <code>values</code> without the keys that <code>wasReset</code> reports, or <code>values</code> itself when the write did not wait.</p>
</dd>
<dt><a href="#wasCollectionReset">wasCollectionReset()</a></dt>
<dd><p>Tells whether a waiting write that replaces <code>collection</code> has nothing left to apply, because an <code>Onyx.clear</code> called after it reset the collection and every member it sets.</p>
</dd>
<dt><a href="#set">set(key, value, options)</a></dt>
<dd><p>Write a value to our store with the given key</p>
</dd>
<dt><a href="#multiSet">multiSet(data)</a></dt>
<dd><p>Sets multiple keys and values</p>
</dd>
<dt><a href="#applyMergeChanges">applyMergeChanges()</a></dt>
<dd><p>Applies merge changes for <code>key</code> on top of <code>existingValue</code>. Changes incompatible with the existing value are
dropped, a trailing <code>null</code> removes the key, and otherwise the merged value is written to the cache, subscribers
are notified and the value is persisted. Resolves with the merged value, or <code>undefined</code> when nothing was merged.</p>
</dd>
<dt><a href="#mergeInUpdate">mergeInUpdate()</a></dt>
<dd><p>Merges <code>changes</code> into <code>key</code> as part of an <code>Onyx.update</code>, synchronously writing the cache. An <code>Onyx.merge</code> still
queued for the key was called after the update, so it is left to apply on top once it runs.</p>
</dd>
<dt><a href="#prepareSynchronousApply">prepareSynchronousApply()</a></dt>
<dd><p>Loads what <code>Onyx.update</code> reads from storage, so it can then apply its writes synchronously: the persisted key
index when it has not been read yet. The cache is hydrated eagerly, so merge targets need no read.
Returns <code>undefined</code> when there is nothing to load.</p>
</dd>
<dt><a href="#merge">merge()</a></dt>
<dd><p>Merge a new value into an existing value at a key.</p>
<p>The types of values that can be merged are <code>Object</code> and <code>Array</code>. To set another type of value use <code>Onyx.set()</code>.
Values of type <code>Object</code> get merged with the old value, whilst for <code>Array</code>&#39;s we simply replace the current value with the new one.</p>
<p>Calls to <code>Onyx.merge()</code> are batched so that any calls performed in a single tick will stack in a queue and get
applied in the order they were called. Note: <code>Onyx.set()</code> calls do not work this way so use caution when mixing
<code>Onyx.merge()</code> and <code>Onyx.set()</code>.</p>
</dd>
<dt><a href="#mergeCollection">mergeCollection(collectionKey, collection)</a></dt>
<dd><p>Merges a collection based on their keys.</p>
</dd>
<dt><a href="#clear">clear(keysToPreserve)</a></dt>
<dd><p>Clear out all the data in the store</p>
<p>Note that calling Onyx.clear() and then Onyx.set() on a key with a default
key state may store an unexpected value in Storage.</p>
<p>E.g.
Onyx.clear();
Onyx.set(ONYXKEYS.DEFAULT_KEY, &#39;default&#39;);
Storage.getItem(ONYXKEYS.DEFAULT_KEY)
    .then((storedValue) =&gt; console.log(storedValue));
null is logged instead of the expected &#39;default&#39;</p>
<p>Onyx.set() might call Storage.setItem() before Onyx.clear() calls
Storage.setItem(). Use Onyx.merge() instead if possible. Onyx.merge() calls
Onyx.get(key) before calling Storage.setItem() via Onyx.set().
Storage.setItem() from Onyx.clear() will have already finished and the merged
value will be saved to storage after the default value.</p>
</dd>
<dt><a href="#clearInternal">clearInternal()</a></dt>
<dd><p>Implements <code>Onyx.clear</code>. With <code>deferNotifications</code>, subscribers are not notified when the clear finishes;
the caller calls <code>notifyReset</code> instead, so <code>Onyx.update</code> can deliver the reset together with its own writes.</p>
</dd>
<dt><a href="#update">update(data)</a> ⇒</dt>
<dd><p>Insert API responses and lifecycle data into Onyx</p>
</dd>
<dt><a href="#setCollection">setCollection(collectionKey, collection)</a></dt>
<dd><p>Sets a collection by replacing all existing collection members with new values.
Any existing collection members not included in the new data will be removed.</p>
</dd>
<dt><a href="#exportState">exportState()</a></dt>
<dd><p>Returns persisted Onyx key-value pairs as a plain object.
Live RAM-only values and writes that have not reached storage are not included.
Treat the returned object and its nested values as read-only.</p>
</dd>
<dt><a href="#get">get(key)</a> ⇒</dt>
<dd><p>Reads the current value of an Onyx key once, without subscribing. Use <code>useOnyx()</code> or
<code>Onyx.connectWithoutView()</code> when the value has to stay current.</p>
<p>The read is served from the cache, which <code>init()</code> fills with the whole store, so it returns what a
subscription to the same key would deliver. The value is the cached one rather than a copy, so treat
it as read-only.</p>
</dd>
<dt><a href="#multiGet">multiGet(keys)</a> ⇒</dt>
<dd><p>Reads several Onyx keys at once, without subscribing. Use <code>useOnyx()</code> or <code>Onyx.connectWithoutView()</code> when
the values have to stay current.</p>
<p>Values come back in the order of the keys given, and each is what get() returns for its key. To read a
whole collection, pass the collection key rather than listing its members.</p>
</dd>
</dl>

<a name="applyPairsFromOtherInstance"></a>

## applyPairsFromOtherInstance()
Applies values that another tab changed. They are grouped so each affected collection is notified once
(mirroring the local mergeCollection batching) instead of re-delivering the whole collection per member.

**Kind**: global function  
<a name="applyRamOnlyMessage"></a>

## applyRamOnlyMessage()
Applies a RAM-only change from another tab. Keys excluded from sync stay tab-local, but a clear resets
them too so a sign-out in one tab leaves nothing from the old session in the others.

**Kind**: global function  
<a name="init"></a>

## init()
Initialize the store with actions and listening for storage events

**Kind**: global function  
<a name="connect"></a>

## connect(connectOptions) ⇒
Connects to an Onyx key given the options passed and listens to its changes.
This method will be deprecated soon. Please use `Onyx.connectWithoutView()` instead.

**Kind**: global function  
**Returns**: The `Connection` handle whose `unsubscribe()` stops this subscription.  

| Param | Description |
| --- | --- |
| connectOptions | The options object that will define the behavior of the connection. |
| connectOptions.key | The Onyx key to subscribe to. |
| connectOptions.callback | A function that will be called when the Onyx data we are subscribed changes. |

**Example**  
```ts
const connection = Onyx.connect({
    key: ONYXKEYS.SESSION,
    callback: onSessionChange,
});
```

For a collection root key, the callback fires with the entire frozen collection
object whenever any member changes; signature `(collection, collectionKey)`.
For any other key, the callback fires with the value at that key; signature
`(value, key)`. The callback reads the latest snapshot and skips identical values. If another
subscriber synchronously overwrites the key, later subscribers may not see the superseded
value. `scheduleInitialSubscriberNotification` defers the initial cache read until relevant
same-tick writes settle, without waiting for unrelated writes.
<a name="connectWithoutView"></a>

## connectWithoutView(connectOptions) ⇒
Connects to an Onyx key given the options passed and listens to its changes.

**Kind**: global function  
**Returns**: The `Connection` handle whose `unsubscribe()` stops this subscription.  

| Param | Description |
| --- | --- |
| connectOptions | The options object that will define the behavior of the connection. |
| connectOptions.key | The Onyx key to subscribe to. |
| connectOptions.callback | A function that will be called when the Onyx data we are subscribed changes. |

**Example**  
```ts
const connection = Onyx.connectWithoutView({
    key: ONYXKEYS.SESSION,
    callback: onSessionChange,
});
```

For a collection root key, the callback fires with the entire frozen collection
object whenever any member changes; signature `(collection, collectionKey)`.
For any other key, the callback fires with the value at that key; signature
`(value, key)`. The callback reads the latest snapshot and skips identical values. If another
subscriber synchronously overwrites the key, later subscribers may not see the superseded
value. `scheduleInitialSubscriberNotification` defers the initial cache read until relevant
same-tick writes settle, without waiting for unrelated writes.
<a name="trackClearResets"></a>

## trackClearResets()
Records every `Onyx.clear` that runs while a write is waiting. `wasReset(key)` tells whether one of them reset `key`
instead of preserving it, so the waiting write can be dropped. Call `stop` once the write runs.

**Kind**: global function  
<a name="afterDelayedUpdates"></a>

## afterDelayedUpdates()
Runs `write` right away, or after the delayed `Onyx.update` calls when one is still waiting, so it cannot land before an update called earlier.
A write that waited gets `wasReset`, which tells whether an `Onyx.clear` called after it reset a key, so it can skip that key.

**Kind**: global function  
<a name="withoutResetKeys"></a>

## withoutResetKeys()
Returns `values` without the keys that `wasReset` reports, or `values` itself when the write did not wait.

**Kind**: global function  
<a name="wasCollectionReset"></a>

## wasCollectionReset()
Tells whether a waiting write that replaces `collection` has nothing left to apply, because an `Onyx.clear` called after it reset the collection and every member it sets.

**Kind**: global function  
<a name="set"></a>

## set(key, value, options)
Write a value to our store with the given key

**Kind**: global function  

| Param | Description |
| --- | --- |
| key | ONYXKEY to set |
| value | value to store |
| options | optional configuration object |

<a name="multiSet"></a>

## multiSet(data)
Sets multiple keys and values

**Kind**: global function  

| Param | Description |
| --- | --- |
| data | object keyed by ONYXKEYS and the values to set |

**Example**  
```js
Onyx.multiSet({'key1': 'a', 'key2': 'b'});
```
<a name="applyMergeChanges"></a>

## applyMergeChanges()
Applies merge changes for `key` on top of `existingValue`. Changes incompatible with the existing value are
dropped, a trailing `null` removes the key, and otherwise the merged value is written to the cache, subscribers
are notified and the value is persisted. Resolves with the merged value, or `undefined` when nothing was merged.

**Kind**: global function  
<a name="mergeInUpdate"></a>

## mergeInUpdate()
Merges `changes` into `key` as part of an `Onyx.update`, synchronously writing the cache. An `Onyx.merge` still
queued for the key was called after the update, so it is left to apply on top once it runs.

**Kind**: global function  
<a name="prepareSynchronousApply"></a>

## prepareSynchronousApply()
Loads what `Onyx.update` reads from storage, so it can then apply its writes synchronously: the persisted key
index when it has not been read yet. The cache is hydrated eagerly, so merge targets need no read.
Returns `undefined` when there is nothing to load.

**Kind**: global function  
<a name="merge"></a>

## merge()
Merge a new value into an existing value at a key.

The types of values that can be merged are `Object` and `Array`. To set another type of value use `Onyx.set()`.
Values of type `Object` get merged with the old value, whilst for `Array`'s we simply replace the current value with the new one.

Calls to `Onyx.merge()` are batched so that any calls performed in a single tick will stack in a queue and get
applied in the order they were called. Note: `Onyx.set()` calls do not work this way so use caution when mixing
`Onyx.merge()` and `Onyx.set()`.

**Kind**: global function  
**Example**  
```js
Onyx.merge(ONYXKEYS.EMPLOYEE_LIST, ['Joe']); // -> ['Joe']
Onyx.merge(ONYXKEYS.EMPLOYEE_LIST, ['Jack']); // -> ['Jack']
Onyx.merge(ONYXKEYS.POLICY, {id: 1}); // -> {id: 1}
Onyx.merge(ONYXKEYS.POLICY, {name: 'My Workspace'}); // -> {id: 1, name: 'My Workspace'}
```
<a name="mergeCollection"></a>

## mergeCollection(collectionKey, collection)
Merges a collection based on their keys.

**Kind**: global function  

| Param | Description |
| --- | --- |
| collectionKey | e.g. `ONYXKEYS.COLLECTION.REPORT` |
| collection | Object collection keyed by individual collection member keys and values |

**Example**  
```js
Onyx.mergeCollection(ONYXKEYS.COLLECTION.REPORT, {
    [`${ONYXKEYS.COLLECTION.REPORT}1`]: report1,
    [`${ONYXKEYS.COLLECTION.REPORT}2`]: report2,
});
```
<a name="clear"></a>

## clear(keysToPreserve)
Clear out all the data in the store

Note that calling Onyx.clear() and then Onyx.set() on a key with a default
key state may store an unexpected value in Storage.

E.g.
Onyx.clear();
Onyx.set(ONYXKEYS.DEFAULT_KEY, 'default');
Storage.getItem(ONYXKEYS.DEFAULT_KEY)
    .then((storedValue) => console.log(storedValue));
null is logged instead of the expected 'default'

Onyx.set() might call Storage.setItem() before Onyx.clear() calls
Storage.setItem(). Use Onyx.merge() instead if possible. Onyx.merge() calls
Onyx.get(key) before calling Storage.setItem() via Onyx.set().
Storage.setItem() from Onyx.clear() will have already finished and the merged
value will be saved to storage after the default value.

**Kind**: global function  

| Param | Description |
| --- | --- |
| keysToPreserve | is a list of ONYXKEYS that should not be cleared with the rest of the data |

<a name="clearInternal"></a>

## clearInternal()
Implements `Onyx.clear`. With `deferNotifications`, subscribers are not notified when the clear finishes;
the caller calls `notifyReset` instead, so `Onyx.update` can deliver the reset together with its own writes.

**Kind**: global function  
<a name="update"></a>

## update(data) ⇒
Insert API responses and lifecycle data into Onyx

**Kind**: global function  
**Returns**: resolves when all operations are complete  

| Param | Description |
| --- | --- |
| data | An array of objects with update expressions |

<a name="setCollection"></a>

## setCollection(collectionKey, collection)
Sets a collection by replacing all existing collection members with new values.
Any existing collection members not included in the new data will be removed.

**Kind**: global function  

| Param | Description |
| --- | --- |
| collectionKey | e.g. `ONYXKEYS.COLLECTION.REPORT` |
| collection | Object collection keyed by individual collection member keys and values |

**Example**  
```js
Onyx.setCollection(ONYXKEYS.COLLECTION.REPORT, {
    [`${ONYXKEYS.COLLECTION.REPORT}1`]: report1,
    [`${ONYXKEYS.COLLECTION.REPORT}2`]: report2,
});
```
<a name="exportState"></a>

## exportState()
Returns persisted Onyx key-value pairs as a plain object.
Live RAM-only values and writes that have not reached storage are not included.
Treat the returned object and its nested values as read-only.

**Kind**: global function  
<a name="get"></a>

## get(key) ⇒
Reads the current value of an Onyx key once, without subscribing. Use `useOnyx()` or
`Onyx.connectWithoutView()` when the value has to stay current.

The read is served from the cache, which `init()` fills with the whole store, so it returns what a
subscription to the same key would deliver. The value is the cached one rather than a copy, so treat
it as read-only.

**Kind**: global function  
**Returns**: The current value, or `undefined` if the key has none.  

| Param | Description |
| --- | --- |
| key | ONYXKEY to read, either a collection key or a single key |

**Example**  
```js
const report = await Onyx.get(`${ONYXKEYS.COLLECTION.REPORT}${reportID}`);
const allReports = await Onyx.get(ONYXKEYS.COLLECTION.REPORT);
```
<a name="multiGet"></a>

## multiGet(keys) ⇒
Reads several Onyx keys at once, without subscribing. Use `useOnyx()` or `Onyx.connectWithoutView()` when
the values have to stay current.

Values come back in the order of the keys given, and each is what get() returns for its key. To read a
whole collection, pass the collection key rather than listing its members.

**Kind**: global function  
**Returns**: The values in the order of their keys, each `undefined` where a key has no value.  

| Param | Description |
| --- | --- |
| keys | ONYXKEYS to read, in any mix of collection keys and single keys |

**Example**  
```js
const [session, wallet, report] = await Onyx.multiGet([
    ONYXKEYS.SESSION,
    ONYXKEYS.WALLET,
    `${ONYXKEYS.COLLECTION.REPORT}${reportID}`,
]);
```
