import { Prisma } from '@prisma/client';
import { currentDistributorId } from './tenancy';

// ========================================================
// WHOSE WAREHOUSE STOCK
// A distributor's warehouse is their own branch stock (DistributorInventory), filled by
// head-office dispatches. Head office (no distributor scope) works on the head-office
// warehouse: the stock fields on Product. Code that moves warehouse stock calls these
// helpers, so the same route works for a branch office and for head office.
// ========================================================

type Db = Prisma.TransactionClient;

export interface StockFigures {
  stock: number;
  free: number;
  damage: number;
  minAlert: number;
}

export interface StockChange {
  stock?: number;
  free?: number;
  damage?: number;
}

const ZERO: StockFigures = { stock: 0, free: 0, damage: 0, minAlert: 10 };

/** Stock per product in the current warehouse. Products with no branch row count as zero. */
export async function readStock(db: Db, productIds?: string[]): Promise<Map<string, StockFigures>> {
  const distributorId = currentDistributorId();
  const map = new Map<string, StockFigures>();
  if (!distributorId) {
    const products = await db.product.findMany({
      where: productIds ? { id: { in: productIds } } : undefined,
      select: { id: true, currentStock: true, freeStock: true, damageStock: true, minStockAlert: true }
    });
    for (const p of products) {
      map.set(p.id, { stock: p.currentStock, free: p.freeStock, damage: p.damageStock, minAlert: p.minStockAlert });
    }
    return map;
  }
  const rows = await db.distributorInventory.findMany({
    where: { distributorId, ...(productIds ? { productId: { in: productIds } } : {}) },
    select: { productId: true, stockQuantity: true, freeStock: true, damageStock: true, minStockAlert: true }
  });
  for (const r of rows) {
    map.set(r.productId, { stock: r.stockQuantity, free: r.freeStock, damage: r.damageStock, minAlert: r.minStockAlert });
  }
  for (const id of productIds || []) if (!map.has(id)) map.set(id, { ...ZERO });
  return map;
}

/** Stock of one product in the current warehouse. */
export async function readOne(db: Db, productId: string): Promise<StockFigures> {
  return (await readStock(db, [productId])).get(productId) || { ...ZERO };
}

const inc = (n?: number) => (n ? { increment: n } : undefined);

/** Adds (positive) or takes (negative) stock in the current warehouse. */
export async function changeStock(db: Db, productId: string, change: StockChange): Promise<void> {
  if (!change.stock && !change.free && !change.damage) return;
  const distributorId = currentDistributorId();
  if (!distributorId) {
    await db.product.update({
      where: { id: productId },
      data: { currentStock: inc(change.stock), freeStock: inc(change.free), damageStock: inc(change.damage) }
    });
    return;
  }
  await db.distributorInventory.upsert({
    where: { distributorId_productId: { distributorId, productId } },
    update: { stockQuantity: inc(change.stock), freeStock: inc(change.free), damageStock: inc(change.damage) },
    create: {
      distributorId,
      productId,
      stockQuantity: change.stock || 0,
      freeStock: change.free || 0,
      damageStock: change.damage || 0
    }
  });
}

/**
 * Takes a write lock on the products' stock rows before anything reads them, so two
 * transactions moving the same products run one after the other: a row lock on PostgreSQL,
 * the database write lock on SQLite. Sorted order, so two transactions cannot deadlock.
 */
export async function lockStock(db: Db, productIds: string[]): Promise<void> {
  const distributorId = currentDistributorId();
  for (const productId of [...new Set(productIds)].sort()) {
    if (!distributorId) {
      await db.product.update({ where: { id: productId }, data: { currentStock: { increment: 0 } } });
    } else {
      await db.distributorInventory.upsert({
        where: { distributorId_productId: { distributorId, productId } },
        update: { stockQuantity: { increment: 0 } },
        create: { distributorId, productId, stockQuantity: 0 }
      });
    }
  }
}

/**
 * Shows products with the current warehouse's figures in currentStock / freeStock /
 * damageStock / minStockAlert, so screens keep reading the same fields.
 */
export async function withBranchStock<T extends { id: string; minStockAlert?: number }>(db: Db, products: T[]): Promise<T[]> {
  if (!currentDistributorId() || products.length === 0) return products;
  const stock = await readStock(db, products.map(p => p.id));
  return products.map(p => {
    const s = stock.get(p.id) || ZERO;
    return { ...p, currentStock: s.stock, freeStock: s.free, damageStock: s.damage, minStockAlert: s.minAlert };
  });
}
