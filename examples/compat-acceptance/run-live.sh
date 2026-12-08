#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# -ne 5 ]]; then
  echo 'Usage: bash run-live.sh <project> <dsh-home> <host-log> <workload> <fleet|native>' >&2
  exit 2
fi

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
project=$(realpath -- "$1")
dsh_home=$(realpath -- "$2")
host_log=$(realpath -m -- "$3")
cd -- "$project"
setsid env DSH_HOME="$dsh_home" npx --yes @deepseek-ai/dsh@0.2.2-rc.5 web \
  --host 127.0.0.1 --port 0 --no-open > "$host_log" 2>&1 &
server=$!

cleanup() {
  kill -s INT -- "-$server" 2>/dev/null || true
  wait "$server" 2>/dev/null || true
  node --input-type=module - "$project" "$host_log" <<'JS'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'

const [root, log] = process.argv.slice(2)
const state = join(root, '.git', 'dsh-fleet')
const files = existsSync(state) ? readdirSync(state).flatMap(id => readdirSync(join(state, id))) : []
const temporaryWorktrees = files.filter(name => /^(wt-|candidate-|repo-)/.test(name))
const persisted = files.filter(name => /^(team\.git|state\.sqlite|logs)$/.test(name))
const port = Number(readFileSync(log, 'utf8').match(/dsh web: http:\/\/127\.0\.0\.1:(\d+)/)?.[1])
const listenerClosed = port ? await new Promise(resolve => {
  const socket = connect(port, '127.0.0.1')
  socket.once('error', error => resolve(error.code === 'ECONNREFUSED'))
  socket.once('connect', () => { socket.destroy(); resolve(false) })
  socket.setTimeout(2000, () => { socket.destroy(); resolve(false) })
}) : false
writeFileSync(`${root}.cleanup.json`, JSON.stringify({ listenerClosed, temporaryWorktrees, persisted }) + '\n')
if (!listenerClosed || temporaryWorktrees.length) process.exitCode = 1
JS
}
trap cleanup EXIT
node "$scripts/run.mjs" "$project" "$dsh_home" "$host_log" "$4" "$5"
