#!/usr/bin/env bash
# Full backup of the live PostgreSQL database, proven by restoring it, then encrypted.
# Run by .github/workflows/db-backup.yml every night; it can also be run by hand anywhere
# with bash, Docker and gpg.
#
#   DATABASE_URL=postgresql://...  BACKUP_PASSPHRASE=...  scripts/backup/backup.sh
#
# Writes to $OUT_DIR (default backup-out):
#   wasthra-db-<date>.dump.gpg     the encrypted backup (pg_dump custom format inside)
#   wasthra-db-<date>.sha256       its checksum
#   report.md                      what was backed up and the restore check
set -euo pipefail
export MSYS_NO_PATHCONV=1   # Git Bash on Windows: pass /out and /tmp paths to Docker unchanged

: "${DATABASE_URL:?Set DATABASE_URL to the database to back up}"
: "${BACKUP_PASSPHRASE:?Set BACKUP_PASSPHRASE (the backup is encrypted with it)}"
OUT_DIR="${OUT_DIR:-backup-out}"
NET="${DOCKER_NETWORK:-host}"   # how the tools container reaches the database
DATABASE_URL="${DATABASE_URL/#postgres:\/\//postgresql://}"

if [ "${#BACKUP_PASSPHRASE}" -lt 16 ]; then
  echo "BACKUP_PASSPHRASE must be at least 16 characters." >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
OUT_ABS="$(cd "$OUT_DIR" && { pwd -W 2>/dev/null || pwd; })"   # pwd -W: Windows path under Git Bash
STAMP="$(TZ=Asia/Colombo date +%Y-%m-%d_%H%M)"
NAME="wasthra-db-$STAMP"
VERIFY="pgverify-$$"
trap 'docker rm -f "$VERIFY" >/dev/null 2>&1 || true; rm -f "$OUT_DIR"/*.dump' EXIT

pgtools() { docker run --rm --network "$NET" -v "$OUT_ABS:/out" "postgres:$MAJOR-alpine" "$@"; }

# 1. Tools of the same major version as the server (pg_dump refuses newer servers).
VERSION_NUM="$(docker run --rm --network "$NET" postgres:17-alpine psql "$DATABASE_URL" -tAc 'SHOW server_version_num' | tr -d '[:space:]')"
MAJOR="$((VERSION_NUM / 10000))"
echo "Database server is PostgreSQL $MAJOR."
docker pull -q "postgres:$MAJOR-alpine" >/dev/null

# 2. The dump: one consistent snapshot of every table, in the format pg_restore reads.
echo "Dumping..."
pgtools pg_dump "$DATABASE_URL" --format=custom --compress=9 --no-owner --no-privileges --file "/out/$NAME.dump"
SIZE="$(du -h "$OUT_DIR/$NAME.dump" | cut -f1)"

# 3. Prove it: restore into a throwaway database and count what came back.
echo "Restoring into a throwaway database to check the backup..."
docker run -d --name "$VERIFY" -e POSTGRES_PASSWORD=verify "postgres:$MAJOR-alpine" >/dev/null
for _ in $(seq 1 60); do docker exec "$VERIFY" pg_isready -U postgres -q && break; sleep 1; done
sleep 2
docker cp "$OUT_DIR/$NAME.dump" "$VERIFY:/tmp/db.dump"
docker exec "$VERIFY" pg_restore -U postgres -d postgres --no-owner --no-privileges --exit-on-error /tmp/db.dump

q() { docker exec "$VERIFY" psql -U postgres -d postgres -tAc "$1" | tr -d '[:space:]'; }
TABLES="$(q "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'")"
if [ "$TABLES" -lt 10 ]; then
  echo "Restore check failed: only $TABLES tables came back." >&2
  exit 1
fi
COUNTS=""
for t in Distributor User Customer Product Order CustomerPayment Lorry PreOrder StockMovement; do
  n="$(q "SELECT CASE WHEN to_regclass('public.\"$t\"') IS NULL THEN -1 ELSE (SELECT count(*) FROM \"$t\") END")"
  [ "$n" = "-1" ] && continue
  COUNTS="$COUNTS| $t | $n |"$'\n'
done

# 4. Encrypt (AES-256, key from the passphrase); only the encrypted file is kept.
gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-fd 3 --symmetric --cipher-algo AES256 \
  --output "$OUT_DIR/$NAME.dump.gpg" "$OUT_DIR/$NAME.dump" 3<<<"$BACKUP_PASSPHRASE"
rm -f "$OUT_DIR/$NAME.dump"
(cd "$OUT_DIR" && sha256sum "$NAME.dump.gpg" > "$NAME.sha256")

cat > "$OUT_DIR/report.md" <<EOF
## Database backup $STAMP (Sri Lanka time)

- PostgreSQL $MAJOR, dump size $SIZE, encrypted file \`$NAME.dump.gpg\`
- Restore check: **passed**, $TABLES tables restored

| Table | Rows |
|---|---|
$COUNTS
EOF
echo "BACKUP_NAME=$NAME" >> "${GITHUB_ENV:-/dev/null}"
cat "$OUT_DIR/report.md"
