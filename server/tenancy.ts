/**
 * Distributor separation.
 *
 * Every signed-in office user and rep belongs to one distributor. Their requests run inside a
 * scope (AsyncLocalStorage) holding that distributor's id, and the Prisma extension in
 * ./prisma.ts adds the distributor to every query on the models listed here. Head office (the
 * SUPPLIER login) and server startup run without a scope and see everything.
 */
import { AsyncLocalStorage } from 'async_hooks';

export interface Scope {
  distributorId: string;
  userId: string;
  role: string;
}

const storage = new AsyncLocalStorage<Scope | null>();

/** Runs fn with queries limited to one distributor. */
export function runInScope<T>(scope: Scope, fn: () => T): T {
  return storage.run(scope, fn);
}

/** Runs fn with no distributor limit (head office, startup jobs). */
export function runUnscoped<T>(fn: () => T): T {
  return storage.run(null, fn);
}

/** The distributor the current request is limited to, or null for head office / startup. */
export function currentDistributorId(): string | null {
  return storage.getStore()?.distributorId ?? null;
}

/** Models that carry their own distributorId column. */
export const DIRECT_SCOPED = new Set<string>([
  'User',
  'Lorry',
  'Route',
  'Customer',
  'Order',
  'PreOrder',
  'Expense',
  'Employee',
  'BankAccount',
  'StockMovement',
  'LorryStockTransfer',
  'DistributorInventory',
  'DistributorPO',
  'StockDispatch',
  'IncentiveScheme',
  'AuditLog'
]);

/**
 * Models without their own column: they belong to the distributor of their parent.
 * The value builds the filter for a distributor id.
 */
export const CHILD_SCOPED: Record<string, (d: string) => Record<string, unknown>> = {
  LorryStock: d => ({ lorry: { distributorId: d } }),
  LorryLoading: d => ({ lorry: { distributorId: d } }),
  LorryLocationHistory: d => ({ lorry: { distributorId: d } }),
  LorryLoadingItem: d => ({ loading: { lorry: { distributorId: d } } }),
  OrderItem: d => ({ order: { distributorId: d } }),
  OrderReturn: d => ({ order: { distributorId: d } }),
  PreOrderItem: d => ({ preOrder: { distributorId: d } }),
  CustomerVisit: d => ({ customer: { distributorId: d } }),
  CustomerPayment: d => ({ customer: { distributorId: d } }),
  BillPaymentAllocation: d => ({ payment: { customer: { distributorId: d } } }),
  Attendance: d => ({ employee: { distributorId: d } }),
  SalaryAdvance: d => ({ employee: { distributorId: d } }),
  Payroll: d => ({ employee: { distributorId: d } }),
  BankTransaction: d => ({ account: { distributorId: d } }),
  LorryStockTransferItem: d => ({ transfer: { distributorId: d } }),
  DistributorPOItem: d => ({ po: { distributorId: d } }),
  StockDispatchItem: d => ({ dispatch: { distributorId: d } })
};

/** Operations whose args carry a where clause the distributor filter is added to. */
export const WHERE_OPERATIONS = new Set<string>([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
  'update',
  'updateMany',
  'delete',
  'deleteMany',
  'upsert'
]);

// ========================================================
// WHO IS ACTING, AND IN WHICH TRANSACTION (for the audit trail, server/audit.ts)
// ========================================================

/** The person (or shop link, or startup job) behind the current request. */
export interface Actor {
  userId: string | null;
  username: string;
  role: string;
  distributorId: string | null;
  requestId: string;
  route?: string;
  ip?: string;
}

const actorStorage = new AsyncLocalStorage<Actor>();

/** Runs fn with every change it makes recorded as done by this actor. */
export function runAsActor<T>(actor: Actor, fn: () => T): T {
  return actorStorage.run(actor, fn);
}

/** The actor of the current request, or null for startup and background jobs. */
export function currentActor(): Actor | null {
  return actorStorage.getStore() ?? null;
}

const txStorage = new AsyncLocalStorage<unknown>();

/** Set by the wrapped prisma.$transaction so audit rows are written in the same transaction. */
export function runInTransaction<T>(tx: unknown, fn: () => T): T {
  return txStorage.run(tx, fn);
}

/** The interactive transaction the current code runs in, if any. */
export function currentTransaction<T = unknown>(): T | undefined {
  return txStorage.getStore() as T | undefined;
}
