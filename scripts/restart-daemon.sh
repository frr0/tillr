#!/usr/bin/env bash
set -euo pipefail

DELAY="${SHELLGUI_RESTART_DELAY:-3}"
SERVICE="${SHELLGUI_DAEMON_SERVICE:-shellgui-daemon.service}"
UNIT_NAME="shellgui-daemon-restart-$$"

if ! [[ "$DELAY" =~ ^[0-9]+$ ]]; then
  echo "Invalid SHELLGUI_RESTART_DELAY: $DELAY (must be a non-negative integer)" >&2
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
