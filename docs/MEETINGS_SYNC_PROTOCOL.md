# Bento meetings upload protocol (v1)

Server: `bento-meetings` (Rust, `meetings-server/`), filesystem-backed. Single user, single shared bearer token.

Unlike `bento-sync` (real-time two-way notes/todos sync), meeting upload is one-way and archive-oriented: Macs push completed meeting folders (`notes.md`, `transcript.json`, `meeting.json`, and audio recordings) to a designated server where each meeting lands as a readable folder on disk. Deleting a meeting locally or purging expired local audio never deletes the server copy.

## Storage layout

```
<root>/
  .staging/<folder>/<name>.part
  .staging/<folder>/<name>.meta.json
  <folder>/
    meeting.json
    transcript.json
    notes.md
    part-1-mic.caf
    part-1-system.caf
    .bento-meeting-sync.json
```

* `<folder>` matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` with no `..` (Bento uses `yyyyMMdd-HHmmss-<8-char UUID prefix>`).
* `<name>` must be one of `meeting.json`, `transcript.json`, `notes.md`, or `part-<N>-(mic|system).(caf|wav|flac|m4a)` (`1 <= N <= 9999`).
* Every write goes through `.staging/` and is moved atomically into `<root>/<folder>/<name>` only after its full-file SHA-256 matches.
* `<root>` is assumed to be a private local directory owned by the service user (mode `0700`, no untrusted symlinks).

## Auth

Every endpoint except `/v1/health` requires `Authorization: Bearer <token>`. Query-string tokens are not accepted. Missing or wrong tokens return HTTP 401.

## Endpoints

| Method | Path | Headers / Query | Response |
|---|---|---|---|
| GET | `/v1/health` | — (no auth) | `{"ok":true,"service":"bento-meetings","version":"0.1.0","max_chunk_bytes":16777216}` |
| GET | `/v1/meetings` | — | `{"meetings":[{"folder":"…","files":{…}}]}` (newest folder name first) |
| GET | `/v1/meetings/{folder}` | — | `{"folder":"…","files":{name:{"size":…,"sha256":"…"}},"partials":{name:{"received_bytes":…,"total_size":…,"sha256":"…","updated_at":…}}}` or 404 |
| PUT | `/v1/meetings/{folder}/files/{name}` | `X-Content-SHA256: <64 hex>`, optional `X-Device` | Whole-file upload (≤ `max_chunk_bytes`). `200 {"folder":…,"name":…,"complete":true,"received_bytes":…,"total_size":…,"sha256":…}` |
| PUT | `/v1/meetings/{folder}/files/{name}/chunks` | `?offset=<u64>&total=<u64>&sha256=<64 hex>`, optional `X-Chunk-SHA256`, `X-Device` | Chunked upload (chunk size `1..=max_chunk_bytes`). `200` with `complete: false` until `offset + len == total`, then verifies full SHA-256 and commits atomically (`complete: true`). `409 {"error":…,"received_bytes":<u64>}` if offset does not match staging state or if final assembled SHA-256 fails (`received_bytes: 0`, staging discarded). |

### Limits

* `max_chunk_bytes`: 16 MiB (keeps every request comfortably under reverse-proxy and Cloudflare Tunnel 100 MiB body caps).
* Text artifacts (`meeting.json`, `transcript.json`, `notes.md`): max 64 MiB.
* Audio recordings (`part-*`): max 4 GiB.

## Client config (macOS)

Config section `meetings.sync` in `~/.config/bento/config.json` (same shape as `notes.sync` and `todo.sync`; off by default):

```json
"meetings": {
  "sync": {
    "enabled": true,
    "server": "https://meetings.example.com",
    "tokenFile": "~/.config/bento/meetings-token"
  }
}
```

## Client behaviour

* Only uploads meetings with `status == .complete` (never in-flight recordings; `.interrupted` meetings are recovered to `.complete` on launch before uploading).
* Permanent 4xx rejections on a single file (such as 413) are recorded per file so they do not block other meetings in the queue.
* Uploads small text files (`meeting.json`, `transcript.json`, `notes.md`) before audio recordings, so readable notes reach the server within seconds even when recordings are large.
* Checks `GET /v1/meetings/{folder}` before uploading: skips files whose `(size, sha256)` already match the server, and resumes interrupted large files from `partials[name].received_bytes`.
* Streams SHA-256 and upload chunks directly from disk without buffering whole recordings in memory.
* Re-uploads modified files (for example, `meeting.json` and `notes.md` after renaming a meeting or retrying failed transcription spans) while skipping unchanged audio files.
* Retries automatically with exponential backoff, on network recovery, on Mac wake, and when manually triggered via **Sync Now**.
