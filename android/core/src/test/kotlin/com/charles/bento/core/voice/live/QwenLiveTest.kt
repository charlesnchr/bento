package com.charles.bento.core.voice.live

import com.charles.bento.core.voice.blocking
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.util.concurrent.LinkedBlockingQueue
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull

class QwenLiveTest {
    private fun id(command: String) =
        LiveProtocol.parseObject(command)!!["header"]!!.jsonObject["task_id"]!!.jsonPrimitive.content

    private fun event(id: String, event: String, sentence: String = "{}") =
        """{"header":{"task_id":"$id","event":"$event"},"payload":{"output":{"sentence":$sentence}}}"""

    private fun sentence(id: String, number: Int, text: String, final: Boolean) =
        event(id, "result-generated", """{"sentence_id":$number,"text":"$text","sentence_end":$final}""")

    @Test fun restrictDestinationAndHideKey() {
        for (workspace in listOf("", "-bad", "bad-", "other.example", "user@host", "host/path", "x".repeat(64))) {
            assertNull(QwenLive.create(workspace, "key"))
        }
        assertNull(QwenLive.create("ws-a", ""))
        assertNull(QwenLive.create("ws-a", "key\n"))
        val qwen = assertNotNull(QwenLive.create("ws-a", "private-test-value"))
        assertEquals("wss://ws-a.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/inference", qwen.endpoint)
        assertFalse(qwen.toString().contains("private-test-value"))
    }

    @Test fun correctionsReplaceSentencesAndDraftDoesNotFinish() {
        val wire = QwenProtocol()
        val task = id(wire.command(true))
        assertIs<LiveEvent.Failed>(wire.decode(event("other", "task-started")))
        assertIs<LiveEvent.Failed>(wire.decode(event(task, "task-finished")))
        assertEquals(LiveEvent.Partial("One."), wire.decode(sentence(task, 0, "One.", true)))
        assertEquals(LiveEvent.Partial("First."), wire.decode(sentence(task, 0, "First.", true)))
        assertEquals(LiveEvent.Partial("First. Sec"), wire.decode(sentence(task, 1, "Sec", false)))
        assertIs<LiveEvent.Failed>(wire.decode(event(task, "task-finished")))
        assertIs<LiveEvent.Failed>(wire.decode(event(task, "task-failed")))
        assertIs<LiveEvent.Failed>(wire.decode(event(task, "result-generated", """{"text":"x","sentence_end":true}""")))
    }

    @Test fun streamsBinaryAndWaitsForTaskFinish() = blocking {
        MockWebServer().use { server ->
            val controls = LinkedBlockingQueue<String>()
            val audio = LinkedBlockingQueue<ByteArray>()
            server.enqueue(MockResponse.Builder().webSocketUpgrade(object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    audio.add(bytes.toByteArray())
                }
                override fun onMessage(webSocket: WebSocket, text: String) {
                    controls.add(text)
                    val task = id(text)
                    if ("run-task" in text) {
                        webSocket.send(event(task, "task-started"))
                        webSocket.send(sentence(task, 0, "First.", true))
                    } else {
                        webSocket.send(sentence(task, 1, "Second.", true))
                        webSocket.send(event(task, "task-finished"))
                        webSocket.close(1000, null)
                    }
                }
            }).build())
            server.start()
            val url = server.url("/ws").toString().replaceFirst("http", "ws")
            val session = LiveTranscriptionSession(
                OkHttpLiveTransport({ "test-key" }, url, bearer = true),
                LiveSetup(QwenLive.MODEL, customVocabulary = listOf("Bento", "Bento")),
            )
            val pcm = ByteArray(3200) { it.toByte() }
            session.enqueue(pcm)
            session.start()
            assertEquals(LiveTranscriptionSession.Outcome.Completed("First. Second."), session.finish(3.0))
            val request = server.takeRequest()
            assertEquals("Bearer test-key", request.headers["Authorization"])
            assertNull(request.headers["x-goog-api-key"])
            assertContentEquals(pcm, audio.single())
            assertEquals(3200L, session.acceptedBytes)
            val start = controls.remove()
            val end = controls.remove()
            assertEquals(id(start), id(end))
            val payload = LiveProtocol.parseObject(start)!!["payload"]!!.jsonObject
            assertEquals(QwenLive.MODEL, payload["model"]!!.jsonPrimitive.content)
            val params = payload["parameters"]!!.jsonObject
            assertEquals("16000", params["sample_rate"].toString())
            assertEquals("""{"Bento":4}""", params["vocabulary"].toString())
            assertEquals("finish-task", LiveProtocol.parseObject(end)!!["header"]!!.jsonObject["action"]!!.jsonPrimitive.content)
        }
    }
}
