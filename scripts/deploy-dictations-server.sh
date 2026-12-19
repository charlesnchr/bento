#!/usr/bin/env bash
# Install the archive separately from meetings. The sync proxy and this
# listener must be on the same machine or linked by a private encrypted route.
set -euo pipefail
cd "$(dirname "$0")/../meetings-server"
addr=${BENTO_DICTATIONS_ADDR:-127.0.0.1:8786}
[[ $addr =~ ^[0-9.]+:[0-9]+$ ]] || { echo "invalid listener" >&2; exit 1; }
test -s "$HOME/.config/bento/sync-token" || { echo "Missing sync token" >&2; exit 1; }
cargo test --quiet
cargo build --release
install -d -m 700 "$HOME/dictations"
mkdir -p "$HOME/.local/bin" "$HOME/.config/systemd/user"
install -m 755 target/release/bento-meetings "$HOME/.local/bin/bento-dictations.new"
mv -f "$HOME/.local/bin/bento-dictations.new" "$HOME/.local/bin/bento-dictations"
sed "s|^Environment=BENTO_MEETINGS_ADDR=.*|Environment=BENTO_MEETINGS_ADDR=$addr|" \
  deploy/bento-dictations.service > "$HOME/.config/systemd/user/bento-dictations.service"
systemctl --user daemon-reload
systemctl --user enable bento-dictations.service
systemctl --user restart bento-dictations.service
curl -fsS --retry 5 --retry-connrefused --retry-delay 1 "http://$addr/v1/health"
