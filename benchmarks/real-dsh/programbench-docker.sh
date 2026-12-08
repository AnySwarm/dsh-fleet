#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
  run)
    shift
    exec docker run --label "${DSH_PROGRAMBENCH_LABEL:?}" "$@"
    ;;
  commit)
    shift
    exec docker commit --change "LABEL ${DSH_PROGRAMBENCH_LABEL:?}" "$@"
    ;;
  *) exec docker "$@" ;;
esac
