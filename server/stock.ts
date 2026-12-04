import { Prisma } from '@prisma/client';
import { lockStock, readStock } from './branchStock';

// ========================================================
// WAREHOUSE AVAILABILITY AND PRE-ORDER RESERVATIONS
// Warehouse stock (the distributor's branch stock, see ./branchStock) only goes down when
// goods leave the warehouse. Pre-orders that are still waiting (mode RESERVATION, status PENDING)
// reserve stock without moving it, so:
//   available = currentStock - reserved     (and the same for free stock)
// Anything that takes stock out of the warehouse checks `available`, so goods already
// promised to customers cannot be loaded or sold elsewhere.
// ========================================================

type Db = Prisma.TransactionClient;

export interface StockLine {
  productId: string;
  quantity: number;
  freeQuantity: number;
}

export interface Shortfall {
  productId: string;
  name: string;
  unit: string;
  requested: number;
  requestedFree: number;
  /** What can be taken: stock minus reservations (or plain stock when reservations are ignored). */
  available: number;
  availableFree: number;
  /** Physical warehouse stock, before reservations. */
  inStock: number;
  freeInStock: number;
}

/** Thrown when lines do not fit the available stock. `shortfalls` lists every short line. */
export class StockShortfallError extends Error {
  shortfalls: Shortfall[];
  /** True when the goods are physically there but promised to pre-orders. */
  reservedOnly: boolean;

  constructor(shortfalls: Shortfall[], reservedOnly: boolean) {
    const s = shortfalls[0];
    const extra = shortfalls.length > 1 ? ` (and ${shortfalls.length - 1} more)` : '';
    const what = s.requested > s.available
      ? `Only ${s.available} ${s.unit} of "${s.name}" available, ${s.requested} requested`
      : `Only ${s.availableFree} free ${s.unit} of "${s.name}" available, ${s.requestedFree} requested`;
    super(reservedOnly
      ? `${what}${extra}. The rest is reserved for pre-orders.`
      : `${what}${extra}.`);
    this.name = 'StockShortfallError';
    this.shortfalls = shortfalls;
    this.reservedOnly = reservedOnly;
  }
}

const toInt = (v: unknown) => {
  const n = parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** Parses request items into clean lines, merging repeats of the same product and dropping empty ones. */
export function normalizeLines(items: unknown): StockLine[] {
  if (!Array.isArray(items)) return [];
  const byProduct = new Map<string, StockLine>();
  for (const raw of items as any[]) {
    const productId = typeof raw?.productId === 'string' ? raw.productId : '';
    if (!productId) continue;
    const line = byProduct.get(productId) || { productId, quantity: 0, freeQuantity: 0 };
    line.quantity += toInt(raw.quantity);
    line.freeQuantity += toInt(raw.freeQuantity);
    byProduct.set(productId, line);
  }
  return [...byProduct.values()].filter(l => l.quantity > 0 || l.freeQuantity > 0);
}

/**
 * Takes a write lock on the products before anything reads their stock, so two transactions
 * checking the same products run one after the other: a row lock on PostgreSQL, the database
 * write lock on SQLite. Ids are locked in sorted order so two transactions cannot deadlock.
 */
export async function lockProducts(db: Db, productIds: string[]): Promise<void> {
  await lockStock(db, productIds);
}

/** Reserved quantities per product: the lines of waiting pre-orders. */
export async function reservedByProduct(
  db: Db,
  productIds?: string[],
  excludePreOrderIds: string[] = []
): Promise<Map<string, { quantity: number; freeQuantity: number }>> {
  const rows = await db.preOrderItem.findMany({
    where: {
      ...(productIds ? { productId: { in: productIds } } : {}),
      preOrder: {
        mode: 'RESERVATION',
        status: 'PENDING',
        ...(excludePreOrderIds.length ? { id: { notIn: excludePreOrderIds } } : {})
      }
    },
    select: { productId: true, quantity: true, freeQuantity: true }
  });
  const map = new Map<string, { quantity: number; freeQuantity: number }>();
  for (const r of rows) {
    const m = map.get(r.productId) || { quantity: 0, freeQuantity: 0 };
    m.quantity += r.quantity;
    m.freeQuantity += r.freeQuantity;
    map.set(r.productId, m);
  }
  return map;
}

export interface CheckOptions {
  /** Pre-orders whose own reservation should not count against them (when loading or editing them). */
  excludePreOrderIds?: string[];
  /** Check physical stock only (admin override). */
  ignoreReservations?: boolean;
  /**
   * Regular and free stock form one pool (quantity + free must fit available + availableFree),
   * as in warehouse counter sales where free units can come from regular stock.
   */
  pooled?: boolean;
}

/**
 * Locks the products, then checks the lines against available stock. Throws
 * StockShortfallError listing every short line; nothing is changed.
 */
export async function lockAndCheckAvailability(db: Db, lines: StockLine[], opts: CheckOptions = {}): Promise<void> {
  if (lines.length === 0) return;
  const ids = lines.map(l => l.productId);
  await lockProducts(db, ids);

  const [catalog, stock] = await Promise.all([
    db.product.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, unit: true } }),
    readStock(db, ids)
  ]);
  const byId = new Map(catalog.map(p => {
    const s = stock.get(p.id);
    return [p.id, { ...p, currentStock: s?.stock || 0, freeStock: s?.free || 0 }];
  }));
  const reserved = opts.ignoreReservations
    ? new Map<string, { quantity: number; freeQuantity: number }>()
    : await reservedByProduct(db, ids, opts.excludePreOrderIds);

  const shortfalls: Shortfall[] = [];
  let physicalShort = false;
  for (const line of lines) {
    const p = byId.get(line.productId);
    if (!p) throw new Error('Product not found.');
    const r = reserved.get(p.id) || { quantity: 0, freeQuantity: 0 };
    const available = Math.max(0, p.currentStock - r.quantity);
    const availableFree = Math.max(0, p.freeStock - r.freeQuantity);
    const short = opts.pooled
      ? line.quantity + line.freeQuantity > available + availableFree
      : line.quantity > available || line.freeQuantity > availableFree;
    if (short) {
      const physical = opts.pooled
        ? line.quantity + line.freeQuantity > p.currentStock + p.freeStock
        : line.quantity > p.currentStock || line.freeQuantity > p.freeStock;
      if (physical) physicalShort = true;
      shortfalls.push({
        productId: p.id, name: p.name, unit: p.unit,
        requested: line.quantity, requestedFree: line.freeQuantity,
        available, availableFree,
        inStock: p.currentStock, freeInStock: p.freeStock
      });
    }
  }
  if (shortfalls.length) throw new StockShortfallError(shortfalls, !physicalShort);
}

/** Available stock for every finished product (for the rep's "N left"). No locking: display only. */
export async function availabilityList(db: Db) {
  const products = await db.product.findMany({ where: { isRawMaterial: false }, select: { id: true } });
  const ids = products.map(p => p.id);
  const [stock, reserved] = await Promise.all([readStock(db, ids), reservedByProduct(db)]);
  return products.map(p => {
    const r = reserved.get(p.id) || { quantity: 0, freeQuantity: 0 };
    const s = stock.get(p.id) || { stock: 0, free: 0 };
    return {
      productId: p.id,
      left: Math.max(0, s.stock - r.quantity),
      freeLeft: Math.max(0, s.free - r.freeQuantity),
      reserved: r.quantity,
      reservedFree: r.freeQuantity
    };
  });
}
