package com.charles.bento.core.voice.history

import com.charles.bento.core.voice.blocking
import com.charles.bento.core.voice.tempDir
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient
import okio.ByteString.Companion.toByteString
import java.io.File
import java.io.IOException
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DictationArchiveTest {
    private val root = tempDir("dictation-archive")
    private val id = FileLayout.newId()
    private val folder = FileLayout.makeSessionFolder(root, id, Instant.EPOCH)
    private val wav = FileLayout.audioWAV(folder).apply { writeBytes(ByteArray(1500) { 4 }) }
    private val meta = SessionMeta(id, Instant.EPOCH, SessionMeta.Status.INSERTED, rawTranscript = "Hello")
    private val recordings = FileLayout.recordingsRoot(root)
    private val archive = DictationArchive(OkHttpClient(), chunkBytes = 1024)

    @Test fun archiveNeedsBothCommitsAndMatchesTheServerAndContent() = blocking {
        MockWebServer().use { server ->
            server.start()
            val url = server.url("/")
            val target = url.toString().trimEnd('/')
            suspend fun sync() = archive.sync(recordings, url, "test-token", "Phone", { true })
            fun purge() = RetentionPolicy.purgeExpiredAudio(recordings, 30, archiveServer = target)
            fun ack(file: File, received: Long = file.length()) {
                val hash = file.readBytes().toByteString().sha256().hex()
                val remote = "android-" + id.lowercase()
                val body = """{"folder":"$remote","name":"${file.name}","received_bytes":$received,"complete":${received == file.length()},"sha256":"$hash"}"""
                server.enqueue(MockResponse.Builder().body(body).build())
            }
            meta.copy(status = SessionMeta.Status.RECORDING).write(folder)
            assertEquals(0, sync())
            meta.write(folder)
            assertEquals(0, purge())
            ack(wav, 1024)
            ack(wav)
            server.enqueue(MockResponse.Builder().code(401).build())
            assertFailsWith<IOException> { sync() }
            assertEquals(0, purge())
            assertTrue(wav.exists())
            val first = server.takeRequest()
            assertEquals("Bearer test-token", first.headers["Authorization"])
            assertTrue(first.url.encodedPath.endsWith("/files/audio.wav/chunks"))
            assertEquals("1024", server.takeRequest().url.queryParameter("offset"))
            ack(wav, 1024)
            ack(wav)
            ack(FileLayout.metaJSON(folder))
            assertEquals(1, sync())
            assertEquals(1, sync())
            assertEquals(6, server.requestCount)
            assertFalse(DictationArchive.confirmed(folder, "https://other.example"))
            meta.copy(cleanedTranscript = "Hello.").write(folder)
            assertEquals(0, purge())
            meta.write(folder)
            assertEquals(1, purge())
            assertTrue(FileLayout.metaJSON(folder).exists())
        }
    }

    @Test fun defaultKeepsTheLastThirtyDays() {
        val now = Instant.now()
        meta.copy(startedAt = now.minusSeconds(29 * 86400)).write(folder)
        assertEquals(0, RetentionPolicy.purgeExpiredAudio(recordings, 30, now))
        assertEquals(1, RetentionPolicy.purgeExpiredAudio(recordings, 30, now.plusSeconds(2 * 86400)))
    }
}
