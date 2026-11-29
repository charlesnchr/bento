package com.charles.bento.core.sync

import com.charles.bento.core.json.wireBool
import com.charles.bento.core.json.wireLong
import com.charles.bento.core.json.wireString
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.BeforeEach
import java.io.File
import java.net.ServerSocket
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The transport against the real bento-sync server (server/target/release/bento-sync,
 * built with `cargo build --release`; skipped when it isn't there), with a minimal
 * last-writer-wins engine standing in for the notes/todo engines.
 */
class SyncConnectionTest {
    private val token = "test-token-0123456789"
    /** Todo bodies: the server takes only JSON objects outside notes. */
    private val task = """{"title":"a task"}"""
    private val restTask = """{"title":"via REST"}"""
    private lateinit var server: TestServer
    private val dispatcher = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val scope = CoroutineScope(SupervisorJob() + dispatcher)
    private val http = OkHttpClient.Builder().readTimeout(0, TimeUnit.MILLISECONDS).build()
    private val connections = mutableListOf<SyncConnection>()

    @BeforeEach
    fun setUp() {
        val binary = File("../../server/target/release/bento-sync").absoluteFile
        assumeTrue(binary.canExecute(), "bento-sync not built (cd server && cargo build --release)")
        server = TestServer(binary, token).also { it.start() }
    }

    @AfterEach
    fun tearDown() {
        runBlocking { withContext(dispatcher) { connections.forEach { it.stop() } } }
        scope.cancel()
        dispatcher.close()
        if (::server.isInitialized) server.stop()
    }

    private fun connection(sync: CollectionSync, tok: String = token, client: OkHttpClient = http) =
        SyncConnection(sync, client, scope, { SyncEndpoint("http://127.0.0.1:${server.port}", tok) }).also { connections += it }

    private suspend fun <T> onEngine(block: () -> T): T = withContext(dispatcher) { block() }

    private suspend fun waitFor(what: String, timeoutMs: Long = 10_000, check: () -> Boolean) {
        withTimeout(timeoutMs) {
            while (!onEngine(check)) delay(50)
        }
    }

    @Test
    fun putReachesTheOtherConnection() = runBlocking {
        val a = TestSync("notes", "A")
        val b = TestSync("notes", "B")
        val ca = connection(a)
        val cb = connection(b)
        onEngine { ca.start(); cb.start() }
        waitFor("both connected") { ca.status.value.isLive && cb.status.value.isLive }
        onEngine { a.edit("n1", "hello from A"); ca.localChange() }
        waitFor("B received it") { b.body("n1") == "hello from A" }
        waitFor("A acked") { !a.isDirty("n1") && a.lastSeq > 0 }
        assertEquals(0, ca.status.value.pending)
    }

    @Test
    fun collectionsAreSeparate() = runBlocking {
        val notes = TestSync("notes", "A")
        val todos = TestSync("todos", "B")
        val todos2 = TestSync("todos", "C")
        val cn = connection(notes)
        val ct = connection(todos)
        val ct2 = connection(todos2)
        onEngine { cn.start(); ct.start(); ct2.start() }
        waitFor("connected") { cn.status.value.isLive && ct.status.value.isLive && ct2.status.value.isLive }
        onEngine { notes.edit("x-note", "a note"); cn.localChange(); todos.edit("x-task", task); ct.localChange() }
        waitFor("todo arrived") { todos2.body("x-task") == task }
        waitFor("note acked") { !notes.isDirty("x-note") }
        delay(300)
        assertEquals(null, onEngine { todos2.body("x-note") })
        assertEquals(null, onEngine { notes.body("x-task") })
    }

    @Test
    fun stalePutGetsTheWinnerBack() = runBlocking {
        val a = TestSync("notes", "A")
        val b = TestSync("notes", "B")
        val ca = connection(a)
        val cb = connection(b)
        onEngine { ca.start(); cb.start() }
        waitFor("connected") { ca.status.value.isLive && cb.status.value.isLive }
        onEngine { a.edit("n2", "newer", updatedAt = 2_000_000_000_000); ca.localChange() }
        waitFor("B has newer") { b.body("n2") == "newer" }
        // B edits with an older clock: the server refuses it and sends the stored winner
        onEngine { b.edit("n2", "older", updatedAt = 1_000_000_000_000); cb.localChange() }
        waitFor("B adopted the winner") { b.body("n2") == "newer" && !b.isDirty("n2") }
    }

    @Test
    fun wrongTokenIsReported() = runBlocking {
        val a = TestSync("notes", "A")
        val ca = connection(a, tok = "wrong-token-000000000")
        onEngine { ca.start() }
        waitFor("unauthorized") { ca.status.value.state == SyncState.Unauthorized }
    }

    @Test
    fun reconnectsAfterServerRestartAndSendsPending() = runBlocking {
        val a = TestSync("notes", "A")
        val ca = connection(a)
        onEngine { ca.start() }
        waitFor("connected") { ca.status.value.isLive }
        server.stop()
        waitFor("offline") { ca.status.value.state == SyncState.Offline }
        onEngine { a.edit("n3", "written offline"); ca.localChange() }
        assertEquals(1, onEngine { ca.status.value.pending })
        server.start()
        waitFor("reconnected and sent", timeoutMs = 20_000) { ca.status.value.isLive && !a.isDirty("n3") }
        val b = TestSync("notes", "B")
        val cb = connection(b)
        onEngine { cb.start() }
        waitFor("B got it in its snapshot") { b.body("n3") == "written offline" }
    }

    @Test
    fun syncOnceWithoutAConnection() = runBlocking {
        val a = TestSync("todos", "A")
        val b = TestSync("todos", "B")
        val ca = connection(a)
        val cb = connection(b)
        onEngine { a.edit("t1", restTask) }
        assertTrue(onEngine { runBlocking { ca.syncOnce() } })
        assertFalse(onEngine { a.isDirty("t1") })
        assertTrue(onEngine { runBlocking { cb.syncOnce() } })
        assertEquals(restTask, onEngine { b.body("t1") })
    }

    @Test
    fun fallsBackToPollingWhenOnlyTheUpgradeFails() = runBlocking {
        // a proxy that refuses WebSocket upgrades but lets REST through
        val blocking = http.newBuilder().addInterceptor { chain ->
            val req = chain.request()
            if (req.url.encodedPath.endsWith("/v1/sync")) {
                Response.Builder().request(req).protocol(Protocol.HTTP_1_1).code(403).message("Forbidden")
                    .body("blocked".toResponseBody()).build()
            } else {
                chain.proceed(req)
            }
        }.build()
        val a = TestSync("notes", "A")
        val b = TestSync("notes", "B")
        val ca = connection(a, client = blocking)
        val cb = connection(b)
        onEngine { ca.start(); cb.start() }
        waitFor("polling", timeoutMs = 30_000) { ca.status.value.state == SyncState.Polling }
        onEngine { a.edit("n4", "over REST polling"); ca.localChange() }
        waitFor("B received the polled put", timeoutMs = 30_000) { b.body("n4") == "over REST polling" }
        onEngine { b.edit("n5", "from B"); cb.localChange() }
        waitFor("A polled B's change", timeoutMs = 30_000) { a.body("n5") == "from B" }
    }

    @Test
    fun helloTimeoutRecoversFromStalledSnapshot() = runBlocking {
        val stub = StallingSyncStub(stallSnapshots = 1)
        try {
            val a = TestSync("todos", "A")
            val ca = SyncConnection(
                a, http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
                helloTimeoutMs = 300L,
            ).also { connections += it }
            onEngine { ca.start() }
            waitFor("connected after hello timeout", timeoutMs = 10_000) { ca.status.value.isLive }
            assertTrue(stub.wsAttempts >= 2, "expected reconnect after stalled snapshot, got ${stub.wsAttempts}")
        } finally {
            stub.stop()
        }
    }

    @Test
    fun networkChangeRecoversFromStalledConnecting() = runBlocking {
        val stub = StallingSyncStub(stallSnapshots = 1)
        try {
            val a = TestSync("todos", "A")
            val ca = SyncConnection(
                a, http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
                helloTimeoutMs = 60_000L,
            ).also { connections += it }
            onEngine { ca.start() }
            waitFor("stalled in connecting", timeoutMs = 5_000) { stub.wsAttempts == 1 && ca.status.value.state == SyncState.Connecting }
            onEngine { ca.networkChanged(true) }
            waitFor("connected after network change", timeoutMs = 5_000) { ca.status.value.isLive }
            assertEquals(2, stub.wsAttempts)
        } finally {
            stub.stop()
        }
    }

    @Test
    fun supersededPreUpgradeSocketIsCancelledImmediately() = runBlocking {
        val stub = StallingSyncStub(stallSnapshots = 0, stallUpgrade = 1)
        try {
            val a = TestSync("todos", "A")
            val ca = SyncConnection(
                a, http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
                helloTimeoutMs = 60_000L,
            ).also { connections += it }
            onEngine { ca.start() }
            waitFor("stalled before 101", timeoutMs = 5_000) { stub.upgradeStalledCount == 1 && ca.status.value.state == SyncState.Connecting }
            onEngine { ca.networkChanged(true) }
            waitFor("old peer saw EOF and new attempt connected", timeoutMs = 5_000) {
                stub.firstStalledSawEof && ca.status.value.isLive
            }
            assertTrue(stub.firstStalledSawEof)
        } finally {
            stub.stop()
        }
    }

    @Test
    fun slowSnapshotSucceedsOnScaledDeadline() = runBlocking {
        val stub = StallingSyncStub(stallSnapshots = 0, snapshotDelayMs = 400L)
        try {
            val a = TestSync("todos", "A")
            val ca = SyncConnection(
                a, http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
                helloTimeoutMs = 250L,
                maxHelloTimeoutMs = 2_000L,
            ).also { connections += it }
            onEngine { ca.start() }
            waitFor("connected on scaled retry", timeoutMs = 10_000) { ca.status.value.isLive }
            assertTrue(stub.wsAttempts >= 2, "expected initial timeout then scaled success, got ${stub.wsAttempts}")
        } finally {
            stub.stop()
        }
    }

    @Test
    fun lateRestAckDoesNotClearNewerInflightVersion() {
        val repo = object : com.charles.bento.core.fielddoc.FieldDocRepository {
            val map = mutableMapOf<String, com.charles.bento.core.fielddoc.FieldDoc>()
            override fun doc(id: String) = map[id]
            override fun save(doc: com.charles.bento.core.fielddoc.FieldDoc, remote: Boolean) { map[doc.id] = doc }
            override val allDocs get() = map.values.toList()
        }
        val d1 = com.charles.bento.core.fielddoc.FieldDoc(id = "t1", type = "task", createdAt = 100, updatedAt = 100, dirty = true)
        repo.save(d1, remote = false)
        val engine = com.charles.bento.core.fielddoc.FieldDocSyncEngine(repo)
        engine.markSent(d1)
        engine.reset()
        val d2 = d1.copy(updatedAt = 200, dirty = true)
        repo.save(d2, remote = false)
        engine.markSent(d2)
        engine.ack(id = "t1", seq = 1, accepted = true, version = 100)
        assertTrue(repo.doc("t1")!!.dirty)
        assertEquals(listOf(200L), engine.inflight["t1"])
    }

    @Test
    fun wsAckDoesNotConsumePendingRestInflight() = runBlocking {
        val allowWs = java.util.concurrent.atomic.AtomicBoolean(false)
        val restPutEntered = java.util.concurrent.CountDownLatch(1)
        val releaseRestPut = java.util.concurrent.CountDownLatch(1)
        val gatedHttp = http.newBuilder().addInterceptor { chain ->
            val req = chain.request()
            if (req.url.encodedPath.endsWith("/v1/sync") && !allowWs.get()) {
                return@addInterceptor Response.Builder().request(req).protocol(Protocol.HTTP_1_1)
                    .code(403).message("Forbidden").body("blocked".toResponseBody()).build()
            }
            if (req.method == "PUT" && req.url.encodedPath.endsWith("/t-handoff")) {
                restPutEntered.countDown()
                releaseRestPut.await(10, TimeUnit.SECONDS)
            }
            chain.proceed(req)
        }.build()

        val repo = object : com.charles.bento.core.fielddoc.FieldDocRepository {
            val map = mutableMapOf<String, com.charles.bento.core.fielddoc.FieldDoc>()
            override fun doc(id: String) = map[id]
            override fun save(doc: com.charles.bento.core.fielddoc.FieldDoc, remote: Boolean) { map[doc.id] = doc }
            override val allDocs get() = map.values.toList()
        }
        val engine = com.charles.bento.core.fielddoc.FieldDocSyncEngine(repo)
        val sync = com.charles.bento.core.fielddoc.FieldDocCollectionSync(
            collection = "todos",
            engine = engine,
            label = { it.id },
        )
        val ca = connection(sync, client = gatedHttp)
        try {
            onEngine { ca.start() }
            waitFor("polling", timeoutMs = 20_000) { ca.status.value.state == SyncState.Polling }

            onEngine {
                val d1 = com.charles.bento.core.fielddoc.FieldDoc(id = "t-handoff", type = "task", createdAt = 100, updatedAt = 100, dirty = true)
                repo.save(d1, remote = false)
                ca.localChange()
            }
            assertTrue(restPutEntered.await(15, TimeUnit.SECONDS), "expected REST PUT v100 in flight")

            // Transition from polling to live WebSocket while REST PUT v100 is still pending.
            allowWs.set(true)
            onEngine { ca.syncNow() }
            waitFor("live WebSocket", timeoutMs = 10_000) { ca.status.value.isLive }

            onEngine {
                val d2 = repo.doc("t-handoff")!!.copy(updatedAt = 200, dirty = true)
                repo.save(d2, remote = false)
                ca.localChange()
            }
            // WebSocket ack for v200 arrives before REST PUT v100 finishes; v200 must clear cleanly.
            waitFor("v200 acked over WS", timeoutMs = 10_000) { repo.doc("t-handoff")?.dirty == false }
            assertEquals(listOf(100L), onEngine { engine.inflight["t-handoff"] })

            releaseRestPut.countDown()
            waitFor("REST v100 drained", timeoutMs = 10_000) { !engine.hasInflight }
            assertFalse(onEngine { repo.doc("t-handoff")!!.dirty })
        } finally {
            releaseRestPut.countDown()
        }
    }

    @Test
    fun notesLateRestRejectionDoesNotRollBackNewerSyncedNote() = runBlocking {
        // Seed the real server with v150 from another device so REST PUT v100 is rejected with winner v150.
        val otherRepo = com.charles.bento.core.notes.InMemoryNoteRepository()
        val otherSync = com.charles.bento.core.notes.NotesCollectionSync(otherRepo, "Other")
        val otherConn = connection(otherSync)
        onEngine {
            otherConn.start()
            otherRepo.save(com.charles.bento.core.notes.Note(id = "n-handoff", body = "v150", createdAt = 100, updatedAt = 150, dirty = true))
            otherConn.localChange()
        }
        waitFor("server has v150") { otherConn.status.value.isLive && otherRepo.note("n-handoff")?.dirty == false }

        val allowWs = java.util.concurrent.atomic.AtomicBoolean(false)
        val restPutEntered = java.util.concurrent.CountDownLatch(1)
        val releaseRestPut = java.util.concurrent.CountDownLatch(1)
        val gatedHttp = http.newBuilder().addInterceptor { chain ->
            val req = chain.request()
            if (req.url.encodedPath.endsWith("/v1/sync") && !allowWs.get()) {
                return@addInterceptor Response.Builder().request(req).protocol(Protocol.HTTP_1_1)
                    .code(403).message("Forbidden").body("blocked".toResponseBody()).build()
            }
            if (req.method == "PUT" && req.url.encodedPath.endsWith("/n-handoff")) {
                // Execute against the server NOW (getting rejected v150), then hold the reply until after WS acks v200.
                val resp = chain.proceed(req)
                restPutEntered.countDown()
                releaseRestPut.await(10, TimeUnit.SECONDS)
                return@addInterceptor resp
            }
            chain.proceed(req)
        }.build()

        val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
        val engine = com.charles.bento.core.notes.SyncEngine(repo).also { it.device = "A" }
        val sync = com.charles.bento.core.notes.NotesCollectionSync(engine)
        val ca = connection(sync, client = gatedHttp)
        try {
            onEngine { ca.start() }
            waitFor("polling", timeoutMs = 20_000) { ca.status.value.state == SyncState.Polling && ca.status.value.lastSync != null }

            onEngine {
                repo.save(com.charles.bento.core.notes.Note(id = "n-handoff", body = "v100", createdAt = 100, updatedAt = 100, dirty = true))
                ca.localChange()
            }
            assertTrue(restPutEntered.await(15, TimeUnit.SECONDS), "expected REST PUT v100 response held")

            // Switch to live WebSocket, write v200, and let WS ack it before the delayed REST rejection returns.
            allowWs.set(true)
            onEngine { ca.syncNow() }
            waitFor("live WS", timeoutMs = 10_000) { ca.status.value.isLive }

            onEngine {
                val cur = repo.note("n-handoff")!!
                repo.save(cur.copy(body = "v200", updatedAt = 200, dirty = true))
                ca.localChange()
            }
            waitFor("v200 acked over WS", timeoutMs = 10_000) { repo.note("n-handoff")?.let { it.body == "v200" && !it.dirty } == true }

            // Another device publishes v300 over WS while REST PUT v100 is still pending;
            // the engine defers v300 until v100 finishes, and must apply v300 (not drop it or roll back to v150).
            onEngine {
                val otherCur = otherRepo.note("n-handoff")!!
                otherRepo.save(otherCur.copy(body = "v300", updatedAt = 300, dirty = true))
                otherConn.localChange()
            }
            waitFor("other published v300", timeoutMs = 10_000) { otherRepo.note("n-handoff")?.let { it.body == "v300" && !it.dirty } == true }
            delay(300) // give A's WS time to receive and defer v300 before REST v100 returns

            releaseRestPut.countDown()
            waitFor("delayed REST rejection drained and v300 applied", timeoutMs = 10_000) {
                !engine.hasInflight && repo.note("n-handoff")?.body == "v300"
            }
            val finalNote = onEngine { repo.note("n-handoff")!! }
            assertEquals("v300", finalNote.body)
            assertFalse(finalNote.dirty)
        } finally {
            releaseRestPut.countDown()
        }
    }

    @Test
    fun failedRestPutAfterWebSocketRecoveryFlushesOverLiveSocket() = runBlocking {
        val allowWs = java.util.concurrent.atomic.AtomicBoolean(false)
        val restPutEntered = java.util.concurrent.CountDownLatch(1)
        val releaseRestPut = java.util.concurrent.CountDownLatch(1)
        val gatedHttp = http.newBuilder().addInterceptor { chain ->
            val req = chain.request()
            if (req.url.encodedPath.endsWith("/v1/sync") && !allowWs.get()) {
                return@addInterceptor Response.Builder().request(req).protocol(Protocol.HTTP_1_1)
                    .code(403).message("Forbidden").body("blocked".toResponseBody()).build()
            }
            if (req.method == "PUT" && req.url.encodedPath.endsWith("/t-503")) {
                restPutEntered.countDown()
                releaseRestPut.await(10, TimeUnit.SECONDS)
                return@addInterceptor Response.Builder().request(req).protocol(Protocol.HTTP_1_1)
                    .code(503).message("Service Unavailable").body("""{"error":"overloaded"}""".toResponseBody()).build()
            }
            chain.proceed(req)
        }.build()

        val repo = object : com.charles.bento.core.fielddoc.FieldDocRepository {
            val map = mutableMapOf<String, com.charles.bento.core.fielddoc.FieldDoc>()
            override fun doc(id: String) = map[id]
            override fun save(doc: com.charles.bento.core.fielddoc.FieldDoc, remote: Boolean) { map[doc.id] = doc }
            override val allDocs get() = map.values.toList()
        }
        val engine = com.charles.bento.core.fielddoc.FieldDocSyncEngine(repo)
        val sync = com.charles.bento.core.fielddoc.FieldDocCollectionSync(
            collection = "todos",
            engine = engine,
            label = { it.id },
        )
        val observer = TestSync("todos", "Observer")
        val ca = connection(sync, client = gatedHttp)
        val cb = connection(observer)
        try {
            onEngine { ca.start(); cb.start() }
            waitFor("polling and observer live", timeoutMs = 20_000) {
                ca.status.value.state == SyncState.Polling && cb.status.value.isLive
            }

            onEngine {
                val d = com.charles.bento.core.fielddoc.FieldDoc(id = "t-503", type = "task", createdAt = 100, updatedAt = 100, dirty = true)
                repo.save(d, remote = false)
                ca.localChange()
            }
            assertTrue(restPutEntered.await(15, TimeUnit.SECONDS), "expected REST PUT t-503 in flight")

            // Transition to live WebSocket while the REST PUT is still held; initial WS flush skips it.
            allowWs.set(true)
            onEngine { ca.syncNow() }
            waitFor("live WebSocket", timeoutMs = 10_000) { ca.status.value.isLive }

            // Fail the held REST PUT with 503: the edit must automatically flush over the live WS without another local change.
            releaseRestPut.countDown()
            waitFor("t-503 reached observer over live WS", timeoutMs = 10_000) {
                repo.doc("t-503")?.dirty == false && observer.body("t-503") != null
            }
            assertFalse(onEngine { engine.hasInflight })
        } finally {
            releaseRestPut.countDown()
        }
    }

    @Test
    fun notesCancelSentDrainsDeferredUpdateWhenNoteIsCleanOrBlocked() {
        val base = com.charles.bento.core.notes.Note(
            id = "n1", body = "base", createdAt = 50, updatedAt = 50, seq = 1, device = "B",
            remoteOrigin = "other-install",
            remoteHeads = mapOf("other-install" to com.charles.bento.core.notes.SyncHead(at = 50, hash = com.charles.bento.core.notes.NoteText.hash("base"))),
        )
        val r300 = com.charles.bento.core.notes.Note(
            id = "n1", body = "v300", createdAt = 50, updatedAt = 300, seq = 3, device = "B",
            remoteOrigin = "other-install",
            remoteHeads = mapOf("other-install" to com.charles.bento.core.notes.SyncHead(at = 300, hash = com.charles.bento.core.notes.NoteText.hash("v300"))),
        )

        // Case 1: clean note after WS acked v200 while REST v100 was still in flight.
        val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
        val engine = com.charles.bento.core.notes.SyncEngine(repo).also { it.device = "A" }
        engine.applyRemote(base)
        val v100 = repo.note("n1")!!.copy(body = "v100", updatedAt = 100, dirty = true)
        repo.save(v100)
        engine.markSent(v100) // REST v100
        val v200 = repo.note("n1")!!.copy(body = "v200", updatedAt = 200, dirty = true)
        repo.save(v200)
        engine.markSent(v200) // WS v200
        engine.ack(id = "n1", seq = 2, accepted = true, version = 200)
        engine.applyRemote(r300) // must defer behind REST v100
        assertEquals("v200", repo.note("n1")?.body)
        assertTrue(repo.lastSeq < 3L)

        engine.cancelSent("n1", 100)
        assertEquals("v300", repo.note("n1")?.body)
        assertEquals(3L, repo.note("n1")?.seq)
        assertEquals(3L, repo.lastSeq)
        assertFalse(engine.hasInflight)

        // Case 2: blocked dirty note v200 while REST v100 fails.
        val repo2 = com.charles.bento.core.notes.InMemoryNoteRepository()
        val engine2 = com.charles.bento.core.notes.SyncEngine(repo2).also { it.device = "A" }
        engine2.applyRemote(base)
        val b100 = repo2.note("n1")!!.copy(body = "v100", updatedAt = 100, dirty = true)
        repo2.save(b100)
        engine2.markSent(b100)
        val b200 = repo2.note("n1")!!.copy(body = "v200-oversized", updatedAt = 200, dirty = true)
        repo2.save(b200)
        engine2.markUnsendable(b200)
        engine2.applyRemote(r300) // must defer behind REST v100
        assertEquals("v200-oversized", repo2.note("n1")?.body)
        assertTrue(repo2.lastSeq < 3L)

        engine2.cancelSent("n1", 100)
        assertEquals(3L, repo2.lastSeq)
        assertFalse(engine2.hasInflight)
    }

    @Test
    fun pollingFetchIsSingleFlightAndDoesNotBlockEngine() = runBlocking {
        val releaseBody = java.util.concurrent.CountDownLatch(1)
        val stub = StallingSyncStub(
            stallSnapshots = 0,
            rejectWs = true,
            holdPollBody = releaseBody,
        )
        try {
            val a = TestSync("todos", "A")
            val ca = SyncConnection(
                a, http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
            ).also { connections += it }
            onEngine { ca.start() }
            waitFor("polling and first fetch held open", timeoutMs = 20_000) {
                ca.status.value.state == SyncState.Polling && stub.pollFetches >= 1
            }

            // Engine dispatcher must stay responsive while the HTTP response body is stalled.
            val responsive = withTimeout(1_000) { onEngine { true } }
            assertTrue(responsive)

            // Extra poll triggers (syncNow / localChange) must not pile up overlapping fetches.
            onEngine {
                ca.syncNow()
                a.edit("t-queued", task)
                ca.localChange()
            }
            delay(500)
            assertEquals(1, stub.pollFetches)

            releaseBody.countDown()
            waitFor("poll finished", timeoutMs = 10_000) { ca.status.value.lastSync != null }
        } finally {
            releaseBody.countDown()
            stub.stop()
        }
    }

    @Test
    fun restSnapshotUsesInactivityTimeoutNotTotalDeadline() = runBlocking {
        val payload = """{"docs":[{"id":"t-slow","body":"{\"title\":\"slow\"}","created_at":1,"updated_at":100,"deleted":false,"device":"B","meta":{},"collection":"todos","seq":5}],"seq":5}"""
        val slowStub = StallingSyncStub(
            stallSnapshots = 0,
            pollBody = payload,
            pollChunks = 8,
            pollChunkDelayMs = 100L, // ~700 ms total, well above the 350 ms per-read timeout
        )
        val stalledLatch = java.util.concurrent.CountDownLatch(1)
        val stalledStub = StallingSyncStub(
            stallSnapshots = 0,
            holdPollBody = stalledLatch,
        )
        try {
            val slowSync = TestSync("todos", "A")
            val slowConn = SyncConnection(
                slowSync, http, scope,
                { SyncEndpoint("http://127.0.0.1:${slowStub.port}", token) },
                snapshotReadTimeoutMs = 350L,
            ).also { connections += it }
            val ok = withContext(dispatcher) { slowConn.syncOnce() }
            assertTrue(ok, "progressing snapshot exceeding one read timeout must still complete")
            assertEquals(5L, onEngine { slowSync.lastSeq })
            assertEquals("""{"title":"slow"}""", onEngine { slowSync.body("t-slow") })

            val stalledSync = TestSync("todos", "A")
            val stalledConn = SyncConnection(
                stalledSync, http, scope,
                { SyncEndpoint("http://127.0.0.1:${stalledStub.port}", token) },
                snapshotReadTimeoutMs = 250L,
            ).also { connections += it }
            val stalledOk = withTimeout(5_000) { withContext(dispatcher) { stalledConn.syncOnce() } }
            assertFalse(stalledOk, "truly stalled snapshot must time out on inactivity")
            assertTrue(stalledConn.status.value.lastError != null)
        } finally {
            stalledLatch.countDown()
            slowStub.stop()
            stalledStub.stop()
        }
    }

    @Test
    fun syncOnceDiscardsStaleSnapshotAfterWebSocketTakesOver() = runBlocking {
        val headersSent = java.util.concurrent.CountDownLatch(1)
        val releaseRestBody = java.util.concurrent.CountDownLatch(1)
        val stub = StallingSyncStub(
            stallSnapshots = 0,
            pollHeadersSent = headersSent,
            holdPollBody = releaseRestBody,
            pollBody = """{"notes":[{"id":"n1","body":"v10","created_at":1,"updated_at":100,"deleted":false,"device":"B","seq":10}],"seq":10}""",
            wsSnapshotPayload = """{"type":"snapshot","notes":[{"id":"n1","body":"v11","created_at":1,"updated_at":200,"deleted":false,"device":"B","seq":11}],"seq":11}""",
        )
        try {
            val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
            val notesSync = com.charles.bento.core.notes.NotesCollectionSync(repo, "A")
            val conn = SyncConnection(
                notesSync, http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
            ).also { connections += it }

            val onceJob = scope.async { conn.syncOnce() }
            assertTrue(headersSent.await(5, TimeUnit.SECONDS), "expected REST snapshot headers")

            // Foreground the app while the REST body is still in flight; WS advances the cursor to seq 11.
            onEngine { conn.onForeground() }
            waitFor("WS snapshot applied", timeoutMs = 10_000) {
                conn.status.value.isLive && repo.lastSeq == 11L && repo.note("n1")?.body == "v11"
            }

            // Releasing the stale seq 10 REST body must not trigger a backup-restore resync.
            releaseRestBody.countDown()
            assertTrue(withTimeout(5_000) { onceJob.await() })
            assertEquals(11L, onEngine { repo.lastSeq })
            assertEquals("v11", onEngine { repo.note("n1")?.body })
            assertFalse(onEngine { repo.note("n1")?.dirty == true })
            assertEquals(1, stub.pollFetches)
        } finally {
            releaseRestBody.countDown()
            stub.stop()
        }
    }

    @Test
    fun pollingSnapshotBehindConcurrentPutAckDoesNotTriggerReset() = runBlocking {
        val secondPollHeaders = java.util.concurrent.CountDownLatch(1)
        val releaseSecondPoll = java.util.concurrent.CountDownLatch(1)
        val stub = StallingSyncStub(
            stallSnapshots = 0,
            rejectWs = true,
            pollBodyProvider = { fetchNum ->
                if (fetchNum <= 2) """{"notes":[],"seq":10}""" else """{"notes":[],"seq":11}"""
            },
            holdPollOnFetch = 2,
            pollHeadersSent = secondPollHeaders,
            holdPollBody = releaseSecondPoll,
            putStatusCode = 200,
            putBody = """{"accepted":true,"note":{"id":"n2","body":"saved","created_at":2,"updated_at":200,"deleted":false,"device":"A","seq":11}}""",
        )
        try {
            val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
            repo.save(com.charles.bento.core.notes.Note(id = "n1", body = "existing", createdAt = 1, updatedAt = 100, seq = 10, dirty = false))
            repo.lastSeq = 10L
            val notesSync = com.charles.bento.core.notes.NotesCollectionSync(repo, "A")
            val conn = SyncConnection(
                notesSync, http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
            ).also { connections += it }

            onEngine { conn.start() }
            waitFor("polling after initial poll", timeoutMs = 20_000) {
                conn.status.value.state == SyncState.Polling && stub.pollFetches >= 1 && conn.status.value.lastSync != null
            }

            // Start a second poll at seq 10 whose body is held, then immediately send a REST PUT that acks seq 11.
            onEngine { conn.syncNow() }
            assertTrue(secondPollHeaders.await(5, TimeUnit.SECONDS), "expected second poll headers")
            onEngine {
                repo.save(com.charles.bento.core.notes.Note(id = "n2", body = "saved", createdAt = 2, updatedAt = 200, dirty = true))
                conn.localChange()
            }
            waitFor("PUT ack advanced cursor to 11", timeoutMs = 10_000) {
                repo.lastSeq == 11L && repo.note("n2")?.dirty == false
            }

            // Releasing the older seq-10 poll revalidates (fetch #3 sees seq 11) without triggering a backup restore.
            releaseSecondPoll.countDown()
            waitFor("revalidation poll finished", timeoutMs = 10_000) { stub.pollFetches >= 3 }
            delay(200)
            assertEquals(11L, onEngine { repo.lastSeq })
            assertFalse(onEngine { repo.note("n1")?.dirty == true })
            assertFalse(onEngine { repo.note("n2")?.dirty == true })
            assertEquals(3, stub.pollFetches)
        } finally {
            releaseSecondPoll.countDown()
            stub.stop()
        }
    }

    @Test
    fun lateRest409AfterRestartDoesNotClobberReplacementSocketInflight() = runBlocking {
        val oldPutEntered = java.util.concurrent.CountDownLatch(1)
        val releaseOld409 = java.util.concurrent.CountDownLatch(1)
        val oldServer = StallingSyncStub(
            stallSnapshots = 0,
            pollBody = """{"notes":[],"seq":0}""",
            putEntered = oldPutEntered,
            holdPut = releaseOld409,
            putStatusCode = 409,
            putBody = """{"error":"conflict on old server"}""",
        )
        val newWsPutReceived = java.util.concurrent.CountDownLatch(1)
        val releaseNewWsAck = java.util.concurrent.CountDownLatch(1)
        val newServer = StallingSyncStub(
            stallSnapshots = 0,
            wsSnapshotPayload = """{"type":"snapshot","notes":[],"seq":0}""",
            wsPutReceived = newWsPutReceived,
            holdWsAck = releaseNewWsAck,
            wsAckPayload = """{"type":"ack","id":"n1","seq":1,"accepted":true}""",
        )
        try {
            val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
            repo.save(com.charles.bento.core.notes.Note(id = "n1", body = "v100", createdAt = 1, updatedAt = 100, dirty = true))
            val engine = com.charles.bento.core.notes.SyncEngine(repo).also { it.device = "A" }
            val notesSync = com.charles.bento.core.notes.NotesCollectionSync(engine)
            var currentPort = oldServer.port
            val conn = SyncConnection(
                notesSync, http, scope,
                { SyncEndpoint("http://127.0.0.1:$currentPort", token) },
            ).also { connections += it }

            val onceJob = scope.async { conn.syncOnce() }
            assertTrue(oldPutEntered.await(5, TimeUnit.SECONDS), "expected old server REST PUT in flight")

            // Re-pair to the new server while the old server's PUT is still pending.
            currentPort = newServer.port
            onEngine { conn.restart() }
            assertTrue(newWsPutReceived.await(10, TimeUnit.SECONDS), "expected replacement WS to send n1 v100")

            // Let the old server return 409 while the replacement socket still awaits its ack.
            releaseOld409.countDown()
            assertTrue(withTimeout(5_000) { onceJob.await() })
            assertTrue(onEngine { engine.blockedNotes.isEmpty() }, "old 409 must not block the replacement write")
            assertTrue(onEngine { engine.hasInflight }, "replacement socket write must remain in flight")

            // Now let the new server acknowledge n1: it must clear dirty cleanly.
            releaseNewWsAck.countDown()
            waitFor("replacement WS ack cleared dirty", timeoutMs = 10_000) {
                repo.note("n1")?.dirty == false && repo.lastSeq == 1L
            }
            assertTrue(onEngine { engine.blockedNotes.isEmpty() })
            assertFalse(onEngine { engine.hasInflight })
        } finally {
            releaseOld409.countDown()
            releaseNewWsAck.countDown()
            oldServer.stop()
            newServer.stop()
        }
    }

    @Test
    fun deferredNoteAndConcurrentPutAckDoNotResetOnDelayedPollOrWsSnapshot() = runBlocking {
        // Part 1: delayed REST poll with a deferred edit holding lastSeq=10 while seenSeq advances 11 -> 12.
        val secondPollHeaders = java.util.concurrent.CountDownLatch(1)
        val releaseSecondPoll = java.util.concurrent.CountDownLatch(1)
        val pollStub = StallingSyncStub(
            stallSnapshots = 0,
            rejectWs = true,
            pollBodyProvider = { fetchNum ->
                if (fetchNum <= 2) """{"notes":[],"seq":11}""" else """{"notes":[],"seq":12}"""
            },
            holdPollOnFetch = 2,
            pollHeadersSent = secondPollHeaders,
            holdPollBody = releaseSecondPoll,
            putStatusCode = 200,
            putBody = """{"accepted":true,"note":{"id":"n2","body":"saved","created_at":2,"updated_at":200,"deleted":false,"device":"A","seq":12}}""",
        )
        // Part 2: delayed WS snapshot at seq 11 arriving after a REST PUT ack advanced seenSeq to 12.
        val allowWs = java.util.concurrent.atomic.AtomicBoolean(false)
        val wsHandshakeDone = java.util.concurrent.CountDownLatch(1)
        val releaseWsSnapshot = java.util.concurrent.CountDownLatch(1)
        val wsStub = StallingSyncStub(
            stallSnapshots = 0,
            rejectWsProvider = { !allowWs.get() },
            pollBody = """{"notes":[],"seq":11}""",
            putStatusCode = 200,
            putBody = """{"accepted":true,"note":{"id":"n2","body":"saved","created_at":2,"updated_at":200,"deleted":false,"device":"A","seq":12}}""",
            wsSnapshotProvider = { attempt ->
                if (attempt == 1) """{"type":"snapshot","notes":[],"seq":11}""" else """{"type":"snapshot","notes":[],"seq":12}"""
            },
            wsUpgraded = wsHandshakeDone,
            holdWsSnapshot = releaseWsSnapshot,
        )
        try {
            fun initRepo(): Triple<com.charles.bento.core.notes.InMemoryNoteRepository, com.charles.bento.core.notes.SyncEngine, com.charles.bento.core.notes.NotesCollectionSync> {
                val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
                val base = com.charles.bento.core.notes.Note(
                    id = "n1", body = "base", createdAt = 1, updatedAt = 50, seq = 10, device = "B",
                    remoteOrigin = "other",
                    remoteHeads = mapOf("other" to com.charles.bento.core.notes.SyncHead(50, com.charles.bento.core.notes.NoteText.hash("base"))),
                )
                val engine = com.charles.bento.core.notes.SyncEngine(repo).also { it.device = "A" }
                engine.applyRemote(base)
                return Triple(repo, engine, com.charles.bento.core.notes.NotesCollectionSync(engine))
            }

            fun deferRemote11(repo: com.charles.bento.core.notes.InMemoryNoteRepository, engine: com.charles.bento.core.notes.SyncEngine) {
                // Put n1 in flight, then defer a remote n1 at seq 11 so lastSeq stays 10 while highWaterSeq is 11.
                val local1 = repo.note("n1")!!.copy(body = "local", updatedAt = 100, dirty = true)
                repo.save(local1)
                engine.markSent(local1)
                engine.applyRemote(
                    com.charles.bento.core.notes.Note(
                        id = "n1", body = "remote11", createdAt = 1, updatedAt = 150, seq = 11, device = "B",
                        remoteOrigin = "other",
                        remoteHeads = mapOf("other" to com.charles.bento.core.notes.SyncHead(150, com.charles.bento.core.notes.NoteText.hash("remote11"))),
                    ),
                )
            }

            // Part 1: REST poll
            val (repo1, engine1, sync1) = onEngine { initRepo() }
            val conn1 = SyncConnection(
                sync1, http, scope,
                { SyncEndpoint("http://127.0.0.1:${pollStub.port}", token) },
            ).also { connections += it }
            onEngine { conn1.start() }
            waitFor("part 1 polling", timeoutMs = 20_000) {
                conn1.status.value.state == SyncState.Polling && pollStub.pollFetches >= 1 && conn1.status.value.lastSync != null
            }
            onEngine {
                repo1.lastSeq = 10L
                deferRemote11(repo1, engine1)
            }
            assertEquals(10L, onEngine { repo1.lastSeq })
            assertEquals(11L, onEngine { engine1.highWaterSeq })
            onEngine { conn1.syncNow() }
            assertTrue(secondPollHeaders.await(5, TimeUnit.SECONDS), "expected second poll headers")
            onEngine {
                repo1.save(com.charles.bento.core.notes.Note(id = "n2", body = "saved", createdAt = 2, updatedAt = 200, dirty = true))
                conn1.localChange()
            }
            waitFor("part 1 PUT ack advanced seenSeq to 12", timeoutMs = 10_000) {
                engine1.highWaterSeq == 12L && repo1.note("n2")?.dirty == false
            }
            releaseSecondPoll.countDown()
            waitFor("part 1 revalidation poll finished", timeoutMs = 10_000) { pollStub.pollFetches >= 3 }
            delay(200)
            assertEquals(10L, onEngine { repo1.lastSeq })
            assertEquals(12L, onEngine { engine1.highWaterSeq })
            assertFalse(onEngine { repo1.note("n2")?.dirty == true })
            assertEquals(3, pollStub.pollFetches)

            // Part 2: WS snapshot
            val (repo2, engine2, sync2) = onEngine { initRepo() }
            val conn2 = SyncConnection(
                sync2, http, scope,
                { SyncEndpoint("http://127.0.0.1:${wsStub.port}", token) },
            ).also { connections += it }
            onEngine { conn2.start() }
            waitFor("part 2 polling", timeoutMs = 20_000) {
                conn2.status.value.state == SyncState.Polling && wsStub.pollFetches >= 1 && conn2.status.value.lastSync != null
            }
            onEngine {
                repo2.lastSeq = 10L
                deferRemote11(repo2, engine2)
            }
            assertEquals(10L, onEngine { repo2.lastSeq })
            assertEquals(11L, onEngine { engine2.highWaterSeq })
            // Start WS upgrade (hello baseline = 11), hold WS snapshot at seq 11 while REST PUT acks seq 12.
            allowWs.set(true)
            onEngine { conn2.syncNow() }
            assertTrue(wsHandshakeDone.await(5, TimeUnit.SECONDS), "expected WS upgrade")
            onEngine {
                repo2.save(com.charles.bento.core.notes.Note(id = "n2", body = "saved", createdAt = 2, updatedAt = 200, dirty = true))
                conn2.localChange()
            }
            waitFor("part 2 PUT ack advanced seenSeq to 12", timeoutMs = 10_000) {
                engine2.highWaterSeq == 12L && repo2.note("n2")?.dirty == false
            }
            releaseWsSnapshot.countDown()
            waitFor("part 2 WS connected without reset", timeoutMs = 10_000) { conn2.status.value.isLive }
            assertEquals(10L, onEngine { repo2.lastSeq })
            assertEquals(12L, onEngine { engine2.highWaterSeq })
            assertFalse(onEngine { repo2.note("n2")?.dirty == true })
            assertEquals(2, wsStub.wsAttempts)
        } finally {
            releaseSecondPoll.countDown()
            releaseWsSnapshot.countDown()
            pollStub.stop()
            wsStub.stop()
        }
    }

    @Test
    fun confirmedServerRollbackInvalidatesPreRestoreRestPut() = runBlocking {
        val allowWs = java.util.concurrent.atomic.AtomicBoolean(false)
        val putEntered = java.util.concurrent.CountDownLatch(1)
        val releasePreRestorePut = java.util.concurrent.CountDownLatch(1)
        val secondWsUpgraded = java.util.concurrent.CountDownLatch(1)
        val releaseSecondWsSnapshot = java.util.concurrent.CountDownLatch(1)
        val wsPutReceived = java.util.concurrent.CountDownLatch(1)
        val stub = StallingSyncStub(
            stallSnapshots = 0,
            rejectWsProvider = { !allowWs.get() },
            pollBody = """{"notes":[],"seq":10}""",
            putEntered = putEntered,
            holdPut = releasePreRestorePut,
            putStatusCode = 200,
            putBody = """{"accepted":true,"note":{"id":"n1","body":"local-edit","created_at":1,"updated_at":200,"deleted":false,"device":"A","seq":11}}""",
            wsSnapshotPayload = """{"type":"snapshot","notes":[],"seq":5}""",
            wsUpgradedOnAttempt = 2,
            wsUpgraded = secondWsUpgraded,
            holdWsSnapshotOnAttempt = 2,
            holdWsSnapshot = releaseSecondWsSnapshot,
            wsPutReceived = wsPutReceived,
            wsAckPayload = """{"type":"ack","id":"n1","seq":6,"accepted":true}""",
        )
        try {
            val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
            repo.save(com.charles.bento.core.notes.Note(id = "n1", body = "base", createdAt = 1, updatedAt = 100, seq = 10, dirty = false))
            repo.lastSeq = 10L
            val engine = com.charles.bento.core.notes.SyncEngine(repo).also { it.device = "A" }
            val notesSync = com.charles.bento.core.notes.NotesCollectionSync(engine)
            val conn = SyncConnection(
                notesSync, http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
            ).also { connections += it }

            onEngine { conn.start() }
            waitFor("polling at seq 10", timeoutMs = 20_000) {
                conn.status.value.state == SyncState.Polling && stub.pollFetches >= 1 && conn.status.value.lastSync != null
            }

            // Send REST PUT for n1 and hold its pre-restore 200 (seq 11) reply.
            onEngine {
                repo.save(repo.note("n1")!!.copy(body = "local-edit", updatedAt = 200, dirty = true))
                conn.localChange()
            }
            assertTrue(putEntered.await(5, TimeUnit.SECONDS), "expected REST PUT n1 in flight")

            // WebSocket attempt 1 reports a confirmed server rollback to seq 5 and reconnects for since=0 (attempt 2).
            allowWs.set(true)
            onEngine { conn.syncNow() }
            assertTrue(secondWsUpgraded.await(10, TimeUnit.SECONDS), "expected resync WS attempt 2 after rollback")

            // Release the pre-restore REST PUT 200 reply BEFORE the since=0 snapshot arrives: it must be discarded.
            releasePreRestorePut.countDown()
            delay(300)
            assertTrue(onEngine { repo.note("n1")?.dirty == true }, "pre-restore PUT reply must not mark n1 clean")
            assertEquals(0L, onEngine { repo.lastSeq })

            // Now deliver the empty since=0 snapshot from the restored server: n1 must still be resent over WS.
            releaseSecondWsSnapshot.countDown()
            assertTrue(wsPutReceived.await(10, TimeUnit.SECONDS), "restored server must receive resent n1")
            waitFor("n1 acked on restored server", timeoutMs = 10_000) {
                conn.status.value.isLive && repo.note("n1")?.dirty == false && repo.lastSeq == 6L
            }
        } finally {
            releasePreRestorePut.countDown()
            releaseSecondWsSnapshot.countDown()
            stub.stop()
        }
    }

    @Test
    fun rollbackClearsDeferredUpdatesSoRejectedAckAppliesRestoredWinner() {
        val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
        val engine = com.charles.bento.core.notes.SyncEngine(repo).also { it.device = "A" }
        val base = com.charles.bento.core.notes.Note(
            id = "n1", body = "base", createdAt = 1, updatedAt = 50, seq = 10, device = "B",
            remoteOrigin = "other",
            remoteHeads = mapOf("other" to com.charles.bento.core.notes.SyncHead(50, com.charles.bento.core.notes.NoteText.hash("base"))),
        )
        engine.applyRemote(base)
        val localEdit = repo.note("n1")!!.copy(body = "local100", updatedAt = 100, dirty = true)
        repo.save(localEdit)
        engine.markSent(localEdit)
        // Defer a pre-restore remote update at seq 11.
        engine.applyRemote(
            com.charles.bento.core.notes.Note(
                id = "n1", body = "pre-restore-11", createdAt = 1, updatedAt = 150, seq = 11, device = "B",
                remoteOrigin = "other",
                remoteHeads = mapOf("other" to com.charles.bento.core.notes.SyncHead(150, com.charles.bento.core.notes.NoteText.hash("pre-restore-11"))),
            ),
        )
        assertEquals(11L, engine.highWaterSeq)

        // Confirmed rollback to seq 5 must clear deferred updates as well as cursor and in-flight state.
        assertTrue(engine.applySnapshot(emptyList(), seq = 5))
        assertEquals(0L, repo.lastSeq)
        assertFalse(engine.hasInflight)

        // Resync from 0 on restored server (seq 5), resend n1, and receive a rejected ack with restored winner at seq 6.
        assertFalse(engine.applySnapshot(emptyList(), seq = 5))
        val resent = repo.note("n1")!!
        engine.markSent(resent)
        engine.ack(id = "n1", seq = 6, accepted = false, version = resent.updatedAt)
        val winner6 = com.charles.bento.core.notes.Note(
            id = "n1", body = "restored-winner-6", createdAt = 1, updatedAt = 200, seq = 6, device = "C",
            remoteOrigin = "third",
            remoteHeads = mapOf("third" to com.charles.bento.core.notes.SyncHead(200, com.charles.bento.core.notes.NoteText.hash("restored-winner-6"))),
        )
        engine.applyRemote(winner6)
        assertEquals("restored-winner-6", repo.note("n1")?.body)
        assertEquals(6L, repo.note("n1")?.seq)
        assertEquals(6L, repo.lastSeq)
    }

    @Test
    fun restoreWithReusedSeqAppliesDeletion() {
        val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
        val engine = com.charles.bento.core.notes.SyncEngine(repo).also { it.device = "A" }
        // Client has clean live note at seq 9 and cursor at 10.
        engine.applyRemote(com.charles.bento.core.notes.Note(id = "n1", body = "live", createdAt = 1, updatedAt = 100, seq = 9, device = "B"))
        engine.applyRemote(com.charles.bento.core.notes.Note(id = "n2", body = "other", createdAt = 1, updatedAt = 110, seq = 10, device = "B"))
        assertEquals(10L, repo.lastSeq)
        assertEquals(false, repo.note("n1")?.deleted)

        // Restored server reuses seq 9 for n1's deletion: rollback triggers resync from 0.
        assertTrue(engine.applySnapshot(emptyList(), seq = 9))
        assertEquals(0L, repo.lastSeq)

        val firstNote = com.charles.bento.core.notes.Note(id = "n-first", body = "first", createdAt = 1, updatedAt = 150, seq = 1, device = "B")
        val tombstone = com.charles.bento.core.notes.Note(id = "n1", body = "", createdAt = 1, updatedAt = 200, deleted = true, seq = 9, device = "B")

        // Interrupt the restore snapshot right after the first note (seq 1) is saved.
        val interrupted = com.charles.bento.core.notes.SyncEngine(repo).also { it.device = "A" }
        interrupted.onRemoteChange = { note, _ -> if (note.id == "n-first") throw IllegalStateException("simulated exit") }
        runCatching { interrupted.applySnapshot(listOf(firstNote, tombstone), seq = 9) }
        assertEquals(1L, repo.note("n-first")?.seq)
        assertEquals(0L, repo.lastSeq, "lastSeq must stay 0 until the full restore snapshot commits")

        // Relaunch from the interrupted repo: the seq 9 tombstone must still be applied.
        val relaunched = com.charles.bento.core.notes.SyncEngine(repo).also { it.device = "A" }
        assertFalse(relaunched.applySnapshot(listOf(firstNote, tombstone), seq = 9))
        assertEquals(true, repo.note("n1")?.deleted)
        assertEquals(9L, repo.note("n1")?.seq)
        assertEquals(9L, repo.lastSeq)
    }

    @Test
    fun pollRollbackInvalidatesInFlightWebSocketProbe() = runBlocking {
        val allowWs = java.util.concurrent.atomic.AtomicBoolean(false)
        val firstWsUpgraded = java.util.concurrent.CountDownLatch(1)
        val releaseFirstWsSnapshot = java.util.concurrent.CountDownLatch(1)
        val releaseRollbackPoll = java.util.concurrent.CountDownLatch(1)
        val stub = StallingSyncStub(
            stallSnapshots = 0,
            rejectWsProvider = { !allowWs.get() },
            pollBodyProvider = { fetchNum ->
                when (fetchNum) {
                    1 -> """{"notes":[],"seq":10}"""
                    2 -> """{"notes":[],"seq":5}""" // rollback detected by poll
                    else -> """{"notes":[{"id":"n2","body":"from-restored","created_at":2,"updated_at":200,"deleted":false,"device":"B","seq":5}],"seq":5}"""
                }
            },
            holdPollOnFetch = 2,
            holdPollBody = releaseRollbackPoll,
            wsSnapshotProvider = { attempt ->
                if (attempt == 1) """{"type":"snapshot","notes":[],"seq":5}""" // stale probe (sent since=10)
                else """{"type":"snapshot","notes":[{"id":"n2","body":"from-restored","created_at":2,"updated_at":200,"deleted":false,"device":"B","seq":5}],"seq":5}"""
            },
            wsUpgradedOnAttempt = 1,
            wsUpgraded = firstWsUpgraded,
            holdWsSnapshotOnAttempt = 1,
            holdWsSnapshot = releaseFirstWsSnapshot,
        )
        try {
            val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
            repo.save(com.charles.bento.core.notes.Note(id = "n1", body = "base", createdAt = 1, updatedAt = 100, seq = 10, dirty = false))
            repo.lastSeq = 10L
            val conn = SyncConnection(
                com.charles.bento.core.notes.NotesCollectionSync(repo, "A"), http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
            ).also { connections += it }

            onEngine { conn.start() }
            waitFor("polling at seq 10", timeoutMs = 20_000) {
                conn.status.value.state == SyncState.Polling && stub.pollFetches >= 1 && conn.status.value.lastSync != null
            }

            // Start both a poll (held on fetch #2) and a WS probe (attempt 1, sent since=10, snapshot held).
            allowWs.set(true)
            onEngine { conn.syncNow() }
            assertTrue(firstWsUpgraded.await(10, TimeUnit.SECONDS), "expected WS probe attempt 1")

            // Let fetch #2 report rollback to seq 5 before WS attempt 1 answers: attempt 1 must be invalidated.
            releaseRollbackPoll.countDown()
            waitFor("restored server note n2 fetched after invalidating stale probe", timeoutMs = 10_000) {
                repo.note("n2")?.body == "from-restored" && stub.wsAttempts >= 2
            }
            // Releasing the invalidated attempt-1 empty snapshot afterwards must not harm state.
            releaseFirstWsSnapshot.countDown()
            delay(200)
            assertEquals("from-restored", onEngine { repo.note("n2")?.body })
            assertEquals(5L, onEngine { repo.lastSeq })
        } finally {
            releaseRollbackPoll.countDown()
            releaseFirstWsSnapshot.countDown()
            stub.stop()
        }
    }

    @Test
    fun delayedWsCatchUpDoesNotOverwriteNewerCleanNoteWithOlderDeletion() = runBlocking {
        val allowWs = java.util.concurrent.atomic.AtomicBoolean(false)
        val firstWsUpgraded = java.util.concurrent.CountDownLatch(1)
        val releaseFirstWsSnapshot = java.util.concurrent.CountDownLatch(1)
        val stub = StallingSyncStub(
            stallSnapshots = 0,
            rejectWsProvider = { !allowWs.get() },
            pollBodyProvider = { fetchNum ->
                when (fetchNum) {
                    1 -> """{"notes":[{"id":"n1","body":"v8","created_at":1,"updated_at":80,"deleted":false,"device":"B","seq":8}],"seq":8}"""
                    else -> """{"notes":[{"id":"n1","body":"","created_at":1,"updated_at":90,"deleted":true,"device":"B","seq":9}],"seq":9}"""
                }
            },
            putStatusCode = 200,
            putBody = """{"accepted":true,"note":{"id":"n1","body":"live-v10","created_at":1,"updated_at":100,"deleted":false,"device":"A","seq":10}}""",
            wsSnapshotProvider = { attempt ->
                if (attempt == 1) """{"type":"snapshot","notes":[],"seq":8}"""
                else """{"type":"snapshot","notes":[],"seq":10}"""
            },
            wsAfterSnapshotFrames = { attempt ->
                // Replay the older seq 9 deletion and disconnect BEFORE delivering seq 10.
                if (attempt == 1) listOf("""{"type":"note","note":{"id":"n1","body":"","created_at":1,"updated_at":90,"deleted":true,"device":"B","seq":9}}""")
                else emptyList()
            },
            wsCloseAfterFramesOnAttempt = 1,
            wsUpgradedOnAttempt = 1,
            wsUpgraded = firstWsUpgraded,
            holdWsSnapshotOnAttempt = 1,
            holdWsSnapshot = releaseFirstWsSnapshot,
        )
        try {
            val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
            val conn = SyncConnection(
                com.charles.bento.core.notes.NotesCollectionSync(repo, "A"), http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
            ).also { connections += it }

            onEngine { conn.start() }
            waitFor("polling at seq 8", timeoutMs = 20_000) {
                conn.status.value.state == SyncState.Polling && repo.lastSeq == 8L && repo.note("n1")?.body == "v8"
            }

            // Open WS attempt 1 (hello baseline = 8, snapshot at seq 8 held) while REST advances to seq 9 deletion + seq 10 live edit.
            allowWs.set(true)
            onEngine { conn.syncNow() }
            assertTrue(firstWsUpgraded.await(10, TimeUnit.SECONDS), "expected WS attempt 1 upgrade")
            waitFor("REST poll applied seq 9 deletion", timeoutMs = 10_000) {
                repo.lastSeq == 9L && repo.note("n1")?.deleted == true
            }
            onEngine {
                val revived = repo.note("n1")!!.copy(body = "live-v10", deleted = false, updatedAt = 100, dirty = true)
                repo.save(revived)
                conn.localChange()
            }
            waitFor("REST PUT acked live edit at seq 10", timeoutMs = 10_000) {
                repo.lastSeq == 10L && repo.note("n1")?.deleted == false && repo.note("n1")?.dirty == false
            }

            // Release WS attempt 1: sends seq 8 snapshot, replays stale seq 9 deletion, and drops before seq 10.
            // Reconnect (attempt 2, since=10) gets an empty snapshot at seq 10. n1 must stay live!
            releaseFirstWsSnapshot.countDown()
            waitFor("reconnected on attempt 2 after attempt 1 dropped", timeoutMs = 15_000) {
                stub.wsAttempts >= 2 && conn.status.value.isLive
            }
            assertEquals(false, onEngine { repo.note("n1")?.deleted })
            assertEquals("live-v10", onEngine { repo.note("n1")?.body })
            assertEquals(10L, onEngine { repo.note("n1")?.seq })
            assertEquals(10L, onEngine { repo.lastSeq })
        } finally {
            releaseFirstWsSnapshot.countDown()
            stub.stop()
        }
    }

    @Test
    fun restoredServerAtOldSeqAfterPreRestorePutReplyStillTriggersRollback() = runBlocking {
        val allowWs = java.util.concurrent.atomic.AtomicBoolean(false)
        val putEntered = java.util.concurrent.CountDownLatch(1)
        val releasePreRestorePut = java.util.concurrent.CountDownLatch(1)
        val firstWsUpgraded = java.util.concurrent.CountDownLatch(1)
        val releaseFirstWsSnapshot = java.util.concurrent.CountDownLatch(1)
        val holdSecondPoll = java.util.concurrent.CountDownLatch(1)
        val wsPutReceived = java.util.concurrent.CountDownLatch(1)
        val stub = StallingSyncStub(
            stallSnapshots = 0,
            rejectWsProvider = { !allowWs.get() },
            pollBody = """{"notes":[],"seq":10}""",
            holdPollOnFetch = 2,
            holdPollBody = holdSecondPoll,
            putEntered = putEntered,
            holdPut = releasePreRestorePut,
            putStatusCode = 200,
            putBody = """{"accepted":true,"note":{"id":"n1","body":"lost-on-restore","created_at":2,"updated_at":200,"deleted":false,"device":"A","seq":11}}""",
            // Restored server is genuinely at seq 10 and lacks n1: every WS snapshot reports seq 10 without n1.
            wsSnapshotPayload = """{"type":"snapshot","notes":[],"seq":10}""",
            wsUpgradedOnAttempt = 1,
            wsUpgraded = firstWsUpgraded,
            holdWsSnapshotOnAttempt = 1,
            holdWsSnapshot = releaseFirstWsSnapshot,
            wsPutReceived = wsPutReceived,
            wsAckPayload = """{"type":"ack","id":"n1","seq":11,"accepted":true}""",
        )
        try {
            val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
            repo.save(com.charles.bento.core.notes.Note(id = "n0", body = "kept", createdAt = 1, updatedAt = 100, seq = 10, dirty = false))
            repo.lastSeq = 10L
            val conn = SyncConnection(
                com.charles.bento.core.notes.NotesCollectionSync(repo, "A"), http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
            ).also { connections += it }

            onEngine { conn.start() }
            waitFor("polling at seq 10", timeoutMs = 20_000) {
                conn.status.value.state == SyncState.Polling && stub.pollFetches >= 1 && conn.status.value.lastSync != null
            }

            // Hold pre-restore PUT n1 (seq 11) and start WS probe attempt 1 (helloBaselineSeq = 10).
            onEngine {
                repo.save(com.charles.bento.core.notes.Note(id = "n1", body = "lost-on-restore", createdAt = 2, updatedAt = 200, dirty = true))
                conn.localChange()
            }
            assertTrue(putEntered.await(5, TimeUnit.SECONDS), "expected REST PUT n1 in flight")
            allowWs.set(true)
            onEngine { conn.syncNow() }
            assertTrue(firstWsUpgraded.await(10, TimeUnit.SECONDS), "expected WS attempt 1 upgrade")

            // Release the pre-restore REST PUT 200 reply FIRST so n1 becomes clean at seq 11.
            releasePreRestorePut.countDown()
            waitFor("pre-restore PUT acked n1 at seq 11", timeoutMs = 10_000) {
                repo.lastSeq == 11L && repo.note("n1")?.dirty == false
            }

            // Now release the restored server's seq 10 snapshot: client must revalidate, detect 10 < 11 rollback,
            // resync from 0, and resend the missing n1 to the restored server.
            releaseFirstWsSnapshot.countDown()
            assertTrue(wsPutReceived.await(15, TimeUnit.SECONDS), "restored server must receive resent n1")
            waitFor("n1 acked on restored server", timeoutMs = 10_000) {
                conn.status.value.isLive && repo.note("n1")?.dirty == false && stub.wsAttempts >= 3
            }
        } finally {
            holdSecondPoll.countDown()
            releasePreRestorePut.countDown()
            releaseFirstWsSnapshot.countDown()
            stub.stop()
        }
    }

    @Test
    fun revalidationPreservesOriginalSinceSoIntermediateRemoteNoteIsNotSkipped() = runBlocking {
        val allowWs = java.util.concurrent.atomic.AtomicBoolean(false)
        val firstWsUpgraded = java.util.concurrent.CountDownLatch(1)
        val releaseFirstWsSnapshot = java.util.concurrent.CountDownLatch(1)
        val holdSecondPoll = java.util.concurrent.CountDownLatch(1)
        val stub = StallingSyncStub(
            stallSnapshots = 0,
            rejectWsProvider = { !allowWs.get() },
            pollBody = """{"notes":[],"seq":10}""",
            holdPollOnFetch = 2,
            holdPollBody = holdSecondPoll,
            putStatusCode = 200,
            // Rejected REST PUT for note B returns server winner B at seq 12, advancing lastSeq to 12.
            putBody = """{"accepted":false,"note":{"id":"note-B","body":"winner-B-12","created_at":2,"updated_at":300,"deleted":false,"device":"Other","seq":12}}""",
            wsSnapshotWithSinceProvider = { attempt, since ->
                if (attempt == 1) {
                    """{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-11","created_at":3,"updated_at":250,"deleted":false,"device":"Other","seq":11}],"seq":11}"""
                } else if (since <= 10L) {
                    """{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-11","created_at":3,"updated_at":250,"deleted":false,"device":"Other","seq":11},{"id":"note-B","body":"winner-B-12","created_at":2,"updated_at":300,"deleted":false,"device":"Other","seq":12}],"seq":12}"""
                } else {
                    // Simulates the real server: if the client asked for since=12, note-A (seq 11) is omitted!
                    """{"type":"snapshot","notes":[],"seq":12}"""
                }
            },
            wsUpgradedOnAttempt = 1,
            wsUpgraded = firstWsUpgraded,
            holdWsSnapshotOnAttempt = 1,
            holdWsSnapshot = releaseFirstWsSnapshot,
        )
        try {
            val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
            repo.save(com.charles.bento.core.notes.Note(id = "n0", body = "base", createdAt = 1, updatedAt = 100, seq = 10, dirty = false))
            repo.lastSeq = 10L
            val conn = SyncConnection(
                com.charles.bento.core.notes.NotesCollectionSync(repo, "A"), http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
            ).also { connections += it }

            onEngine { conn.start() }
            waitFor("polling at seq 10", timeoutMs = 20_000) {
                conn.status.value.state == SyncState.Polling && stub.pollFetches >= 1 && conn.status.value.lastSync != null
            }

            // Start WS attempt 1 (since=10, snapshot with note-A@11 held) while a rejected REST PUT for note-B returns winner B@12.
            allowWs.set(true)
            onEngine { conn.syncNow() }
            assertTrue(firstWsUpgraded.await(10, TimeUnit.SECONDS), "expected WS attempt 1 upgrade")
            onEngine {
                repo.save(com.charles.bento.core.notes.Note(id = "note-B", body = "local-B", createdAt = 2, updatedAt = 150, dirty = true))
                conn.localChange()
            }
            waitFor("rejected REST PUT applied winner B at seq 12 without jumping cursor", timeoutMs = 10_000) {
                repo.note("note-B")?.body == "winner-B-12" && repo.note("note-B")?.seq == 12L
            }
            assertEquals(10L, onEngine { repo.lastSeq }, "unordered rejected PUT winner must not jump lastSeq over unseen seq 11")

            // Release WS attempt 1 (seq 11 < confirmed highWaterSeq 12): revalidates from since=10,
            // receives both note-A@11 and note-B@12 at seq 12, and connects cleanly.
            releaseFirstWsSnapshot.countDown()
            waitFor("WS connected with note-A", timeoutMs = 10_000) {
                conn.status.value.isLive && repo.note("note-A")?.body == "remote-A-11"
            }
            assertEquals("remote-A-11", onEngine { repo.note("note-A")?.body })
            assertEquals(11L, onEngine { repo.note("note-A")?.seq })
            assertEquals("winner-B-12", onEngine { repo.note("note-B")?.body })
            assertEquals(12L, onEngine { repo.lastSeq })
        } finally {
            holdSecondPoll.countDown()
            releaseFirstWsSnapshot.countDown()
            stub.stop()
        }
    }

    @Test
    fun wsTakeoverPreservesPendingPollSinceWhileRestRetryIsHeld() = runBlocking {
        val allowWs = java.util.concurrent.atomic.AtomicBoolean(false)
        val poll2Headers = java.util.concurrent.CountDownLatch(1)
        val releasePoll2 = java.util.concurrent.CountDownLatch(1)
        val poll3Headers = java.util.concurrent.CountDownLatch(1)
        val holdPoll3 = java.util.concurrent.CountDownLatch(1)
        val stub = StallingSyncStub(
            stallSnapshots = 0,
            rejectWsProvider = { !allowWs.get() },
            pollBodyProvider = { fetchNum ->
                when (fetchNum) {
                    1 -> """{"notes":[],"seq":10}"""
                    2 -> """{"notes":[],"seq":10}"""
                    else -> """{"notes":[],"seq":11}"""
                }
            },
            pollHoldProvider = { fetchNum ->
                when (fetchNum) {
                    2 -> poll2Headers to releasePoll2
                    3 -> poll3Headers to holdPoll3
                    else -> null
                }
            },
            putStatusCode = 200,
            putBody = """{"accepted":true,"note":{"id":"note-B","body":"local-B","created_at":2,"updated_at":150,"deleted":false,"device":"A","seq":11}}""",
            wsSnapshotWithSinceProvider = { _, since ->
                if (since <= 10L) {
                    """{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-10","created_at":3,"updated_at":250,"deleted":false,"device":"Other","seq":10}],"seq":11}"""
                } else {
                    """{"type":"snapshot","notes":[],"seq":11}"""
                }
            },
        )
        try {
            val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
            repo.save(com.charles.bento.core.notes.Note(id = "n0", body = "base", createdAt = 1, updatedAt = 100, seq = 10, dirty = false))
            repo.lastSeq = 10L
            val conn = SyncConnection(
                com.charles.bento.core.notes.NotesCollectionSync(repo, "A"), http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
            ).also { connections += it }

            onEngine { conn.start() }
            waitFor("polling at seq 10", timeoutMs = 20_000) {
                conn.status.value.state == SyncState.Polling && stub.pollFetches >= 1 && conn.status.value.lastSync != null
            }

            // Hold poll #2 (since=10) while a sequential PUT ack moves lastSeq 10 -> 11.
            onEngine { conn.syncNow() }
            assertTrue(poll2Headers.await(5, TimeUnit.SECONDS), "expected poll #2 headers")
            onEngine {
                repo.save(com.charles.bento.core.notes.Note(id = "note-B", body = "local-B", createdAt = 2, updatedAt = 150, dirty = true))
                conn.localChange()
            }
            waitFor("PUT ack advanced cursor to 11", timeoutMs = 10_000) {
                repo.lastSeq == 11L && repo.note("note-B")?.dirty == false
            }

            // Release poll #2 (seq 10 < 11): records pendingSince=10 and starts REST retry #3 (held).
            releasePoll2.countDown()
            assertTrue(poll3Headers.await(5, TimeUnit.SECONDS), "expected REST retry poll #3")

            // While REST retry #3 is held, WS takes over and must honor pendingSince=10.
            allowWs.set(true)
            onEngine { conn.syncNow() }
            waitFor("WS connected", timeoutMs = 10_000) { conn.status.value.isLive }
            assertEquals("remote-A-10", onEngine { repo.note("note-A")?.body })
            assertEquals(11L, onEngine { repo.lastSeq })
        } finally {
            releasePoll2.countDown()
            holdPoll3.countDown()
            stub.stop()
        }
    }

    @Test
    fun wsTakeoverBeforeHeldPollReturnsDoesNotSkipNoteBehindUnorderedPutGap() = runBlocking {
        val allowWs = java.util.concurrent.atomic.AtomicBoolean(false)
        val poll2Headers = java.util.concurrent.CountDownLatch(1)
        val holdPoll2 = java.util.concurrent.CountDownLatch(1)
        val stub = StallingSyncStub(
            stallSnapshots = 0,
            rejectWsProvider = { !allowWs.get() },
            pollBodyProvider = { fetchNum ->
                when (fetchNum) {
                    1 -> """{"notes":[],"seq":10}"""
                    else -> """{"notes":[{"id":"note-A","body":"remote-A-11","created_at":3,"updated_at":250,"deleted":false,"device":"Other","seq":11}],"seq":11}"""
                }
            },
            pollHoldProvider = { fetchNum ->
                if (fetchNum == 2) poll2Headers to holdPoll2 else null
            },
            putStatusCode = 200,
            putBody = """{"accepted":false,"note":{"id":"note-B","body":"winner-B-12","created_at":2,"updated_at":300,"deleted":false,"device":"Other","seq":12}}""",
            wsSnapshotWithSinceProvider = { _, since ->
                if (since <= 10L) {
                    """{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-11","created_at":3,"updated_at":250,"deleted":false,"device":"Other","seq":11},{"id":"note-B","body":"winner-B-12","created_at":2,"updated_at":300,"deleted":false,"device":"Other","seq":12}],"seq":12}"""
                } else {
                    """{"type":"snapshot","notes":[],"seq":12}"""
                }
            },
        )
        try {
            val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
            repo.save(com.charles.bento.core.notes.Note(id = "n0", body = "base", createdAt = 1, updatedAt = 100, seq = 10, dirty = false))
            repo.lastSeq = 10L
            val conn = SyncConnection(
                com.charles.bento.core.notes.NotesCollectionSync(repo, "A"), http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
            ).also { connections += it }

            onEngine { conn.start() }
            waitFor("polling at seq 10", timeoutMs = 20_000) {
                conn.status.value.state == SyncState.Polling && stub.pollFetches >= 1 && conn.status.value.lastSync != null
            }

            // Hold poll #2 (since=10) permanently while a rejected REST PUT applies winner B@12.
            onEngine { conn.syncNow() }
            assertTrue(poll2Headers.await(5, TimeUnit.SECONDS), "expected poll #2 headers")
            onEngine {
                repo.save(com.charles.bento.core.notes.Note(id = "note-B", body = "local-B", createdAt = 2, updatedAt = 150, dirty = true))
                conn.localChange()
            }
            waitFor("rejected PUT applied winner B@12", timeoutMs = 10_000) {
                repo.note("note-B")?.body == "winner-B-12" && repo.note("note-B")?.seq == 12L
            }
            assertEquals(10L, onEngine { repo.lastSeq }, "cursor must stay behind the seq 11 gap")

            // Before poll #2 ever returns, a replacement WebSocket wins takeover (cancelling poll #2).
            // Because lastSeq stayed at 10, the WebSocket sends since=10 and receives note-A@11.
            allowWs.set(true)
            onEngine { conn.syncNow() }
            waitFor("WS connected", timeoutMs = 10_000) { conn.status.value.isLive }
            assertEquals("remote-A-11", onEngine { repo.note("note-A")?.body })
            assertEquals(11L, onEngine { repo.note("note-A")?.seq })
            assertEquals("winner-B-12", onEngine { repo.note("note-B")?.body })
            assertEquals(12L, onEngine { repo.lastSeq })
        } finally {
            holdPoll2.countDown()
            stub.stop()
        }
    }

    @Test
    fun deferredUnorderedPutWinnerReplayDoesNotSkipUnseenNote() = runBlocking {
        // Case 1 (ack replay + WS takeover before held poll returns): two in-flight edits to note-B,
        // first rejected with B@13 (deferred behind second), second accepted at B@12, then WS takes over.
        val allowWs = java.util.concurrent.atomic.AtomicBoolean(false)
        val poll2Headers = java.util.concurrent.CountDownLatch(1)
        val holdPoll2 = java.util.concurrent.CountDownLatch(1)
        val stub = StallingSyncStub(
            stallSnapshots = 0,
            rejectWsProvider = { !allowWs.get() },
            pollBody = """{"notes":[],"seq":10}""",
            pollHoldProvider = { fetchNum -> if (fetchNum == 2) poll2Headers to holdPoll2 else null },
            wsSnapshotWithSinceProvider = { _, since ->
                if (since <= 10L) {
                    """{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-11","created_at":3,"updated_at":250,"deleted":false,"device":"Other","seq":11}],"seq":13}"""
                } else {
                    """{"type":"snapshot","notes":[],"seq":13}"""
                }
            },
        )
        try {
            val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
            val engine = com.charles.bento.core.notes.SyncEngine(repo).also { it.device = "A" }
            val baseB = com.charles.bento.core.notes.Note(
                id = "note-B", body = "base", createdAt = 1, updatedAt = 50, seq = 10, device = "Other",
                remoteOrigin = "other-install",
                remoteHeads = mapOf("other-install" to com.charles.bento.core.notes.SyncHead(50, com.charles.bento.core.notes.NoteText.hash("base"))),
            )
            onEngine { engine.applyRemote(baseB) }
            val conn = SyncConnection(
                com.charles.bento.core.notes.NotesCollectionSync(engine), http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
            ).also { connections += it }

            onEngine { conn.start() }
            waitFor("polling at seq 10", timeoutMs = 20_000) {
                conn.status.value.state == SyncState.Polling && stub.pollFetches >= 1 && conn.status.value.lastSync != null
            }

            // Hold poll #2 (since=10) while two edits to note-B are in flight.
            onEngine { conn.syncNow() }
            assertTrue(poll2Headers.await(5, TimeUnit.SECONDS), "expected poll #2 headers")
            onEngine {
                val v1 = repo.note("note-B")!!.copy(body = "edit1", updatedAt = 100, dirty = true)
                repo.save(v1)
                engine.markSent(v1)
                val v2 = repo.note("note-B")!!.copy(body = "edit2", updatedAt = 200, dirty = true)
                repo.save(v2)
                engine.markSent(v2)

                // First PUT rejected with unordered winner B@13 -> deferred behind v2; cursor stays 10.
                engine.ack(id = "note-B", seq = 13, accepted = false, version = 100)
                val winner13 = com.charles.bento.core.notes.Note(
                    id = "note-B", body = "other-13", createdAt = 1, updatedAt = 300, seq = 13, device = "Other",
                    remoteOrigin = "other-install",
                    remoteHeads = mapOf("other-install" to com.charles.bento.core.notes.SyncHead(300, com.charles.bento.core.notes.NoteText.hash("other-13"))),
                )
                engine.applyRemote(winner13, ordered = false)
                assertEquals(10L, repo.lastSeq)

                // Second PUT accepted at B@12 -> replays deferred B@13 as unordered; fetch cursor stays 10
                // while highWaterSeq records 13 so a restore to 10 is still detected.
                engine.ack(id = "note-B", seq = 12, accepted = true, version = 200)
            }
            assertEquals(10L, onEngine { repo.lastSeq })
            assertEquals(13L, onEngine { engine.highWaterSeq })

            // Outcome 1 (no restore): replacement WS takes over before poll #2 returns, sends since=10, fetches unseen note-A@11.
            allowWs.set(true)
            onEngine { conn.syncNow() }
            waitFor("WS connected with unseen note-A", timeoutMs = 10_000) { conn.status.value.isLive }
            assertEquals("remote-A-11", onEngine { repo.note("note-A")?.body })
            assertEquals(11L, onEngine { repo.note("note-A")?.seq })
            assertEquals(13L, onEngine { repo.lastSeq })

            // Outcome 2 (server restored to seq 10 after B@13 replay, including across relaunch):
            // rollback must be detected and B marked dirty so it is resent to the restored server.
            val repoR = com.charles.bento.core.notes.InMemoryNoteRepository()
            val engineR = com.charles.bento.core.notes.SyncEngine(repoR).also { it.device = "A" }
            engineR.applyRemote(baseB)
            val r1 = repoR.note("note-B")!!.copy(body = "edit1", updatedAt = 100, dirty = true)
            repoR.save(r1); engineR.markSent(r1)
            val r2 = repoR.note("note-B")!!.copy(body = "edit2", updatedAt = 200, dirty = true)
            repoR.save(r2); engineR.markSent(r2)
            engineR.ack(id = "note-B", seq = 13, accepted = false, version = 100)
            val winner13R = com.charles.bento.core.notes.Note(
                id = "note-B", body = "other-13", createdAt = 1, updatedAt = 300, seq = 13, device = "Other",
                remoteOrigin = "other-install",
                remoteHeads = mapOf("other-install" to com.charles.bento.core.notes.SyncHead(300, com.charles.bento.core.notes.NoteText.hash("other-13"))),
            )
            engineR.applyRemote(winner13R, ordered = false)
            engineR.ack(id = "note-B", seq = 12, accepted = true, version = 200)
            assertEquals(10L, repoR.lastSeq)
            assertEquals(13L, engineR.highWaterSeq)
            // Fresh engine instance simulating app relaunch (confirmedSeq == null, falls back to persisted note seqs).
            val relaunched = com.charles.bento.core.notes.SyncEngine(repoR).also { it.device = "A" }
            assertEquals(13L, relaunched.highWaterSeq)
            // Restored server returns seq 10: must detect rollback (10 < 13) and queue note-B for resend.
            assertTrue(relaunched.applySnapshot(emptyList(), seq = 10))
            assertEquals(0L, repoR.lastSeq)
            assertEquals(true, repoR.note("note-B")?.dirty)
            assertFalse(relaunched.applySnapshot(emptyList(), seq = 10))
            assertTrue(relaunched.notesToSend().any { it.id == "note-B" })

            // Case 2 (putFailed replay): second in-flight PUT fails with 413; fetch cursor stays 10 while highWaterSeq tracks 12.
            val repo2 = com.charles.bento.core.notes.InMemoryNoteRepository()
            val engine2 = com.charles.bento.core.notes.SyncEngine(repo2).also { it.device = "A" }
            engine2.applyRemote(baseB)
            val p1 = repo2.note("note-B")!!.copy(body = "edit1", updatedAt = 100, dirty = true)
            repo2.save(p1); engine2.markSent(p1)
            val p2 = repo2.note("note-B")!!.copy(body = "edit2", updatedAt = 200, dirty = true)
            repo2.save(p2); engine2.markSent(p2)
            engine2.ack(id = "note-B", seq = 12, accepted = false, version = 100)
            val winner12 = com.charles.bento.core.notes.Note(
                id = "note-B", body = "other-12", createdAt = 1, updatedAt = 250, seq = 12, device = "Other",
                remoteOrigin = "other-install",
                remoteHeads = mapOf("other-install" to com.charles.bento.core.notes.SyncHead(250, com.charles.bento.core.notes.NoteText.hash("other-12"))),
            )
            engine2.applyRemote(winner12, ordered = false)
            engine2.putFailed(id = "note-B", version = 200)
            assertEquals(10L, repo2.lastSeq)
            assertEquals(12L, engine2.highWaterSeq)
        } finally {
            holdPoll2.countDown()
            stub.stop()
        }
    }

    @Test
    fun zeroBaselineSnapshotRevalidatesAfterConcurrentRestPutAck() = runBlocking {
        val allowWs = java.util.concurrent.atomic.AtomicBoolean(false)
        val firstWsUpgraded = java.util.concurrent.CountDownLatch(1)
        val releaseFirstWsSnapshot = java.util.concurrent.CountDownLatch(1)
        val holdSecondPoll = java.util.concurrent.CountDownLatch(1)
        val stub = StallingSyncStub(
            stallSnapshots = 0,
            rejectWsProvider = { !allowWs.get() },
            pollBody = """{"notes":[],"seq":0}""",
            holdPollOnFetch = 2,
            holdPollBody = holdSecondPoll,
            putStatusCode = 200,
            putBody = """{"accepted":true,"note":{"id":"note-B","body":"local-B","created_at":2,"updated_at":150,"deleted":false,"device":"A","seq":2}}""",
            wsSnapshotWithSinceProvider = { attempt, since ->
                if (attempt == 1) {
                    """{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-1","created_at":3,"updated_at":100,"deleted":false,"device":"Other","seq":1}],"seq":1}"""
                } else if (since == 0L) {
                    """{"type":"snapshot","notes":[{"id":"note-A","body":"remote-A-1","created_at":3,"updated_at":100,"deleted":false,"device":"Other","seq":1},{"id":"note-B","body":"local-B","created_at":2,"updated_at":150,"deleted":false,"device":"A","seq":2}],"seq":2}"""
                } else {
                    """{"type":"snapshot","notes":[],"seq":2}"""
                }
            },
            wsUpgradedOnAttempt = 1,
            wsUpgraded = firstWsUpgraded,
            holdWsSnapshotOnAttempt = 1,
            holdWsSnapshot = releaseFirstWsSnapshot,
        )
        try {
            val repo = com.charles.bento.core.notes.InMemoryNoteRepository()
            val notesSync = com.charles.bento.core.notes.NotesCollectionSync(repo, "A")
            var resets = 0
            notesSync.engine.onServerReset = { resets++ }
            val conn = SyncConnection(
                notesSync, http, scope,
                { SyncEndpoint("http://127.0.0.1:${stub.port}", token) },
            ).also { connections += it }

            onEngine { conn.start() }
            waitFor("polling at seq 0", timeoutMs = 20_000) {
                conn.status.value.state == SyncState.Polling && stub.pollFetches >= 1 && conn.status.value.lastSync != null
            }
            assertEquals(0L, onEngine { repo.lastSeq })
            assertEquals(0L, onEngine { notesSync.engine.highWaterSeq })

            // Start WS probe at baseline 0 and hold its snapshot at seq 1 (carrying note-A@1).
            allowWs.set(true)
            onEngine { conn.syncNow() }
            assertTrue(firstWsUpgraded.await(10, TimeUnit.SECONDS), "expected WS attempt 1 upgrade")

            // Concurrent REST PUT for note-B is accepted at seq 2: highWaterSeq becomes 2 while lastSeq stays 0.
            onEngine {
                repo.save(com.charles.bento.core.notes.Note(id = "note-B", body = "local-B", createdAt = 2, updatedAt = 150, dirty = true))
                conn.localChange()
            }
            waitFor("REST PUT accepted at seq 2", timeoutMs = 10_000) {
                stub.restPuts == 1 && notesSync.engine.highWaterSeq == 2L && repo.note("note-B")?.dirty == false
            }
            assertEquals(0L, onEngine { repo.lastSeq })

            // Release older snapshot at seq 1: must revalidate from baseline 0 (no false rollback),
            // fetch unseen note-A@1, keep note-B clean, and not send note-B again.
            releaseFirstWsSnapshot.countDown()
            waitFor("WS connected with unseen note-A", timeoutMs = 10_000) {
                conn.status.value.isLive && repo.note("note-A")?.body == "remote-A-1"
            }
            assertEquals(0, onEngine { resets }, "zero-baseline revalidation must not fire a server reset")
            assertEquals(1L, onEngine { repo.note("note-A")?.seq })
            assertEquals(false, onEngine { repo.note("note-B")?.dirty })
            assertEquals(2L, onEngine { repo.lastSeq })
            assertEquals(1, stub.restPuts)
            assertEquals(0, stub.wsPuts)
        } finally {
            holdSecondPoll.countDown()
            releaseFirstWsSnapshot.countDown()
            stub.stop()
        }
    }
}

/** Loopback HTTP/WebSocket stub that can stall upgrades, snapshots, poll bodies, or puts. */
private class StallingSyncStub(
    private val stallSnapshots: Int,
    private val stallUpgrade: Int = 0,
    private val snapshotDelayMs: Long = 0L,
    private val rejectWs: Boolean = false,
    private val rejectWsProvider: (() -> Boolean)? = null,
    private val holdPollBody: java.util.concurrent.CountDownLatch? = null,
    private val holdPollOnFetch: Int = 1,
    private val pollHeadersSent: java.util.concurrent.CountDownLatch? = null,
    private val pollHoldProvider: ((Int) -> Pair<java.util.concurrent.CountDownLatch, java.util.concurrent.CountDownLatch>?)? = null,
    private val pollBody: String = """{"docs":[],"seq":1}""",
    private val pollBodyProvider: ((Int) -> String)? = null,
    private val pollChunks: Int = 1,
    private val pollChunkDelayMs: Long = 0L,
    private val putEntered: java.util.concurrent.CountDownLatch? = null,
    private val holdPut: java.util.concurrent.CountDownLatch? = null,
    private val putStatusCode: Int = 200,
    private val putBody: String = """{"accepted":true}""",
    private val wsSnapshotPayload: String = """{"type":"snapshot","notes":[],"seq":1}""",
    private val wsSnapshotProvider: ((Int) -> String)? = null,
    private val wsSnapshotWithSinceProvider: ((Int, Long) -> String)? = null,
    private val wsAfterSnapshotFrames: ((Int) -> List<String>)? = null,
    private val wsCloseAfterFramesOnAttempt: Int = 0,
    private val wsUpgradedOnAttempt: Int = 1,
    private val wsUpgraded: java.util.concurrent.CountDownLatch? = null,
    private val holdWsSnapshotOnAttempt: Int = 1,
    private val holdWsSnapshot: java.util.concurrent.CountDownLatch? = null,
    private val wsPutReceived: java.util.concurrent.CountDownLatch? = null,
    private val holdWsAck: java.util.concurrent.CountDownLatch? = null,
    private val wsAckPayload: String? = null,
) {
    private val server = ServerSocket(0)
    val port: Int = server.localPort
    @Volatile var wsAttempts = 0
        private set
    @Volatile var upgradeStalledCount = 0
        private set
    @Volatile var firstStalledSawEof = false
        private set
    @Volatile var pollFetches = 0
        private set
    @Volatile var restPuts = 0
        private set
    @Volatile var wsPuts = 0
        private set
    @Volatile private var stopped = false
    private val sockets = java.util.Collections.synchronizedList(mutableListOf<java.net.Socket>())
    private val thread = Thread {
        while (!stopped) {
            val s = runCatching { server.accept() }.getOrNull() ?: break
            sockets += s
            Thread { handle(s) }.apply { isDaemon = true; start() }
        }
    }.apply { isDaemon = true; start() }

    private fun handle(s: java.net.Socket) {
        try {
            val rawIn = s.getInputStream()
            fun readHeaderLine(): String? {
                val buf = java.io.ByteArrayOutputStream()
                var prev = -1
                while (true) {
                    val b = rawIn.read()
                    if (b == -1) return if (buf.size() == 0) null else buf.toString(Charsets.UTF_8)
                    if (b == '\n'.code) {
                        val bytes = buf.toByteArray()
                        val end = if (bytes.isNotEmpty() && bytes.last() == '\r'.code.toByte()) bytes.size - 1 else bytes.size
                        return String(bytes, 0, end, Charsets.UTF_8)
                    }
                    buf.write(b)
                    prev = b
                }
            }
            val reqLine = readHeaderLine() ?: return
            var wsKey: String? = null
            var contentLength = 0
            while (true) {
                val line = readHeaderLine() ?: break
                if (line.isEmpty()) break
                if (line.startsWith("Sec-WebSocket-Key:", ignoreCase = true)) {
                    wsKey = line.substringAfter(':').trim()
                } else if (line.startsWith("Content-Length:", ignoreCase = true)) {
                    contentLength = line.substringAfter(':').trim().toIntOrNull() ?: 0
                }
            }
            if (contentLength > 0) {
                var remaining = contentLength
                val sink = ByteArray(1024)
                while (remaining > 0) {
                    val n = rawIn.read(sink, 0, minOf(sink.size, remaining))
                    if (n <= 0) break
                    remaining -= n
                }
            }
            val out = s.getOutputStream()
            if (reqLine.startsWith("GET /v1/health")) {
                val body = """{"ok":true,"collections":true,"seq":1}""".toByteArray()
                out.write(("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n").toByteArray())
                out.write(body)
                out.flush()
                s.close()
                return
            }
            if (reqLine.startsWith("PUT /v1/")) {
                restPuts++
                putEntered?.countDown()
                holdPut?.await(10, TimeUnit.SECONDS)
                val body = putBody.toByteArray()
                out.write(("HTTP/1.1 $putStatusCode OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n").toByteArray())
                out.write(body)
                out.flush()
                s.close()
                return
            }
            if (reqLine.startsWith("GET /v1/c/") || reqLine.startsWith("GET /v1/notes")) {
                val fetchNum = synchronized(this) { ++pollFetches }
                val body = (pollBodyProvider?.invoke(fetchNum) ?: pollBody).toByteArray()
                // Send headers immediately, then hold or drip the body stream.
                out.write(("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n").toByteArray())
                out.flush()
                val holdPair = pollHoldProvider?.invoke(fetchNum)
                if (holdPair != null) {
                    holdPair.first.countDown()
                    holdPair.second.await(10, TimeUnit.SECONDS)
                } else if (fetchNum == holdPollOnFetch) {
                    pollHeadersSent?.countDown()
                    holdPollBody?.await(10, TimeUnit.SECONDS)
                }
                if (pollChunks <= 1 || pollChunkDelayMs <= 0L) {
                    out.write(body)
                    out.flush()
                } else {
                    val step = maxOf(1, (body.size + pollChunks - 1) / pollChunks)
                    var offset = 0
                    while (offset < body.size && !stopped) {
                        val len = minOf(step, body.size - offset)
                        out.write(body, offset, len)
                        out.flush()
                        offset += len
                        if (offset < body.size) Thread.sleep(pollChunkDelayMs)
                    }
                }
                s.close()
                return
            }
            if (wsKey != null) {
                if (rejectWsProvider?.invoke() ?: rejectWs) {
                    val body = "blocked".toByteArray()
                    out.write(("HTTP/1.1 403 Forbidden\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n").toByteArray())
                    out.write(body)
                    out.flush()
                    s.close()
                    return
                }
                val shouldStallUpgrade = synchronized(this) {
                    if (upgradeStalledCount < stallUpgrade) {
                        upgradeStalledCount++
                        true
                    } else false
                }
                if (shouldStallUpgrade) {
                    // Withhold the HTTP 101 response and wait for the client to drop the TCP socket.
                    runCatching {
                        while (!stopped && rawIn.read() != -1) { /* wait */ }
                    }
                    if (!stopped) firstStalledSawEof = true
                    return
                }
                val sha1 = java.security.MessageDigest.getInstance("SHA-1")
                    .digest((wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray())
                val accept = java.util.Base64.getEncoder().encodeToString(sha1)
                out.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n\r\n").toByteArray())
                out.flush()
                val attempt = synchronized(this) { ++wsAttempts }
                if (attempt <= stallSnapshots) {
                    // Stay open without sending a snapshot until closed or stopped.
                    while (!stopped && rawIn.read() != -1) { /* drain */ }
                } else {
                    fun writeWsText(text: String) {
                        val payload = text.toByteArray()
                        val header = if (payload.size < 126) {
                            byteArrayOf(0x81.toByte(), payload.size.toByte())
                        } else {
                            byteArrayOf(0x81.toByte(), 126, (payload.size shr 8).toByte(), (payload.size and 0xff).toByte())
                        }
                        out.write(header)
                        out.write(payload)
                        out.flush()
                    }
                    fun readWsText(): String? {
                        val b0 = rawIn.read()
                        if (b0 == -1) return null
                        val b1 = rawIn.read()
                        if (b1 == -1) return null
                        val masked = (b1 and 0x80) != 0
                        var len = b1 and 0x7f
                        if (len == 126) {
                            val hi = rawIn.read(); val lo = rawIn.read()
                            if (hi == -1 || lo == -1) return null
                            len = (hi shl 8) or lo
                        } else if (len == 127) {
                            var v = 0L
                            repeat(8) {
                                val x = rawIn.read()
                                if (x == -1) return null
                                v = (v shl 8) or x.toLong()
                            }
                            len = v.toInt()
                        }
                        val mask = if (masked) ByteArray(4) { rawIn.read().also { if (it == -1) return null }.toByte() } else null
                        val data = ByteArray(len)
                        var off = 0
                        while (off < len) {
                            val n = rawIn.read(data, off, len - off)
                            if (n <= 0) return null
                            off += n
                        }
                        if (mask != null) {
                            for (i in 0 until len) data[i] = (data[i].toInt() xor mask[i % 4].toInt()).toByte()
                        }
                        return if ((b0 and 0x0f) == 0x1) String(data, Charsets.UTF_8) else ""
                    }
                    if (snapshotDelayMs > 0) Thread.sleep(snapshotDelayMs)
                    val helloSince = if (wsSnapshotWithSinceProvider != null) {
                        val helloText = readWsText().orEmpty()
                        Regex("\"since\"\\s*:\\s*(\\d+)").find(helloText)?.groupValues?.get(1)?.toLongOrNull() ?: 0L
                    } else 0L
                    if (attempt == wsUpgradedOnAttempt) wsUpgraded?.countDown()
                    if (attempt == holdWsSnapshotOnAttempt) holdWsSnapshot?.await(10, TimeUnit.SECONDS)
                    val snap = wsSnapshotWithSinceProvider?.invoke(attempt, helloSince)
                        ?: wsSnapshotProvider?.invoke(attempt)
                        ?: wsSnapshotPayload
                    writeWsText(snap)
                    wsAfterSnapshotFrames?.invoke(attempt)?.forEach { writeWsText(it) }
                    if (attempt == wsCloseAfterFramesOnAttempt) {
                        Thread.sleep(100)
                        s.close()
                        return
                    }
                    while (!stopped) {
                        val msg = readWsText() ?: break
                        if (msg.contains("\"type\":\"put\"")) {
                            wsPuts++
                            if (wsAckPayload != null) {
                                wsPutReceived?.countDown()
                                holdWsAck?.await(10, TimeUnit.SECONDS)
                                writeWsText(wsAckPayload)
                            }
                        }
                    }
                }
            }
        } catch (_: Exception) {
        } finally {
            runCatching { s.close() }
        }
    }

    fun stop() {
        stopped = true
        runCatching { server.close() }
        synchronized(sockets) { sockets.forEach { runCatching { it.close() } } }
        thread.join(2_000)
    }
}

/** Last-writer-wins stand-in for an engine: enough to exercise the transport. */
private class TestSync(override val collection: String, override var device: String) : CollectionSync {
    private val docs = mutableMapOf<String, JsonObject>()
    private val dirty = mutableSetOf<String>()
    private val inflight = mutableMapOf<String, ArrayDeque<Long>>()
    private val failed = mutableMapOf<String, Long>()
    override var lastSeq = 0L
        private set

    fun body(id: String): String? = docs[id]?.wireString("body")
    fun isDirty(id: String) = id in dirty

    fun edit(id: String, body: String, updatedAt: Long = System.currentTimeMillis()) {
        docs[id] = buildJsonObject {
            put("id", id); put("body", body); put("created_at", updatedAt); put("updated_at", updatedAt)
            put("deleted", false); put("device", device); put("meta", JsonObject(emptyMap())); put("collection", collection)
        }
        dirty += id
    }

    override fun applySnapshot(docs: List<JsonObject>, seq: Long): Boolean {
        if (seq < lastSeq) { dirty += this.docs.keys; lastSeq = 0; return true }
        docs.sortedBy { it.wireLong("seq") ?: 0 }.forEach { applyRemote(it) }
        if (seq > lastSeq) lastSeq = seq
        return false
    }

    override fun applyRemote(doc: JsonObject, ordered: Boolean) {
        val id = doc.wireString("id") ?: return
        val seq = doc.wireLong("seq")
        if (ordered && seq != null && seq > lastSeq) lastSeq = seq
        val local = docs[id]
        val newer = local == null || (doc.wireLong("updated_at") ?: 0) >= (local.wireLong("updated_at") ?: 0)
        if (id !in dirty || newer) { docs[id] = doc; dirty -= id }
    }

    override fun ack(id: String, seq: Long?, accepted: Boolean, version: Long?, ordered: Boolean) {
        val q = inflight[id] ?: return
        val sent = if (version != null) {
            if (!q.remove(version)) return
            version
        } else {
            q.removeFirst()
        }
        if (q.isEmpty()) inflight.remove(id)
        if (!accepted) return
        if (seq != null && (seq == lastSeq + 1 || (ordered && seq > lastSeq))) lastSeq = seq
        if (docs[id]?.wireLong("updated_at") == sent) dirty -= id
    }

    override fun putFailed(id: String, version: Long?) {
        inflight.remove(id)?.lastOrNull()?.let { failed[id] = it }
    }

    override fun outgoing(): List<Outgoing> = dirty.mapNotNull { id ->
        val d = docs[id] ?: return@mapNotNull null
        val v = d.wireLong("updated_at") ?: 0
        if (inflight[id]?.lastOrNull() == v || failed[id] == v) null
        else Outgoing(id, d, v, d.wireString("body").orEmpty().toByteArray().size, id)
    }

    override fun markSent(out: Outgoing) { inflight.getOrPut(out.id) { ArrayDeque() }.addLast(out.updatedAt) }
    override fun markUnsendable(out: Outgoing) { failed[out.id] = out.updatedAt }
    override fun connectionOpened() = failed.clear()
    override fun cancelSent(id: String, version: Long) {
        val q = inflight[id] ?: return
        q.remove(version)
        if (q.isEmpty()) inflight.remove(id)
    }
    override fun reset() = inflight.clear()
    override val hasInflight get() = inflight.isNotEmpty()
    override val pendingCount get() = dirty.size
    override val blockedCount get() = failed.count { (id, v) -> id in dirty && docs[id]?.wireLong("updated_at") == v }

    @Suppress("unused")
    fun accepted(o: JsonObject) = o.wireBool("accepted")
}

/** The real server on a free local port with a throwaway database. */
class TestServer(private val binary: File, private val token: String) {
    val port: Int = ServerSocket(0).use { it.localPort }
    private val dir = kotlin.io.path.createTempDirectory("bento-sync-test").toFile()
    private var process: Process? = null

    fun start() {
        process = ProcessBuilder(binary.path)
            .redirectErrorStream(true)
            .redirectOutput(File(dir, "server.log"))
            .apply {
                environment()["BENTO_SYNC_TOKEN"] = token
                environment()["BENTO_SYNC_DB"] = File(dir, "test.db").path
                environment()["BENTO_SYNC_ADDR"] = "127.0.0.1:$port"
            }.start()
        val deadline = System.currentTimeMillis() + 10_000
        while (System.currentTimeMillis() < deadline) {
            if (runCatching { java.net.Socket("127.0.0.1", port).close() }.isSuccess) return
            Thread.sleep(50)
        }
        error("bento-sync didn't start: ${File(dir, "server.log").readText()}")
    }

    fun stop() {
        process?.destroy()
        process?.waitFor(5, TimeUnit.SECONDS)
        process = null
    }
}
