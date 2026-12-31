#!/usr/bin/env bash
# Content-addressed key of a prebuilt Rust binary, shared by
# .github/workflows/main-binaries.yml and scripts/install-prebuilt.sh.
#
# Usage: prebuilt-key.sh <desktop|tui>            print the key for HEAD
#        prebuilt-key.sh <desktop|tui> --inputs   print the build inputs
#
# A new file read from outside the crate directory must be added here and to the
# workflow's path filter.
set -euo pipefail

case "${1:-}" in
  desktop) inputs=(desktop packages/shared/src/commands.json) ;;
  tui) inputs=(tui packages/shared/src/commands.json) ;;
  *)
    echo "usage: $0 <desktop|tui> [--inputs]" >&2
    exit 2
    ;;
esac

if [ "${2:-}" = "--inputs" ]; then
  printf '%s\n' "${inputs[@]}"
  exit 0
fi

cd "$(dirname "${BASH_SOURCE[0]}")/.."
revs=()
for input in "${inputs[@]}"; do
  revs+=("HEAD:$input")
done
# rev-parse fails if any of the inputs is missing from HEAD.
hashes=$(git rev-parse "${revs[@]}")
git hash-object --stdin <<<"$hashes"
