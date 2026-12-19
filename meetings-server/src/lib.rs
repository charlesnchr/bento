//! bento-meetings: simple resumable upload server for Bento meeting recordings and transcripts.
//! See docs/MEETINGS_SYNC_PROTOCOL.md for the wire contract.

pub mod storage;

use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, put},
    Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::future::Future;
use std::sync::Arc;
use storage::{Error as StorageError, Storage, MAX_CHUNK_BYTES};

/// Limit for small JSON/control endpoints.
pub const MAX_CONTROL_BYTES: usize = 64 * 1024;
/// Limit concurrent chunk/file writes to keep peak RAM predictable under bursts.
const UPLOAD_SLOTS: usize = 4;

struct Inner {
    storage: Arc<Storage>,
    token: Vec<u8>,
    upload_slots: tokio::sync::Semaphore,
}

#[derive(Clone)]
pub struct AppState(Arc<Inner>);

impl AppState {
    pub fn new(storage: Storage, token: &str) -> Self {
        Self(Arc::new(Inner {
            storage: Arc::new(storage),
            token: token.as_bytes().to_vec(),
            upload_slots: tokio::sync::Semaphore::new(UPLOAD_SLOTS),
        }))
    }

    fn check_token(&self, candidate: &[u8]) -> bool {
        constant_time_eq(&self.0.token, candidate)
    }

    async fn with_storage<T, F>(&self, f: F) -> Result<T, StorageError>
    where
        T: Send + 'static,
        F: FnOnce(&Storage) -> Result<T, StorageError> + Send + 'static,
    {
        let storage = self.0.storage.clone();
        tokio::task::spawn_blocking(move || f(&storage))
            .await
            .unwrap_or_else(|e| Err(StorageError::Io(std::io::Error::other(e.to_string()))))
    }
}

/// Constant-time comparison (only length is observable).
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

pub fn log(msg: &str) {
    eprintln!("{msg}");
}

fn json_response(status: StatusCode, v: Value) -> Response {
    (status, [(header::CONTENT_TYPE, HeaderValue::from_static("application/json"))], v.to_string())
        .into_response()
}

fn error_response(e: StorageError) -> Response {
    match e {
        StorageError::BadRequest(m) => json_response(StatusCode::BAD_REQUEST, json!({"error": m})),
        StorageError::TooLarge(m) => json_response(StatusCode::PAYLOAD_TOO_LARGE, json!({"error": m})),
        StorageError::Conflict { message, received_bytes } => json_response(
            StatusCode::CONFLICT,
            json!({"error": message, "received_bytes": received_bytes}),
        ),
        StorageError::Io(err) => {
            log(&format!("storage error: {err}"));
            json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({"error": "storage error"}))
        }
    }
}

fn bad_request(msg: &str) -> Response {
    json_response(StatusCode::BAD_REQUEST, json!({"error": msg}))
}

/// Bearer token from `Authorization: Bearer <token>` only (never query strings).
fn request_token(req: &Request) -> Option<&[u8]> {
    let v = req.headers().get(header::AUTHORIZATION)?.as_bytes();
    if v.len() > 7 && v[..7].eq_ignore_ascii_case(b"bearer ") {
        Some(v[7..].trim_ascii())
    } else {
        None
    }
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

async fn upload_slot(State(st): State<AppState>, req: Request, next: Next) -> Response {
    let Ok(_permit) = st.0.upload_slots.acquire().await else {
        return json_response(StatusCode::SERVICE_UNAVAILABLE, json!({"error": "shutting down"}));
    };
    next.run(req).await
}

async fn health() -> Response {
    json_response(
        StatusCode::OK,
        json!({
            "ok": true,
            "service": "bento-meetings",
            "version": env!("CARGO_PKG_VERSION"),
            "max_chunk_bytes": MAX_CHUNK_BYTES,
        }),
    )
}

async fn list_meetings(State(st): State<AppState>) -> Response {
    match st.with_storage(|s| s.list_meetings()).await {
        Ok(meetings) => json_response(StatusCode::OK, json!({"meetings": meetings})),
        Err(e) => error_response(e),
    }
}

async fn get_meeting(State(st): State<AppState>, Path(folder): Path<String>) -> Response {
    match st.with_storage(move |s| s.folder_state(&folder)).await {
        Ok(Some(state)) => json_response(StatusCode::OK, serde_json::to_value(state).unwrap_or(Value::Null)),
        Ok(None) => json_response(StatusCode::NOT_FOUND, json!({"error": "not found"})),
        Err(e) => error_response(e),
    }
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

async fn put_file(
    State(st): State<AppState>,
    Path((folder, name)): Path<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(expected_sha256) = header_str(&headers, "x-content-sha256").map(str::to_string) else {
        return bad_request("missing X-Content-SHA256 header");
    };
    let device = storage::sanitize_device(header_str(&headers, "x-device"));
    let res = st
        .with_storage(move |s| s.put_file(&folder, &name, &expected_sha256, &body, device))
        .await;
    match res {
        Ok(out) => {
            log(&format!("stored {}/{} ({} bytes)", out.folder, out.name, out.total_size));
            json_response(StatusCode::OK, serde_json::to_value(out).unwrap_or(Value::Null))
        }
        Err(e) => error_response(e),
    }
}

#[derive(Deserialize)]
struct ChunkQuery {
    offset: Option<String>,
    total: Option<String>,
    sha256: Option<String>,
}

async fn put_chunk(
    State(st): State<AppState>,
    Path((folder, name)): Path<(String, String)>,
    Query(q): Query<ChunkQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let offset = match q.offset.as_deref().map(str::parse::<u64>) {
        Some(Ok(n)) => n,
        _ => return bad_request("offset query parameter must be an unsigned integer"),
    };
    let total = match q.total.as_deref().map(str::parse::<u64>) {
        Some(Ok(n)) => n,
        _ => return bad_request("total query parameter must be an unsigned integer"),
    };
    let Some(sha256) = q.sha256 else {
        return bad_request("missing sha256 query parameter");
    };
    let chunk_sha256 = header_str(&headers, "x-chunk-sha256").map(str::to_string);
    let device = storage::sanitize_device(header_str(&headers, "x-device"));

    let res = st
        .with_storage(move |s| {
            s.put_chunk(&folder, &name, offset, total, &sha256, chunk_sha256.as_deref(), &body, device)
        })
        .await;
    match res {
        Ok(out) => {
            if out.complete {
                log(&format!("stored {}/{} ({} bytes, chunked)", out.folder, out.name, out.total_size));
            }
            json_response(StatusCode::OK, serde_json::to_value(out).unwrap_or(Value::Null))
        }
        Err(e) => error_response(e),
    }
}

async fn not_found() -> Response {
    json_response(StatusCode::NOT_FOUND, json!({"error": "not found"}))
}

pub fn router(state: AppState) -> Router {
    let dictations = state.0.storage.is_dictation_archive();
    let prefix = if dictations { "/v1/dictations" } else { "/v1/meetings" };
    let uploads = Router::new()
        .route("/{folder}/files/{name}", put(put_file))
        .route("/{folder}/files/{name}/chunks", put(put_chunk))
        .layer(DefaultBodyLimit::max(MAX_CHUNK_BYTES + 1))
        .layer(middleware::from_fn_with_state(state.clone(), upload_slot));

    let mut authed = Router::new()
        .nest(prefix, uploads.route("/{folder}", get(get_meeting)));
    if !dictations {
        authed = authed.route(prefix, get(list_meetings));
    }
    let authed = authed.route_layer(middleware::from_fn_with_state(state.clone(), auth));

    Router::new()
        .route("/v1/health", get(health))
        .merge(authed)
        .fallback(not_found)
        .layer(DefaultBodyLimit::max(MAX_CONTROL_BYTES))
        .with_state(state)
}

pub async fn serve(
    listener: tokio::net::TcpListener,
    storage: Storage,
    token: &str,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    let state = AppState::new(storage, token);
    let app = router(state);
    axum::serve(listener, app).with_graceful_shutdown(shutdown).await
}
