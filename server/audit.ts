/**
 * Audit trail: who changed what, and when.
 *
 * Every create, update and delete of a business record goes through the Prisma extension in
 * ./prisma.ts, which calls `audited` here. For an update we read the record first, so the log
 * shows each changed field as before -> after. Entries are written in the same database
 * transaction as the change, so a change that rolls back leaves no entry, and an entry always
 * means the change really happened.
 *
 * Events that are not record changes (sign-ins, credit-override PIN use, backups, wipes) are
 * written with `auditEvent`.
 *
 * The log is read-only to the app: updating or deleting AuditLog rows is refused.
 */
import { randomUUID } from 'crypto';
import { currentActor, currentDistributorId, currentTransaction, type Actor } from './tenancy';

// High-volume or derived data that is not worth an entry per change:
// GPS pings, shop visit check-ins, number counters, and the stock ledger (itself a history).
const NOT_AUDITED = new Set(['AuditLog', 'LorryLocationHistory', 'CustomerVisit', 'NumberSequence', 'StockMovement']);

const WRITES = new Set(['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);

/** Never stored in the log, only that they changed. */
const SECRET_FIELD = /password|passcode|secret|token|hash|recovery|^pin$/i;

/** Bookkeeping that changes on every sign-in: not worth a line in the history. */
const IGNORED_FIELDS = new Set(['updatedAt', 'lastLoginAt', 'totpLastStep']);

const MAX_TEXT = 500;
const MAX_LIST = 100;

let client: any = null;
/** Called once by ./prisma.ts with the extended client (avoids a circular import). */
export function setAuditClient(c: unknown) {
  client = c;
}

const delegateName = (model: string) => model.charAt(0).toLowerCase() + model.slice(1);

/** A value as it goes into the log: dates as text, long text cut, objects left out. */
function plainValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string') return v.length > MAX_TEXT ? v.slice(0, MAX_TEXT) + '…' : v;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'bigint') return v.toString();
  return undefined; // relations and nested objects
}

/**
 * The record's own fields (no relations). Secrets are hidden unless `raw` (used only to compare
 * before and after; `diff` hides them again in what it returns).
 */
function snapshot(row: any, raw = false): Record<string, unknown> | null {
  if (!row || typeof row !== 'object') return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const pv = plainValue(v);
    if (pv === undefined) continue;
    out[k] = !raw && SECRET_FIELD.test(k) && pv !== null ? '(hidden)' : pv;
  }
  return out;
}

/** Settings are stored as JSON text; compare them key by key so the log shows what changed. */
function parseJson(v: unknown): Record<string, unknown> | null {
  if (typeof v !== 'string' || !v.startsWith('{')) return null;
  try { return JSON.parse(v); } catch { return null; }
}

/** { field: [before, after] } for the fields that changed. */
function diff(before: Record<string, any>, after: Record<string, any>): Record<string, [unknown, unknown]> {
  const out: Record<string, [unknown, unknown]> = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (IGNORED_FIELDS.has(k)) continue;
    const b = before[k];
    const a = after[k];
    if (!(k in after)) continue; // not returned (select): unknown, not changed
    if (JSON.stringify(b) === JSON.stringify(a)) continue;
    const bj = parseJson(b);
    const aj = parseJson(a);
    if (bj && aj) {
      for (const [sk, [sb, sa]] of Object.entries(diff(bj, aj))) {
        out[SECRET_FIELD.test(sk) ? `${k}.${sk}_changed` : `${k}.${sk}`] = SECRET_FIELD.test(sk) ? ['(hidden)', '(changed)'] : [plainValue(sb) ?? null, plainValue(sa) ?? null];
      }
      continue;
    }
    // Secrets: only the fact that they changed. (Named *_changed: API responses drop any
    // key called "password", see the json replacer in index.ts.)
    if (SECRET_FIELD.test(k)) out[`${k}_changed`] = ['(hidden)', '(changed)'];
    else out[k] = [b ?? null, a ?? null];
  }
  return out;
}

/** A name people recognise: bill number, shop name, product, username... */
function labelOf(row: any): string | null {
  if (!row || typeof row !== 'object') return null;
  for (const k of ['orderNumber', 'invoiceNumber', 'preOrderNumber', 'billNumber', 'receiptNumber', 'poNumber', 'dispatchNumber', 'transferNumber', 'chequeNumber', 'batchNumber', 'name', 'fullName', 'username', 'vehicleNumber', 'code', 'sku', 'key', 'description', 'reference']) {
    const v = row[k];
    if (typeof v === 'string' && v.trim()) return v.length > 80 ? v.slice(0, 80) + '…' : v;
  }
  return null;
}

/** A where/data argument as short readable JSON for bulk entries. */
function shortJson(v: unknown): unknown {
  try {
    const s = JSON.stringify(v, (k, val) => (SECRET_FIELD.test(k) ? '(hidden)' : val));
    return s && s.length > 1000 ? s.slice(0, 1000) + '…' : s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}

interface Entry {
  action: string;
  entity: string;
  entityId?: string | null;
  label?: string | null;
  changes?: unknown;
  distributorId?: string | null;
}

function toRow(e: Entry, actor: Actor | null) {
  return {
    id: randomUUID(),
    createdAt: new Date(),
    distributorId: e.distributorId ?? actor?.distributorId ?? currentDistributorId() ?? null,
    userId: actor?.userId ?? null,
    userName: actor?.username ?? 'System',
    role: actor?.role ?? 'SYSTEM',
    action: e.action,
    entity: e.entity,
    entityId: e.entityId ?? null,
    label: e.label ?? null,
    changes: e.changes === undefined || e.changes === null ? null : JSON.stringify(e.changes),
    requestId: actor?.requestId ?? null,
    route: actor?.route ?? null,
    ip: actor?.ip ?? null
  };
}

async function write(db: any, entries: Entry[]) {
  if (!entries.length) return;
  const actor = currentActor();
  await db.auditLog.createMany({ data: entries.map(e => toRow(e, actor)) });
}

/**
 * Runs one Prisma operation and records it. `query` is Prisma's continuation (already inside the
 * caller's transaction, if any); `db` is that transaction, or the client.
 */
export async function audited(model: string, operation: string, args: any, query: (a: any) => Promise<any>) {
  if (model === 'AuditLog' && /^(update|updateMany|upsert|delete|deleteMany)$/.test(operation)) {
    throw new Error('The audit log cannot be changed.');
  }
  if (!WRITES.has(operation) || NOT_AUDITED.has(model) || !client) return query(args);

  const db: any = currentTransaction() ?? client;
  const delegate = db[delegateName(model)];
  const distOf = (row: any) => (row && typeof row.distributorId === 'string' ? row.distributorId : null);

  switch (operation) {
    case 'create': {
      const row = await query(args);
      await write(db, [{ action: 'CREATE', entity: model, entityId: row?.id ?? null, label: labelOf(row) ?? labelOf(args.data), changes: snapshot(row), distributorId: distOf(row) }]);
      return row;
    }
    case 'update':
    case 'upsert': {
      const before = await delegate.findUnique({ where: args.where }).catch(() => null);
      const result = await query(args);
      // A select/include in the call can leave fields out of the result: read the full row then.
      const after = args.select || args.include
        ? await delegate.findUnique({ where: result?.id ? { id: result.id } : args.where }).catch(() => result)
        : result;
      if (!before) {
        await write(db, [{ action: 'CREATE', entity: model, entityId: after?.id ?? null, label: labelOf(after), changes: snapshot(after), distributorId: distOf(after) }]);
      } else {
        const changes = diff(snapshot(before, true) || {}, snapshot(after, true) || {});
        if (Object.keys(changes).length) {
          await write(db, [{ action: 'UPDATE', entity: model, entityId: before.id ?? null, label: labelOf(after) ?? labelOf(before), changes, distributorId: distOf(before) }]);
        }
      }
      return result;
    }
    case 'delete': {
      const row = await query(args);
      await write(db, [{ action: 'DELETE', entity: model, entityId: row?.id ?? null, label: labelOf(row), changes: snapshot(row), distributorId: distOf(row) }]);
      return row;
    }
    case 'deleteMany': {
      // Keep the names of what is deleted (up to 100), so the log shows which records went.
      const gone = await delegate.findMany({ where: args?.where, take: MAX_LIST }).catch(() => []);
      const result = await query(args);
      if (result?.count) {
        await write(db, [{
          action: 'DELETE_MANY', entity: model, label: `${result.count} record${result.count === 1 ? '' : 's'}`,
          changes: { count: result.count, where: shortJson(args?.where), records: gone.map((r: any) => ({ id: r.id ?? null, label: labelOf(r) })) }
        }]);
      }
      return result;
    }
    case 'updateMany': {
      const result = await query(args);
      if (result?.count) {
        await write(db, [{
          action: 'UPDATE_MANY', entity: model, label: `${result.count} record${result.count === 1 ? '' : 's'}`,
          changes: { count: result.count, where: shortJson(args?.where), set: shortJson(args?.data) }
        }]);
      }
      return result;
    }
    case 'createMany':
    case 'createManyAndReturn': {
      const result = await query(args);
      const rows = Array.isArray(args?.data) ? args.data : [args?.data];
      const count = Array.isArray(result) ? result.length : result?.count ?? rows.length;
      if (count) {
        await write(db, [{
          action: 'CREATE_MANY', entity: model, label: `${count} record${count === 1 ? '' : 's'}`,
          changes: { count, records: rows.slice(0, MAX_LIST).map((r: any) => ({ id: r?.id ?? null, label: labelOf(r) })) }
        }]);
      }
      return result;
    }
    default:
      return query(args);
  }
}

/**
 * Records an event that is not a record change: a sign-in, a credit-override PIN check, a
 * backup or wipe. `actor` overrides the current request's actor (e.g. at sign-in, before there
 * is one). Never throws: a failed log write is reported on the server console only.
 */
export async function auditEvent(
  action: string,
  details: { entity?: string; entityId?: string | null; label?: string | null; changes?: unknown; distributorId?: string | null } = {},
  actor?: Partial<Actor>
) {
  if (!client) return;
  try {
    const base = currentActor();
    const who = actor ? { ...(base || {}), ...actor } as Actor : base;
    await client.auditLog.create({
      data: toRow({ action, entity: details.entity || 'EVENT', ...details }, who)
    });
  } catch (err) {
    console.error('[Audit] Could not record event', action, err);
  }
}
