package com.simplysync.kotlin

/**
 * A compiled query — raw SQL plus bound parameters and a mapper that turns each
 * result [Row] into a typed value. Build one with `engine.createQuery(...)`. Use
 * double-quoted table names (e.g. `from "todo"`) so the cache can tell which
 * writes affect it.
 */
class Query<T>(
    val sql: String,
    val parameters: List<SqliteValue> = emptyList(),
    val map: (Row) -> T,
) {
    // Preserve the public display key. Its delimiter and blob lengths are
    // ambiguous, so the engine uses typed bindings for cache identity.
    val key: String get() = cacheKey(sql, parameters)

    companion object {
        fun cacheKey(sql: String, params: List<SqliteValue>): String =
            sql + "::" + params.joinToString(",") { describe(it) }

        private fun describe(v: SqliteValue): String = when (v) {
            is SqliteValue.Text -> "t:${v.value}"
            is SqliteValue.Integer -> "i:${v.value}"
            is SqliteValue.Real -> "r:${v.value}"
            is SqliteValue.Blob -> "b:${v.value.size}"
            SqliteValue.Null -> "n"
        }
    }
}

internal data class QueryKey(val sql: String, val parameters: List<SqliteValue>)

// A caller can own a mutable list or byte array. Never put mutable caller
// storage into a hash table or use it to re-run a subscribed query.
internal fun Query<*>.snapshotKey() = QueryKey(sql, parameters.map {
    if (it is SqliteValue.Blob) SqliteValue.Blob(it.value.copyOf()) else it
})

/**
 * The reactive query cache — the Kotlin port of the engine's query cache. Each
 * distinct `sql::params` is cached with its raw rows; a mutation/sync calls
 * `refreshQueries(changedTables)`, which re-runs only the queries whose tables
 * overlap and fires their listeners. Not internally locked — the engine
 * serializes all access.
 */
class QueryCache(private val store: Store, private val schema: Schema) {
    private class Entry(
        val sql: String,
        val params: List<SqliteValue>,
        val tables: Set<String>,
        var rows: List<Map<String, SqliteValue>>,
    ) {
        val listeners = LinkedHashMap<Long, () -> Unit>()
    }

    private val entries = HashMap<QueryKey, Entry>()
    private var nextListenerId = 0L
    var schemaReady = false
    var onError: ((String) -> Unit)? = null
    private var reportedError = false

    private fun tablesInSql(sql: String): Set<String> =
        schema.tableNames.filter { sql.contains("\"$it\"") }.toSet()

    private fun runQuery(sql: String, params: List<SqliteValue>): List<Map<String, SqliteValue>> {
        val driver = store.driver ?: return emptyList()
        return try {
            driver.select(sql, params)
        } catch (e: Exception) {
            if (schemaReady && !reportedError) {
                reportedError = true
                onError?.invoke(e.message ?: e.toString())
            }
            emptyList()
        }
    }

    private fun entryFor(key: QueryKey): Entry = entries.getOrPut(key) {
        Entry(key.sql, key.parameters, tablesInSql(key.sql), runQuery(key.sql, key.parameters))
    }

    fun <T> rawRows(query: Query<T>): List<Map<String, SqliteValue>> = entryFor(query.snapshotKey()).rows

    fun <T> loadRawRows(query: Query<T>): List<Map<String, SqliteValue>> {
        val key = query.snapshotKey()
        val rows = runQuery(key.sql, key.parameters)
        entries[key]?.rows = rows
        return rows
    }

    fun refreshQueries(changedTables: Set<String>) = refresh(changedTables, onlyChanges = false)

    internal fun refreshAfterPurge() = refresh(schema.tableNames.toSet(), onlyChanges = true)

    private fun refresh(changedTables: Set<String>, onlyChanges: Boolean) {
        // A callback may subscribe or unsubscribe while the cache is refreshing.
        for (entry in entries.values.toList()) if (entry.tables.any { it in changedTables }) {
            val rows = runQuery(entry.sql, entry.params)
            if (onlyChanges && rows == entry.rows) continue
            entry.rows = rows
            entry.listeners.values.toList().forEach { it() }
        }
    }

    fun refreshAll() = refreshQueries(schema.tableNames.toSet())

    fun <T> subscribe(query: Query<T>, listener: () -> Unit): () -> Unit {
        val key = query.snapshotKey()
        val entry = entryFor(key)
        val id = nextListenerId++
        entry.listeners[id] = listener
        return {
            entries[key]?.let {
                it.listeners.remove(id)
                if (it.listeners.isEmpty()) entries.remove(key)
            }
        }
    }
}
