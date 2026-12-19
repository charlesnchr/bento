//! Runs the real bento-meetings server on an ephemeral port and exercises auth,
//! whole-file uploads, resumable chunked uploads, conflict recovery, and persistence.

use bento_meetings::storage::{sha256_hex, Storage, MAX_CHUNK_BYTES};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const TOKEN: &str = "meetings-test-token-0123456789abcdef";

struct Server {
    addr: SocketAddr,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<()>,
    dir: PathBuf,
}

impl Server {
    async fn start(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("bento-meetings-it-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self::start_in(dir).await
    }

    async fn start_in(dir: PathBuf) -> Self {
        let storage = Storage::open(&dir).unwrap();
        Self::with_storage(dir, storage).await
    }

    async fn with_storage(dir: PathBuf, storage: Storage) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            bento_meetings::serve(listener, storage, TOKEN, async {
                let _ = rx.await;
            })
            .await
            .unwrap();
        });
        Self { addr, stop: Some(tx), task, dir }
    }

    async fn stop(mut self) -> PathBuf {
        let _ = self.stop.take().unwrap().send(());
        tokio::time::timeout(Duration::from_secs(5), &mut self.task).await.unwrap().unwrap();
        self.dir.clone()
    }
}

async fn http(
    addr: SocketAddr,
    method: &str,
    path: &str,
    token: Option<&str>,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> (u16, Value) {
    let mut s = TcpStream::connect(addr).await.unwrap();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: test\r\n");
    if let Some(t) = token {
        req.push_str(&format!("Authorization: Bearer {t}\r\n"));
    }
    for (k, v) in extra_headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str(&format!(
        "Content-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    ));
    s.write_all(req.as_bytes()).await.unwrap();
    let _ = s.write_all(body).await;
    let mut buf = Vec::new();
    let _ = s.read_to_end(&mut buf).await;
    let text = String::from_utf8_lossy(&buf);
    let status: u16 = text.split_whitespace().nth(1).unwrap().parse().unwrap();
    let (head, raw) = text.split_once("\r\n\r\n").unwrap();
    let raw = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        dechunk(raw)
    } else {
        raw.to_string()
    };
    (status, serde_json::from_str(&raw).unwrap_or(Value::Null))
}

fn dechunk(mut s: &str) -> String {
    let mut out = String::new();
    loop {
        let (len, rest) = s.split_once("\r\n").unwrap();
        let n = usize::from_str_radix(len.trim(), 16).unwrap();
        if n == 0 {
            return out;
        }
        out.push_str(&rest[..n]);
        s = &rest[n + 2..];
    }
}

#[tokio::test]
async fn health_auth_and_validation() {
    let srv = Server::start("auth").await;
    let a = srv.addr;

    let (st, body) = http(a, "GET", "/v1/health", None, &[], b"").await;
    assert_eq!(st, 200);
    assert_eq!(body["ok"], true);
    assert_eq!(body["service"], "bento-meetings");
    assert_eq!(body["max_chunk_bytes"], MAX_CHUNK_BYTES);

    // Auth required everywhere except health; query token is NOT accepted.
    assert_eq!(http(a, "GET", "/v1/meetings", None, &[], b"").await.0, 401);
    assert_eq!(http(a, "GET", "/v1/meetings", Some("wrong-token-0123456789"), &[], b"").await.0, 401);
    assert_eq!(http(a, "GET", &format!("/v1/meetings?token={TOKEN}"), None, &[], b"").await.0, 401);
    assert_eq!(http(a, "GET", "/v1/meetings", Some(TOKEN), &[], b"").await, (200, json!({"meetings": []})));

    // Unknown folder -> 404; invalid folder/file -> 400.
    assert_eq!(http(a, "GET", "/v1/meetings/20261205-100000-ABCDEF12", Some(TOKEN), &[], b"").await.0, 404);
    assert_eq!(http(a, "GET", "/v1/meetings/.hidden", Some(TOKEN), &[], b"").await.0, 400);
    let data = b"hello";
    let h = sha256_hex(data);
    assert_eq!(
        http(
            a,
            "PUT",
            "/v1/meetings/20261205-100000-ABCDEF12/files/evil.sh",
            Some(TOKEN),
            &[("X-Content-SHA256", &h)],
            data
        )
        .await
        .0,
        400
    );
    assert_eq!(
        http(
            a,
            "PUT",
            "/v1/meetings/20261205-100000-ABCDEF12/files/notes.md",
            Some(TOKEN),
            &[("X-Content-SHA256", &sha256_hex(b"different"))],
            data
        )
        .await
        .0,
        400
    );

    let dir = srv.stop().await;
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn whole_files_chunked_resume_and_persistence() {
    let srv = Server::start("upload").await;
    let a = srv.addr;
    let folder = "20261205-143000-1A2B3C4D";

    // Upload notes.md and meeting.json as whole files.
    let notes = b"# Sprint planning\n\n## Transcript\n\nHello team.\n";
    let notes_hash = sha256_hex(notes);
    let (st, res) = http(
        a,
        "PUT",
        &format!("/v1/meetings/{folder}/files/notes.md"),
        Some(TOKEN),
        &[("X-Content-SHA256", &notes_hash), ("X-Device", "MacBook Pro")],
        notes,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(res["complete"], true);
    assert_eq!(res["sha256"], notes_hash);
    assert_eq!(std::fs::read(srv.dir.join(folder).join("notes.md")).unwrap(), notes);

    // Upload a simulated audio file across 3 chunks, testing partial inspection & 409 recovery.
    let audio: Vec<u8> = (0..150_000u32).map(|i| ((i * 31) % 251) as u8).collect();
    let audio_hash = sha256_hex(&audio);
    let total = audio.len();

    let c1 = &audio[..50_000];
    let c1_hash = sha256_hex(c1);
    let (st, res) = http(
        a,
        "PUT",
        &format!("/v1/meetings/{folder}/files/part-1-mic.caf/chunks?offset=0&total={total}&sha256={audio_hash}"),
        Some(TOKEN),
        &[("X-Chunk-SHA256", &c1_hash), ("X-Device", "MacBook Pro")],
        c1,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(res["complete"], false);
    assert_eq!(res["received_bytes"], 50_000);

    // Partial is visible in folder state; final file does not exist yet.
    assert!(!srv.dir.join(folder).join("part-1-mic.caf").exists());
    let (st, state) = http(a, "GET", &format!("/v1/meetings/{folder}"), Some(TOKEN), &[], b"").await;
    assert_eq!(st, 200);
    assert_eq!(state["files"]["notes.md"]["sha256"], notes_hash);
    assert_eq!(state["partials"]["part-1-mic.caf"]["received_bytes"], 50_000);
    assert_eq!(state["partials"]["part-1-mic.caf"]["total_size"], total);

    // Wrong offset returns 409 with exact received_bytes.
    let (st, err) = http(
        a,
        "PUT",
        &format!("/v1/meetings/{folder}/files/part-1-mic.caf/chunks?offset=60000&total={total}&sha256={audio_hash}"),
        Some(TOKEN),
        &[],
        &audio[60_000..100_000],
    )
    .await;
    assert_eq!(st, 409);
    assert_eq!(err["received_bytes"], 50_000);

    // Bad chunk checksum returns 400 and does not advance offset.
    let (st, _) = http(
        a,
        "PUT",
        &format!("/v1/meetings/{folder}/files/part-1-mic.caf/chunks?offset=50000&total={total}&sha256={audio_hash}"),
        Some(TOKEN),
        &[("X-Chunk-SHA256", &sha256_hex(b"wrong"))],
        &audio[50_000..100_000],
    )
    .await;
    assert_eq!(st, 400);

    // Upload chunks 2 and 3.
    let (st, res) = http(
        a,
        "PUT",
        &format!("/v1/meetings/{folder}/files/part-1-mic.caf/chunks?offset=50000&total={total}&sha256={audio_hash}"),
        Some(TOKEN),
        &[],
        &audio[50_000..100_000],
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(res["complete"], false);
    assert_eq!(res["received_bytes"], 100_000);

    let (st, res) = http(
        a,
        "PUT",
        &format!("/v1/meetings/{folder}/files/part-1-mic.caf/chunks?offset=100000&total={total}&sha256={audio_hash}"),
        Some(TOKEN),
        &[],
        &audio[100_000..],
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(res["complete"], true);
    assert_eq!(res["received_bytes"], total);
    assert_eq!(std::fs::read(srv.dir.join(folder).join("part-1-mic.caf")).unwrap(), audio);

    // Partial cleared; both files committed.
    let (st, state) = http(a, "GET", &format!("/v1/meetings/{folder}"), Some(TOKEN), &[], b"").await;
    assert_eq!(st, 200);
    assert_eq!(state["files"]["part-1-mic.caf"]["sha256"], audio_hash);
    assert_eq!(state["partials"], json!({}));

    // Corrupted final hash discards staging cleanly and returns 409 (received_bytes: 0) so clients can restart.
    let bad_hash = sha256_hex(b"not-the-audio");
    let (st, err) = http(
        a,
        "PUT",
        &format!("/v1/meetings/{folder}/files/part-1-system.caf/chunks?offset=0&total=10&sha256={bad_hash}"),
        Some(TOKEN),
        &[],
        b"0123456789",
    )
    .await;
    assert_eq!(st, 409);
    assert_eq!(err["received_bytes"], 0);
    assert!(!srv.dir.join(folder).join("part-1-system.caf").exists());

    // Restart server and verify state persists and lists cleanly.
    let dir = srv.stop().await;
    let srv = Server::start_in(dir).await;
    let (st, list) = http(srv.addr, "GET", "/v1/meetings", Some(TOKEN), &[], b"").await;
    assert_eq!(st, 200);
    assert_eq!(list["meetings"].as_array().unwrap().len(), 1);
    assert_eq!(list["meetings"][0]["folder"], folder);
    assert_eq!(list["meetings"][0]["files"]["part-1-mic.caf"]["sha256"], audio_hash);

    // Overwriting notes.md (e.g. after rename) updates hash without touching audio.
    let renamed = b"# Q4 Planning\n\n## Transcript\n\nHello team.\n";
    let renamed_hash = sha256_hex(renamed);
    let (st, _) = http(
        srv.addr,
        "PUT",
        &format!("/v1/meetings/{folder}/files/notes.md"),
        Some(TOKEN),
        &[("X-Content-SHA256", &renamed_hash)],
        renamed,
    )
    .await;
    assert_eq!(st, 200);
    let (st, state) = http(srv.addr, "GET", &format!("/v1/meetings/{folder}"), Some(TOKEN), &[], b"").await;
    assert_eq!(st, 200);
    assert_eq!(state["files"]["notes.md"]["sha256"], renamed_hash);
    assert_eq!(state["files"]["part-1-mic.caf"]["sha256"], audio_hash);

    // Whole file > 64 KiB (control limit) is accepted by the 16 MiB upload route limit.
    let large_whole: Vec<u8> = (0..262_144u32).map(|i| (i % 251) as u8).collect();
    let large_hash = sha256_hex(&large_whole);
    let (st, res) = http(
        srv.addr,
        "PUT",
        &format!("/v1/meetings/{folder}/files/part-2-mic.caf"),
        Some(TOKEN),
        &[("X-Content-SHA256", &large_hash)],
        &large_whole,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(res["complete"], true);
    assert_eq!(std::fs::read(srv.dir.join(folder).join("part-2-mic.caf")).unwrap(), large_whole);

    // A stranded partial with received_bytes == total_size is never advertised by scan_partials.
    let stranded_dir = srv.dir.join(".staging").join(folder);
    std::fs::create_dir_all(&stranded_dir).unwrap();
    let stranded_bytes = b"0123456789";
    let stranded_hash = sha256_hex(stranded_bytes);
    std::fs::write(stranded_dir.join("part-3-mic.caf.part"), stranded_bytes).unwrap();
    std::fs::write(
        stranded_dir.join("part-3-mic.caf.meta.json"),
        json!({"total_size": 10, "sha256": stranded_hash, "received_bytes": 10, "updated_at": 1}).to_string(),
    )
    .unwrap();
    let (st, state) = http(srv.addr, "GET", &format!("/v1/meetings/{folder}"), Some(TOKEN), &[], b"").await;
    assert_eq!(st, 200);
    assert!(state["partials"].get("part-3-mic.caf").is_none());

    let dir = srv.stop().await;
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn gc_staging_removes_only_expired_partials() {
    let dir = std::env::temp_dir().join(format!("bento-meetings-gc-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let storage = Storage::open(&dir).unwrap();

    let payload = b"0123456789abcdef";
    let hash = sha256_hex(payload);
    storage
        .put_chunk("20261205-120000-11111111", "part-1-mic.caf", 0, 16, &hash, None, &payload[..8], None)
        .unwrap();

    // Cutoff in the past removes nothing.
    let (removed, _) = storage.gc_staging(0).unwrap();
    assert_eq!(removed, 0);

    // Cutoff in the future removes both .part and .meta.json.
    let (removed, bytes) = storage.gc_staging(i64::MAX).unwrap();
    assert_eq!(removed, 2);
    assert!(bytes >= 8);
    assert!(storage.folder_state("20261205-120000-11111111").unwrap().is_none());

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn dictation_archive_isolated_and_verified() {
    let dir = std::env::temp_dir().join(format!("dictations-it-{}", std::process::id()));
    let server = Server::with_storage(dir.clone(), Storage::open_dictations(&dir).unwrap()).await;
    let addr = server.addr;
    let url = "/v1/dictations/android-session/files/audio.wav";
    let hash = sha256_hex(b"voice");
    let headers = [("X-Content-SHA256", hash.as_str())];
    assert_eq!(http(addr, "PUT", url, None, &headers, b"voice").await.0, 401);
    assert_eq!(http(addr, "GET", "/v1/meetings", Some(TOKEN), &[], b"").await.0, 404);
    let bad = url.replace("audio.wav", "notes.md");
    assert_eq!(http(addr, "PUT", &bad, Some(TOKEN), &headers, b"voice").await.0, 400);
    let chunks = format!("{url}/chunks?offset=0&total=5&sha256={hash}");
    assert_eq!(http(addr, "PUT", &chunks, Some(TOKEN), &[], b"wrong").await.0, 409);
    assert!(!dir.join("android-session/audio.wav").exists());
    assert_eq!(http(addr, "PUT", &chunks, Some(TOKEN), &[], b"voice").await.1["complete"], true);
    let meta = url.replace("audio.wav", "meta.json");
    assert_eq!(http(addr, "PUT", &meta, Some(TOKEN), &headers, b"voice").await.0, 200);
    let (_, state) = http(addr, "GET", "/v1/dictations/android-session", Some(TOKEN), &[], b"").await;
    for name in ["audio.wav", "meta.json"] {
        assert_eq!(state["files"][name]["sha256"], hash);
    }
    std::fs::remove_dir_all(server.stop().await).unwrap();
}
