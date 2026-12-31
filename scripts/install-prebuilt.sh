#!/usr/bin/env bash
# Install the release binary or debug APK built by CI on main instead of
# building it here. The APK is always saved locally (for /api/apk) and also
# installed on the phone with `adb install -r` when a ready device is attached.
#
# Usage: install-prebuilt.sh <desktop|tui|apk>
# Env:   TILLR_BIN_DIR       destination directory of binaries (default: ~/.local/bin)
#        TILLR_APK_DIR       destination directory of cached APK (default: $XDG_CACHE_HOME/tillr or ~/.cache/tillr)
#        ANDROID_SERIAL      device for the APK, needed if several are connected
#        TILLR_POLL_SECONDS  delay between checks while CI is running (default: 15)
#        TILLR_GRACE_SECONDS time for GitHub to register a run after a merge (default: 60)
#        TILLR_WAIT_SECONDS  longest wait for CI (default: 900)
set -euo pipefail

workflow=.github/workflows/main-binaries.yml
bin_dir=${TILLR_BIN_DIR:-$HOME/.local/bin}
if [ -n "${TILLR_APK_DIR:-}" ]; then
  apk_dir=$TILLR_APK_DIR
  [[ $apk_dir == /* ]] || apk_dir="$PWD/$apk_dir"
elif [[ "${XDG_CACHE_HOME:-}" == /* ]]; then
  apk_dir="$XDG_CACHE_HOME/tillr"
else
  apk_dir="$HOME/.cache/tillr"
fi
poll=${TILLR_POLL_SECONDS:-15}
max_wait=${TILLR_WAIT_SECONDS:-900}
grace=${TILLR_GRACE_SECONDS:-60}

case "${1:-}" in
  desktop) binary=tillr prefix=tillr-desktop-linux-x86_64 local_cmd='npm run install:desktop' ;;
  tui) binary=lazytillr prefix=lazytillr-linux-x86_64 local_cmd='npm run install:tui' ;;
  apk) binary=tillr-debug.apk prefix=tillr-debug-apk local_cmd='npm run build:apk' ;;
  *)
    echo "usage: $0 <desktop|tui|apk>" >&2
    exit 2
    ;;
esac
target=$1

die() {
  echo "install-prebuilt: $*" >&2
  exit 1
}

give_up() {
  die "$* Build locally with '$local_cmd', or start the workflow with 'gh workflow run main-binaries.yml --ref main'."
}

[ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] ||
  die "prebuilt binaries exist for Linux x86_64 only. Build locally with '$local_cmd'."
command -v gh >/dev/null || die "the GitHub CLI (gh) is required. Build locally with '$local_cmd'."

# Save the APK locally either way; check adb before querying CI so explicit or
# ambiguous device selection fails fast.
install_adb=0
if [ "$target" = apk ]; then
  if [ -n "${ANDROID_SERIAL:-}" ]; then
    command -v adb >/dev/null || die "adb is required (Android platform-tools)."
    state=$(adb get-state 2>/dev/null) || state=
    [ "$state" = device ] || die "device $ANDROID_SERIAL is not ready; check 'adb devices'."
    install_adb=1
  elif command -v adb >/dev/null; then
    devices=$(adb devices) || die "'adb devices' failed."
    mapfile -t serials < <(awk '$2 == "device" { print $1 }' <<<"$devices")
    if [ "${#serials[@]}" -gt 1 ]; then
      die "expected one device, found ${#serials[@]}; set ANDROID_SERIAL."
    elif [ "${#serials[@]}" -eq 1 ]; then
      export ANDROID_SERIAL=${serials[0]}
      install_adb=1
    fi
  fi
fi

cd "$(dirname "${BASH_SOURCE[0]}")/.."

mapfile -t inputs < <(scripts/prebuilt-key.sh "$target" --inputs)
dirty=$(git status --porcelain --untracked-files=all -- "${inputs[@]}")
[ -z "$dirty" ] ||
  die "uncommitted changes in the $target inputs; commit them, or build locally with '$local_cmd'."

key=$(scripts/prebuilt-key.sh "$target") || die "cannot compute the key of HEAD."
artifact="$prefix-$key"

# Print the id of the newest trusted run that holds the artifact, if any.
# SECURITY: fork pull requests can upload artifacts under any name, so only runs
# of our own workflow on this repository's main branch are accepted.
find_run() {
  local ids id info
  ids=$(gh api --paginate "repos/{owner}/{repo}/actions/artifacts?name=$artifact&per_page=100" --jq '
    .artifacts[]
    | select(.expired == false)
    | .workflow_run
    | select(.head_branch == "main"
        and .head_repository_id != null
        and .head_repository_id == .repository_id)
    | .id') || return 1
  for id in $ids; do
    info=$(gh api "repos/{owner}/{repo}/actions/runs/$id" --jq '"\(.path) \(.event)"') || return 1
    case "$info" in
      "$workflow push" | "$workflow workflow_dispatch" | "$workflow@"*" push" | "$workflow@"*" workflow_dispatch")
        echo "$id"
        return 0
        ;;
    esac
  done
}

active_runs() {
  gh api "repos/{owner}/{repo}/actions/workflows/${workflow##*/}/runs?branch=main&per_page=30" \
    --jq '[.workflow_runs[] | select(.status != "completed")] | length'
}

SECONDS=0
while true; do
  # Count first: a run that finishes in between has already published its artifact.
  active=$(active_runs) || give_up "cannot list the $workflow runs."
  run_id=$(find_run) || give_up "cannot query the GitHub artifacts."
  [ -z "$run_id" ] || break
  [ "$active" -gt 0 ] || [ "$SECONDS" -lt "$grace" ] || give_up "no artifact $artifact and no run in progress."
  [ "$SECONDS" -lt "$max_wait" ] || give_up "timed out after ${max_wait}s waiting for $artifact."
  echo "Waiting for CI to publish $artifact..."
  sleep "$poll"
done

tmp=$(mktemp -d)
staged=
trap 'rm -rf "$tmp"; [ -z "$staged" ] || rm -f "$staged"' EXIT

gh run download "$run_id" --name "$artifact" --dir "$tmp" || give_up "download of $artifact failed."
[ -f "$tmp/$binary" ] && [ -f "$tmp/$binary.sha256" ] || die "$artifact does not contain $binary and its checksum."
read -r expected _ <"$tmp/$binary.sha256" || expected=
actual=$(sha256sum "$tmp/$binary")
[ "$expected" = "${actual%% *}" ] || die "checksum mismatch for $binary; nothing was installed."

if [ "$target" = apk ]; then
  mkdir -p "$apk_dir"
  # Stage next to the destination without -p so the cached APK gets a fresh mtime.
  staged=$(mktemp "$apk_dir/.$binary.XXXXXX")
  cp "$tmp/$binary" "$staged"
  chmod 644 "$staged"
  mv -f "$staged" "$apk_dir/$binary"
  staged=
  if [ "$install_adb" -eq 1 ]; then
    # SECURITY: never uninstall or clear data to get past an error, that would
    # delete the app's pairing and settings.
    if ! output=$(adb install -r "$apk_dir/$binary" 2>&1) || [[ $output == *"Failure ["* ]]; then
      echo "$output" >&2
      [[ $output != *INSTALL_FAILED_UPDATE_INCOMPATIBLE* ]] ||
        die "signature mismatch: the installed app was signed with another key. The phone app was not changed."
      die "adb install failed; nothing was uninstalled."
    fi
    echo "Saved $apk_dir/$binary and installed on $ANDROID_SERIAL from run $run_id ($artifact)."
  else
    echo "Saved $apk_dir/$binary from run $run_id ($artifact); skipped phone install (no ready adb device)."
  fi
  exit 0
fi

mkdir -p "$bin_dir"
# Stage next to the destination so that mv replaces the old binary atomically.
staged=$(mktemp "$bin_dir/.$binary.XXXXXX")
cp "$tmp/$binary" "$staged"
chmod 755 "$staged"
mv -f "$staged" "$bin_dir/$binary"
staged=
echo "Installed $bin_dir/$binary from run $run_id ($artifact)."
