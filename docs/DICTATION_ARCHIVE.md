# Dictation archive

Open Settings → Dictation on each device. **Upload recordings now** copies saved dictations once.
**Automatically archive dictations** starts with the same backfill and adds future recordings.
Both use the HTTPS server and token used for Android pairing (on the Mac, Notes or Todo).
Automatic upload is off by default and remembers the chosen server on this device only.
If the address changes, check the new address before turning the switch off and on again.

The archive receives the original audio, the device name and the session's `meta.json`.
Metadata can include raw and cleaned transcripts, the target app, edit history, errors,
the transcription model and audio levels. Saved failed, cancelled and silent recordings
are included. Meetings, calls, unfinished sessions and text whose recording is already
gone are excluded. Only enable this on a server you trust with this material.

The default local audio lifetime is 30 days. Explicit Mac retention choices still apply.
With automatic archiving on, pending recordings stay past the limit until the server
has acknowledged both audio and metadata. This also applies to “Never” on Mac.
Uploads retry at launch, after dictation and periodically. Android also retries as the
network returns. An unreachable server can therefore cause local disk usage to grow.
Turning automatic archiving off restores ordinary expiry. Manual uploads alone do not
extend retention. Removing local history never deletes the server copy.

## Hosting

Run a second instance of the meetings storage service with its own root and the
existing Bento sync bearer token. On the archive host with Rust and user systemd,
`scripts/deploy-dictations-server.sh` reads `~/.config/bento/sync-token`, installs
`bento-dictations.service` and stores files under `~/dictations` with private permissions.
The default listener is `127.0.0.1:8786`. For a separate host set `BENTO_DICTATIONS_ADDR`
to a private VPN IPv4 address and port. Keep the entire proxy connection local or encrypted.

On the sync host, put the following in `/etc/bento-sync/locations/dictations.conf`,
substituting the private listener if needed. The sync deployment loads this directory.
Validate with `nginx -t` and reload nginx after changes.

```nginx
location ^~ /v1/dictations/ {
    proxy_pass http://127.0.0.1:8786;
    proxy_http_version 1.1;
    proxy_request_buffering off;
    proxy_connect_timeout 5s;
    proxy_read_timeout 2m;
}
```

The service uses the [meetings upload protocol](MEETINGS_SYNC_PROTOCOL.md) under
`/v1/dictations/{folder}`, without a list endpoint. Folder names are `android-<UUID>`
or `mac-<UUID>`. Only `audio.wav`, `audio.caf`, `audio.flac` and `meta.json` are accepted.
The server verifies each file's SHA-256 before atomic replacement. Clients keep a
local receipt in the session folder and recheck the bytes at expiry. Back up the
archive separately. The service has no remote playback, deletion or restore endpoint.
