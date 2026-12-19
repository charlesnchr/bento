package com.charles.bento.voice

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.charles.bento.core.sync.SyncConnection
import com.charles.bento.core.voice.history.DictationArchive
import com.charles.bento.core.voice.dictation.DictationEngine
import com.charles.bento.graph
import com.charles.bento.settings.Prefs
import com.charles.bento.settings.SecretStore
import com.charles.bento.settings.serverKey
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

class DictationUploads(
    context: Context, private val engine: DictationEngine, private val prefs: Prefs, private val secrets: SecretStore,
    private val scope: CoroutineScope,
) {
    val status = MutableStateFlow("")
    val busy = MutableStateFlow(false)
    private val worker = WorkManager.getInstance(context)
    private val archive by lazy { DictationArchive(OkHttpClient()) }
    private val requests = Channel<Unit>(Channel.CONFLATED)
    private val mutex = Mutex()

    init {
        scope.launch {
            prefs.dictationArchive.flow.collect { server ->
                val name = "dictation-archive"
                if (server.isEmpty()) worker.cancelUniqueWork(name)
                else {
                    val constraints = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
                    worker.enqueueUniquePeriodicWork(name, ExistingPeriodicWorkPolicy.KEEP,
                        PeriodicWorkRequestBuilder<DictationWorker>(6, TimeUnit.HOURS).setConstraints(constraints).build())
                    automatic()
                }
            }
        }
        scope.launch { for (request in requests) sync() }
    }

    fun automatic() {
        if (prefs.dictationArchive.value.isNotBlank()) requests.trySend(Unit)
    }

    fun uploadNow() {
        val server = serverKey(prefs.server.value)
        scope.launch { sync(server) }
    }

    fun purge() {
        engine.purgeExpiredAudio(archiveServer = prefs.dictationArchive.value.ifEmpty { null })
    }

    suspend fun sync(manual: String? = null): Boolean = withContext(Dispatchers.IO) {
        mutex.withLock {
            val destination = manual ?: prefs.dictationArchive.value
            if (destination.isBlank()) return@withLock true
            val url = SyncConnection.baseUrl(destination)
            val token = secrets.syncToken
            fun allowed() = (manual != null || prefs.dictationArchive.value == destination) &&
                serverKey(prefs.server.value) == destination && prefs.syncEnabled.value &&
                !prefs.resetPending.value && secrets.syncToken == token
            if (url == null || !url.isHttps || url.username.isNotEmpty() || url.password.isNotEmpty() ||
                url.query != null || url.fragment != null || token.isNullOrBlank() || !allowed()) {
                status.value = "Check pairing. If the server changed, turn archiving off and on again."
                return@withLock false
            }
            busy.value = true
            try {
                status.value = "Checking recordings…"
                val count = archive.sync(engine.history.recordingsRoot, url, token, prefs.deviceName.value, ::allowed) { done, total ->
                    status.value = "Archived $done of $total…"
                }
                status.value = "$count recordings archived"
                purge()
                true
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                status.value = "Upload incomplete. Check your connection and sync server."
                false
            } finally {
                busy.value = false
            }
        }
    }
}

class DictationWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork() =
        if (applicationContext.graph.voice.uploads.sync()) Result.success() else Result.retry()
}
