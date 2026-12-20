package com.charles.bento.core.voice.live

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.util.UUID

/** A Singapore DashScope workspace label, never an arbitrary credential destination. */
class QwenLive private constructor(val workspace: String, internal val key: String) {
    internal val endpoint = "wss://$workspace.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/inference"

    companion object {
        const val MODEL = "qwen-audio-3.1-asr-flash-message"
        private val label = Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")

        fun create(workspace: String, key: String?): QwenLive? {
            if (!label.matches(workspace) || key.isNullOrEmpty() || key.any { it !in '!'..'~' }) return null
            return QwenLive(workspace, key)
        }
    }
}

/** Each socket carries one task. A sentence boundary only updates the preview. */
internal class QwenProtocol {
    private val task = UUID.randomUUID().toString().replace("-", "")
    private val sentences = sortedMapOf<Int, String>()
    private var draft = false

    fun command(start: Boolean, vocabulary: List<String> = emptyList()) = LiveProtocol.encode(buildJsonObject {
        putJsonObject("header") {
            put("action", if (start) "run-task" else "finish-task")
            put("task_id", task)
            put("streaming", "duplex")
        }
        putJsonObject("payload") {
            putJsonObject("input") {}
            if (start) {
                put("task_group", "audio")
                put("task", "asr")
                put("function", "recognition")
                put("model", QwenLive.MODEL)
                putJsonObject("parameters") {
                    put("format", "pcm")
                    put("sample_rate", 16000)
                    putJsonArray("language_hints") { add("en") }
                    put("intermediate_result_enabled", true)
                    if (vocabulary.isNotEmpty()) putJsonObject("vocabulary") {
                        vocabulary.distinct().forEach { put(it, 4) }
                    }
                }
            }
        }
    })

    private val transcript get() = sentences.values.joinToString(" ")

    fun decode(frame: String): LiveEvent? {
        val root = LiveProtocol.parseObject(frame)
        val header = root?.get("header") as? JsonObject
        if (header == null || header["task_id"] != JsonPrimitive(task)) return LiveEvent.Failed("invalid Qwen response")
        return when ((header["event"] as? JsonPrimitive)?.contentOrNull) {
            "task-started" -> LiveEvent.SetupComplete
            "task-failed" -> LiveEvent.Failed("Qwen task failed")
            "task-finished" -> if (draft || sentences.isEmpty()) LiveEvent.Failed("no final transcript")
                else LiveEvent.Final(transcript)
            "result-generated" -> {
                val output = (root["payload"] as? JsonObject)?.get("output") as? JsonObject
                val sentence = output?.get("sentence") as? JsonObject ?: return null
                val text = (sentence["text"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
                    ?.takeIf { it.isNotEmpty() } ?: return null
                draft = (sentence["sentence_end"] as? JsonPrimitive)?.booleanOrNull != true
                if (draft) return LiveEvent.Partial("$transcript $text".trim())
                val id = (sentence["sentence_id"] as? JsonPrimitive)?.intOrNull
                    ?: return LiveEvent.Failed("missing Qwen sentence ID")
                sentences[id] = text
                LiveEvent.Partial(transcript)
            }
            else -> null
        }
    }
}
