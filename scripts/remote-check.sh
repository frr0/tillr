#!/usr/bin/env bash
# Run CI checks on GitHub Actions via .github/workflows/remote-check.yml
# (reusing an active or successful pull_request run of .github/workflows/ci.yml
# for HEAD when target=auto), falling back to local execution when remote CI
# cannot be used or encounters infrastructure issues.
# Automatically pushes the current non-main/master branch to origin when the
# remote HEAD differs from local HEAD.
# Note: local node fallback runs `npm run build && npm test` (without the CI
# SEA binary smoke test).
#
# Usage: scripts/remote-check.sh [auto|node|desktop|tui|linux] [--local] [--no-fallback]
# Env:   TILLR_REMOTE_GRACE_SECONDS  time for a dispatched run to appear (default: 45)
#        TILLR_REMOTE_QUEUE_SECONDS  max time a run may stay queued/pending (default: 120)
#        TILLR_REMOTE_POLL_SECONDS   delay between status checks (default: 10)
#        TILLR_REMOTE_FORCE_LOCAL    set to 1 to skip remote CI (default: 0)
#        TILLR_REMOTE_NO_FALLBACK    set to 1 to fail instead of running locally (default: 0)
set -euo pipefail

workflow=remote-check.yml
ci_workflow=ci.yml
grace_seconds=${TILLR_REMOTE_GRACE_SECONDS:-45}
queue_seconds=${TILLR_REMOTE_QUEUE_SECONDS:-120}
poll_seconds=${TILLR_REMOTE_POLL_SECONDS:-10}
force_local=${TILLR_REMOTE_FORCE_LOCAL:-0}
no_fallback=${TILLR_REMOTE_NO_FALLBACK:-0}

# Keep in sync with .github/workflows/ci.yml.
SHARED_RE='^(packages/shared/|package(-lock)?\.json$|\.github/workflows/ci\.yml$|scripts/|dist-workspace\.toml$|packaging/)'
NODE_RE='^(packages/|tsconfig\.base\.json$)'
DESKTOP_RE='^desktop/'
TUI_RE='^tui/'

usage() {
  echo "usage: $0 [auto|node|desktop|tui|linux] [--local] [--no-fallback]" >&2
  exit 2
}

target=
while [ $# -gt 0 ]; do
  case "$1" in
    auto | node | desktop | tui | linux)
      [ -z "$target" ] || usage
      target=$1
      ;;
    --local)
      force_local=1
      ;;
    --no-fallback)
      no_fallback=1
      ;;
    -h | --help)
      echo "usage: $0 [auto|node|desktop|tui|linux] [--local] [--no-fallback]"
      exit 0
      ;;
    *)
      usage
      ;;
  esac
  shift
done
target=${target:-auto}

cd "$(dirname "${BASH_SOURCE[0]}")/.."

log() {
  echo "remote-check: $*" >&2
}

die() {
  log "$*"
  exit 1
}

detect_auto_targets() {
  local include_uncommitted=$1
  local base_ref=
  local merge_base=
  local files=

  if git rev-parse --verify --quiet origin/main >/dev/null; then
    base_ref=origin/main
  elif git rev-parse --verify --quiet main >/dev/null; then
    base_ref=main
  fi

  if [ -n "$base_ref" ]; then
    merge_base=$(git merge-base "$base_ref" HEAD 2>/dev/null || true)
  fi

  if [ -z "$merge_base" ]; then
    echo "node desktop tui"
    return 0
  fi

  if ! files=$(git diff --name-only "$merge_base...HEAD" 2>/dev/null); then
    echo "node desktop tui"
    return 0
  fi

  if [ "$include_uncommitted" -eq 1 ]; then
    local tracked untracked
    if ! tracked=$(git diff --name-only HEAD 2>/dev/null) ||
      ! untracked=$(git ls-files --others --exclude-standard 2>/dev/null); then
      echo "node desktop tui"
      return 0
    fi
    files=$(printf '%s\n%s\n%s\n' "$files" "$tracked" "$untracked" | sed '/^$/d' | sort -u)
  fi

  if [ -z "$files" ]; then
    return 0
  fi

  local all=false
  if grep -Eq "$SHARED_RE" <<<"$files"; then
    all=true
  fi

  local result=()
  if [ "$all" = true ] || grep -Eq "$NODE_RE" <<<"$files"; then
    result+=(node)
  fi
  if [ "$all" = true ] || grep -Eq "$DESKTOP_RE" <<<"$files"; then
    result+=(desktop)
  fi
  if [ "$all" = true ] || grep -Eq "$TUI_RE" <<<"$files"; then
    result+=(tui)
  fi

  if [ "${#result[@]}" -gt 0 ]; then
    echo "${result[*]}"
  fi
}

resolve_local_targets() {
  case "$target" in
    auto)
      detect_auto_targets 1
      ;;
    linux)
      echo "node desktop tui"
      ;;
    node | desktop | tui)
      echo "$target"
      ;;
  esac
}

run_local_target() {
  local t=$1
  log "running local $t checks..."
  case "$t" in
    node)
      npm run build && npm test
      ;;
    desktop)
      (cd desktop && cargo fmt --check && cargo clippy --all-targets --locked -- -D warnings && cargo test --locked)
      ;;
    tui)
      (cd tui && cargo fmt --check && cargo clippy --all-targets --locked -- -D warnings && cargo test --locked)
      ;;
  esac
}

run_local_checks() {
  local targets_str
  targets_str=$(resolve_local_targets)
  if [ -z "$targets_str" ]; then
    log "no matching targets for auto; skipping checks."
    exit 0
  fi
  local t
  for t in $targets_str; do
    run_local_target "$t" || exit 1
  done
  exit 0
}

fallback_local() {
  local reason=$1
  if [ "$no_fallback" = "1" ]; then
    die "$reason (local fallback disabled)."
  fi
  log "$reason; falling back to local checks."
  run_local_checks
}

list_runs() {
  local wf=$1
  gh api "repos/{owner}/{repo}/actions/workflows/$wf/runs?head_sha=$head_sha&per_page=30" \
    --jq '.workflow_runs[] | "\(.id)\t\(.head_sha)\t\(.event)\t\(.status)\t\(.conclusion // "none")\t\(.display_title)"'
}

find_reusable_pr_run() {
  local lines=$1
  local id sha event status conclusion title
  while IFS=$'\t' read -r id sha event status conclusion title; do
    [ -n "$id" ] || continue
    if [ "$sha" = "$head_sha" ] && [ "$event" = "pull_request" ]; then
      if [ "$status" != "completed" ] || [ "$conclusion" = "success" ]; then
        echo "$id"
        return 0
      fi
    fi
  done <<<"$lines"
}

find_dispatched_run() {
  local lines=$1
  local id sha event status conclusion title
  while IFS=$'\t' read -r id sha event status conclusion title; do
    [ -n "$id" ] || continue
    if [ "$sha" = "$head_sha" ] && [ "$event" = "workflow_dispatch" ] && [[ $title == *"[$request_id]"* ]]; then
      echo "$id"
      return 0
    fi
  done <<<"$lines"
}

if [ "$force_local" = "1" ]; then
  run_local_checks
fi

dirty=$(git status --porcelain 2>/dev/null) || fallback_local "failed to inspect git status"
if [ "$target" = "auto" ] && [ -z "$dirty" ]; then
  committed_targets=$(detect_auto_targets 0)
  if [ -z "$committed_targets" ]; then
    log "no matching targets for auto; skipping checks."
    exit 0
  fi
fi

branch=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)
if [ -z "$branch" ] || [ "$branch" = "main" ] || [ "$branch" = "master" ]; then
  fallback_local "remote checks require a named branch other than main/master (current: ${branch:-detached HEAD})"
fi

if [ -n "$dirty" ]; then
  fallback_local "working tree has uncommitted changes"
fi

command -v gh >/dev/null 2>&1 || fallback_local "gh CLI is not installed"
gh auth status >/dev/null 2>&1 || fallback_local "gh is not authenticated"

head_sha=$(git rev-parse HEAD 2>/dev/null) || fallback_local "cannot resolve HEAD commit"

git remote get-url origin >/dev/null 2>&1 || fallback_local "remote 'origin' is not configured"
ls_remote=$(git ls-remote --heads origin "refs/heads/$branch" 2>/dev/null) ||
  fallback_local "failed to inspect origin/$branch"
remote_sha=$(awk '{ print $1; exit }' <<<"$ls_remote")
if [ "$remote_sha" != "$head_sha" ]; then
  log "pushing $branch to origin..."
  git push -u origin "HEAD:$branch" || fallback_local "failed to push $branch to origin"
fi

run_id=
dispatched=0
if [ "$target" = "auto" ]; then
  ci_lines=$(list_runs "$ci_workflow" 2>/dev/null) ||
    fallback_local "failed to query existing $ci_workflow runs"
  run_id=$(find_reusable_pr_run "$ci_lines")
  if [ -n "$run_id" ]; then
    log "reusing pull_request CI run $run_id for $head_sha."
  fi
fi

if [ -z "$run_id" ]; then
  # Reachability probe: fall back before dispatching if runs cannot be listed.
  list_runs "$workflow" >/dev/null 2>&1 ||
    fallback_local "failed to query existing $workflow runs"

  # Unique id echoed in the run title, so parallel invocations on the same
  # commit never follow each other's run.
  request_id=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n') || request_id=
  [ -n "$request_id" ] || fallback_local "failed to generate a request id"

  log "dispatching $workflow on $branch (target=$target)..."
  gh workflow run "$workflow" --ref "$branch" -f "target=$target" -f "request_id=$request_id" ||
    fallback_local "failed to dispatch $workflow"
  dispatched=1

  grace_start=$SECONDS
  api_errors=0
  while true; do
    if current_lines=$(list_runs "$workflow" 2>/dev/null); then
      api_errors=0
      run_id=$(find_dispatched_run "$current_lines")
      [ -z "$run_id" ] || break
    else
      api_errors=$((api_errors + 1))
      if [ "$api_errors" -ge 3 ]; then
        fallback_local "GitHub API failed 3 consecutive times while waiting for dispatched run"
      fi
    fi

    if [ $((SECONDS - grace_start)) -ge "$grace_seconds" ]; then
      fallback_local "dispatched CI run did not appear within ${grace_seconds}s"
    fi
    sleep "$poll_seconds"
  done
  log "watching dispatched CI run $run_id..."
fi

api_errors=0
queue_start=
while true; do
  if info=$(gh api "repos/{owner}/{repo}/actions/runs/$run_id" --jq '"\(.status)\t\(.conclusion // "")"' 2>/dev/null); then
    api_errors=0
    IFS=$'\t' read -r status conclusion <<<"$info"
    case "$status" in
      completed)
        case "$conclusion" in
          success)
            log "CI run $run_id succeeded."
            exit 0
            ;;
          failure)
            log "CI run $run_id failed."
            gh run view "$run_id" --log-failed || true
            exit 1
            ;;
          cancelled)
            die "CI run $run_id was cancelled."
            ;;
          *)
            fallback_local "CI run $run_id ended with conclusion '${conclusion:-unknown}'"
            ;;
        esac
        ;;
      queued | waiting | pending | requested)
        [ -n "$queue_start" ] || queue_start=$SECONDS
        if [ $((SECONDS - queue_start)) -ge "$queue_seconds" ]; then
          if [ "$dispatched" -eq 1 ]; then
            gh run cancel "$run_id" >/dev/null 2>&1 || true
          fi
          fallback_local "CI run $run_id stayed $status for ${queue_seconds}s"
        fi
        ;;
      *)
        queue_start=
        ;;
    esac
  else
    api_errors=$((api_errors + 1))
    if [ "$api_errors" -ge 3 ]; then
      fallback_local "GitHub API failed 3 consecutive times while polling CI run $run_id"
    fi
  fi
  sleep "$poll_seconds"
done
