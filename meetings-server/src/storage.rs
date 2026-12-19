use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

/// Largest single upload request body (16 MiB, well under Cloudflare's 100 MiB cap).
pub const MAX_CHUNK_BYTES: usize = 16 * 1024 * 1024;
/// Largest text/JSON artifact (`meeting.json`, `transcript.json`, `notes.md`).
pub const MAX_TEXT_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// Largest audio recording file (4 GiB).
pub const MAX_AUDIO_FILE_BYTES: u64 = 4 * 1024 * 1024 * 1024;

const MANIFEST_NAME: &str = ".bento-meeting-sync.json";
const STAGING_DIR: &str = ".staging";
const HASH_BUF_BYTES: usize = 256 * 1024;

#[derive(Debug)]
pub enum Error {
    BadRequest(String),
    TooLarge(String),
    Conflict { message: String, received_bytes: u64 },
    Io(io::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::BadRequest(m) | Error::TooLarge(m) => f.write_str(m),
            Error::Conflict { message, .. } => f.write_str(message),
            Error::Io(e) => write!(f, "storage I/O error: {e}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Error::Io(e)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileEntry {
    pub size: u64,
    pub sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PartialEntry {
    pub received_bytes: u64,
    pub total_size: u64,
    pub sha256: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FolderState {
    pub folder: String,
    pub files: BTreeMap<String, FileEntry>,
    pub partials: BTreeMap<String, PartialEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MeetingSummary {
    pub folder: String,
    pub files: BTreeMap<String, FileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UploadOutcome {
    pub folder: String,
    pub name: String,
    pub complete: bool,
    pub received_bytes: u64,
    pub total_size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Manifest {
    version: u32,
    files: BTreeMap<String, ManifestFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ManifestFile {
    size: u64,
    sha256: String,
    mtime_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    updated_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PartialMeta {
    total_size: u64,
    sha256: String,
    received_bytes: u64,
    updated_at: i64,
}

/// Validates a meeting folder name such as `20261205-143000-1A2B3C4D`.
pub fn valid_folder(name: &str) -> bool {
    if name.is_empty() || name.len() > 128 || name.contains("..") {
        return false;
    }
    let bytes = name.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes.iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Validates an allowed file inside a meeting folder.
pub fn valid_file_name(name: &str) -> bool {
    if matches!(name, "meeting.json" | "transcript.json" | "notes.md") {
        return true;
    }
    let Some(rest) = name.strip_prefix("part-") else {
        return false;
    };
    let Some((digits, suffix)) = rest.split_once('-') else {
        return false;
    };
    if digits.is_empty() || digits.len() > 4 || digits.starts_with('0') || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    matches!(
        suffix,
        "mic.caf"
            | "system.caf"
            | "mic.wav"
            | "system.wav"
            | "mic.flac"
            | "system.flac"
            | "mic.m4a"
            | "system.m4a"
    )
}

pub fn is_text_artifact(name: &str) -> bool {
    matches!(name, "meeting.json" | "transcript.json" | "notes.md")
}

pub fn max_file_bytes(name: &str) -> u64 {
    if is_text_artifact(name) || name == "meta.json" {
        MAX_TEXT_FILE_BYTES
    } else {
        MAX_AUDIO_FILE_BYTES
    }
}

pub fn valid_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    hex_lower(&digest)
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut f = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; HASH_BUF_BYTES];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_lower(&hasher.finalize()))
}

pub fn sanitize_device(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    let cleaned: String = s.chars().filter(|c| !c.is_control()).take(128).collect();
    let trimmed = cleaned.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

type KeyedLocks<K> = Mutex<HashMap<K, Arc<Mutex<()>>>>;

/// Filesystem-backed storage for uploaded Bento meeting folders.
pub struct Storage {
    root: PathBuf,
    dictations: bool,
    file_locks: KeyedLocks<(String, String)>,
    manifest_locks: KeyedLocks<String>,
}

impl Storage {
    pub fn open(root: &Path) -> io::Result<Self> {
        fs::create_dir_all(root)?;
        fs::create_dir_all(root.join(STAGING_DIR))?;
        Ok(Self {
            root: root.to_path_buf(),
            dictations: false,
            file_locks: Mutex::new(HashMap::new()),
            manifest_locks: Mutex::new(HashMap::new()),
        })
    }

    /// Separate listener, root and credential. Never mix dictations with meetings.
    pub fn open_dictations(root: &Path) -> io::Result<Self> {
        Ok(Self { dictations: true, ..Self::open(root)? })
    }

    pub fn is_dictation_archive(&self) -> bool {
        self.dictations
    }

    fn accepts(&self, name: &str) -> bool {
        if self.dictations {
            matches!(name, "meta.json" | "audio.wav" | "audio.caf" | "audio.flac")
        } else {
            valid_file_name(name)
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn staging_root(&self) -> PathBuf {
        self.root.join(STAGING_DIR)
    }

    fn folder_dir(&self, folder: &str) -> PathBuf {
        self.root.join(folder)
    }

    fn staging_folder_dir(&self, folder: &str) -> PathBuf {
        self.staging_root().join(folder)
    }

    fn part_path(&self, folder: &str, name: &str) -> PathBuf {
        self.staging_folder_dir(folder).join(format!("{name}.part"))
    }

    fn meta_path(&self, folder: &str, name: &str) -> PathBuf {
        self.staging_folder_dir(folder).join(format!("{name}.meta.json"))
    }

    fn manifest_path(&self, folder: &str) -> PathBuf {
        self.folder_dir(folder).join(MANIFEST_NAME)
    }

    fn file_lock(&self, folder: &str, name: &str) -> Arc<Mutex<()>> {
        let mut map = self.file_locks.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, v| Arc::strong_count(v) > 1);
        map.entry((folder.to_string(), name.to_string()))
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    fn manifest_lock(&self, folder: &str) -> Arc<Mutex<()>> {
        let mut map = self.manifest_locks.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, v| Arc::strong_count(v) > 1);
        map.entry(folder.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    fn validate_target(&self, folder: &str, name: &str) -> Result<(), Error> {
        if !valid_folder(folder) {
            return Err(Error::BadRequest("invalid meeting folder name".into()));
        }
        if !self.accepts(name) {
            return Err(Error::BadRequest(format!("unsupported meeting file name: {name}")));
        }
        Ok(())
    }

    fn read_manifest(&self, folder: &str) -> Manifest {
        let path = self.manifest_path(folder);
        let Ok(bytes) = fs::read(path) else {
            return Manifest { version: 1, files: BTreeMap::new() };
        };
        serde_json::from_slice(&bytes).unwrap_or_else(|_| Manifest { version: 1, files: BTreeMap::new() })
    }

    fn write_manifest(&self, folder: &str, manifest: &Manifest) -> io::Result<()> {
        let dir = self.folder_dir(folder);
        fs::create_dir_all(&dir)?;
        let tmp = dir.join(format!(".{MANIFEST_NAME}.tmp.{}", std::process::id()));
        let bytes = serde_json::to_vec_pretty(manifest)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        let mut f = File::create(&tmp)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
        fs::rename(tmp, self.manifest_path(folder))?;
        Ok(())
    }

    fn record_committed(&self, folder: &str, name: &str, entry: ManifestFile) -> io::Result<()> {
        let lock = self.manifest_lock(folder);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut manifest = self.read_manifest(folder);
        manifest.version = 1;
        manifest.files.insert(name.to_string(), entry);
        self.write_manifest(folder, &manifest)
    }

    /// Scans committed files in `folder`, using the manifest cache when `(size, mtime_ms)` matches
    /// and re-hashing any file whose bytes were added or modified externally.
    fn scan_files(&self, folder: &str) -> Result<BTreeMap<String, FileEntry>, Error> {
        let dir = self.folder_dir(folder);
        if !dir.is_dir() {
            return Ok(BTreeMap::new());
        }
        let lock = self.manifest_lock(folder);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut manifest = self.read_manifest(folder);
        let mut dirty = false;
        let mut seen = BTreeMap::new();

        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if !self.accepts(&name) {
                continue;
            }
            let meta = entry.metadata()?;
            if !meta.is_file() {
                continue;
            }
            let size = meta.len();
            let mtime = mtime_ms(&meta);
            let cached = manifest
                .files
                .get(&name)
                .filter(|m| m.size == size && m.mtime_ms == mtime && valid_sha256(&m.sha256))
                .cloned();
            let mf = match cached {
                Some(m) => m,
                None => {
                    let hash = sha256_file(&entry.path())?;
                    dirty = true;
                    let m = ManifestFile {
                        size,
                        sha256: hash,
                        mtime_ms: mtime,
                        updated_at: None,
                        device: None,
                    };
                    manifest.files.insert(name.clone(), m.clone());
                    m
                }
            };
            seen.insert(
                name,
                FileEntry {
                    size: mf.size,
                    sha256: mf.sha256,
                    updated_at: mf.updated_at,
                    device: mf.device,
                },
            );
        }

        let stale_keys: Vec<String> = manifest
            .files
            .keys()
            .filter(|k| !seen.contains_key(*k))
            .cloned()
            .collect();
        if !stale_keys.is_empty() {
            dirty = true;
            for k in stale_keys {
                manifest.files.remove(&k);
            }
        }
        if dirty && !seen.is_empty() {
            manifest.version = 1;
            let _ = self.write_manifest(folder, &manifest);
        }
        Ok(seen)
    }

    fn scan_partials(&self, folder: &str) -> Result<BTreeMap<String, PartialEntry>, Error> {
        let dir = self.staging_folder_dir(folder);
        if !dir.is_dir() {
            return Ok(BTreeMap::new());
        }
        let mut out = BTreeMap::new();
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let Ok(file_name) = entry.file_name().into_string() else {
                continue;
            };
            let Some(name) = file_name.strip_suffix(".meta.json") else {
                continue;
            };
            if !self.accepts(name) {
                continue;
            }
            let Ok(bytes) = fs::read(entry.path()) else {
                continue;
            };
            let Ok(meta) = serde_json::from_slice::<PartialMeta>(&bytes) else {
                continue;
            };
            let part = self.part_path(folder, name);
            let Ok(part_meta) = fs::metadata(&part) else {
                continue;
            };
            let actual = part_meta.len();
            if actual > 0 && actual == meta.received_bytes && actual < meta.total_size && valid_sha256(&meta.sha256) {
                out.insert(
                    name.to_string(),
                    PartialEntry {
                        received_bytes: actual,
                        total_size: meta.total_size,
                        sha256: meta.sha256,
                        updated_at: meta.updated_at,
                    },
                );
            }
        }
        Ok(out)
    }

    pub fn folder_state(&self, folder: &str) -> Result<Option<FolderState>, Error> {
        if !valid_folder(folder) {
            return Err(Error::BadRequest("invalid meeting folder name".into()));
        }
        let files = self.scan_files(folder)?;
        let partials = self.scan_partials(folder)?;
        if files.is_empty() && partials.is_empty() && !self.folder_dir(folder).is_dir() {
            return Ok(None);
        }
        Ok(Some(FolderState {
            folder: folder.to_string(),
            files,
            partials,
        }))
    }

    pub fn list_meetings(&self) -> Result<Vec<MeetingSummary>, Error> {
        let mut folders = Vec::new();
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if name == STAGING_DIR || !valid_folder(&name) {
                continue;
            }
            if !entry.metadata()?.is_dir() {
                continue;
            }
            folders.push(name);
        }
        // Newest-first by chronological folder prefix (YYYYMMDD-HHMMSS-...).
        folders.sort_by(|a, b| b.cmp(a));
        let mut out = Vec::with_capacity(folders.len());
        for folder in folders {
            let files = self.scan_files(&folder)?;
            out.push(MeetingSummary { folder, files });
        }
        Ok(out)
    }

    /// Atomically stores a complete file (for files <= MAX_CHUNK_BYTES).
    pub fn put_file(
        &self,
        folder: &str,
        name: &str,
        expected_sha256: &str,
        body: &[u8],
        device: Option<String>,
    ) -> Result<UploadOutcome, Error> {
        self.validate_target(folder, name)?;
        if !valid_sha256(expected_sha256) {
            return Err(Error::BadRequest(
                "X-Content-SHA256 must be 64 lowercase hex digits".into(),
            ));
        }
        if body.len() > MAX_CHUNK_BYTES {
            return Err(Error::TooLarge(format!(
                "file exceeds single-request limit ({MAX_CHUNK_BYTES} bytes); use chunked upload"
            )));
        }
        if (body.len() as u64) > max_file_bytes(name) {
            return Err(Error::TooLarge(format!(
                "{name} exceeds max size ({} bytes)",
                max_file_bytes(name)
            )));
        }
        let actual = sha256_hex(body);
        if actual != expected_sha256 {
            return Err(Error::BadRequest("SHA-256 mismatch".into()));
        }

        let lock = self.file_lock(folder, name);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        let staging_dir = self.staging_folder_dir(folder);
        fs::create_dir_all(&staging_dir)?;
        let tmp = staging_dir.join(format!("{name}.whole.tmp"));
        {
            let mut f = File::create(&tmp)?;
            f.write_all(body)?;
            f.sync_all()?;
        }

        let dest_dir = self.folder_dir(folder);
        fs::create_dir_all(&dest_dir)?;
        let dest = dest_dir.join(name);
        fs::rename(&tmp, &dest)?;

        // Clean up any abandoned chunked partial for the same file.
        // Leave empty staging directory removal to gc_staging to avoid racing sibling uploads.
        let _ = fs::remove_file(self.part_path(folder, name));
        let _ = fs::remove_file(self.meta_path(folder, name));

        let meta = fs::metadata(&dest)?;
        let size = meta.len();
        let now = now_ms();
        self.record_committed(
            folder,
            name,
            ManifestFile {
                size,
                sha256: expected_sha256.to_string(),
                mtime_ms: mtime_ms(&meta),
                updated_at: Some(now),
                device,
            },
        )?;

        Ok(UploadOutcome {
            folder: folder.to_string(),
            name: name.to_string(),
            complete: true,
            received_bytes: size,
            total_size: size,
            sha256: expected_sha256.to_string(),
        })
    }

    /// Appends one chunk of a resumable file upload and commits atomically on the final chunk.
    #[allow(clippy::too_many_arguments)]
    pub fn put_chunk(
        &self,
        folder: &str,
        name: &str,
        offset: u64,
        total_size: u64,
        expected_sha256: &str,
        chunk_sha256: Option<&str>,
        body: &[u8],
        device: Option<String>,
    ) -> Result<UploadOutcome, Error> {
        self.validate_target(folder, name)?;
        if !valid_sha256(expected_sha256) {
            return Err(Error::BadRequest("sha256 must be 64 lowercase hex digits".into()));
        }
        if let Some(ch) = chunk_sha256 {
            if !valid_sha256(ch) {
                return Err(Error::BadRequest("X-Chunk-SHA256 must be 64 lowercase hex digits".into()));
            }
            if sha256_hex(body) != ch {
                return Err(Error::BadRequest("chunk SHA-256 mismatch".into()));
            }
        }
        if total_size == 0 {
            return Err(Error::BadRequest("total must be > 0 for chunked upload".into()));
        }
        if total_size > max_file_bytes(name) {
            return Err(Error::TooLarge(format!(
                "{name} exceeds max size ({} bytes)",
                max_file_bytes(name)
            )));
        }
        if body.is_empty() {
            return Err(Error::BadRequest("chunk body must not be empty".into()));
        }
        if body.len() > MAX_CHUNK_BYTES {
            return Err(Error::TooLarge(format!(
                "chunk exceeds max chunk size ({MAX_CHUNK_BYTES} bytes)"
            )));
        }
        let end = offset
            .checked_add(body.len() as u64)
            .ok_or_else(|| Error::BadRequest("offset overflow".into()))?;
        if end > total_size {
            return Err(Error::BadRequest(format!(
                "chunk end ({end}) exceeds total size ({total_size})"
            )));
        }

        let lock = self.file_lock(folder, name);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        let staging_dir = self.staging_folder_dir(folder);
        fs::create_dir_all(&staging_dir)?;
        let part = self.part_path(folder, name);
        let meta_file = self.meta_path(folder, name);

        if offset == 0 {
            let mut f = OpenOptions::new().create(true).write(true).truncate(true).open(&part)?;
            f.write_all(body)?;
            f.flush()?;
        } else {
            let existing = fs::read(&meta_file)
                .ok()
                .and_then(|b| serde_json::from_slice::<PartialMeta>(&b).ok());
            let actual_len = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
            match existing {
                Some(m) if m.total_size == total_size && m.sha256 == expected_sha256 && actual_len == m.received_bytes => {
                    if offset != actual_len {
                        return Err(Error::Conflict {
                            message: format!("expected offset {actual_len}, got {offset}"),
                            received_bytes: actual_len,
                        });
                    }
                }
                _ => {
                    return Err(Error::Conflict {
                        message: "no matching in-progress upload; restart from offset 0".into(),
                        received_bytes: 0,
                    });
                }
            }
            let mut f = OpenOptions::new().write(true).open(&part)?;
            f.seek(SeekFrom::Start(offset))?;
            f.write_all(body)?;
            f.flush()?;
        }

        let now = now_ms();
        if end < total_size {
            let meta = PartialMeta {
                total_size,
                sha256: expected_sha256.to_string(),
                received_bytes: end,
                updated_at: now,
            };
            write_json_atomic(&meta_file, &meta)?;
            return Ok(UploadOutcome {
                folder: folder.to_string(),
                name: name.to_string(),
                complete: false,
                received_bytes: end,
                total_size,
                sha256: expected_sha256.to_string(),
            });
        }

        // Final chunk arrived: verify full-file SHA-256 before committing atomically.
        // Never persist received_bytes == total_size into .meta.json so a crash before
        // commit never advertises an uncommitted file as fully received.
        let actual_hash = sha256_file(&part)?;
        if actual_hash != expected_sha256 {
            let _ = fs::remove_file(&part);
            let _ = fs::remove_file(&meta_file);
            return Err(Error::Conflict {
                message: "assembled file SHA-256 mismatch; partial upload discarded, restart from offset 0".into(),
                received_bytes: 0,
            });
        }
        {
            let f = File::open(&part)?;
            f.sync_all()?;
        }

        let dest_dir = self.folder_dir(folder);
        fs::create_dir_all(&dest_dir)?;
        let dest = dest_dir.join(name);
        fs::rename(&part, &dest)?;
        let _ = fs::remove_file(&meta_file);

        let dest_meta = fs::metadata(&dest)?;
        let size = dest_meta.len();
        self.record_committed(
            folder,
            name,
            ManifestFile {
                size,
                sha256: expected_sha256.to_string(),
                mtime_ms: mtime_ms(&dest_meta),
                updated_at: Some(now),
                device,
            },
        )?;

        Ok(UploadOutcome {
            folder: folder.to_string(),
            name: name.to_string(),
            complete: true,
            received_bytes: size,
            total_size: size,
            sha256: expected_sha256.to_string(),
        })
    }

    /// Removes abandoned staging files whose last modification is before `cutoff_ms`.
    pub fn gc_staging(&self, cutoff_ms: i64) -> io::Result<(usize, u64)> {
        let staging = self.staging_root();
        if !staging.is_dir() {
            return Ok((0, 0));
        }
        let mut removed = 0usize;
        let mut bytes = 0u64;
        for folder_entry in fs::read_dir(&staging)? {
            let folder_entry = folder_entry?;
            let path = folder_entry.path();
            if !path.is_dir() {
                continue;
            }
            let Ok(folder) = folder_entry.file_name().into_string() else {
                continue;
            };
            for file_entry in fs::read_dir(&path)? {
                let file_entry = file_entry?;
                let fpath = file_entry.path();
                let Ok(meta) = file_entry.metadata() else {
                    continue;
                };
                if !meta.is_file() {
                    continue;
                }
                if mtime_ms(&meta) < cutoff_ms {
                    let len = meta.len();
                    if fs::remove_file(&fpath).is_ok() {
                        removed += 1;
                        bytes += len;
                    }
                }
            }
            self.cleanup_empty_staging_folder(&folder);
        }
        Ok((removed, bytes))
    }

    fn cleanup_empty_staging_folder(&self, folder: &str) {
        let dir = self.staging_folder_dir(folder);
        let _ = fs::remove_dir(dir);
    }
}

fn write_json_atomic<T: Serialize>(dest: &Path, value: &T) -> io::Result<()> {
    let parent = dest.parent().ok_or_else(|| io::Error::other("missing parent dir"))?;
    let name = dest
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| io::Error::other("invalid file name"))?;
    let tmp = parent.join(format!(".{name}.tmp.{}", std::process::id()));
    let bytes = serde_json::to_vec(value).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let mut f = File::create(&tmp)?;
    f.write_all(&bytes)?;
    f.sync_all()?;
    fs::rename(tmp, dest)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_folders_and_file_names() {
        assert!(valid_folder("20261205-143000-1A2B3C4D"));
        assert!(valid_folder("meeting_1.test"));
        assert!(!valid_folder(""));
        assert!(!valid_folder(".hidden"));
        assert!(!valid_folder(".."));
        assert!(!valid_folder("a..b"));
        assert!(!valid_folder("a/b"));
        assert!(!valid_folder("a\\b"));
        assert!(!valid_folder("with space"));

        for ok in [
            "meeting.json",
            "transcript.json",
            "notes.md",
            "part-1-mic.caf",
            "part-12-system.caf",
            "part-1-mic.wav",
            "part-3-system.flac",
            "part-9999-mic.m4a",
        ] {
            assert!(valid_file_name(ok), "expected valid: {ok}");
        }
        for bad in [
            "",
            ".bento-meeting-sync.json",
            "../notes.md",
            "part-0-mic.caf",
            "part-01-mic.caf",
            "part-10000-mic.caf",
            "part-1-other.caf",
            "part-1-mic.mp3",
            "batch-1-0.caf",
            "notes.txt",
        ] {
            assert!(!valid_file_name(bad), "expected invalid: {bad}");
        }
    }
}
