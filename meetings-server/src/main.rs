use bento_meetings::storage::{now_ms, Storage};
use std::path::PathBuf;
use std::process::ExitCode;

const USAGE: &str = "\
bento-meetings — resumable upload server for Bento meeting recordings and transcripts

USAGE:
  bento-meetings [serve]                 run the server
  bento-meetings gc-staging [--days N]   delete abandoned partial uploads older than N days (default 7)
  bento-meetings --version

ENV:
  BENTO_MEETINGS_TOKEN       bearer token (or BENTO_MEETINGS_TOKEN_FILE=<path>, or
                             $CREDENTIALS_DIRECTORY/token)
  BENTO_MEETINGS_DIR         directory where meeting folders land (default ./meetings)
  BENTO_DICTATIONS_ONLY     set to 1 for a separate dictation archive instance
  BENTO_MEETINGS_ADDR        listen address (default 127.0.0.1:8785)
";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let res = match args.first().map(String::as_str) {
        None | Some("serve") => serve(),
        Some("gc-staging") => gc_staging(&args[1..]),
        Some("-V" | "--version" | "version") => {
            println!("bento-meetings {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        Some("-h" | "--help" | "help") => {
            print!("{USAGE}");
            Ok(())
        }
        Some(other) => Err(format!("unknown command {other:?}\n\n{USAGE}")),
    };
    match res {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("bento-meetings: {e}");
            ExitCode::FAILURE
        }
    }
}

fn meetings_dir() -> PathBuf {
    std::env::var_os("BENTO_MEETINGS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("meetings"))
}

fn load_token() -> Result<String, String> {
    let token = match std::env::var("BENTO_MEETINGS_TOKEN") {
        Ok(t) if !t.trim().is_empty() => t,
        _ => {
            let path = std::env::var_os("BENTO_MEETINGS_TOKEN_FILE")
                .map(PathBuf::from)
                .or_else(|| std::env::var_os("CREDENTIALS_DIRECTORY").map(|d| PathBuf::from(d).join("token")));
            let Some(p) = path else {
                return Err("set BENTO_MEETINGS_TOKEN or BENTO_MEETINGS_TOKEN_FILE".into());
            };
            std::fs::read_to_string(&p).map_err(|e| format!("reading token file {}: {e}", p.display()))?
        }
    };
    let token = token.trim().to_string();
    if token.len() < 16 {
        return Err("token must be at least 16 characters".into());
    }
    if !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("token must be printable ASCII without spaces".into());
    }
    Ok(token)
}

fn open_storage(dir: &std::path::Path) -> Result<Storage, String> {
    let storage = if std::env::var("BENTO_DICTATIONS_ONLY").as_deref() == Ok("1") {
        Storage::open_dictations(dir)
    } else {
        Storage::open(dir)
    };
    storage.map_err(|e| format!("opening {}: {e}", dir.display()))
}

fn serve() -> Result<(), String> {
    let token = load_token()?;
    let dir = meetings_dir();
    let addr = std::env::var("BENTO_MEETINGS_ADDR").unwrap_or_else(|_| "127.0.0.1:8785".into());
    let storage = open_storage(&dir)?;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(8)
        .build()
        .map_err(|e| e.to_string())?;
    rt.block_on(async move {
        let listener = tokio::net::TcpListener::bind(&addr)
            .await
            .map_err(|e| format!("bind {addr}: {e}"))?;
        bento_meetings::log(&format!(
            "bento-meetings {} listening on {addr}, dir {}",
            env!("CARGO_PKG_VERSION"),
            dir.display()
        ));
        bento_meetings::serve(listener, storage, &token, shutdown_signal())
            .await
            .map_err(|e| e.to_string())?;
        bento_meetings::log("bento-meetings stopped");
        Ok(())
    })
}

async fn shutdown_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
    let mut int = signal(SignalKind::interrupt()).expect("SIGINT handler");
    tokio::select! {
        _ = term.recv() => {}
        _ = int.recv() => {}
    }
    bento_meetings::log("shutdown signal received");
}

fn gc_staging(args: &[String]) -> Result<(), String> {
    let days: i64 = match args {
        [] => 7,
        [flag, n] if flag == "--days" => n.parse().ok().filter(|&d| d >= 1).ok_or("--days needs a number >= 1")?,
        _ => return Err("usage: bento-meetings gc-staging [--days N]".into()),
    };
    let dir = meetings_dir();
    let storage = open_storage(&dir)?;
    let cutoff = now_ms() - days * 86_400_000;
    let (n, bytes) = storage.gc_staging(cutoff).map_err(|e| e.to_string())?;
    println!("removed {n} abandoned staging file(s), {bytes} bytes");
    Ok(())
}
