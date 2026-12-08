#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# -ne 5 ]]; then
  echo 'Usage: run-live.sh <pastel|fatex|frontier> <project> <isolated-dsh-home> <new-evidence-dir> <public-materials>' >&2
  exit 2
fi
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
project=$(realpath -- "$2")
dsh_home=$(realpath -- "$3")
evidence=$(realpath -m -- "$4")
mkdir -- "$evidence"
materials=$(realpath -- "$5")
cd -- "$project"
setsid env DSH_HOME="$dsh_home" DSH_FLEET_EVALUATION_SOCKET="$evidence/evaluation.sock" npx --yes @deepseek-ai/dsh@0.2.2-rc.5 web \
  --host 127.0.0.1 --port 0 --no-open > "$evidence/host.log" 2>&1 &
server=$!

cleanup() {
  local status=$?
  trap - EXIT
  if [[ ! -e "$evidence/host-stop-requested" ]]; then
    kill -s INT -- "-$server" 2>/dev/null || true
  fi
  for (( attempt=0; attempt<30; attempt++ )); do
    if ! kill -0 -- "-$server" 2>/dev/null; then break; fi
    sleep 1
  done
  if kill -0 -- "-$server" 2>/dev/null; then
    printf 'DSH process group %s did not stop gracefully\n' "$server" >&2
    kill -s TERM -- "-$server" 2>/dev/null || true
    status=1
  fi
  wait "$server" 2>/dev/null || true
  if node "$scripts/review.mjs" "$project" "$dsh_home" "$evidence"; then
    node "$scripts/score-final.mjs" "$project" "$evidence" > "$evidence/final.log" 2>&1 || status=1
  else
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
node "$scripts/run.mjs" "$1" "$project" "$evidence" "$materials" "$server"
