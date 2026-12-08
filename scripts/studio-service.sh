#!/usr/bin/env bash
# Runs the unified Asset Studio Hub as a systemd user service listening on the LAN.
#
#   scripts/studio-service.sh install [--port 7860] [--host 0.0.0.0] [--hub FILE]
#       Builds and stages `studio` to ~/.local/share/asset-studio/studio, links
#       ~/.local/bin/studio, writes ~/.config/systemd/user/asset-studio-hub.service,
#       and enables/starts it.
#   scripts/studio-service.sh restart   Rebuilds the web UI + Go binary, re-stages, and restarts.
#   scripts/studio-service.sh status    Shows systemd unit status and recent logs.
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
unit=asset-studio-hub.service
stage_dir=${XDG_DATA_HOME:-$HOME/.local/share}/asset-studio
config_dir=${XDG_CONFIG_HOME:-$HOME/.config}/asset-studio
hub_file="$config_dir/hub.json"
packs_dir="$repo/packages/parahuman-data/packs"

build_and_stage() {
  mkdir -p "$stage_dir" "$HOME/.local/bin"
  if [[ ! -f "$repo/internal/server/webdist/app.js" ]]; then
    (cd "$repo" && pnpm build)
  fi
  (cd "$repo" && go build -ldflags "-X main.defaultRepoRoot=$repo" -o "$stage_dir/studio.new" ./cmd/studio)
  mv -f "$stage_dir/studio.new" "$stage_dir/studio"
  chmod +x "$stage_dir/studio"
  printf '%s\n' "$repo" > "$stage_dir/repo-root"
  ln -sf "$stage_dir/studio" "$HOME/.local/bin/studio"
}

case "${1:-}" in
  install)
    shift
    port=7860
    host=0.0.0.0
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --port) port=$2; shift 2 ;;
        --host) host=$2; shift 2 ;;
        --hub)  hub_file=$2; shift 2 ;;
        *) echo "Unknown option '$1'." >&2; exit 2 ;;
      esac
    done

    if [[ ! -f "$hub_file" ]]; then
      echo "Hub config not found at $hub_file" >&2
      exit 1
    fi

    build_and_stage
    lan_ip=$(hostname -I | awk '{print $1}')
    mkdir -p "$HOME/.config/systemd/user"
    cat > "$HOME/.config/systemd/user/$unit" <<EOF
[Unit]
Description=Asset Studio Unified Hub (LAN)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment=ASSET_STUDIO_ROOT=$repo
Environment=ASSET_STUDIO_PUBLIC_URL=http://${lan_ip:-127.0.0.1}:$port
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
WorkingDirectory=$repo
ExecStart=$stage_dir/studio serve --hub $hub_file --host $host --port $port --public-url http://${lan_ip:-127.0.0.1}:$port --parahuman-packs $packs_dir
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now "$unit"
    echo "Installed and started $unit"
    echo "  Local: http://127.0.0.1:$port/"
    echo "  LAN:   http://${lan_ip:-127.0.0.1}:$port/"
    ;;
  restart)
    (cd "$repo" && pnpm build)
    build_and_stage
    systemctl --user restart "$unit"
    systemctl --user --no-pager status "$unit" | head -n 15 || true
    ;;
  status)
    systemctl --user --no-pager status "$unit" || true
    ;;
  *)
    sed -n '2,12p' "$0"
    exit 2
    ;;
esac
