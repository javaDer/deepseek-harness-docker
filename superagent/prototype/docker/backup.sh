#!/bin/sh
# DEPRECATED: superseded by harness/compose.superagent.yaml (image built from harness/Dockerfile.superagent). Kept for reference and for existing deployments; do not extend.
set -eu
ROOT=${1:-/data/docker/dsh-super-agents}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
DEST="$ROOT/backups/$STAMP.sqlite"
mkdir -p "$ROOT/backups"
cd "$ROOT"
docker compose exec -T dsh-superagent node --input-type=module <<'JS'
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync('/root/.dsh/state/superagent-gitlab-test/orchestrator.sqlite')
db.exec("VACUUM INTO '/tmp/dsh-superagent-backup.sqlite'")
JS
docker cp dsh-superagent-gitlab-test:/tmp/dsh-superagent-backup.sqlite "$DEST"
chmod 600 "$DEST"
# Open the copied file in the same runtime and run SQLite's integrity check before accepting it.
docker cp "$DEST" dsh-superagent-gitlab-test:/tmp/dsh-superagent-restore-check.sqlite
docker compose exec -T dsh-superagent node --input-type=module <<'JS'
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync('/tmp/dsh-superagent-restore-check.sqlite')
const check = db.prepare('PRAGMA integrity_check').get()
if (check.integrity_check !== 'ok') throw new Error(`SQLite integrity check failed: ${check.integrity_check}`)
const row = db.prepare('SELECT COUNT(*) AS count FROM kv').get()
console.log(`SQLite restore check passed; kv rows=${row.count}`)
JS
find "$ROOT/backups" -type f -name '*.sqlite' -mtime +7 -delete
printf '%s\n' "$DEST"
