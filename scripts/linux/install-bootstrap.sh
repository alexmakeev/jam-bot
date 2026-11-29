#!/bin/bash
set -euo pipefail
umask 077
if [[ $# -ne 0 || $(id -u) = 0 ]]; then
  echo 'Run install-bootstrap.sh with no arguments as a dedicated non-root service user.' >&2
  exit 2
fi
root=$(cd "$(dirname "$0")/../.." && pwd)
base="$HOME/.jam-bot/bootstrap"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
image=${JAM_RECEIVER_IMAGE:-jam-bot-bootstrap:local}
expected=${JAM_EXPECTED_IMAGE_ID:-}
port=${JAM_BOOTSTRAP_PORT:-19739}
project=${JAM_BOOTSTRAP_PROJECT:-jam-bot-service}
docker_path=$(command -v docker)
[[ "$image" =~ ^[a-zA-Z0-9._/:-]+$ && "$project" =~ ^[a-z0-9][a-z0-9_-]*$ &&
   "$port" =~ ^[1-9][0-9]{3,4}$ && "$port" -le 65535 ]]
[[ "$docker_path" =~ ^/[a-zA-Z0-9._/+:-]+$ ]]
if [[ -e "$HOME/.jam-bot/service/service.env" || -e "$units/jam-bot-receiver.service" ||
      -e "$units/jam-bot-publisher.timer" || -e "$units/jam-bot-environments.service" ]]; then
  echo 'An installed receiver already owns this account. Use a separate account and Compose project for bootstrap.' >&2
  exit 1
fi
systemctl --user show-environment >/dev/null
if [[ $(loginctl show-user "$(id -u)" -p Linger --value) != yes ]]; then
  echo 'Enable lingering for this service user before installing.' >&2
  exit 1
fi
"$docker_path" compose version >/dev/null
if ! "$docker_path" image inspect "$image" >/dev/null 2>&1; then
  echo 'Build or load the selected receiver image before installation.' >&2
  exit 1
fi
actual=$("$docker_path" image inspect --format '{{.Id}}' "$image")
if [[ -n "$expected" && "$expected" != "$actual" ]]; then
  echo 'The receiver image differs from the expected image ID.' >&2
  exit 1
fi
volume="${project}_state"
if "$docker_path" volume inspect "$volume" >/dev/null 2>&1; then
  [[ $("$docker_path" volume inspect --format '{{index .Labels "com.docker.compose.project"}}' "$volume") == "$project" ]] || {
    echo 'The existing state volume is outside this Compose project.' >&2
    exit 1
  }
  "$docker_path" run --rm --network none --user 0:0 --mount "type=volume,src=$volume,dst=/var/lib/jam,readonly,volume-nocopy" \
    --entrypoint sh "$image" -ceu 'test -z "$(ls -A /var/lib/jam | grep -vx owner.lock || true)"' || {
    echo 'Credentialless setup requires an unused state volume.' >&2
    exit 1
  }
fi
"$root/scripts/prepare-environment-host.sh" --identity-only
mkdir -p "$base" "$units"
compose=("$docker_path" compose --env-file "$base/bootstrap.env" -f "$base/compose.bootstrap.yaml")
temporary=$(mktemp "$base/bootstrap.env.XXXXXXXX")
trap 'rm -f "$temporary"' EXIT
cat > "$temporary" <<CONFIG
COMPOSE_PROJECT_NAME=$project
JAM_RECEIVER_IMAGE=$image
JAM_VERIFIED_IMAGE_ID=$actual
JAM_HOST_PORT=$port
JAM_RUNTIME_UID=$(id -u)
JAM_RUNTIME_GID=$(id -g)
JAM_SERVER_ID=$(cat "$HOME/.jam-bot/management/server-id")
CONFIG
if [[ -e "$base/bootstrap.env" ]] && ! cmp -s "$temporary" "$base/bootstrap.env"; then
  echo 'Bootstrap identity, image or endpoint differs from the installed configuration.' >&2
  exit 1
fi
install -m 600 "$temporary" "$base/bootstrap.env"
install -m 600 "$root/compose.bootstrap.yaml" "$base/compose.bootstrap.yaml"
"${compose[@]}" config --quiet
"${compose[@]}" run --rm --no-deps --user 0:0 --entrypoint sh receiver -ceu '
  if [ "$(stat -c %u:%g /var/lib/jam)" != "$1" ]; then
    test -z "$(ls -A /var/lib/jam)" || { echo "State owner differs from the service user." >&2; exit 1; }
    chown "$1" /var/lib/jam
  fi' sh "$(id -u):$(id -g)"
cat > "$units/jam-bot-bootstrap.service" <<UNIT
[Unit]
Description=JAM-Bot credentialless setup
[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=%h/.jam-bot/bootstrap
ExecStartPre=/bin/sh -c 'test "\$\$("$docker_path" image inspect --format "{{.Id}}" "$image")" = "$actual"'
ExecStart="$docker_path" compose --env-file bootstrap.env -f compose.bootstrap.yaml up --wait --wait-timeout 90 -d
ExecStop="$docker_path" compose --env-file bootstrap.env -f compose.bootstrap.yaml stop --timeout 30
TimeoutStartSec=120
UMask=0077
[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now jam-bot-bootstrap.service
printf 'Credentialless setup is available on host loopback port %s.\n' "$port"
