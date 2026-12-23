#!/usr/bin/env bash
set -euo pipefail

DELAY="${TILLR_RESTART_DELAY:-${HELM_RESTART_DELAY:-${SHELLGUI_RESTART_DELAY:-3}}}"
UNIT_NAME="tillr-daemon-restart-$$"

# Prefer the tillr unit; fall back to a legacy helm-daemon.service while it is still the installed one.
default_service() {
  local unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  if [[ -e "$unit_dir/tillr-daemon.service" ]] \
    || systemctl --user cat tillr-daemon.service >/dev/null 2>&1; then
    echo tillr-daemon.service
  elif [[ -e "$unit_dir/helm-daemon.service" ]] \
    || systemctl --user cat helm-daemon.service >/dev/null 2>&1; then
    echo helm-daemon.service
  else
    echo tillr-daemon.service
  fi
}
SERVICE="${TILLR_DAEMON_SERVICE:-${HELM_DAEMON_SERVICE:-${SHELLGUI_DAEMON_SERVICE:-$(default_service)}}}"

if ! [[ "$DELAY" =~ ^[0-9]+$ ]]; then
  echo "Invalid TILLR_RESTART_DELAY: $DELAY (must be a non-negative integer)" >&2
  exit 1
fi

if command -v systemd-run >/dev/null 2>&1; then
  systemd-run --user \
    --unit="$UNIT_NAME" \
    --on-active="${DELAY}s" \
    --collect \
    --quiet \
    systemctl --user restart "$SERVICE"
  echo "Scheduled detached restart of $SERVICE in ${DELAY}s (unit: $UNIT_NAME). Finish your reply now."
else
  nohup sh -c "sleep '$DELAY' && systemctl --user restart '$SERVICE'" >/dev/null 2>&1 </dev/null &
  echo "Scheduled background restart of $SERVICE in ${DELAY}s. Finish your reply now."
fi
