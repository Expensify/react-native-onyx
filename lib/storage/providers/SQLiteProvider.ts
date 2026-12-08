/**
 * The SQLiteStorage provider stores everything in a key/value store by
 * converting the value to a JSON string
 */
import type {BatchQueryCommand, NitroSQLiteConnection, PreparedStatement, QueryResult} from 'react-native-nitro-sqlite';
import {open} from 'react-native-nitro-sqlite';
import {getFreeDiskStorage} from 'react-native-device-info';
import * as Logger from '../../Logger';
import type {FastMergeReplaceNullPatch} from '../../utils';
import utils from '../../utils';
import type StorageProvider from './types';
import type {StorageKeyList, StorageKeyValuePair} from './types';
import classifySQLiteError from './classifySQLiteError';

/**
 * The result of the `PRAGMA compile_options`, which lists SQLite compile-time options
 */
type CompileOptionsResult = {
    compile_options: string;
};

/** The result of aggregating all stored key/value pairs into one JSON string. */
type AggregatedKeyValuePairsResult = {
    aggregated: string | null;
};

/**
 * The type of the key-value pair stored in the SQLite database
 * @property record_key - the key of the record
 * @property valueJSON - the value of the record in JSON string format
 */
type OnyxSQLiteKeyValuePair = {
    record_key: string;
    valueJSON: string;
};

/**
 * The result of the `PRAGMA page_size`, which gets the page size of the SQLite database
 */
type PageSizeResult = {
    page_size: number;
};

/**
 * The result of the `PRAGMA page_count`, which gets the page count of the SQLite database
 */
type PageCountResult = {
    page_count: number;
};

const DB_NAME = 'OnyxDB';
const SQLITE_MAX_VARIABLE_NUMBER = 32766;
const COMPILE_OPTIONS = {
    MAX_VARIABLE_NUMBER: 'MAX_VARIABLE_NUMBER',
} as const;

const SET_QUERY = 'REPLACE INTO keyvaluepairs (record_key, valueJSON) VALUES (?, ?);';

// Query to merge the change into the DB value.
const PATCH_QUERY = `INSERT INTO keyvaluepairs (record_key, valueJSON)
    VALUES (:key, :value)
    ON CONFLICT DO UPDATE
    SET valueJSON = JSON_PATCH(valueJSON, :value);
`;

// Query to fully replace the nested objects of the DB value.
// NOTE: The JSON() wrapper around the replacement value is required here. Unlike JSON_PATCH (which
// parses both arguments as JSON internally), JSON_REPLACE treats a plain TEXT binding as a quoted
// JSON string. Without JSON(), objects would be stored as string values (e.g. "{...}") instead of
// actual JSON objects, corrupting the stored data.
const REPLACE_QUERY = `UPDATE keyvaluepairs
    SET valueJSON = JSON_REPLACE(valueJSON, ?, JSON(?))
    WHERE record_key = ?;
`;

function buildDeleteQuery(keyChunk: readonly string[]) {
    const placeholders = keyChunk.map(() => '?').join(',');
    return `DELETE FROM keyvaluepairs WHERE record_key IN (${placeholders});`;
}

/** SQLite's maximum number of bound parameters per statement, read once from PRAGMA compile_options in init(). */
let sqliteMaxVariableNumber = SQLITE_MAX_VARIABLE_NUMBER;
let readStore: NitroSQLiteConnection | undefined;
let getItemStatement: PreparedStatement | undefined;
let setItemStatement: PreparedStatement | undefined;
let removeItemStatement: PreparedStatement | undefined;
let pendingWrite: Promise<void> = Promise.resolve();
let pendingWriteCount = 0;

function trackWrite<TResult>(operation: Promise<TResult>): Promise<TResult> {
    // All writes use the same NitroSQLite connection queue and finish in call order.
    // A failed write still releases later reads; its caller receives the rejection.
    pendingWriteCount++;
    pendingWrite = operation.then(
        () => {
            pendingWriteCount--;
        },
        () => {
            pendingWriteCount--;
        },
    );
    return operation;
}

function readAfterPendingWrites<TResult>(read: () => Promise<TResult>): Promise<TResult> {
    // Capture the writes already queued when the read was requested. New writes can run
    // alongside this read on the separate connection once those writes have committed.
    return pendingWriteCount === 0 ? read() : pendingWrite.then(read);
}

/**
 * Returns the value of a compile option from the rows returned by `PRAGMA compile_options`.
 * For flag-only options (e.g. `ENABLE_FTS3`), returns an empty string when the option is present.
 */
function getCompileOptionValue(compileOptionsResult: QueryResult<CompileOptionsResult>, optionName: string): string | undefined {
    const optionPrefix = `${optionName}=`;
    const rowCount = compileOptionsResult.rows?.length ?? 0;

    for (let index = 0; index < rowCount; index++) {
        const compileOption = compileOptionsResult.rows?.item(index)?.compile_options;

        if (!compileOption) {
            continue;
        }

        if (compileOption === optionName) {
            return '';
        }

        if (compileOption.startsWith(optionPrefix)) {
            return compileOption.slice(optionPrefix.length);
        }
    }

    return undefined;
}

/**
 * Prevents the stringifying of the object markers.
 */
function objectMarkRemover(key: string, value: unknown) {
    if (key === utils.ONYX_INTERNALS__REPLACE_OBJECT_MARK) return undefined;
    return value;
}

/**
 * Transforms the replace null patches into SQL queries to be passed to JSON_REPLACE.
 */
function generateJSONReplaceSQLQueries(key: string, patches: FastMergeReplaceNullPatch[]): string[][] {
    const queries = patches.map(([pathArray, value]) => {
        const jsonPath = `$.${pathArray.join('.')}`;
        return [jsonPath, JSON.stringify(value), key];
    });

    return queries;
}

const provider: StorageProvider<NitroSQLiteConnection | undefined> = {
    store: undefined,

    /**
     * The name of the provider that can be printed to the logs
     */
    name: 'SQLiteProvider',
    /**
     * Classifies a SQLite failure into the shared storage taxonomy.
     */
    classifyError: classifySQLiteError,
    /**
     * Initializes the storage provider
     */
    init() {
        if (provider.store) {
            return;
        }

        provider.store = open({name: DB_NAME});

        provider.store.execute('CREATE TABLE IF NOT EXISTS keyvaluepairs (record_key TEXT NOT NULL PRIMARY KEY , valueJSON JSON NOT NULL) WITHOUT ROWID;');

        // All of the 3 pragmas below were suggested by SQLite team.
        // You can find more info about them here: https://www.sqlite.org/pragma.html
        provider.store.execute('PRAGMA CACHE_SIZE=-20000;');
        provider.store.execute('PRAGMA synchronous=NORMAL;');
        provider.store.execute('PRAGMA journal_mode=WAL;');

        const compileOptionsResult = provider.store.execute<CompileOptionsResult>('PRAGMA compile_options;');

        // Get the value of MAX_VARIABLE_NUMBER from the compile options and
        // stores it in a global variable, that is going to be used during runtime.
        const maxVariableNumber = Number(getCompileOptionValue(compileOptionsResult, COMPILE_OPTIONS.MAX_VARIABLE_NUMBER));
        sqliteMaxVariableNumber = maxVariableNumber > 0 ? maxVariableNumber : SQLITE_MAX_VARIABLE_NUMBER;

        setItemStatement = provider.store.prepare('REPLACE INTO keyvaluepairs (record_key, valueJSON) VALUES (?, ?);');
        removeItemStatement = provider.store.prepare('DELETE FROM keyvaluepairs WHERE record_key = ?;');

        let independentReader: NitroSQLiteConnection | undefined;
        try {
            // WAL lets the read-only handle read committed data while the writer is active.
            independentReader = open({name: DB_NAME, connection: 'independent', readOnly: true});
            // Cache size is connection-local. WAL is shared, and synchronous only controls writes.
            independentReader.execute('PRAGMA CACHE_SIZE=-8000;');
            // Reads are not retried by Onyx; allow temporary WAL locks to clear.
            independentReader.execute('PRAGMA busy_timeout=2000;');
            getItemStatement = independentReader.prepare('SELECT record_key, valueJSON FROM keyvaluepairs WHERE record_key = ?;');
            readStore = independentReader;
        } catch (error) {
            // SQLite can report failures on first use, so protect all reader setup.
            Logger.logInfo('SQLite independent reader unavailable, reading through the writer.', {
                error: error instanceof Error ? error.message : String(error),
            });
            try {
                independentReader?.close();
            } catch (cleanupError) {
                // Reader cleanup must not prevent the writer from serving reads.
                Logger.logInfo('SQLite independent reader cleanup failed.', {
                    error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
                });
            }
            readStore = provider.store;
            getItemStatement = provider.store.prepare('SELECT record_key, valueJSON FROM keyvaluepairs WHERE record_key = ?;');
        }
        pendingWrite = Promise.resolve();
        pendingWriteCount = 0;
    },
    getItem(key) {
        const statement = getItemStatement;
        if (!statement) {
            throw new Error('Store is not initialized!');
        }

        return readAfterPendingWrites(() => statement.executeAsync<OnyxSQLiteKeyValuePair>([key])).then(({rows}) => {
            if (!rows || rows?.length === 0) {
                return null;
            }
            const result = rows?.item(0);

            if (result == null) {
                return null;
            }

            const value = JSON.parse(result.valueJSON);

            // valueJSON is a number for numeric values, so the type is checked before includes().
            return typeof value === 'object' && value !== null && result.valueJSON.includes('null') ? utils.removeNestedNullValues(value) : value;
        });
    },
    multiGet(keys) {
        if (!readStore) {
            throw new Error('Store is not initialized!');
        }

        if (keys.length === 0) {
            return Promise.resolve([]);
        }

        const keyChunks = utils.chunkArray(keys, sqliteMaxVariableNumber);
        const reader = readStore;
        const commands = keyChunks.map((keyChunk) => ({
            query: `SELECT record_key, valueJSON FROM keyvaluepairs WHERE record_key IN (${keyChunk.map(() => '?').join(',')});`,
            params: keyChunk,
        }));

        const readChunks = () => {
            if (commands.length === 1) {
                const {query, params} = commands[0];
                return reader.executeAsync<OnyxSQLiteKeyValuePair>(query, params).then((result) => [result]);
            }

            // Keep all chunks on one snapshot even if the writer commits between queries.
            return reader.transaction((tx) => Promise.all(commands.map(({query, params}) => tx.executeAsync<OnyxSQLiteKeyValuePair>(query, params))));
        };

        return readAfterPendingWrites(readChunks).then((results) => {
            const result = results.flatMap(
                ({rows}) =>
                    // eslint-disable-next-line no-underscore-dangle
                    rows?._array.map((row) => [row.record_key, JSON.parse(row.valueJSON)]) ?? [],
            );
            return result as StorageKeyValuePair[];
        });
    },
    setItem(key, value) {
        if (!setItemStatement) {
            throw new Error('Store is not initialized!');
        }

        return trackWrite(setItemStatement.executeAsync([key, JSON.stringify(value)]).then(() => undefined));
    },
    multiSet(pairs) {
        if (!provider.store) {
            throw new Error('Store is not initialized!');
        }

        const query = SET_QUERY;
        const params = pairs.map(([key, value]) => [key, JSON.stringify(value === undefined ? null : value)]);
        if (utils.isEmptyObject(params)) {
            return Promise.resolve();
        }
        return trackWrite(provider.store.executeBatchAsync([{query, params}]).then(() => undefined));
    },
    multiMerge(pairs) {
        if (!provider.store) {
            throw new Error('Store is not initialized!');
        }

        const commands: BatchQueryCommand[] = [];

        const patchQueryArguments: string[][] = [];
        const replaceQueryArguments: string[][] = [];

        const nonNullishPairs = pairs.filter((pair) => pair[1] !== undefined);

        for (const [key, value, replaceNullPatches] of nonNullishPairs) {
            const changeWithoutMarkers = JSON.stringify(value, objectMarkRemover);
            patchQueryArguments.push([key, changeWithoutMarkers]);

            const patches = replaceNullPatches ?? [];
            if (patches.length > 0) {
                const queries = generateJSONReplaceSQLQueries(key, patches);

                if (queries.length > 0) {
                    replaceQueryArguments.push(...queries);
                }
            }
        }

        commands.push({query: PATCH_QUERY, params: patchQueryArguments});
        if (replaceQueryArguments.length > 0) {
            commands.push({query: REPLACE_QUERY, params: replaceQueryArguments});
        }

        return trackWrite(provider.store.executeBatchAsync(commands).then(() => undefined));
    },
    mergeItem(key, change, replaceNullPatches) {
        // Since Onyx already merged the existing value with the changes, we can just set the value directly.
        return provider.multiMerge([[key, change, replaceNullPatches]]);
    },
    batchWrite(operations) {
        if (!provider.store) {
            throw new Error('Store is not initialized!');
        }

        const setArguments: string[][] = [];
        const keysToRemove: string[] = [];
        const mergeRounds: Array<{patchArguments: string[][]; replaceArguments: string[][]}> = [];
        const mergeCountByKey = new Map<string, number>();

        for (const operation of operations) {
            if (operation.type === 'set') {
                setArguments.push([operation.key, JSON.stringify(operation.value === undefined ? null : operation.value)]);
            } else if (operation.type === 'remove') {
                keysToRemove.push(operation.key);
            } else if (operation.change !== undefined) {
                const round = mergeCountByKey.get(operation.key) ?? 0;
                mergeCountByKey.set(operation.key, round + 1);
                mergeRounds[round] ??= {patchArguments: [], replaceArguments: []};
                mergeRounds[round].patchArguments.push([operation.key, JSON.stringify(operation.change, objectMarkRemover)]);
                mergeRounds[round].replaceArguments.push(...generateJSONReplaceSQLQueries(operation.key, operation.replaceNullPatches ?? []));
            }
        }

        const commands: BatchQueryCommand[] = [];
        if (setArguments.length > 0) {
            commands.push({query: SET_QUERY, params: setArguments});
        }
        for (const keyChunk of utils.chunkArray(keysToRemove, sqliteMaxVariableNumber)) {
            commands.push({query: buildDeleteQuery(keyChunk), params: keyChunk});
        }
        for (const {patchArguments, replaceArguments} of mergeRounds) {
            commands.push({query: PATCH_QUERY, params: patchArguments});
            if (replaceArguments.length > 0) {
                commands.push({query: REPLACE_QUERY, params: replaceArguments});
            }
        }

        if (commands.length === 0) {
            return Promise.resolve();
        }

        return trackWrite(provider.store.executeBatchAsync(commands).then(() => undefined));
    },
    getAllKeys() {
        if (!readStore) {
            throw new Error('Store is not initialized!');
        }

        const reader = readStore;
        return readAfterPendingWrites(() => reader.executeAsync('SELECT record_key FROM keyvaluepairs;')).then(({rows}) => {
            // eslint-disable-next-line no-underscore-dangle
            const result = rows?._array.map((row) => row.record_key);
            return (result ?? []) as StorageKeyList;
        });
    },
    getAll() {
        if (!readStore) {
            throw new Error('Store is not initialized!');
        }

        // Aggregate the whole table into a single JSON string in SQLite so we only run JSON.parse
        // once, instead of returning every row and parsing each one individually in JavaScript.
        const reader = readStore;
        return readAfterPendingWrites(() =>
            reader.executeAsync<AggregatedKeyValuePairsResult>('SELECT json_group_array(json_array(record_key, json(valueJSON))) AS aggregated FROM keyvaluepairs;'),
        ).then(({rows}) => {
            const aggregated = rows?.item(0)?.aggregated;
            if (aggregated == null) {
                return [];
            }
            return JSON.parse(aggregated) as StorageKeyValuePair[];
        });
    },
    removeItem(key) {
        if (!removeItemStatement) {
            throw new Error('Store is not initialized!');
        }

        return trackWrite(removeItemStatement.executeAsync([key]).then(() => undefined));
    },
    removeItems(keys) {
        if (!provider.store) {
            throw new Error('Store is not initialized!');
        }

        if (keys.length === 0) {
            return Promise.resolve();
        }

        const keyChunks = utils.chunkArray(keys, sqliteMaxVariableNumber);

        if (keyChunks.length === 1) {
            const keyChunk = keyChunks[0];
            return trackWrite(provider.store.executeAsync(buildDeleteQuery(keyChunk), keyChunk).then(() => undefined));
        }

        const firstChunk = keyChunks[0];
        const lastChunk = keyChunks[keyChunks.length - 1];
        const hasSmallerLastChunk = lastChunk.length < firstChunk.length;
        // NitroSQLite reuses one prepared statement for each grouped parameter set.
        // Only the final partial chunk needs a different number of placeholders.
        const commands: BatchQueryCommand[] = [{query: buildDeleteQuery(firstChunk), params: hasSmallerLastChunk ? keyChunks.slice(0, -1) : keyChunks}];
        if (hasSmallerLastChunk) {
            commands.push({query: buildDeleteQuery(lastChunk), params: lastChunk});
        }

        return trackWrite(provider.store.executeBatchAsync(commands).then(() => undefined));
    },
    clear() {
        if (!provider.store) {
            throw new Error('Store is not initialized!');
        }

        return trackWrite(provider.store.executeAsync('DELETE FROM keyvaluepairs;', []).then(() => undefined));
    },
    getDatabaseSize() {
        if (!provider.store) {
            throw new Error('Store is not initialized!');
        }

        // The PRAGMAs need the SQLite connection; getFreeDiskStorage() is filesystem-level. Degrade
        // bytesUsed to -1 instead of failing, so the free-disk bytes always get logged.
        const bytesUsedPromise = Promise.all([provider.store.executeAsync<PageSizeResult>('PRAGMA page_size;'), provider.store.executeAsync<PageCountResult>('PRAGMA page_count;')])
            .then(([pageSizeResult, pageCountResult]) => {
                const pageSize = pageSizeResult.rows?.item(0)?.page_size ?? 0;
                const pageCount = pageCountResult.rows?.item(0)?.page_count ?? 0;
                return pageSize * pageCount;
            })
            .catch(() => -1);

        return Promise.all([bytesUsedPromise, getFreeDiskStorage()]).then(([bytesUsed, bytesRemaining]) => ({
            bytesUsed,
            bytesRemaining,
        }));
    },
};

export default provider;
export type {OnyxSQLiteKeyValuePair};
