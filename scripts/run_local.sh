#!/bin/sh
# 本地快速启动（无 Docker 时）：python3 scripts/run_local.py
set -e
exec env PROMPTER_DB="${PROMPTER_DB:-/tmp/prompter-local.sqlite3}" \
  python3 "$(dirname "$0")/../app.py"
