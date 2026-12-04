import { basePrisma as db } from './prisma';
import { readStoredValue, writeStoredValue } from './appSettings';

const STOCK_MOVED_KEY = 'tenancyV1StockMoved';

/** The distributor that owns records from before distributors were separated: DIST-01, or the first one. */
async function defaultDistributor() {
  return (await db.distributor.findFirst({ where: { code: 'DIST-01' } }))
    || db.distributor.findFirst({ orderBy: { code: 'asc' } });
}

/**
 * Gives every record without a distributor to the default distributor, so no office user or
 * rep is left unlinked (they could not sign in). Safe to run on every start: it only touches
 * rows that have no distributor. Head-office rows (SUPPLIER logins, head-office stock
 * movements) are left alone.
 */
export async function assignUnownedRecords(): Promise<void> {
  const target = await defaultDistributor();
  if (!target) return;
  const d = target.id;
  const where = { distributorId: null };
  const data = { distributorId: d };

  const counts = await db.$transaction([
    db.user.updateMany({ where: { ...where, role: { in: ['ADMIN', 'DISTRIBUTOR', 'REP'] } }, data }),
    db.lorry.updateMany({ where, data }),
    db.route.updateMany({ where, data }),
    db.customer.updateMany({ where, data }),
    db.order.updateMany({ where, data }),
    db.preOrder.updateMany({ where, data }),
    db.expense.updateMany({ where, data }),
    db.employee.updateMany({ where, data }),
    db.bankAccount.updateMany({ where, data }),
    db.lorryStockTransfer.updateMany({ where, data })
  ]);
  const moved = counts.reduce((a, c) => a + c.count, 0);
  if (moved > 0) console.log(`[Distributors] Linked ${moved} record(s) without a distributor to ${target.code}.`);
}

/**
 * One time: before distributors were separated, the office loaded lorries from the main
 * warehouse. That stock becomes the default distributor's branch stock, so its office sees
 * the same numbers. The head-office warehouse starts from zero.
 */
export async function moveMainStockToDefaultDistributor(): Promise<void> {
  if (await readStoredValue(STOCK_MOVED_KEY)) return;
  const target = await defaultDistributor();
  if (!target) return;

  const products = await db.product.findMany({
    where: { OR: [{ currentStock: { not: 0 } }, { freeStock: { not: 0 } }, { damageStock: { not: 0 } }] },
    select: { id: true, currentStock: true, freeStock: true, damageStock: true, minStockAlert: true }
  });

  await db.$transaction(async tx => {
    for (const p of products) {
      await tx.distributorInventory.upsert({
        where: { distributorId_productId: { distributorId: target.id, productId: p.id } },
        update: {
          stockQuantity: { increment: p.currentStock },
          freeStock: { increment: p.freeStock },
          damageStock: { increment: p.damageStock }
        },
        create: {
          distributorId: target.id,
          productId: p.id,
          stockQuantity: p.currentStock,
          freeStock: p.freeStock,
          damageStock: p.damageStock,
          minStockAlert: p.minStockAlert
        }
      });
      await tx.stockMovement.create({
        data: {
          productId: p.id,
          distributorId: target.id,
          type: 'TENANCY_TRANSFER',
          quantity: p.currentStock,
          isFreeIssue: false,
          notes: `Main warehouse stock moved to ${target.code} branch stock (free ${p.freeStock}, damaged ${p.damageStock})`
        }
      });
      await tx.product.update({ where: { id: p.id }, data: { currentStock: 0, freeStock: 0, damageStock: 0 } });
    }
  }, { timeout: 120000 });

  await writeStoredValue(STOCK_MOVED_KEY, { at: new Date().toISOString(), distributor: target.code, products: products.length });
  console.log(`[Distributors] Moved main warehouse stock of ${products.length} product(s) to ${target.code}.`);
}
