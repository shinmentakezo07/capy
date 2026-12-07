#!/bin/sh
# Boots the Capy Dock CLI as this container's device identity, then the proxy.
#
# POSIX sh on purpose: some hosts run this file with /bin/sh even when a bash shebang is present, and dash rejects
# bash-only options such as `set -o pipefail`.
set -eu

DATA_DIR="${DATA_DIR:-/data}"
WORK_DIR="${CAPY_WORK_DIR:-$DATA_DIR/work}"
ID_FILE="$DATA_DIR/device_id"

mkdir -p "$DATA_DIR" "$WORK_DIR"

# Dock keeps its identity in $HOME/.capy, so HOME has to be the volume.
if [ "$HOME" != "$DATA_DIR" ]; then
  HOME="$DATA_DIR"
  export HOME
fi
PATH="$HOME/.capy/bin:$PATH"
export PATH

HOST="${HOST:-0.0.0.0}"
ACCOUNTS_FILE="${ACCOUNTS_FILE:-$DATA_DIR/account.json}"
CAPY_DEVICE_KIND="${CAPY_DEVICE_KIND:-linked}"
CAPY_DEVICE_ROOT="${CAPY_DEVICE_ROOT:-$WORK_DIR}"
export HOST ACCOUNTS_FILE CAPY_DEVICE_KIND CAPY_DEVICE_ROOT

log() { printf '[entry] %s\n' "$*"; }

# The image starts as root only to own the volume; dock must run as a normal user.
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR" "$WORK_DIR"
  chown -R capy:capy "$DATA_DIR" 2>/dev/null || true
  log "dropping to user capy"
  exec setpriv --reuid=capy --regid=capy --init-groups /bin/sh "$0" "$@"
fi

install_dock() {
  if [ -x "$HOME/.capy/bin/capy" ]; then
    log "dock CLI already installed"
    return 0
  fi

  log "installing the Capy Dock CLI"
  if ! curl -fsSL https://downloads.capy.ai/stable/dock/install.sh | sh; then
    log "dock install failed; the proxy will run but this container cannot be a device"
    return 0
  fi
}

start_dock() {
  if [ ! -x "$HOME/.capy/bin/capy" ]; then
    return 0
  fi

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
  attempt=0
  while [ "$attempt" -lt 60 ]; do
    CAPY_DEVICE_ID="$(discover_device_id)"
    if [ -n "$CAPY_DEVICE_ID" ]; then
      printf '%s\n' "$CAPY_DEVICE_ID" > "$ID_FILE"
      break
    fi
    attempt=$((attempt + 1))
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
