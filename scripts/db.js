#!/usr/bin/env node
/*
 * Database schema changes, done safely.
 *
 *   node scripts/db.js deploy          Bring the database up to date (run by `npm start`).
 *   node scripts/db.js new <name>      Make a migration after editing prisma/schema.prisma.
 *   node scripts/db.js check           Fail if the schema changed without a migration (run by the build).
 *
 * prisma/schema.prisma is the one schema to edit. The live site runs PostgreSQL, which is updated
 * only by the reviewed migration files in prisma/postgres/migrations (never by `db push`, which can
 * drop columns). prisma/postgres/schema.prisma is a generated copy of the schema for PostgreSQL;
 * prisma/postgres/migrated-schema.prisma is the schema as of the last migration, so a new
 * migration is the difference between the two and no database is needed to make one.
 *
 * Local development and the desktop app use SQLite, which is updated with `db push` but never
 * with --accept-data-loss: a change that would delete data stops with a message instead.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SOURCE = path.join(ROOT, 'prisma/schema.prisma');
const PG_DIR = path.join(ROOT, 'prisma/postgres');
const PG_SCHEMA = path.join(PG_DIR, 'schema.prisma');
const MIGRATED = path.join(PG_DIR, 'migrated-schema.prisma');
const MIGRATIONS = path.join(PG_DIR, 'migrations');
const PRISMA = path.join(ROOT, 'node_modules/prisma/build/index.js');

const HEADER =
  '// GENERATED from prisma/schema.prisma by scripts/db.js. Do not edit: edit prisma/schema.prisma,\n' +
  '// then run `npm run db:migration -- <name>`.\n\n';

// ---------- helpers

function fail(msg) {
  console.error(`\n[DB] ${msg}\n`);
  process.exit(1);
}

function prisma(args, opts = {}) {
  const r = spawnSync(process.execPath, [PRISMA, ...args], {
    cwd: ROOT,
    env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: '1', ...(opts.env || {}) },
    encoding: 'utf-8',
    stdio: opts.capture ? 'pipe' : 'inherit'
  });
  return { code: r.status, stdout: r.stdout || '', out: (r.stdout || '') + (r.stderr || '') };
}

const normalise = s => s.replace(/\r\n/g, '\n');

/** The PostgreSQL copy of the schema, as text. */
function postgresSchemaText() {
  const src = normalise(fs.readFileSync(SOURCE, 'utf-8'));
  const swapped = src.replace(/provider\s*=\s*"(sqlite|postgresql)"/, 'provider = "postgresql"');
  if (swapped === src && !/provider = "postgresql"/.test(src)) fail('Could not find the datasource provider in prisma/schema.prisma.');
  return HEADER + swapped;
}

/** Writes prisma/postgres/schema.prisma; returns true when it changed. */
function syncPostgresSchema() {
  const next = postgresSchemaText();
  const cur = fs.existsSync(PG_SCHEMA) ? normalise(fs.readFileSync(PG_SCHEMA, 'utf-8')) : null;
  if (cur === next) return false;
  fs.mkdirSync(PG_DIR, { recursive: true });
  fs.writeFileSync(PG_SCHEMA, next);
  return true;
}

function databaseUrl() {
  let url = (process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.DATABASE_PUBLIC_URL || process.env.PG_URL || '').trim();
  if (url.startsWith('postgres://')) url = url.replace(/^postgres:\/\//, 'postgresql://');
  return url;
}

/** SQL that turns `from` into `to` (both schema files); '' when there is no difference. */
function diffSql(fromArgs, toArgs, env) {
  const r = prisma(['migrate', 'diff', ...fromArgs, ...toArgs, '--script'], { capture: true, env });
  if (r.code !== 0) fail(`Could not compare schemas:\n${r.out}`);
  const sql = r.stdout.trim();
  return /^-- This is an empty migration\.?$/m.test(sql) && sql.split('\n').filter(l => l.trim() && !l.startsWith('--')).length === 0 ? '' : sql;
}

/** True when the SQL can delete or rewrite data (dropped tables/columns, type or nullability changes). */
function isDestructive(sql) {
  return /Warnings:|DROP TABLE|DROP COLUMN|ALTER COLUMN [^;]*(TYPE|SET NOT NULL)|DROP CONSTRAINT/i.test(sql);
}

function migrationNames() {
  if (!fs.existsSync(MIGRATIONS)) return [];
  return fs.readdirSync(MIGRATIONS).filter(n => fs.statSync(path.join(MIGRATIONS, n)).isDirectory()).sort();
}

// ---------- commands

function check() {
  if (postgresSchemaText() !== (fs.existsSync(PG_SCHEMA) ? normalise(fs.readFileSync(PG_SCHEMA, 'utf-8')) : '')) {
    fail('prisma/schema.prisma changed but has no migration yet. Run: npm run db:migration -- <short-name>');
  }
  const sql = diffSql(['--from-schema-datamodel', MIGRATED], ['--to-schema-datamodel', PG_SCHEMA]);
  if (sql) fail(`The schema has changes that no migration covers. Run: npm run db:migration -- <short-name>\n\n${sql}`);
  console.log('[DB] Schema and migrations match.');
}

function newMigration(name, allowDataLoss) {
  if (!name || !/^[a-z0-9_]+$/i.test(name)) fail('Give the migration a short name, e.g.: npm run db:migration -- add_audit_log');
  syncPostgresSchema();
  const sql = diffSql(['--from-schema-datamodel', MIGRATED], ['--to-schema-datamodel', PG_SCHEMA]);
  if (!sql) {
    console.log('[DB] No schema changes since the last migration. Nothing to do.');
    return;
  }
  if (isDestructive(sql) && !allowDataLoss) {
    fail(
      'This change can DELETE or rewrite live data (a table or column is dropped, or a type changes):\n\n' +
      sql +
      '\n\nIf that is really intended, back up the live database first, then run again with --allow-data-loss.\n' +
      'Usually a safer route is to add the new column, copy the data across, and remove the old one later.'
    );
  }
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const dir = path.join(MIGRATIONS, `${stamp}_${name}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'migration.sql'), sql + '\n');
  fs.copyFileSync(PG_SCHEMA, MIGRATED);
  console.log(`[DB] Wrote ${path.relative(ROOT, dir)}/migration.sql. Review it, then commit it with the schema change.`);
}

function deploy() {
  const url = databaseUrl();
  if (!url.startsWith('postgresql://')) {
    // SQLite (local development, desktop app): push the schema, never accepting data loss.
    const r = prisma(['db', 'push', '--skip-generate', '--schema', SOURCE]);
    if (r.code !== 0) {
      fail('The local database could not be updated without losing data, so nothing was changed.\n' +
        'Back up prisma/distributor.db, then decide how to move the data before changing the schema.');
    }
    return;
  }

  const env = { DATABASE_URL: url };
  if (syncPostgresSchema()) {
    fail('prisma/postgres/schema.prisma was out of date with prisma/schema.prisma. Run `npm run db:migration -- <name>` and redeploy.');
  }

  let r = prisma(['migrate', 'deploy', '--schema', PG_SCHEMA], { capture: true, env });
  process.stdout.write(r.out);
  if (r.code === 0) return;

  // P3005: the database has tables but no migration history. It was built by `db push` before
  // migrations were used. Adopt it: make sure it already matches the schema, then record every
  // migration as applied, without running them.
  if (!/P3005/.test(r.out)) fail('Database migration failed; the server was not started. See the message above.');

  console.log('[DB] Existing database without migration history: checking it matches the schema before adopting it.');
  const gap = diffSql(['--from-url', url], ['--to-schema-datamodel', PG_SCHEMA], env);
  if (gap) {
    if (isDestructive(gap)) {
      fail(`The live database differs from the schema in a way that would delete data. Nothing was changed.\n\n${gap}`);
    }
    console.log('[DB] Adding what the database is missing (no data is removed):\n' + gap);
    const file = path.join(require('os').tmpdir(), `adopt-${Date.now()}.sql`);
    fs.writeFileSync(file, gap);
    r = prisma(['db', 'execute', '--file', file, '--schema', PG_SCHEMA], { env });
    fs.unlinkSync(file);
    if (r.code !== 0) fail('Could not bring the existing database up to the schema; nothing else was changed.');
  }
  for (const name of migrationNames()) {
    r = prisma(['migrate', 'resolve', '--applied', name, '--schema', PG_SCHEMA], { env });
    if (r.code !== 0) fail(`Could not record migration ${name} as applied.`);
  }
  r = prisma(['migrate', 'deploy', '--schema', PG_SCHEMA], { env });
  if (r.code !== 0) fail('Database migration failed after adopting the existing database.');
  console.log('[DB] Existing database adopted. From now on it is changed only by migrations.');
}

// ---------- main

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'deploy') deploy();
else if (cmd === 'check') check();
else if (cmd === 'new') newMigration(rest.find(a => !a.startsWith('--')), rest.includes('--allow-data-loss'));
else if (cmd === 'sync') console.log(syncPostgresSchema() ? '[DB] Updated prisma/postgres/schema.prisma.' : '[DB] Already up to date.');
else fail('Usage: node scripts/db.js deploy | check | new <name> [--allow-data-loss] | sync');
