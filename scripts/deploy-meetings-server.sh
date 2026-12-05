#!/usr/bin/env bash
# Build and install bento-meetings on the current Linux host (homelab) as a user
# systemd service writing into ~/meetings. Idempotent.
#
#   scripts/deploy-meetings-server.sh
#   scripts/deploy-meetings-server.sh --skip-tests
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRV="$ROOT/meetings-server"
BIN_DIR="$HOME/.local/bin"
UNIT_DIR="$HOME/.config/systemd/user"
TOKEN_FILE="$HOME/.config/bento/meetings-token"
MEETINGS_DIR="${BENTO_MEETINGS_DIR:-$HOME/meetings}"
ADDR="${BENTO_MEETINGS_ADDR:-127.0.0.1:8785}"

skip_tests=0
while [ $# -gt 0 ]; do
    case $1 in
        --skip-tests) skip_tests=1 ;;
        -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
        *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
    shift
done

say() { printf '\033[1m==> %s\033[0m\n' "$*"; }

if [ "$skip_tests" = 0 ]; then
    say "cargo test"
    cargo test --quiet --manifest-path "$SRV/Cargo.toml"
fi

say "cargo build --release"
cargo build --release --manifest-path "$SRV/Cargo.toml"

mkdir -p "$BIN_DIR" "$UNIT_DIR" "$HOME/.config/bento" "$MEETINGS_DIR"
chmod 700 "$MEETINGS_DIR"

if [ ! -s "$TOKEN_FILE" ]; then
    say "generating $TOKEN_FILE"
    (umask 077 && openssl rand -hex 32 | tr -d '\n' > "$TOKEN_FILE")
fi

say "installing binary -> $BIN_DIR/bento-meetings"
install -m 755 "$SRV/target/release/bento-meetings" "$BIN_DIR/bento-meetings.tmp"
mv -f "$BIN_DIR/bento-meetings.tmp" "$BIN_DIR/bento-meetings"

say "installing systemd user unit"
python3 - "$SRV/deploy/bento-meetings.service" "$UNIT_DIR/bento-meetings.service" "$ADDR" "$MEETINGS_DIR" <<'PY'
import sys

src, dst, addr, meetings_dir = sys.argv[1:5]

def systemd_quote(val: str) -> str:
    escaped = val.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%")
    return f'"{escaped}"'

with open(src, "r", encoding="utf-8") as f:
    lines = f.readlines()

out = []
for line in lines:
    if line.startswith("Environment=BENTO_MEETINGS_ADDR="):
        out.append(f'Environment={systemd_quote("BENTO_MEETINGS_ADDR=" + addr)}\n')
    elif line.startswith("Environment=BENTO_MEETINGS_DIR="):
        out.append(f'Environment={systemd_quote("BENTO_MEETINGS_DIR=" + meetings_dir)}\n')
    else:
        out.append(line)

with open(dst, "w", encoding="utf-8") as f:
    f.writelines(out)
PY
chmod 644 "$UNIT_DIR/bento-meetings.service"
systemctl --user daemon-reload
systemctl --user enable --now bento-meetings.service
systemctl --user restart bento-meetings.service

for _ in 1 2 3 4 5 6 7 8 9 10; do
    if health=$(curl -fsS "http://$ADDR/v1/health" 2>/dev/null); then
        say "healthy: $health"
        exit 0
    fi
    sleep 0.3
done

echo "bento-meetings did not answer on http://$ADDR/v1/health" >&2
systemctl --user status bento-meetings.service --no-pager >&2 || true
exit 1
