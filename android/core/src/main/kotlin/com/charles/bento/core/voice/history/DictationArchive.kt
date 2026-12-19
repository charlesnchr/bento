package com.charles.bento.core.voice.history

import com.charles.bento.core.sync.awaitBody
import com.charles.bento.core.voice.AtomicFile
import com.charles.bento.core.voice.VoiceJson
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okio.ByteString.Companion.toByteString
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.UUID

/** One-way, device-local opt-in. Run on IO. The original folders remain the retry queue. */
class DictationArchive(client: OkHttpClient, private val chunkBytes: Int = 4 * 1024 * 1024) {
    private val http = client.newBuilder().followRedirects(false).followSslRedirects(false).build()

    @Serializable private data class Commit(
        val complete: Boolean,
        @SerialName("received_bytes") val received: Long,
        val sha256: String,
        val folder: String,
        val name: String,
    )

    @Serializable private data class Receipt(
        val server: String, val size: Long, val modified: Long, val audio: String, val meta: String,
    )

    companion object {
        private fun receipt(folder: File) = File(folder, ".archive.json")

        private fun hash(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { input ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    digest.update(buffer, 0, n)
                }
            }
            return digest.digest().toByteString().hex()
        }

        /** Always recheck both files by content before retention deletes the local copy. */
        fun confirmed(folder: File, server: String, verify: Boolean = true): Boolean = runCatching {
            val file = receipt(folder)
            if (!file.isFile) return false
            val saved = VoiceJson.decodeFromString(Receipt.serializer(), file.readText())
            val wav = FileLayout.audioWAV(folder)
            saved.server == server && wav.length() == saved.size && wav.lastModified() == saved.modified &&
                saved.meta == hash(FileLayout.metaJSON(folder)) && (!verify || saved.audio == hash(wav))
        }.getOrDefault(false)
    }

    suspend fun sync(root: File, server: HttpUrl, token: String, device: String,
                     allowed: () -> Boolean, progress: (Int, Int) -> Unit = { _, _ -> }): Int {
        require(server.isHttps || server.host == "localhost" || server.host == "127.0.0.1")
        require(token.isNotBlank() && chunkBytes > 0)
        val destination = server.toString().trimEnd('/')
        val queue = root.listFiles()?.filter { folder ->
            if (!FileLayout.audioWAV(folder).isFile) return@filter false
            when (SessionMeta.read(folder)?.status) {
                null, SessionMeta.Status.RECORDING, SessionMeta.Status.RECORDED, SessionMeta.Status.TRANSCRIBING -> false
                else -> true
            }
        }?.sortedBy { it.name } ?: throw IOException("Cannot read dictation history")
        var failed = 0
        for ((index, folder) in queue.withIndex()) {
            if (confirmed(folder, destination, verify = false)) continue
            progress(index - failed, queue.size)
            val meta = SessionMeta.read(folder) ?: continue
            val id = "android-" + UUID.fromString(meta.id)
            val wav = FileLayout.audioWAV(folder)
            val json = FileLayout.metaJSON(folder)
            try {
                val saved = Receipt(destination, wav.length(), wav.lastModified(), hash(wav), hash(json))
                for ((file, digest) in listOf(wav to saved.audio, json to saved.meta)) {
                    val size = file.length()
                    if (size == 0L) throw Rejected()
                    file.inputStream().use { input ->
                        var offset = 0L
                        val bytes = ByteArray(minOf(size, chunkBytes.toLong()).toInt())
                        while (offset < size) {
                            if (!allowed()) throw IOException("Archive paused")
                            val n = input.read(bytes)
                            if (n <= 0) throw IOException("Recording changed")
                            val url = server.newBuilder()
                                .addPathSegments("v1/dictations/$id/files/${file.name}/chunks")
                                .addQueryParameter("offset", offset.toString())
                                .addQueryParameter("total", size.toString())
                                .addQueryParameter("sha256", digest).build()
                            val request = Request.Builder().url(url)
                                .header("Authorization", "Bearer $token")
                                .header("X-Device", device.filter { it in ' '..'~' }.take(128))
                                .put(bytes.toRequestBody(offset = 0, byteCount = n)).build()
                            val response = http.newCall(request).awaitBody(120)
                            if (response.code == 413 || response.code == 400) throw Rejected()
                            if (response.code != 200) throw IOException("Archive HTTP ${response.code}")
                            val ack = VoiceJson.decodeFromString(Commit.serializer(), response.body)
                            offset += n
                            if (ack.received != offset || ack.sha256 != digest || ack.complete != (offset == size) ||
                                ack.folder != id || ack.name != file.name) throw IOException("Invalid archive acknowledgement")
                        }
                    }
                }
                if (folder.isDirectory) AtomicFile.write(receipt(folder),
                    VoiceJson.encodeToString(Receipt.serializer(), saved).toByteArray(), sync = true)
            } catch (_: Rejected) {
                failed++
            }
        }
        if (failed > 0) throw IOException("Some files were rejected")
        return queue.size
    }

    private class Rejected : IOException()
}
