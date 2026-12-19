package com.charles.bento.ui.settings

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.charles.bento.graph
import com.charles.bento.settings.serverKey

@Composable
internal fun DictationArchiveSettings() {
    val graph = LocalContext.current.graph
    val prefs = graph.prefs
    val uploads = graph.voice.uploads
    val pinned by prefs.dictationArchive.flow.collectAsStateWithLifecycle()
    val server by prefs.server.flow.collectAsStateWithLifecycle()
    val busy by uploads.busy.collectAsStateWithLifecycle()
    val status by uploads.status.collectAsStateWithLifecycle()
    val target = serverKey(server)
    val available = target.startsWith("https://") && graph.secrets.syncToken != null
    SwitchRow("Automatically archive dictations", pinned.isNotBlank(),
        if (available) "Send all saved audio and metadata, including transcripts, to $target. Keep local audio for 30 days or until uploaded, whichever is later. Server copies stay until removed there."
        else "Pair with an HTTPS sync server to archive recordings. Local audio stays for 30 days.",
        enabled = available || pinned.isNotBlank()) {
        prefs.dictationArchive.value = if (it) target else ""
    }
    if (available) SettingsRow("Upload recordings now", status.ifBlank { "Include existing dictations on this device" },
        onClick = if (busy) null else uploads::uploadNow)
}
