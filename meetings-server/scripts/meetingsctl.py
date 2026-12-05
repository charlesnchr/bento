#!/usr/bin/env python3
"""Minimal CLI for bento-meetings (stdlib only).

Reads token from $BENTO_MEETINGS_TOKEN or ~/.config/bento/meetings-token.
Reads server from --server, $BENTO_MEETINGS_SERVER, or ~/.config/bento/config.json (meetings.sync.server).
"""

import argparse
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

ALLOWED_RE = re.compile(
    r"^(meeting\.json|transcript\.json|notes\.md|part-[1-9][0-9]{0,3}-(mic|system)\.(caf|wav|flac|m4a))$"
)
DEFAULT_CHUNK = 8 * 1024 * 1024


def load_config_server() -> str:
    cfg_path = os.path.expanduser("~/.config/bento/config.json")
    try:
        with open(cfg_path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        return str(cfg.get("meetings", {}).get("sync", {}).get("server", "")).strip()
    except Exception:
        return ""


def load_token(token_file: str) -> str:
    env = os.environ.get("BENTO_MEETINGS_TOKEN", "").strip()
    if env:
        return env
    path = os.path.expanduser(token_file)
    with open(path, "r", encoding="utf-8") as f:
        return f.read().strip()


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse HTTP redirects so bearer tokens are never forwarded to another host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(
            req.full_url,
            code,
            f"redirect refused ({code} -> {newurl})",
            headers,
            fp,
        )


OPENER = urllib.request.build_opener(NoRedirectHandler())


def normalize_base(server: str) -> str:
    s = server.strip().rstrip("/")
    if not s:
        raise SystemExit("set --server, BENTO_MEETINGS_SERVER, or meetings.sync.server in config.json")
    if "://" not in s:
        s = "https://" + s
    parsed = urllib.parse.urlparse(s)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise SystemExit(f"invalid server URL: {s}")
    if parsed.scheme == "http" and parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
        raise SystemExit("plain http is only allowed for loopback addresses; use https://")
    return s


def request_json(method: str, url: str, token: str | None = None, data: bytes | None = None, headers: dict | None = None):
    hdrs = {"User-Agent": "meetingsctl/1"}
    if token:
        hdrs["Authorization"] = f"Bearer {token}"
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with OPENER.open(req, timeout=120) as resp:
            raw = resp.read()
            return resp.status, json.loads(raw.decode("utf-8")) if raw else {}
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {"error": e.reason or raw.decode("utf-8", errors="replace")}
        return e.code, body


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(256 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def upload_folder(base: str, token: str, folder_path: str, device: str):
    folder_path = os.path.abspath(folder_path)
    folder = os.path.basename(folder_path)
    st, health = request_json("GET", f"{base}/v1/health")
    if st != 200 or not health.get("ok"):
        raise SystemExit(f"health check failed ({st}): {health}")
    chunk_size = min(int(health.get("max_chunk_bytes", DEFAULT_CHUNK)), DEFAULT_CHUNK)

    st, remote = request_json("GET", f"{base}/v1/meetings/{urllib.parse.quote(folder, safe='')}", token=token)
    if st == 404:
        remote_files, remote_partials = {}, {}
    elif st == 200:
        remote_files = remote.get("files", {})
        remote_partials = remote.get("partials", {})
    else:
        raise SystemExit(f"GET meeting state failed ({st}): {remote}")

    entries = [n for n in sorted(os.listdir(folder_path)) if ALLOWED_RE.match(n) and os.path.isfile(os.path.join(folder_path, n))]
    text_first = [n for n in ("meeting.json", "transcript.json", "notes.md") if n in entries]
    rest = [n for n in entries if n not in text_first]
    ordered = text_first + rest

    for name in ordered:
        full = os.path.join(folder_path, name)
        size = os.path.getsize(full)
        digest = sha256_file(full)
        existing = remote_files.get(name)
        if existing and existing.get("size") == size and existing.get("sha256") == digest:
            print(f"skip  {folder}/{name} (already synced)")
            continue
        if size <= chunk_size:
            with open(full, "rb") as f:
                data = f.read()
            url = f"{base}/v1/meetings/{urllib.parse.quote(folder, safe='')}/files/{urllib.parse.quote(name, safe='')}"
            st, resp = request_json(
                "PUT",
                url,
                token=token,
                data=data,
                headers={"X-Content-SHA256": digest, "X-Device": device},
            )
            if st != 200 or resp.get("complete") is not True:
                raise SystemExit(f"upload failed for {name} ({st}): {resp}")
            print(f"sent  {folder}/{name} ({size} bytes)")
        else:
            partial = remote_partials.get(name)
            offset = 0
            if partial and partial.get("total_size") == size and partial.get("sha256") == digest:
                candidate = int(partial.get("received_bytes", 0))
                if 0 < candidate < size:
                    offset = candidate
            committed = False
            conflicts = 0
            while offset < size:
                with open(full, "rb") as f:
                    f.seek(offset)
                    chunk = f.read(chunk_size)
                if not chunk:
                    raise SystemExit(f"unexpected EOF reading {name} at offset {offset}")
                chunk_hash = hashlib.sha256(chunk).hexdigest()
                url = (
                    f"{base}/v1/meetings/{urllib.parse.quote(folder, safe='')}/files/"
                    f"{urllib.parse.quote(name, safe='')}/chunks"
                    f"?offset={offset}&total={size}&sha256={digest}"
                )
                st, resp = request_json(
                    "PUT",
                    url,
                    token=token,
                    data=chunk,
                    headers={"X-Chunk-SHA256": chunk_hash, "X-Device": device},
                )
                if st == 409 and "received_bytes" in resp:
                    conflicts += 1
                    if conflicts > 3:
                        raise SystemExit(f"chunk upload failed for {name} after 3 conflicts: {resp}")
                    server_offset = int(resp["received_bytes"])
                    offset = server_offset if server_offset < size else 0
                    if offset == 0:
                        size = os.path.getsize(full)
                        digest = sha256_file(full)
                    continue
                if st != 200:
                    raise SystemExit(f"chunk upload failed for {name}@{offset} ({st}): {resp}")
                offset = int(resp["received_bytes"])
                if resp.get("complete") is True:
                    committed = True
                    break
            if not committed:
                raise SystemExit(f"server did not confirm commit for {name}")
            print(f"sent  {folder}/{name} ({size} bytes, chunked)")


def main():
    p = argparse.ArgumentParser(description="CLI client for bento-meetings")
    p.add_argument("--server", default=os.environ.get("BENTO_MEETINGS_SERVER", "") or load_config_server())
    p.add_argument("--token-file", default="~/.config/bento/meetings-token")
    p.add_argument("--device", default=os.uname().nodename)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("health")
    sub.add_parser("list")
    s_status = sub.add_parser("status")
    s_status.add_argument("folder")
    s_up = sub.add_parser("upload")
    s_up.add_argument("folder_path")

    args = p.parse_args()
    base = normalize_base(args.server)
    if args.cmd == "health":
        st, body = request_json("GET", f"{base}/v1/health")
        print(json.dumps(body, indent=2))
        sys.exit(0 if st == 200 else 1)

    token = load_token(args.token_file)
    if args.cmd == "list":
        st, body = request_json("GET", f"{base}/v1/meetings", token=token)
        print(json.dumps(body, indent=2))
        sys.exit(0 if st == 200 else 1)
    elif args.cmd == "status":
        st, body = request_json("GET", f"{base}/v1/meetings/{urllib.parse.quote(args.folder, safe='')}", token=token)
        print(json.dumps(body, indent=2))
        sys.exit(0 if st == 200 else 1)
    elif args.cmd == "upload":
        upload_folder(base, token, args.folder_path, args.device)


if __name__ == "__main__":
    main()
