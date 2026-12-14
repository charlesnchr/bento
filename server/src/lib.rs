//! bento-sync: single-user realtime sync server for Bento notes (and the other
//! collections of documents, e.g. todos).
//! See docs/SYNC_PROTOCOL.md for the wire contract.

pub mod store;
mod ws;

use axum::handler::Handler;
use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::future::Future;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use store::{Change, Note, NoteIn, PutOutcome, Store, DEFAULT_COLLECTION};
use tokio::sync::{broadcast, watch};

/// Max HTTP request body / WebSocket message. Larger than the 1 MB note body
/// limit to leave room for JSON escaping; the decoded body is checked exactly.
pub const MAX_REQUEST_BYTES: usize = 3 * 1024 * 1024;
const BROADCAST_CAPACITY: usize = 256;
/// Uploads stored at once (the rest wait, their bodies unread). One 10 MB upload peaks
/// near 50 MB RSS; deploy/bento-sync.service allows 128 MB.
const BLOB_SLOTS: usize = 1;
/// Downloads are sent in chunks of this size.
const BLOB_CHUNK: usize = 256 * 1024;

/// A committed change, fanned out to every WebSocket connection.
pub(crate) struct Event {
    /// Connection id that made the change (0 = REST).
    origin: u64,
    seq: i64,
    collection: String,
    /// Pre-serialized `{"type":"note","note":…}` message.
    msg: String,
}

struct Inner {
    store: Mutex<Store>,
    events: broadcast::Sender<Arc<Event>>,
    token: Vec<u8>,
    next_conn: AtomicU64,
    active_conns: AtomicUsize,
    shutdown: watch::Receiver<bool>,
    /// An upload holds a whole image (up to 10 MB, several copies) in memory: one at a
    /// time, so a batch of uploads stays inside the service's memory limit.
    blob_slots: tokio::sync::Semaphore,
}

#[derive(Clone)]
pub struct AppState(Arc<Inner>);

impl AppState {
    pub fn new(store: Store, token: &str, shutdown: watch::Receiver<bool>) -> Self {
        let (events, _) = broadcast::channel(BROADCAST_CAPACITY);
        AppState(Arc::new(Inner {
            store: Mutex::new(store),
            events,
            token: token.as_bytes().to_vec(),
            next_conn: AtomicU64::new(1),
            active_conns: AtomicUsize::new(0),
            shutdown,
            blob_slots: tokio::sync::Semaphore::new(BLOB_SLOTS),
        }))
    }

    pub fn active_connections(&self) -> usize {
        self.0.active_conns.load(Ordering::Relaxed)
    }

    /// Run `f` against the store on the blocking pool.
    async fn with_store<T, F>(&self, f: F) -> Result<T, store::Error>
    where
        T: Send + 'static,
        F: FnOnce(&mut Store, &broadcast::Sender<Arc<Event>>) -> Result<T, store::Error> + Send + 'static,
    {
        let inner = self.0.clone();
        tokio::task::spawn_blocking(move || {
            let mut st = inner.store.lock().unwrap_or_else(|e| e.into_inner());
            f(&mut st, &inner.events)
        })
        .await
        .unwrap_or_else(|e| Err(store::Error::Internal(format!("internal error: {e}"))))
    }

    /// Apply a change and, if accepted, broadcast it. The broadcast happens while
    /// the store lock is held, so events enter the channel in seq order and a
    /// snapshot taken under the same lock never misses or reorders an event.
    pub(crate) async fn put(&self, change: Change, origin: u64) -> Result<PutOutcome, store::Error> {
        self.with_store(move |st, events| {
            let out = st.put(change)?;
            if out.accepted {
                let msg = json!({"type": "note", "note": &out.note}).to_string();
                let collection = out.note.collection.clone();
                let _ = events.send(Arc::new(Event { origin, seq: out.note.seq, collection, msg }));
            }
            Ok(out)
        })
        .await
    }

    pub(crate) async fn changes_since(
        &self,
        since: i64,
        collections: Vec<String>,
    ) -> Result<(Vec<Note>, i64), store::Error> {
        self.with_store(move |st, _| st.changes_since(since, &collections)).await
    }

    async fn get_note(&self, id: String) -> Result<Option<Note>, store::Error> {
        self.with_store(move |st, _| st.get(&id)).await
    }

    fn check_token(&self, candidate: &[u8]) -> bool {
        constant_time_eq(&self.0.token, candidate)
    }
}

/// Constant-time comparison (only the length is observable).
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn json_response(status: StatusCode, v: Value) -> Response {
    (status, [(header::CONTENT_TYPE, HeaderValue::from_static("application/json"))], v.to_string())
        .into_response()
}

fn error_response(e: store::Error) -> Response {
    let status = match &e {
        store::Error::BadRequest(_) => StatusCode::BAD_REQUEST,
        store::Error::TooLarge(_) => StatusCode::PAYLOAD_TOO_LARGE,
        store::Error::Conflict(_) => StatusCode::CONFLICT,
        store::Error::Unsupported(_) => StatusCode::UNSUPPORTED_MEDIA_TYPE,
        store::Error::Db(_) | store::Error::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    if status.is_server_error() {
        log(&format!("error: {e}"));
    }
    json_response(status, json!({"error": e.to_string()}))
}

pub fn log(msg: &str) {
    eprintln!("{msg}");
}

fn bad_request(msg: &str) -> Response {
    error_response(store::Error::BadRequest(msg.into()))
}

/// Bearer token from the Authorization header, or `?token=` for manual testing.
fn request_token(req: &Request) -> Option<&[u8]> {
    if let Some(v) = req.headers().get(header::AUTHORIZATION) {
        let v = v.as_bytes();
        if v.len() > 7 && v[..7].eq_ignore_ascii_case(b"bearer ") {
            return Some(v[7..].trim_ascii());
        }
        return None;
    }
    req.uri().query()?.split('&').find_map(|kv| kv.strip_prefix("token=")).map(str::as_bytes)
}

async fn auth(State(st): State<AppState>, req: Request, next: Next) -> Response {
    match request_token(&req) {
        Some(t) if st.check_token(t) => next.run(req).await,
        _ => {
            let mut r = json_response(StatusCode::UNAUTHORIZED, json!({"error": "unauthorized"}));
            r.headers_mut().insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
            r
        }
    }
}

async fn health(State(st): State<AppState>) -> Response {
    match st.with_store(|s, _| s.latest_seq()).await {
        // `collections`: clients of other collections must not sync with a server that would
        // file their documents under notes. `blobs`: it stores images (/v1/blobs).
        Ok(seq) => {
            json_response(StatusCode::OK, json!({"ok": true, "seq": seq, "collections": true, "blobs": true}))
        }
        Err(e) => error_response(e),
    }
}

/// Response keys: `/v1/notes…` keeps the original `notes`/`note`, `/v1/c/…` uses `docs`/`doc`.
#[derive(Clone, Copy)]
struct Keys {
    list: &'static str,
    one: &'static str,
}

const NOTE_KEYS: Keys = Keys { list: "notes", one: "note" };
const DOC_KEYS: Keys = Keys { list: "docs", one: "doc" };

#[derive(Deserialize)]
struct SinceQuery {
    since: Option<String>,
}

async fn list_notes(State(st): State<AppState>, Query(q): Query<SinceQuery>) -> Response {
    list(st, DEFAULT_COLLECTION.into(), q, NOTE_KEYS).await
}

async fn list_docs(
    State(st): State<AppState>,
    Path(collection): Path<String>,
    Query(q): Query<SinceQuery>,
) -> Response {
    if !store::valid_collection(&collection) {
        return bad_request(store::INVALID_COLLECTION);
    }
    list(st, collection, q, DOC_KEYS).await
}

async fn get_doc(
    State(st): State<AppState>,
    Path((collection, id)): Path<(String, String)>,
) -> Response {
    if !store::valid_collection(&collection) {
        return bad_request(store::INVALID_COLLECTION);
    }
    if !store::valid_id(&id) {
        return bad_request("invalid id (1-128 chars of A-Z a-z 0-9 - _ . :)");
    }
    match st.get_note(id).await {
        Ok(Some(n)) if n.collection == collection => json_response(StatusCode::OK, json!({"doc": n})),
        Ok(_) => not_found().await,
        Err(e) => error_response(e),
    }
}

async fn list(st: AppState, collection: String, q: SinceQuery, keys: Keys) -> Response {
    let since = match q.since.as_deref().map(str::parse::<i64>) {
        None => 0,
        Some(Ok(n)) => n,
        Some(Err(_)) => return bad_request("since must be an integer"),
    };
    match st.changes_since(since, vec![collection]).await {
        Ok((notes, seq)) => json_response(StatusCode::OK, json!({keys.list: notes, "seq": seq})),
        Err(e) => error_response(e),
    }
}

fn put_response(out: PutOutcome, keys: Keys) -> Response {
    json_response(StatusCode::OK, json!({keys.one: out.note, "accepted": out.accepted}))
}

async fn put_note(State(st): State<AppState>, Path(id): Path<String>, body: Bytes) -> Response {
    put(st, DEFAULT_COLLECTION, &id, &body, NOTE_KEYS).await
}

async fn put_doc(
    State(st): State<AppState>,
    Path((collection, id)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    put(st, &collection, &id, &body, DOC_KEYS).await
}

/// The body's `collection`, if any, must match the path's (400 otherwise).
async fn put(st: AppState, collection: &str, id: &str, body: &[u8], keys: Keys) -> Response {
    let input: NoteIn = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => return bad_request(&format!("invalid JSON note: {e}")),
    };
    let change = match input.into_change(Some(id), Some(collection), "rest") {
        Ok(c) => c,
        Err(e) => return error_response(e),
    };
    match st.put(change, 0).await {
        Ok(out) => put_response(out, keys),
        Err(e) => error_response(e),
    }
}

#[derive(Deserialize)]
struct DeleteQuery {
    updated_at: Option<String>,
    device: Option<String>,
}

async fn delete_note(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<DeleteQuery>,
) -> Response {
    delete(st, DEFAULT_COLLECTION, id, q, NOTE_KEYS).await
}

async fn delete_doc(
    State(st): State<AppState>,
    Path((collection, id)): Path<(String, String)>,
    Query(q): Query<DeleteQuery>,
) -> Response {
    delete(st, &collection, id, q, DOC_KEYS).await
}

async fn delete(st: AppState, collection: &str, id: String, q: DeleteQuery, keys: Keys) -> Response {
    let updated_at = match q.updated_at.as_deref().map(str::parse::<i64>) {
        None => now_ms(),
        Some(Ok(n)) => n,
        Some(Err(_)) => return bad_request("updated_at must be an integer (unix ms)"),
    };
    // Keep the stored meta on the tombstone; body is cleared. (An id stored in
    // another collection is refused by the put below.)
    let meta = match st.get_note(id.clone()).await {
        Ok(n) => n.map(|n| n.meta),
        Err(e) => return error_response(e),
    };
    let input = NoteIn {
        id: Some(id.clone()),
        body: Some(String::new()),
        updated_at: Some(updated_at),
        deleted: Some(true),
        device: q.device,
        meta,
        ..Default::default()
    };
    let change = match input.into_change(Some(&id), Some(collection), "rest") {
        Ok(c) => c,
        Err(e) => return error_response(e),
    };
    match st.put(change, 0).await {
        Ok(out) => put_response(out, keys),
        Err(e) => error_response(e),
    }
}

/// Stores an image; the path's hash must be the SHA-256 of the body. Idempotent.
async fn put_blob(State(st): State<AppState>, Path(hash): Path<String>, body: Bytes) -> Response {
    let (hash2, size) = (hash.clone(), body.len());
    // hashing 10 MB takes a while: not under the store lock, which every sync waits for
    let checked =
        tokio::task::spawn_blocking(move || store::check_blob(&hash, &body).map(|mime| (hash, body, mime)))
            .await
            .unwrap_or_else(|e| Err(store::Error::Internal(format!("internal error: {e}"))));
    let res = match checked {
        Ok((hash, body, mime)) => {
            st.with_store(move |s, _| s.put_checked_blob(&hash, mime, &body, now_ms())).await
        }
        Err(e) => Err(e),
    };
    match res {
        Ok((mime, created)) => json_response(
            StatusCode::OK,
            json!({"hash": hash2, "type": mime, "size": size, "created": created}),
        ),
        Err(e) => error_response(e),
    }
}

/// The image's bytes; a blob never changes, so clients and proxies may cache it for good.
async fn get_blob(State(st): State<AppState>, Path(hash): Path<String>) -> Response {
    if !store::valid_blob_hash(&hash) {
        return bad_request("invalid blob hash (64 lowercase hex digits of SHA-256)");
    }
    let h = hash.clone();
    match st.with_store(move |s, _| s.blob_info(&h)).await {
        Ok(Some((mime, size))) => {
            let mime =
                HeaderValue::from_str(&mime).unwrap_or(HeaderValue::from_static("application/octet-stream"));
            let etag = HeaderValue::from_str(&format!("\"{hash}\"")).expect("hex is a valid header");
            // Sent in chunks read as the client takes them, so slow readers hold one chunk
            // each, not a whole image.
            let size = size.max(0) as usize;
            let chunks = futures_util::stream::unfold(0usize, move |offset| {
                let (st, hash) = (st.clone(), hash.clone());
                async move {
                    if offset >= size {
                        return None;
                    }
                    let res = st.with_store(move |s, _| s.read_blob(&hash, offset, BLOB_CHUNK)).await;
                    let chunk = match res {
                        Ok(Some(c)) if !c.is_empty() => c,
                        Ok(_) => return Some((Err(std::io::Error::other("blob deleted")), size)),
                        Err(e) => return Some((Err(std::io::Error::other(e.to_string())), size)),
                    };
                    let next = offset + chunk.len();
                    Some((Ok::<_, std::io::Error>(Bytes::from(chunk)), next))
                }
            });
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, mime),
                    (header::CONTENT_LENGTH, HeaderValue::from(size)),
                    (header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=31536000, immutable")),
                    (header::ETAG, etag),
                    (header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")),
                ],
                axum::body::Body::from_stream(chunks),
            )
                .into_response()
        }
        Ok(None) => not_found().await,
        Err(e) => error_response(e),
    }
}

/// Most hashes one `POST /v1/blobs/missing` may ask about.
pub const MAX_MISSING_QUERY: usize = 2000;

#[derive(Deserialize)]
struct MissingQuery {
    hashes: Vec<String>,
}

/// Which of the given images the server doesn't have: clients ask on every connect and
/// upload those again (the server may have been restored from a backup without them).
async fn missing_blobs(State(st): State<AppState>, body: Bytes) -> Response {
    let q: MissingQuery = match serde_json::from_slice(&body) {
        Ok(q) => q,
        Err(e) => return bad_request(&format!("invalid JSON: {e}")),
    };
    if q.hashes.len() > MAX_MISSING_QUERY {
        return bad_request(&format!("at most {MAX_MISSING_QUERY} hashes"));
    }
    if !q.hashes.iter().all(|h| store::valid_blob_hash(h)) {
        return bad_request("invalid blob hash (64 lowercase hex digits of SHA-256)");
    }
    let res = st
        .with_store(move |s, _| {
            s.missing_blobs(&q.hashes).map(|m| m.into_iter().map(str::to_string).collect::<Vec<_>>())
        })
        .await;
    match res {
        Ok(missing) => json_response(StatusCode::OK, json!({ "missing": missing })),
        Err(e) => error_response(e),
    }
}

/// Waits for an upload slot before the request's body is read.
async fn blob_slot(State(st): State<AppState>, req: Request, next: Next) -> Response {
    let Ok(_slot) = st.0.blob_slots.acquire().await else {
        return error_response(store::Error::Internal("shutting down".into()));
    };
    next.run(req).await
}

async fn not_found() -> Response {
    json_response(StatusCode::NOT_FOUND, json!({"error": "not found"}))
}

pub fn router(state: AppState) -> Router {
    let authed = Router::new()
        .route("/v1/notes", get(list_notes))
        .route("/v1/notes/{id}", axum::routing::put(put_note).delete(delete_note))
        .route("/v1/c/{collection}", get(list_docs))
        .route("/v1/c/{collection}/{id}", get(get_doc).put(put_doc).delete(delete_doc))
        .route("/v1/blobs/missing", axum::routing::post(missing_blobs))
        .route(
            "/v1/blobs/{hash}",
            get(get_blob)
                .put(put_blob.layer(middleware::from_fn_with_state(state.clone(), blob_slot)))
                .layer(DefaultBodyLimit::max(store::MAX_BLOB_BYTES + 1)),
        )
        .route("/v1/sync", get(ws::handler))
        .route_layer(middleware::from_fn_with_state(state.clone(), auth));
    Router::new()
        .route("/v1/health", get(health))
        .merge(authed)
        .fallback(not_found)
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .with_state(state)
}

/// Serve until `shutdown` resolves, then close WebSockets (1001) and wait up to
/// 3 s for them to finish.
pub async fn serve(
    listener: tokio::net::TcpListener,
    store: Store,
    token: &str,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    let (stop_tx, stop_rx) = watch::channel(false);
    let state = AppState::new(store, token, stop_rx);
    let app = router(state.clone());
    let signal = async move {
        shutdown.await;
        let _ = stop_tx.send(true);
    };
    axum::serve(listener, app).with_graceful_shutdown(signal).await?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while state.active_connections() > 0 && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    Ok(())
}
