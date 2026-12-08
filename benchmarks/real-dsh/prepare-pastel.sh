#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# -ne 2 ]]; then
  echo 'Usage: prepare-pastel.sh <new-project> <new-public-material-directory>' >&2
  exit 2
fi
project=$(realpath -m -- "$1")
materials=$(realpath -m -- "$2")
image=programbench/sharkdp_1776_pastel.b60e899
digest=sha256:e75597f4307bf02746598d2b7eb8ae136b9978f0c2551e04b065b14e9e5f9c4e
docker image inspect "$image@$digest" >/dev/null 2>&1 || docker pull "$image@$digest"
mkdir -- "$project" "$materials"
container=$(docker create --network none "$image@$digest")
trap 'docker rm "$container" >/dev/null' EXIT
for file in executable README.md LICENSE-APACHE LICENSE-MIT doc; do
  docker cp "$container:/workspace/$file" "$materials/"
done
chmod u+x "$materials/executable"
"$materials/executable" --version
mkdir -p "$project/.dsh-fleet"
cat > "$project/.dsh-fleet/checks.json" <<'JSON'
{"defaultCheck":"offline-build","checks":{"offline-build":{"command":["/bin/sh","-ec","cd solution; ./compile.sh; test -x executable; test -f executable; test ! -L executable"]}}}
JSON
git -C "$project" init -q
git -C "$project" add .
git -C "$project" -c user.name=Benchmark -c user.email=benchmark@example.invalid commit -qm 'Pin ProgramBench submission layout'
