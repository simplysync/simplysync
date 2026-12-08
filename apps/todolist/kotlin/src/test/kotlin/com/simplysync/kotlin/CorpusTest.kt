package com.simplysync.kotlin

import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The sections of `vectors.json` beyond identity and sealing: canonical JSON,
 * HLC construction and admissibility, and convergence — the tables an engine
 * must hold after pulling a fixed set of sealed events. The convergence
 * expectations are hand-written in gen-vectors.ts and shared with the
 * TypeScript and Swift engines, so a failure here means this port broke a sync
 * rule. See docs/local-first/native.md.
 */
class CorpusTest {
    private val corpus: JsonObject =
        Json.parseToJsonElement(javaClass.getResource("/vectors.json")!!.readText()).jsonObject

    private fun JsonObject.text(key: String) = getValue(key).jsonPrimitive.content

    @Test
    fun canonicalJsonMatchesTheCorpus() {
        for (case in corpus.getValue("canonicalJson").jsonArray.map { it.jsonObject }) {
            assertEquals(case.text("name"), case.text("expect"), JsonValue.from(case.getValue("value")).canonical())
        }
    }

    @Test
    fun hlcMatchesTheCorpus() {
        val hlc = corpus.getValue("hlc").jsonObject
        for (case in hlc.getValue("make").jsonArray.map { it.jsonObject }) {
            assertEquals(
                case.text("expect"),
                Hlc.make(
                    case.text("deviceId"),
                    case.getValue("millis").jsonPrimitive.long,
                    case.getValue("counter").jsonPrimitive.int,
                ),
            )
        }
        val now = hlc.getValue("nowMillis").jsonPrimitive.long
        for (case in hlc.getValue("admissibility").jsonArray.map { it.jsonObject }) {
            assertEquals(
                case.text("name"),
                case.text("expect"),
                Hlc.admissibility(case.text("hlc"), now).name.lowercase(),
            )
        }
    }

    @Test
    fun pullingTheConvergenceCorpusLeavesExactlyTheExpectedTables() = runBlocking {
        val convergence = corpus.getValue("convergence").jsonObject
        val envelopes = convergence.getValue("envelopes").jsonArray
            .map { Json.decodeFromJsonElement<SyncEnvelope>(it) }
        val relay = object : RelayTransport {
            override suspend fun push(events: List<SyncEnvelope>) = RelayClient.PushResult(events.size, 0)
            override suspend fun pull(after: String) =
                RelayClient.PullResult(if (after == "") envelopes else emptyList(), "1")
            override suspend fun status() = RelayClient.StatusResponse()
            override suspend fun health() = RelayClient.HealthResponse(ok = true)
        }
        RelayTransportFactory.create = { _, _, _ -> relay }
        val driver = JdbcSqliteDriver(":memory:")
        val name = "convergence-vectors"
        val engine = createSync(
            SyncEngineDeps(
                makeDriver = { driver },
                secureStorage = InMemorySecureStorage(mapOf("$name:mnemonic" to convergence.text("recoveryKey"))),
            ),
        )(
            Schema(mapOf("todo" to mapOf("id" to Column.id("todo"), "title" to Column.nonEmptyString, "done" to Column.sqliteBoolean))),
            SyncEngineConfig(name = name, transports = listOf(Transport("http://relay.test")), syncIntervalMs = 3_600_000),
        )
        try {
            engine.ready()
            // A wall-clock deadline that only bounds a hang; see EngineTest.awaitSynced.
            val deadline = System.nanoTime() + 15_000_000_000
            while (engine.syncState.value !is SyncState.Synced) {
                if (System.nanoTime() > deadline) throw AssertionError("engine did not reach Synced")
                delay(5)
            }

            fun cell(value: SqliteValue?): String = when (value) {
                is SqliteValue.Text -> value.value
                is SqliteValue.Integer -> value.value.toString()
                else -> value.toString()
            }
            val columns = listOf("id", "title", "done", "isDeleted", "updatedAt")
            val expect = convergence.getValue("expect").jsonObject
            assertEquals(
                expect.getValue("rows").jsonArray.map { row -> columns.map { row.jsonObject.text(it) } },
                driver.select("select id, title, done, isDeleted, updatedAt from \"todo\" order by id", emptyList())
                    .map { row -> columns.map { cell(row[it]) } },
            )
            assertEquals(
                expect.getValue("deferred").jsonArray.map { it.jsonPrimitive.content },
                driver.select("select event_id from \"${Store.DEFERRED}\" order by event_id", emptyList())
                    .map { cell(it["event_id"]) },
            )
        } finally {
            engine.close()
            RelayTransportFactory.reset()
        }
    }
}
