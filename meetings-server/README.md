# bento-meetings

Simple, one-way upload server for Bento meeting recordings and transcripts. Rust (`tokio` + `axum` + `sha2`), filesystem-backed (no database): uploaded meetings land directly as readable folders on disk.

See **[docs/MEETINGS_SYNC_PROTOCOL.md](../docs/MEETINGS_SYNC_PROTOCOL.md)** for the wire contract.

## Layout on disk

Each meeting uploads to `<BENTO_MEETINGS_DIR>/<folder>/`, matching Bento's local folder layout:

```
~/meetings/20261205-143000-1A2B3C4D/
  meeting.json
  transcript.json
  notes.md
  part-1-mic.caf
  part-1-system.caf
  .bento-meeting-sync.json
```

In-progress uploads live under `<BENTO_MEETINGS_DIR>/.staging/` and are moved atomically into the meeting folder only after full-file SHA-256 verification.

## Build & test

```sh
cd meetings-server
cargo test
BENTO_MEETINGS_TOKEN=devtoken-0123456789 BENTO_MEETINGS_DIR=/tmp/meetings cargo run
```

Environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `BENTO_MEETINGS_TOKEN` | — | Bearer token (at least 16 printable ASCII chars, no spaces) |
| `BENTO_MEETINGS_TOKEN_FILE` | — | Path to token file (falls back to `$CREDENTIALS_DIRECTORY/token`) |
| `BENTO_MEETINGS_DIR` | `./meetings` | Target directory where meeting folders land |
| `BENTO_MEETINGS_ADDR` | `127.0.0.1:8785` | Listen address |

## Deploy on homelab

```sh
scripts/deploy-meetings-server.sh
```

This tests and builds `bento-meetings`, installs `~/.local/bin/bento-meetings`, generates `~/.config/bento/meetings-token` (0600) if missing, creates `~/meetings/`, installs `~/.config/systemd/user/bento-meetings.service`, restarts it, and checks `http://127.0.0.1:8785/v1/health`.

## CLI helper

```sh
meetings-server/scripts/meetingsctl.py --server https://<host> health
meetings-server/scripts/meetingsctl.py --server https://<host> list
meetings-server/scripts/meetingsctl.py --server https://<host> upload ~/path/to/20261205-143000-1A2B3C4D
```
