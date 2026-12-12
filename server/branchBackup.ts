import type { Express, Request, Response } from 'express';
import { prisma } from './prisma';
import { currentDistributorId, runUnscoped } from './tenancy';

/*
 * Branch backup (/api/branch-data/backup, branch office logins only: see auth.ts).
 *
 * A JSON file of everything that belongs to the signed-in user's branch, plus the product catalog
 * for reference. Secrets are left out: passwords, shop order-link tokens and the settings PIN.
 * The file is marked scope "BRANCH" so the head-office restore (a whole-system import) refuses it.
 *
 * Every query carries its own branch filter and runs unscoped, like the data wipe.
 */

export const BRANCH_BACKUP_SCOPE = 'BRANCH';

async function branchSnapshot(dist: string) {
  const own = { distributorId: dist };
  const byLorry = { lorry: own };
  const byCustomer = { customer: own };
  const byEmployee = { employee: own };

  const [
    distributor, users, routes, lorries, lorryStocks, customers, loadings, orders, customerPayments,
    billPaymentAllocations, preOrders, customerVisits, lorryTransfers, expenses, employees, attendances,
    salaryAdvances, payrolls, bankAccounts, incentiveSchemes, branchStock, stockMovements, branchOrders,
    dispatches, products
  ] = await Promise.all([
    prisma.distributor.findUnique({ where: { id: dist } }),
    // Never the password.
    prisma.user.findMany({
      where: own,
      select: { id: true, username: true, fullName: true, role: true, phone: true, lorryId: true, distributorId: true, status: true, monthlyTarget: true, dailyTarget: true, targetNewClients: true, createdAt: true, updatedAt: true }
    }),
    prisma.route.findMany({ where: own }),
    prisma.lorry.findMany({ where: own }),
    prisma.lorryStock.findMany({ where: byLorry }),
    prisma.customer.findMany({ where: own }),
    prisma.lorryLoading.findMany({ where: byLorry, include: { items: true } }),
    prisma.order.findMany({ where: own, include: { items: true, returns: true } }),
    prisma.customerPayment.findMany({ where: byCustomer }),
    prisma.billPaymentAllocation.findMany({ where: { payment: byCustomer } }),
    prisma.preOrder.findMany({ where: own, include: { items: true } }),
    prisma.customerVisit.findMany({ where: byCustomer }),
    prisma.lorryStockTransfer.findMany({ where: own, include: { items: true } }),
    prisma.expense.findMany({ where: own }),
    prisma.employee.findMany({ where: own }),
    prisma.attendance.findMany({ where: byEmployee }),
    prisma.salaryAdvance.findMany({ where: byEmployee }),
    prisma.payroll.findMany({ where: byEmployee }),
    prisma.bankAccount.findMany({ where: own, include: { transactions: true } }),
    prisma.incentiveScheme.findMany({ where: own }),
    prisma.distributorInventory.findMany({ where: own }),
    prisma.stockMovement.findMany({ where: own }),
    prisma.distributorPO.findMany({ where: own, include: { items: true } }),
    prisma.stockDispatch.findMany({ where: own, include: { items: true } }),
    // The catalog, for reference (names and prices of the products in the bills). Head-office
    // warehouse figures and cost prices are left out.
    prisma.product.findMany({
      select: { id: true, sku: true, barcode: true, name: true, category: true, unit: true, unitPrice: true, isRawMaterial: true, priceTiers: { select: { minQty: true, unitPrice: true } } }
    })
  ]);

  const data = {
    distributor, users, routes, lorries, lorryStocks,
    // Never the order-link token: it lets anyone order for the shop.
    customers: customers.map(({ orderLinkToken: _token, ...c }) => c), loadings, orders, customerPayments,
    billPaymentAllocations, preOrders, customerVisits, lorryTransfers, expenses, employees, attendances,
    salaryAdvances, payrolls, bankAccounts, incentiveSchemes, branchStock, stockMovements, branchOrders,
    dispatches, products
  };
  const counts: Record<string, number> = {};
  for (const [k, v] of Object.entries(data)) if (Array.isArray(v)) counts[k] = v.length;

  return {
    version: '1.0.0',
    system: 'Wasthra Ceylon Distribution System',
    scope: BRANCH_BACKUP_SCOPE,
    branch: distributor ? { id: distributor.id, code: distributor.code, name: distributor.name } : { id: dist },
    exportedAt: new Date().toISOString(),
    counts,
    data
  };
}

export function registerBranchBackupRoutes(app: Express) {
  app.get('/api/branch-data/backup', async (req: Request, res: Response) => {
    try {
      const dist = currentDistributorId();
      if (!dist) return res.status(403).json({ error: 'Head office downloads the full backup from the supplier portal.' });
      const snapshot = await runUnscoped(() => branchSnapshot(dist));
      console.log(`[Branch Backup] by ${req.authUser?.username || '?'} | branch ${dist}`);
      res.setHeader('Cache-Control', 'no-store');
      res.json(snapshot);
    } catch (err: any) {
      console.error('[Branch Backup Error]', err);
      res.status(500).json({ error: 'Could not make the backup: ' + (err?.message || 'unknown error') });
    }
  });
}
