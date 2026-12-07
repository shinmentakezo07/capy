# Boots the Capy Dock CLI as this container's device identity, then the proxy.
# Everything that must survive a redeploy lives on $DATA_DIR (mount a volume there).
set -euo pipefail

DATA_DIR="${DATA_DIR:-/data}"
WORK_DIR="${CAPY_WORK_DIR:-$DATA_DIR/work}"
ID_FILE="$DATA_DIR/device_id"

mkdir -p "$DATA_DIR" "$WORK_DIR"

# Dock keeps its identity in $HOME/.capy, so HOME has to be the volume.
if [ "$HOME" != "$DATA_DIR" ]; then
  export HOME="$DATA_DIR"
fi
export PATH="$HOME/.capy/bin:$PATH"

export HOST="${HOST:-0.0.0.0}"
export ACCOUNTS_FILE="${ACCOUNTS_FILE:-$DATA_DIR/account.json}"
export CAPY_DEVICE_KIND="${CAPY_DEVICE_KIND:-linked}"
export CAPY_DEVICE_ROOT="${CAPY_DEVICE_ROOT:-$WORK_DIR}"

log() { printf '[entry] %s\n' "$*"; }

install_dock() {
  if [ -x "$HOME/.capy/bin/capy" ]; then
    log "dock CLI already installed"
    return
  fi
  log "installing the Capy Dock CLI"
  curl -fsSL https://downloads.capy.ai/stable/dock/install.sh | sh
}

start_dock() {
  # `capy dock` refuses a first run without an interactive terminal, so give it a pty with script(1).
  # Its output stays in the service log for the person to approve at capy.ai/settings/devices.
  log "starting capy dock --dir $WORK_DIR (pairs on first run)"
  if command -v script >/dev/null 2>&1; then
    script -qfc "capy dock --dir $WORK_DIR" /dev/null 2>&1 | tee -a "$DATA_DIR/dock.log" &
  else
    log "script(1) is missing: dock will refuse to pair without a terminal"
    capy dock --dir "$WORK_DIR" 2>&1 | tee -a "$DATA_DIR/dock.log" &
  fi
}

discover_device_id() {
  grep -rhoE 'device_[0-9A-Za-z]{8,}' "$HOME/.capy" 2>/dev/null | head -n 1 || true
}

install_dock
start_dock

# A paired container caches its id on the volume, so later deploys start instantly.
if [ -z "${CAPY_DEVICE_ID:-}" ] && [ -s "$ID_FILE" ]; then
  CAPY_DEVICE_ID="$(tr -d '[:space:]' < "$ID_FILE")"
  log "device id from the volume: $CAPY_DEVICE_ID"
fi

if [ -z "${CAPY_DEVICE_ID:-}" ]; then
  log "waiting for pairing: approve the code printed above at https://capy.ai/settings/devices"
  for _ in $(seq 1 120); do
    CAPY_DEVICE_ID="$(discover_device_id)"
    if [ -n "$CAPY_DEVICE_ID" ]; then
      printf '%s\n' "$CAPY_DEVICE_ID" > "$ID_FILE"
      break
    fi
    sleep 10
  done
fi

if [ -n "${CAPY_DEVICE_ID:-}" ]; then
  export CAPY_DEVICE_ID
  log "device id: $CAPY_DEVICE_ID"
else
  log "no device id: pairing is not approved, so threads cannot target this container"
fi

log "starting the proxy on $HOST:${PORT:-8787}"
exec node /app/src/server.js
