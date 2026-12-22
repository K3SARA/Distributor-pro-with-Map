#!/usr/bin/env bash
# Restores an encrypted backup made by backup.sh into a PostgreSQL database.
#
#   BACKUP_FILE=wasthra-db-<date>.dump.gpg  BACKUP_PASSPHRASE=...  TARGET_URL=postgresql://...  \
#     [REPLACE=yes] scripts/backup/restore.sh
#
# The target must be empty unless REPLACE=yes, which replaces everything in it. The restore runs
# as one transaction: if anything fails, the target is left exactly as it was.
set -euo pipefail
export MSYS_NO_PATHCONV=1

: "${BACKUP_FILE:?Set BACKUP_FILE to the .dump.gpg file}"
: "${BACKUP_PASSPHRASE:?Set BACKUP_PASSPHRASE}"
: "${TARGET_URL:?Set TARGET_URL to the database to restore into}"
NET="${DOCKER_NETWORK:-host}"
TARGET_URL="${TARGET_URL/#postgres:\/\//postgresql://}"

DIR="$(cd "$(dirname "$BACKUP_FILE")" && { pwd -W 2>/dev/null || pwd; })"
BASE="$(basename "$BACKUP_FILE" .gpg)"

# 1. Checksum (when the .sha256 file is next to the backup), then decrypt.
SUM="${BACKUP_FILE%.dump.gpg}.sha256"
if [ -f "$SUM" ]; then
  (cd "$(dirname "$BACKUP_FILE")" && sha256sum -c "$(basename "$SUM")")
fi
gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-fd 3 --decrypt \
  --output "$DIR/$BASE" "$BACKUP_FILE" 3<<<"$BACKUP_PASSPHRASE"
trap 'rm -f "$DIR/$BASE"' EXIT

VERSION_NUM="$(docker run --rm --network "$NET" postgres:17-alpine psql "$TARGET_URL" -tAc 'SHOW server_version_num' | tr -d '[:space:]')"
MAJOR="$((VERSION_NUM / 10000))"
pgtools() { docker run --rm --network "$NET" -v "$DIR:/in" "postgres:$MAJOR-alpine" "$@"; }

# 2. Refuse to mix a backup into a database that already has data, unless asked to replace it.
TABLES="$(pgtools psql "$TARGET_URL" -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'" | tr -d '[:space:]')"
CLEAN=()
if [ "$TABLES" != "0" ]; then
  if [ "${REPLACE:-}" != "yes" ]; then
    echo "The target database already has $TABLES tables. Restore into an empty database, or set REPLACE=yes to replace everything in it." >&2
    exit 1
  fi
  CLEAN=(--clean --if-exists)
  echo "Replacing everything in the target database."
fi

# 3. Restore, all or nothing.
pgtools pg_restore --dbname "$TARGET_URL" "${CLEAN[@]}" --no-owner --no-privileges --exit-on-error --single-transaction "/in/$BASE"

for t in Distributor User Customer Product Order; do
  n="$(pgtools psql "$TARGET_URL" -tAc "SELECT count(*) FROM \"$t\"" 2>/dev/null | tr -d '[:space:]' || echo '?')"
  echo "  $t: $n rows"
done
echo "Restore finished."
