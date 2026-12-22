/**
 * Closing a month ("closing the books").
 *
 * Each branch, and head office, has a month its books are closed through. Bills, bill lines,
 * returns, payments, payment links, expenses, bank entries, salary advances and payslips dated
 * in a closed month cannot be added, changed or deleted. Only the steps that settle an old
 * record later may still touch it: a payment paying off an old bill, a cheque being deposited,
 * cleared or bouncing, a payslip being paid.
 *
 * Enforced in the Prisma extension (./prisma.ts), like the audit trail, so no route can miss
 * it. Only requests are checked (startup jobs are not), and a full restore or a data wipe runs
 * with the check off (see withoutPeriodLock).
 */
import { AsyncLocalStorage } from 'async_hooks';
import { currentActor, currentDistributorId, currentTransaction } from './tenancy';

export const HQ = 'HQ';
const HQ_SETTING_KEY = 'hqBooksClosedThrough';

let client: any = null;
/** Called once by ./prisma.ts with the plain client (no distributor limits, no audit). */
export function setPeriodLockClient(c: unknown) {
  client = c;
}

// ---------- months

/** "2026-11" for a date, in the server's time zone (Asia/Colombo, see ./timezone.ts). */
export function monthKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export const isMonthKey = (m: unknown): m is string => typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);

export function previousMonth(m: string): string {
  const [y, mo] = m.split('-').map(Number);
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
}

export function monthLabel(m: string): string {
  const [y, mo] = m.split('-').map(Number);
  return new Date(y, mo - 1, 1).toLocaleString('en-GB', { month: 'long', year: 'numeric' });
}

export function monthRange(m: string): { start: Date; end: Date } {
  const [y, mo] = m.split('-').map(Number);
  return { start: new Date(y, mo - 1, 1), end: new Date(y, mo, 1) };
}

// ---------- where each branch is closed through (cached; changed only through setClosedThrough)

const CACHE_MS = 30_000;
let cache: { at: number; byScope: Map<string, string> } | null = null;

async function load(): Promise<Map<string, string>> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.byScope;
  const byScope = new Map<string, string>();
  const rows: Array<{ id: string; booksClosedThrough: string | null }> = await client.distributor.findMany({
    where: { booksClosedThrough: { not: null } },
    select: { id: true, booksClosedThrough: true }
  });
  for (const r of rows) if (r.booksClosedThrough) byScope.set(r.id, r.booksClosedThrough);
  const hq = await client.appSetting.findUnique({ where: { key: HQ_SETTING_KEY } }).catch(() => null);
  if (hq?.value) {
    try {
      const v = JSON.parse(hq.value);
      if (isMonthKey(v)) byScope.set(HQ, v);
    } catch { /* ignore a bad value */ }
  }
  cache = { at: Date.now(), byScope };
  return byScope;
}

export function forgetClosedMonths() {
  cache = null;
}

/** The last closed month of a branch (or HQ), or null when nothing is closed. */
export async function closedThrough(scope: string): Promise<string | null> {
  return (await load()).get(scope) ?? null;
}

// ---------- switching the check off (full restore, data wipe)

const bypass = new AsyncLocalStorage<boolean>();
export function withoutPeriodLock<T>(fn: () => T): T {
  return bypass.run(true, fn);
}

// ---------- what is locked, and how to find its date and branch

interface Rule {
  /** Fields to read from existing rows. */
  select: Record<string, unknown>;
  date: (row: any) => Date | null;
  branch: (row: any) => string | null | undefined;
  /** The record's date in create data (null: not given, so "now", which is never closed). */
  createDate: (data: any) => Date | null;
  /** For a create: the parent row to read the branch from, when the data does not say it. */
  parent?: { model: string; fk: string; branch: (row: any) => string | null | undefined; select: Record<string, unknown> };
  /** Dated by its parent (the lines and returns of a bill). */
  datedByParent?: boolean;
  /** Fields that may still change on a record in a closed month. */
  allowed?: string[];
  /** Name in messages. */
  noun: string;
}

const asDate = (v: unknown): Date | null => {
  if (v === undefined || v === null) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return isNaN(+d) ? null : d;
};

const ORDER_PARENT = {
  model: 'order', fk: 'orderId',
  select: { createdAt: true, distributorId: true },
  branch: (r: any) => r?.distributorId
};

const RULES: Record<string, Rule> = {
  Order: {
    noun: 'bill',
    select: { createdAt: true, distributorId: true },
    date: r => r.createdAt,
    branch: r => r.distributorId,
    createDate: d => asDate(d?.createdAt),
    // Collecting an old bill later updates what is paid on it.
    allowed: ['paidAmount', 'balanceAmount', 'paymentStatus', 'cashReceived', 'updatedAt']
  },
  OrderItem: {
    noun: 'bill line',
    select: { order: { select: { createdAt: true, distributorId: true } } },
    date: r => r.order?.createdAt ?? null,
    branch: r => r.order?.distributorId,
    createDate: () => null,
    datedByParent: true,
    parent: ORDER_PARENT
  },
  OrderReturn: {
    noun: 'return',
    select: { order: { select: { createdAt: true, distributorId: true } } },
    date: r => r.order?.createdAt ?? null,
    branch: r => r.order?.distributorId,
    createDate: () => null,
    datedByParent: true,
    parent: ORDER_PARENT
  },
  CustomerPayment: {
    noun: 'payment',
    select: { createdAt: true, customer: { select: { distributorId: true } } },
    date: r => r.createdAt,
    branch: r => r.customer?.distributorId,
    createDate: d => asDate(d?.createdAt),
    parent: { model: 'customer', fk: 'customerId', select: { distributorId: true }, branch: r => r?.distributorId },
    // A cheque taken in a closed month is still deposited, cleared or bounced later.
    allowed: ['chequeStatus', 'depositDate', 'clearedDate', 'bouncedDate', 'depositBank', 'bounceReason', 'notes', 'updatedAt']
  },
  BillPaymentAllocation: {
    noun: 'payment',
    select: { createdAt: true, order: { select: { distributorId: true } } },
    date: r => r.createdAt,
    branch: r => r.order?.distributorId,
    createDate: d => asDate(d?.createdAt),
    parent: ORDER_PARENT
  },
  Expense: {
    noun: 'expense',
    select: { date: true, distributorId: true },
    date: r => r.date,
    branch: r => r.distributorId,
    createDate: d => asDate(d?.date)
  },
  BankTransaction: {
    noun: 'bank entry',
    select: { transactedAt: true, account: { select: { distributorId: true } } },
    date: r => r.transactedAt,
    branch: r => r.account?.distributorId,
    createDate: d => asDate(d?.transactedAt),
    parent: { model: 'bankAccount', fk: 'accountId', select: { distributorId: true }, branch: r => r?.distributorId }
  },
  SalaryAdvance: {
    noun: 'salary advance',
    select: { date: true, employee: { select: { distributorId: true } } },
    date: r => r.date,
    branch: r => r.employee?.distributorId,
    createDate: d => asDate(d?.date),
    parent: { model: 'employee', fk: 'employeeId', select: { distributorId: true }, branch: r => r?.distributorId },
    // Taken off a payslip (or put back) when the payslip is made or removed.
    allowed: ['status', 'payrollId', 'updatedAt']
  },
  Payroll: {
    noun: 'payslip',
    select: { month: true, year: true, employee: { select: { distributorId: true } } },
    date: r => (r.year && r.month ? new Date(r.year, r.month - 1, 1) : null),
    branch: r => r.employee?.distributorId,
    createDate: d => (d?.year && d?.month ? new Date(Number(d.year), Number(d.month) - 1, 1) : null),
    parent: { model: 'employee', fk: 'employeeId', select: { distributorId: true }, branch: r => r?.distributorId },
    // A payslip for a closed month can still be paid.
    allowed: ['paymentStatus', 'paymentMethod', 'paidAt', 'expenseId', 'notes', 'updatedAt']
  }
};

export const LOCKED_MODELS = new Set(Object.keys(RULES));

export class PeriodClosedError extends Error {
  code = 'PERIOD_CLOSED';
  constructor(noun: string, month: string) {
    super(`${monthLabel(month)} is closed, so this ${noun} can't be added, changed or deleted. Head office can reopen the month if a correction is needed.`);
  }
}

const delegate = (db: any, name: string) => db[name.charAt(0).toLowerCase() + name.slice(1)];

async function isClosed(branch: string | null | undefined, date: Date | null): Promise<string | null> {
  if (!date) return null;
  const through = await closedThrough(branch || HQ);
  if (!through) return null;
  const m = monthKey(date);
  return m <= through ? m : null;
}

/** The fields an update writes (relation writes count as their relation name). */
const writtenFields = (data: any) => (data && typeof data === 'object' ? Object.keys(data) : []);

async function checkCreate(db: any, rule: Rule, data: any) {
  if (!data || typeof data !== 'object') return;
  let date = rule.createDate(data);
  let branch: string | null | undefined = data.distributorId ?? currentDistributorId();
  if (rule.parent && (!date || !branch)) {
    const fkValue = data[rule.parent.fk] ?? data[rule.parent.model]?.connect?.id;
    if (fkValue) {
      const parent = await delegate(db, rule.parent.model).findUnique({ where: { id: fkValue }, select: rule.parent.select }).catch(() => null);
      branch = branch ?? rule.parent.branch(parent);
      if (!date && rule.datedByParent) date = asDate(parent?.createdAt);
    }
  }
  const closed = await isClosed(branch, date);
  if (closed) throw new PeriodClosedError(rule.noun, closed);
}

async function checkExisting(db: any, model: string, rule: Rule, where: any, update?: any) {
  const rows: any[] = await delegate(db, model).findMany({ where, select: rule.select });
  if (!rows.length) return 0;
  const fields = update ? writtenFields(update) : null;
  const onlyAllowed = !!fields && !!rule.allowed && fields.every(f => rule.allowed!.includes(f));
  const newDate = update ? rule.createDate(update) : null;
  for (const row of rows) {
    const closed = await isClosed(rule.branch(row), rule.date(row));
    if (closed && !onlyAllowed) throw new PeriodClosedError(rule.noun, closed);
    // Moving a record into a closed month is a back-dated entry.
    if (newDate) {
      const into = await isClosed(rule.branch(row), newDate);
      if (into) throw new PeriodClosedError(rule.noun, into);
    }
  }
  return rows.length;
}

/**
 * Throws PeriodClosedError when a write would add, change or delete a record dated in a closed
 * month. `args` are the arguments after the distributor limits were added.
 */
export async function checkPeriodLock(model: string | undefined, operation: string, args: any) {
  if (!model || !client || !LOCKED_MODELS.has(model)) return;
  if (bypass.getStore() || !currentActor()) return;
  if (!/^(create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany)$/.test(operation)) return;
  if ((await load()).size === 0) return; // nothing closed anywhere: nothing to check

  const rule = RULES[model];
  const db: any = currentTransaction() ?? client;
  switch (operation) {
    case 'create':
      return checkCreate(db, rule, args?.data);
    case 'createMany':
    case 'createManyAndReturn': {
      const rows = Array.isArray(args?.data) ? args.data : [args?.data];
      for (const r of rows) await checkCreate(db, rule, r);
      return;
    }
    case 'update':
    case 'updateMany':
      await checkExisting(db, model, rule, args?.where, args?.data || {});
      return;
    case 'upsert': {
      const found = await checkExisting(db, model, rule, args?.where, args?.update || {});
      if (!found) await checkCreate(db, rule, args?.create);
      return;
    }
    case 'delete':
    case 'deleteMany':
      await checkExisting(db, model, rule, args?.where);
      return;
  }
}

// ---------- closing and reopening

/** Saves where a branch (or HQ) is closed through; null opens everything. */
export async function setClosedThrough(scope: string, month: string | null, db: any) {
  if (scope === HQ) {
    const value = JSON.stringify(month);
    await db.appSetting.upsert({ where: { key: HQ_SETTING_KEY }, update: { value }, create: { key: HQ_SETTING_KEY, value } });
  } else {
    await db.distributor.update({ where: { id: scope }, data: { booksClosedThrough: month } });
  }
  forgetClosedMonths();
}
