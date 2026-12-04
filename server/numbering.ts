import { Prisma } from '@prisma/client';
import { prisma } from './prisma';

// ========================================================
// DOCUMENT NUMBERS (ORD-20261203-0001, RCPT-..., CUST-001, ...)
// Numbers come from a counter row per sequence (NumberSequence table) that is
// incremented atomically, so two saves at the same moment never get the same
// number, and deleting a record never makes the next number collide.
// ========================================================

type Db = Prisma.TransactionClient;

export interface NumberSpec {
  /** Counter name. Sequences that share a numbering (ORD/RET/EXC) share a name. */
  sequence: string;
  /** Text before the counter, e.g. 'ORD-20261203-'. */
  prefix: string;
  /** Minimum digits; the counter is zero-padded to this width. */
  width: number;
  /** Prisma model and unique field where these numbers are stored. */
  model: string;
  field: string;
  /**
   * Where existing numbers of this sequence start, used once to continue after them
   * when the counter is first created. Defaults to `prefix`.
   */
  seedPrefixes?: string[];
}

const MAX_SKIPS = 10000;

/**
 * Returns the next free number for `spec`. Pass the transaction client when the record is
 * created inside a transaction: the counter then rolls back with it, leaving no gap.
 */
export async function nextDocumentNumber(db: Db, spec: NumberSpec): Promise<string> {
  for (let i = 0; i < MAX_SKIPS; i++) {
    const value = await incrementSequence(db, spec);
    const candidate = spec.prefix + String(value).padStart(spec.width, '0');
    // Safety net for numbers made outside the counter (manual entry, restored backups).
    const taken = await (db as any)[spec.model].findFirst({
      where: { [spec.field]: candidate },
      select: { [spec.field]: true }
    });
    if (!taken) return candidate;
  }
  throw new Error(`Could not find a free number for ${spec.prefix}`);
}

async function incrementSequence(db: Db, spec: NumberSpec): Promise<number> {
  // The first number of a sequence continues after any records made before the counter.
  const existing = await db.numberSequence.findUnique({ where: { key: spec.sequence } });
  const start = existing ? 1 : (await highestExisting(db, spec)) + 1;

  // A single unique `where` and plain values make Prisma run this as one atomic
  // INSERT ... ON CONFLICT DO UPDATE (SQLite and PostgreSQL): if another save creates the
  // row first, this one increments it instead, with no error to abort the transaction.
  const row = await db.numberSequence.upsert({
    where: { key: spec.sequence },
    create: { key: spec.sequence, value: start },
    update: { value: { increment: 1 } }
  });
  return row.value;
}

/** Highest trailing number among existing records that start with the seed prefixes. */
async function highestExisting(db: Db, spec: NumberSpec): Promise<number> {
  let max = 0;
  for (const prefix of spec.seedPrefixes ?? [spec.prefix]) {
    const rows: Array<Record<string, string>> = await (db as any)[spec.model].findMany({
      where: { [spec.field]: { startsWith: prefix } },
      select: { [spec.field]: true }
    });
    for (const row of rows) {
      const match = String(row[spec.field]).match(/(\d+)$/);
      if (match) max = Math.max(max, parseInt(match[1], 10));
    }
  }
  return max;
}

/**
 * Creates the counter table on databases that predate it. The definition matches the
 * NumberSequence model in schema.prisma, so `prisma db push` sees no difference.
 */
export async function ensureNumberingTable(): Promise<void> {
  await prisma.$executeRawUnsafe(
    'CREATE TABLE IF NOT EXISTS "NumberSequence" ("key" TEXT NOT NULL PRIMARY KEY, "value" INTEGER NOT NULL)'
  );
}

/** A sequence that restarts each day: KIND-YYYYMMDD-0001. */
const daily = (kind: string, model: string, field: string, width = 4) =>
  (day: string): NumberSpec => ({ sequence: `${kind}-${day}`, prefix: `${kind}-${day}-`, width, model, field });

/** A sequence that never restarts: KIND-001. */
const running = (kind: string, model: string, field: string): NumberSpec =>
  ({ sequence: kind, prefix: `${kind}-`, width: 3, model, field });

/** Every document number the app issues. The formats match the numbers issued before. */
export const NUMBERS = {
  /** Sales (ORD), returns (RET) and exchanges (EXC) share one daily sequence. */
  order: (kind: 'ORD' | 'RET' | 'EXC', day: string): NumberSpec => ({
    sequence: `ORDER-${day}`,
    prefix: `${kind}-${day}-`,
    width: 4,
    model: 'order',
    field: 'orderNumber',
    seedPrefixes: ['ORD', 'RET', 'EXC'].map(k => `${k}-${day}-`)
  }),
  receipt: daily('RCPT', 'customerPayment', 'receiptNumber'),
  expense: daily('EXP', 'expense', 'expenseNumber'),
  goodsReceived: daily('GRN', 'purchaseOrder', 'orderNumber'),
  loading: daily('LOAD', 'lorryLoading', 'loadingNumber', 3),
  transfer: daily('TRF', 'lorryStockTransfer', 'transferNumber', 3),
  preOrder: daily('PRE', 'preOrder', 'preOrderNumber'),
  productionBatch: daily('BATCH', 'productionRun', 'batchNumber'),
  employee: running('EMP', 'employee', 'employeeNumber'),
  supplier: running('SUP', 'supplier', 'code'),
  customer: running('CUST', 'customer', 'code'),
  recipe: running('BOM', 'recipe', 'code'),
  /** ADV-YYYYMMDD-0001: the date is shown, but the counter runs across all days. */
  salaryAdvance: (day: string): NumberSpec => ({
    sequence: 'ADV', prefix: `ADV-${day}-`, width: 4, model: 'salaryAdvance', field: 'advanceNumber', seedPrefixes: ['ADV-']
  }),
  /** PAY-YYYYMM-0001: the month is shown, but the counter runs across all months. */
  payslip: (yearMonth: string): NumberSpec => ({
    sequence: 'PAY', prefix: `PAY-${yearMonth}-`, width: 4, model: 'payroll', field: 'payslipNumber', seedPrefixes: ['PAY-']
  })
};

/** Today's date as YYYYMMDD (UTC), the form used in daily document numbers. */
export function dateStamp(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10).replace(/-/g, '');
}
