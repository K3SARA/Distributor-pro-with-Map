# Database: safe changes, daily backups, restore

## 1. Changing the database (migrations)

The live site's PostgreSQL database is changed **only** by migration files in
`prisma/postgres/migrations/`. Each one is plain SQL, reviewed and committed with the code.
On every deploy, `npm start` applies any new ones (`node scripts/db.js deploy`).

To change the database:

1. Edit `prisma/schema.prisma` (the only schema file to edit).
2. Run `npm run db:migration -- short_name` (for example `add_audit_log`).
3. Read the new `prisma/postgres/migrations/<date>_short_name/migration.sql`.
4. Commit the schema and the migration together.

Safety rules built in:

- **Data-deleting changes are refused.** If the change drops a table or column, or changes a
  column's type, `db:migration` stops and shows the SQL. To go ahead anyway, take a backup
  first (section 2, "Run workflow"), then add `--allow-data-loss`. Usually it is safer to add
  the new column, copy the data, and drop the old one in a later release.
- **The build fails** if `prisma/schema.prisma` was changed without a migration
  (`npm run db:check`), so an unmigrated change never reaches the live site.
- **A failed migration does not take the site down.** Railway checks `/api/health` before
  switching to a new version; if the database step fails, the old version keeps running and
  the error is in the deploy log.

Local development and the desktop app use SQLite and are updated with `prisma db push`, but
never with `--accept-data-loss`: a change that would lose data stops with a message instead.

**First deploy with migrations:** the live database was built before migrations were used.
On the first deploy, `db.js deploy` compares it with the schema. If it matches (or only
lacks something, which it then adds), it records the starting migration as already applied
and changes nothing else. If the database has something the schema would delete, the deploy
stops and nothing is changed.

## 2. Daily backups

`.github/workflows/db-backup.yml` runs every night at 02:00 Sri Lanka time:

1. Dumps the whole live database (`pg_dump`, same PostgreSQL version as the server).
2. **Restores the dump into a throwaway database** and counts the rows, so a backup that
   cannot be restored fails loudly instead of being kept.
3. Encrypts it (AES-256) with your backup passphrase.
4. Stores it in GitHub (Actions → the run → Artifacts). Daily backups are kept 35 days; the
   first backup of each month is kept 90 days.

GitHub emails you when a run fails.

### One-time setup (in the GitHub repository that holds the live code)

GitHub → repository → **Settings → Secrets and variables → Actions → New repository secret**:

| Secret | Value |
|---|---|
| `BACKUP_DATABASE_URL` | Railway → your **Postgres** service → **Variables** → copy `DATABASE_PUBLIC_URL` (the one with `proxy.rlwy.net`; the internal `DATABASE_URL` cannot be reached from GitHub). |
| `BACKUP_PASSPHRASE` | A long passphrase, 16+ characters (for example five random words). **Store it in your password manager.** Without it no backup can ever be opened. |

Then **Actions → Daily database backup → Run workflow** once, and check the run is green and its
summary shows your tables and row counts.

Run it by hand the same way before any risky change.

Note: GitHub pauses scheduled workflows in a repository with no commits for 60 days. If that
happens, GitHub emails you; press **Enable workflow** in the Actions tab.

## 3. Restoring

### Into a spare database (to look at old data, or to test a restore)

1. Create an empty PostgreSQL database (for example a second Postgres service on Railway) and
   add its public URL as the secret `RESTORE_DATABASE_URL`.
2. Find the backup: Actions → Daily database backup → the run you want. The run ID is the
   number at the end of the page address (`.../actions/runs/<run ID>`).
3. Actions → **Restore database backup** → Run workflow → paste the run ID → target
   "empty database".

### Over the live database (disaster recovery)

Same as above, but choose target **LIVE database** and type `REPLACE LIVE DATA` in the confirm
box. Before replacing anything, the workflow takes a safety backup of the current live data
(kept 90 days as `before-restore-<id>`). The restore runs as one transaction: if any part
fails, the live database is left as it was.

Restart the app on Railway afterwards so it reloads settings.

### On your own computer

Needs Git Bash (which includes `gpg`) and Docker. Download the artifact zip from the backup run,
unzip it, then:

```bash
BACKUP_FILE=wasthra-db-2026-12-22_0200.dump.gpg \
BACKUP_PASSPHRASE='your passphrase' \
TARGET_URL='postgresql://user:password@host:port/database' \
DOCKER_NETWORK=bridge \
bash scripts/backup/restore.sh
```

To only open the file: `gpg --decrypt wasthra-db-<date>.dump.gpg > db.dump` gives a standard
`pg_dump` custom-format file that `pg_restore` reads.
