import type { Express, Request, Response } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from './prisma';
import { auditEvent } from './audit';
import { currentDistributorId, runUnscoped } from './tenancy';
import { verifyPassword } from './auth';

/*
 * Selective data wipe.
 *   Head office (/api/database, SUPPLIER only): every branch or one chosen branch.
 *   Branch office (/api/branch-data, ADMIN and DISTRIBUTOR): its own branch only, taken from the
 *   login, and only after re-entering its password.
 *
 * What can be ticked:
 *   SALES      bills, returns, payments and cheques, pre-orders, loading sheets, visits, lorry
 *              transfers. Kept shops' balances go back to zero (their bills are gone).
 *   CUSTOMERS  the shops themselves (needs SALES: bills belong to shops).
 *   STOCK      every stock figure to zero (branch, lorry, and head-office warehouse when wiping
 *              every branch) and the stock history. Products and prices stay.
 *   REPS       rep logins. Office and head-office logins always stay.
 *   LORRIES    lorries with their stock, loading sheets, GPS history and transfers. Bills and
 *              expenses on them stay, without the lorry.
 *   ALL        all of the above plus routes, expenses, staff and payroll, bank accounts, incentive
 *              schemes and branch orders/dispatches; for every branch also the product catalog,
 *              head-office purchase orders and manufacturing.
 * Always kept: branches (distributors), office and head-office logins, suppliers, settings.
 *
 * Every query below carries its own filter, so the work runs unscoped (the request scope's
 * automatic filters would otherwise be merged into these hand-written ones).
 */

export const WIPE_PARTS = ['CUSTOMERS', 'STOCK', 'REPS', 'LORRIES', 'SALES', 'ALL'] as const;
export type Part = typeof WIPE_PARTS[number];
const CONFIRM_WORD = 'DELETE';

/** What a selection really removes, with the parts it needs. */
export function resolveParts(input: unknown): Set<Part> {
  const parts = new Set<Part>((Array.isArray(input) ? input : []).filter((p): p is Part => WIPE_PARTS.includes(p)));
  if (parts.has('ALL')) WIPE_PARTS.forEach(p => parts.add(p));
  if (parts.has('CUSTOMERS')) parts.add('SALES');
  return parts;
}

function filters(dist: string | null) {
  const own = dist ? { distributorId: dist } : {};
  return {
    own,
    byCustomer: dist ? { customer: own } : {},
    byLorry: dist ? { lorry: own } : {},
    byOrder: dist ? { order: own } : {}
  };
}

/** How many records each part would remove (shown before the wipe). */
async function preview(dist: string | null) {
  const f = filters(dist);
  const [bills, payments, preOrders, loadings, customers, reps, lorries, branchStockRows, lorryStockRows, movements,
    routes, expenses, employees, bankAccounts, products] = await Promise.all([
    prisma.order.count({ where: f.own }),
    prisma.customerPayment.count({ where: f.byCustomer }),
    prisma.preOrder.count({ where: f.own }),
    prisma.lorryLoading.count({ where: f.byLorry }),
    prisma.customer.count({ where: f.own }),
    prisma.user.count({ where: { role: 'REP', ...f.own } }),
    prisma.lorry.count({ where: f.own }),
    prisma.distributorInventory.count({ where: { ...f.own, OR: [{ stockQuantity: { not: 0 } }, { freeStock: { not: 0 } }, { damageStock: { not: 0 } }] } }),
    prisma.lorryStock.count({ where: f.byLorry }),
    prisma.stockMovement.count({ where: f.own }),
    prisma.route.count({ where: f.own }),
    prisma.expense.count({ where: f.own }),
    prisma.employee.count({ where: f.own }),
    prisma.bankAccount.count({ where: f.own }),
    dist ? Promise.resolve(0) : prisma.product.count()
  ]);
  return {
    SALES: { bills, payments, preOrders, loadings },
    CUSTOMERS: { customers },
    STOCK: { branchStockRows, lorryStockRows, movements },
    REPS: { reps },
    LORRIES: { lorries },
    ALL: { routes, expenses, employees, bankAccounts, products }
  };
}

export type WipeOptions = {
  /** Leave the branch's orders to head office and its dispatches alone (they are shared records). */
  keepBranchOrders?: boolean;
};

/**
 * Removes the chosen parts inside the caller's transaction and returns what was removed.
 * Used by the wipe below and by the branch restore (./branchBackup.ts).
 */
export async function wipeInTx(tx: Prisma.TransactionClient, dist: string | null, parts: Set<Part>, opts: WipeOptions = {}) {
  const f = filters(dist);
  const done: Record<string, number> = {};
  const note = (key: string, r: { count: number }) => { done[key] = (done[key] || 0) + r.count; };
  {
    // ---- Sales & bills (first: everything else hangs off bills and payments)
    if (parts.has('SALES')) {
      note('paymentLinks', await tx.billPaymentAllocation.deleteMany({ where: dist ? { payment: { customer: f.own } } : {} }));
      note('payments', await tx.customerPayment.deleteMany({ where: f.byCustomer }));
      note('preOrderLines', await tx.preOrderItem.deleteMany({ where: dist ? { preOrder: f.own } : {} }));
      note('preOrders', await tx.preOrder.deleteMany({ where: f.own }));
      note('visits', await tx.customerVisit.deleteMany({ where: f.byCustomer }));
      note('returns', await tx.orderReturn.deleteMany({ where: f.byOrder }));
      note('billLines', await tx.orderItem.deleteMany({ where: f.byOrder }));
      note('bills', await tx.order.deleteMany({ where: f.own }));
      note('loadingLines', await tx.lorryLoadingItem.deleteMany({ where: dist ? { loading: { lorry: f.own } } : {} }));
      note('loadings', await tx.lorryLoading.deleteMany({ where: f.byLorry }));
      note('transferLines', await tx.lorryStockTransferItem.deleteMany({ where: dist ? { transfer: f.own } : {} }));
      note('transfers', await tx.lorryStockTransfer.deleteMany({ where: f.own }));
      if (!parts.has('CUSTOMERS')) {
        // The shops stay but their bills are gone: nothing is owed any more.
        await tx.customer.updateMany({
          where: f.own,
          data: { outstandingBalance: 0, returnCreditBalance: 0, creditFrozen: false, creditFrozenReason: null, creditFrozenAt: null }
        });
      }
    }

    // ---- Customers
    if (parts.has('CUSTOMERS')) {
      note('customers', await tx.customer.deleteMany({ where: f.own }));
    }

    // ---- Reps (only REP logins; office and head-office logins stay)
    if (parts.has('REPS')) {
      const reps = (await tx.user.findMany({ where: { role: 'REP', ...f.own }, select: { id: true } })).map(r => r.id);
      if (reps.length) {
        await tx.order.updateMany({ where: { repId: { in: reps } }, data: { repId: null } });
        await tx.preOrder.updateMany({ where: { userId: { in: reps } }, data: { userId: null } });
        await tx.employee.updateMany({ where: { userId: { in: reps } }, data: { userId: null } });
        note('repIncentives', await tx.incentiveScheme.deleteMany({ where: { userId: { in: reps } } }));
        note('reps', await tx.user.deleteMany({ where: { id: { in: reps } } }));
      }
    }

    // ---- Lorries
    if (parts.has('LORRIES')) {
      const lorries = (await tx.lorry.findMany({ where: f.own, select: { id: true } })).map(l => l.id);
      if (lorries.length) {
        const ids = { in: lorries };
        await tx.lorryStock.deleteMany({ where: { lorryId: ids } });
        await tx.lorryLoadingItem.deleteMany({ where: { loading: { lorryId: ids } } });
        await tx.expense.updateMany({ where: { loading: { lorryId: ids } }, data: { loadingId: null } });
        note('loadings', await tx.lorryLoading.deleteMany({ where: { lorryId: ids } }));
        await tx.lorryLocationHistory.deleteMany({ where: { lorryId: ids } });
        await tx.customerVisit.deleteMany({ where: { lorryId: ids } });
        const transfers = (await tx.lorryStockTransfer.findMany({ where: { OR: [{ fromLorryId: ids }, { toLorryId: ids }] }, select: { id: true } })).map(t => t.id);
        await tx.lorryStockTransferItem.deleteMany({ where: { transferId: { in: transfers } } });
        await tx.lorryStockTransfer.deleteMany({ where: { id: { in: transfers } } });
        // Bills, payments, expenses and people stay, without the lorry.
        await tx.order.updateMany({ where: { lorryId: ids }, data: { lorryId: null } });
        await tx.preOrder.updateMany({ where: { lorryId: ids }, data: { lorryId: null } });
        await tx.customerPayment.updateMany({ where: { lorryId: ids }, data: { lorryId: null } });
        await tx.expense.updateMany({ where: { lorryId: ids }, data: { lorryId: null } });
        await tx.user.updateMany({ where: { lorryId: ids }, data: { lorryId: null } });
        await tx.employee.updateMany({ where: { lorryId: ids }, data: { lorryId: null } });
        note('lorries', await tx.lorry.deleteMany({ where: { id: ids } }));
      }
    }

    // ---- Stock: every figure to zero, history gone. Products and prices stay.
    if (parts.has('STOCK')) {
      note('lorryStock', await tx.lorryStock.deleteMany({ where: f.byLorry }));
      note('stockHistory', await tx.stockMovement.deleteMany({ where: f.own }));
      note('branchStock', await tx.distributorInventory.updateMany({ where: f.own, data: { stockQuantity: 0, freeStock: 0, damageStock: 0 } }));
      if (!dist) note('warehouseStock', await tx.product.updateMany({ data: { currentStock: 0, freeStock: 0, damageStock: 0 } }));
    }

    // ---- Everything else
    if (parts.has('ALL')) {
      note('expenses', await tx.expense.deleteMany({ where: f.own }));
      note('incentives', await tx.incentiveScheme.deleteMany({ where: f.own }));
      note('staff', await tx.employee.deleteMany({ where: f.own })); // attendance, advances, payroll go with them
      note('bankAccounts', await tx.bankAccount.deleteMany({ where: f.own })); // their transactions go with them
      if (!opts.keepBranchOrders) {
        await tx.distributorPOItem.deleteMany({ where: dist ? { po: f.own } : {} });
        note('branchOrders', await tx.distributorPO.deleteMany({ where: f.own }));
        await tx.stockDispatchItem.deleteMany({ where: dist ? { dispatch: f.own } : {} });
        note('dispatches', await tx.stockDispatch.deleteMany({ where: f.own }));
      }
      await tx.lorry.updateMany({ where: f.own, data: { routeId: null } });
      note('routes', await tx.route.deleteMany({ where: f.own }));
      if (!dist) {
        // Head-office side, only when wiping every branch: the catalog and what depends on it.
        await tx.distributorInventory.deleteMany({});
        await tx.productionRunItem.deleteMany({});
        note('productionRuns', await tx.productionRun.deleteMany({}));
        await tx.recipeItem.deleteMany({});
        note('recipes', await tx.recipe.deleteMany({}));
        await tx.purchaseOrderItem.deleteMany({});
        note('purchaseOrders', await tx.purchaseOrder.deleteMany({}));
        await tx.supplier.updateMany({ data: { outstandingBalance: 0 } });
        note('products', await tx.product.deleteMany({}));
      }
    }
  }
  return done;
}

async function wipe(dist: string | null, parts: Set<Part>) {
  return prisma.$transaction(tx => wipeInTx(tx, dist, parts), { timeout: 120_000, maxWait: 20_000 });
}

export function registerDataWipeRoutes(app: Express) {
  async function branchOf(req: Request, res: Response): Promise<string | null | undefined> {
    const raw = String(req.query.distributorId ?? req.body?.distributorId ?? '').trim();
    if (!raw || raw === 'ALL') return null;
    const d = await prisma.distributor.findUnique({ where: { id: raw }, select: { id: true } });
    if (!d) { res.status(404).json({ error: 'Branch not found.' }); return undefined; }
    return d.id;
  }

  app.get('/api/database/wipe-preview', async (req: Request, res: Response) => {
    try {
      const dist = await branchOf(req, res);
      if (dist === undefined) return;
      res.json(await preview(dist));
    } catch (err: any) {
      console.error('[Wipe Preview Error]', err);
      res.status(500).json({ error: 'Could not count the data.' });
    }
  });

  // ---------- Branch office: its own branch only
  const ownBranch = (res: Response): string | null => {
    const dist = currentDistributorId();
    if (!dist) { res.status(403).json({ error: 'Head office wipes data from the supplier portal.' }); return null; }
    return dist;
  };

  app.get('/api/branch-data/wipe-preview', async (_req: Request, res: Response) => {
    try {
      const dist = ownBranch(res);
      if (!dist) return;
      res.json(await runUnscoped(() => preview(dist)));
    } catch (err: any) {
      console.error('[Wipe Preview Error]', err);
      res.status(500).json({ error: 'Could not count the data.' });
    }
  });

  app.post('/api/branch-data/wipe', async (req: Request, res: Response) => {
    try {
      const dist = ownBranch(res);
      if (!dist) return;
      const parts = resolveParts(req.body?.parts);
      if (!parts.size) return res.status(400).json({ error: 'Tick at least one thing to remove.' });
      if (String(req.body?.confirm || '').trim() !== CONFIRM_WORD) {
        return res.status(400).json({ error: `Type ${CONFIRM_WORD} to confirm.` });
      }
      const me = await runUnscoped(() => prisma.user.findUnique({ where: { id: req.authUser!.id }, select: { password: true } }));
      if (!me || !verifyPassword(String(req.body?.password || ''), me.password)) {
        return res.status(403).json({ error: 'Wrong password. Nothing was removed.' });
      }
      const removed = await runUnscoped(() => wipe(dist, parts));
      console.log(`[Data Wipe] by ${req.authUser?.username || '?'} (branch office) | branch ${dist} | ${[...parts].join(', ')}`);
      await auditEvent('DATA_WIPED', { label: [...parts].join(', '), changes: { parts: [...parts], removed }, distributorId: dist });
      res.json({ success: true, parts: [...parts], removed });
    } catch (err: any) {
      console.error('[Data Wipe Error]', err);
      res.status(500).json({ error: 'The wipe failed and nothing was removed: ' + (err?.message || 'unknown error') });
    }
  });

  // ---------- Head office
  app.post('/api/database/wipe', async (req: Request, res: Response) => {
    try {
      const dist = await branchOf(req, res);
      if (dist === undefined) return;
      const parts = resolveParts(req.body?.parts);
      if (!parts.size) return res.status(400).json({ error: 'Tick at least one thing to remove.' });
      if (String(req.body?.confirm || '').trim() !== CONFIRM_WORD) {
        return res.status(400).json({ error: `Type ${CONFIRM_WORD} to confirm.` });
      }
      const removed = await wipe(dist, parts);
      console.log(`[Data Wipe] by ${req.authUser?.username || '?'} | branch ${dist || 'ALL'} | ${[...parts].join(', ')}`);
      await auditEvent('DATA_WIPED', { label: `${dist ? 'One branch' : 'All branches'}: ${[...parts].join(', ')}`, changes: { parts: [...parts], removed }, distributorId: dist || null });
      res.json({ success: true, parts: [...parts], removed });
    } catch (err: any) {
      console.error('[Data Wipe Error]', err);
      res.status(500).json({ error: 'The wipe failed and nothing was removed: ' + (err?.message || 'unknown error') });
    }
  });
}
