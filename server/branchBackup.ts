import type { Express, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import { prisma } from './prisma';
import { auditEvent } from './audit';
import { currentDistributorId, runUnscoped } from './tenancy';
import { verifyPassword, hashPassword } from './auth';
import { wipeInTx, type Part } from './dataWipe';

/*
 * Branch backup (/api/branch-data/backup, branch office logins only: see auth.ts).
 *
 * A JSON file of everything that belongs to the signed-in user's branch, plus the product catalog
 * for reference. Secrets are left out: passwords, shop order-link tokens and the settings PIN.
 * The file is marked scope "BRANCH" so the head-office restore (a whole-system import) refuses it.
 *
 * Every query carries its own branch filter and runs unscoped, like the data wipe.
 *
 * Branch restore (/api/branch-data/restore): puts a branch back to what one of its own backup files
 * holds. It replaces, not merges: the branch's current data is cleared and the file's data put in,
 * in one transaction, so a failure changes nothing. Logins are never overwritten (the file has no
 * passwords): logins that are missing are made again with a new random password, which the admin
 * then sets. Branch orders to head office and dispatches are shared records and are left alone.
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

// ---------------------------------------------------------------- restore

class RestoreError extends Error { constructor(message: string, public status = 400, public extra?: Record<string, unknown>) { super(message); } }

/** The plain columns of a model (no relations), from Prisma's own model list. */
const COLUMNS = new Map<string, Set<string>>();
function columns(model: string) {
  let c = COLUMNS.get(model);
  if (!c) {
    const m = Prisma.dmmf.datamodel.models.find(x => x.name === model);
    if (!m) throw new Error('Unknown model ' + model);
    c = new Set(m.fields.filter(f => f.kind === 'scalar' || f.kind === 'enum').map(f => f.name));
    COLUMNS.set(model, c);
  }
  return c;
}
/** A row from the file, cut down to the model's columns (fields from other versions are dropped). */
function clean(model: string, row: any, overrides: Record<string, unknown> = {}) {
  const out: Record<string, unknown> = {};
  for (const k of columns(model)) if (row && row[k] !== undefined) out[k] = row[k];
  return { ...out, ...overrides };
}
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);

async function insert(tx: Prisma.TransactionClient, model: string, rows: Record<string, unknown>[]) {
  const delegate = (tx as any)[model.charAt(0).toLowerCase() + model.slice(1)];
  for (let i = 0; i < rows.length; i += 500) await delegate.createMany({ data: rows.slice(i, i + 500) });
  return rows.length;
}

export async function restoreBranch(dist: string, file: any) {
  if (!file || file.scope !== BRANCH_BACKUP_SCOPE || !file.data) throw new RestoreError('This is not a branch backup file.');
  if (file.branch?.id !== dist) {
    throw new RestoreError(`This backup is from another branch (${file.branch?.name || file.branch?.code || 'unknown'}). You can only restore your own branch's backups.`);
  }
  const d = file.data;

  // Products the file uses must still be in the catalog.
  const used = new Set<string>();
  const addP = (id: unknown) => { if (typeof id === 'string' && id) used.add(id); };
  for (const o of list(d.orders)) { list(o.items).forEach(i => addP(i.productId)); list(o.returns).forEach(i => addP(i.productId)); }
  for (const p of list(d.preOrders)) list(p.items).forEach(i => addP(i.productId));
  for (const l of list(d.loadings)) list(l.items).forEach(i => addP(i.productId));
  for (const t of list(d.lorryTransfers)) list(t.items).forEach(i => addP(i.productId));
  [...list(d.lorryStocks), ...list(d.branchStock), ...list(d.stockMovements), ...list(d.incentiveSchemes)].forEach(r => addP(r.productId));
  const existing = new Set((await prisma.product.findMany({ where: { id: { in: [...used] } }, select: { id: true } })).map(p => p.id));
  const missing = [...used].filter(id => !existing.has(id));
  if (missing.length) {
    const names = new Map(list(d.products).map((p: any) => [p.id, p.name]));
    const shown = missing.map(id => names.get(id) || id);
    throw new RestoreError(`The backup uses products that are no longer in the catalog: ${shown.slice(0, 8).join(', ')}${shown.length > 8 ? ` and ${shown.length - 8} more` : ''}. Ask head office to add them back, then restore again.`, 409);
  }

  const result = await prisma.$transaction(async (tx) => {
    const n: Record<string, number> = {};
    // 1. Clear the branch (everything but logins and the shared branch orders/dispatches).
    await wipeInTx(tx, dist, new Set<Part>(['SALES', 'CUSTOMERS', 'STOCK', 'LORRIES', 'ALL']), { keepBranchOrders: true });
    await tx.distributorInventory.deleteMany({ where: { distributorId: dist } });

    // 2. Routes and lorries.
    const routes = list(d.routes);
    const R = new Set(routes.map(r => r.id));
    n.routes = await insert(tx, 'Route', routes.map(r => clean('Route', r, { distributorId: dist })));
    const lorries = list(d.lorries);
    const L = new Set(lorries.map(l => l.id));
    n.lorries = await insert(tx, 'Lorry', lorries.map(l => clean('Lorry', l, { distributorId: dist, routeId: R.has(l.routeId) ? l.routeId : null })));

    // 3. Logins: never overwritten. Existing ones of this branch get their lorry back; missing ones
    //    are made again with a random password.
    const needPassword: string[] = [];
    const skippedLogins: string[] = [];
    for (const u of list(d.users)) {
      if (!['REP', 'ADMIN', 'DISTRIBUTOR'].includes(u.role)) continue;
      const lorryId = L.has(u.lorryId) ? u.lorryId : null;
      const cur = await tx.user.findUnique({ where: { id: u.id }, select: { distributorId: true } });
      if (cur) {
        if (cur.distributorId === dist && lorryId) await tx.user.update({ where: { id: u.id }, data: { lorryId } });
        continue;
      }
      if (await tx.user.findUnique({ where: { username: u.username }, select: { id: true } })) { skippedLogins.push(u.username); continue; }
      await tx.user.create({
        data: {
          ...clean('User', u, { distributorId: dist, lorryId, supplierId: null }),
          password: hashPassword(randomBytes(18).toString('base64url'))
        } as any
      });
      needPassword.push(u.username);
    }
    const U = new Set((await tx.user.findMany({ where: { distributorId: dist }, select: { id: true } })).map(u => u.id));

    // 4. Shops and staff.
    const customers = list(d.customers);
    const C = new Set(customers.map(c => c.id));
    n.customers = await insert(tx, 'Customer', customers.map(c => clean('Customer', c, {
      distributorId: dist, routeId: R.has(c.routeId) ? c.routeId : null, orderLinkToken: null, orderLinkCreatedAt: null
    })));
    const employees = list(d.employees);
    const E = new Set(employees.map(e => e.id));
    n.employees = await insert(tx, 'Employee', employees.map(e => clean('Employee', e, {
      distributorId: dist, userId: U.has(e.userId) ? e.userId : null, lorryId: L.has(e.lorryId) ? e.lorryId : null
    })));
    n.attendances = await insert(tx, 'Attendance', list(d.attendances).filter(a => E.has(a.employeeId)).map(a => clean('Attendance', a)));
    n.salaryAdvances = await insert(tx, 'SalaryAdvance', list(d.salaryAdvances).filter(a => E.has(a.employeeId)).map(a => clean('SalaryAdvance', a)));
    n.payrolls = await insert(tx, 'Payroll', list(d.payrolls).filter(a => E.has(a.employeeId)).map(a => clean('Payroll', a)));

    // 5. Bank.
    const accounts = list(d.bankAccounts);
    const BA = new Set(accounts.map(a => a.id));
    n.bankAccounts = await insert(tx, 'BankAccount', accounts.map(a => clean('BankAccount', a, { distributorId: dist })));
    n.bankTransactions = await insert(tx, 'BankTransaction', accounts.flatMap(a => list(a.transactions)).filter(t => BA.has(t.accountId)).map(t => clean('BankTransaction', t)));

    // 6. Incentive schemes (one for a login that is gone is dropped, not widened to every rep).
    n.incentiveSchemes = await insert(tx, 'IncentiveScheme', list(d.incentiveSchemes)
      .filter(s => !s.userId || U.has(s.userId))
      .map(s => clean('IncentiveScheme', s, { distributorId: dist })));

    // 7. Bills, payments, pre-orders, visits.
    const orders = list(d.orders).filter(o => C.has(o.customerId));
    const O = new Set(orders.map(o => o.id));
    n.orders = await insert(tx, 'Order', orders.map(o => clean('Order', o, {
      distributorId: dist, lorryId: L.has(o.lorryId) ? o.lorryId : null, routeId: R.has(o.routeId) ? o.routeId : null, repId: U.has(o.repId) ? o.repId : null
    })));
    n.orderItems = await insert(tx, 'OrderItem', orders.flatMap(o => list(o.items)).filter(i => O.has(i.orderId)).map(i => clean('OrderItem', i)));
    n.orderReturns = await insert(tx, 'OrderReturn', orders.flatMap(o => list(o.returns)).filter(i => O.has(i.orderId)).map(i => clean('OrderReturn', i)));
    const payments = list(d.customerPayments).filter(p => C.has(p.customerId));
    const P = new Set(payments.map(p => p.id));
    n.payments = await insert(tx, 'CustomerPayment', payments.map(p => clean('CustomerPayment', p, { lorryId: L.has(p.lorryId) ? p.lorryId : null })));
    n.paymentLinks = await insert(tx, 'BillPaymentAllocation', list(d.billPaymentAllocations).filter(a => P.has(a.paymentId) && O.has(a.orderId)).map(a => clean('BillPaymentAllocation', a)));
    const preOrders = list(d.preOrders).filter(p => C.has(p.customerId));
    const PO = new Set(preOrders.map(p => p.id));
    n.preOrders = await insert(tx, 'PreOrder', preOrders.map(p => clean('PreOrder', p, { distributorId: dist, lorryId: L.has(p.lorryId) ? p.lorryId : null })));
    n.preOrderItems = await insert(tx, 'PreOrderItem', preOrders.flatMap(p => list(p.items)).filter(i => PO.has(i.preOrderId)).map(i => clean('PreOrderItem', i)));
    n.visits = await insert(tx, 'CustomerVisit', list(d.customerVisits).filter(v => C.has(v.customerId) && L.has(v.lorryId)).map(v => clean('CustomerVisit', v)));

    // 8. Lorry work: loading sheets, expenses, transfers, lorry stock.
    const loadings = list(d.loadings).filter(l => L.has(l.lorryId));
    const LD = new Set(loadings.map(l => l.id));
    n.loadings = await insert(tx, 'LorryLoading', loadings.map(l => clean('LorryLoading', l)));
    n.loadingItems = await insert(tx, 'LorryLoadingItem', loadings.flatMap(l => list(l.items)).filter(i => LD.has(i.loadingId)).map(i => clean('LorryLoadingItem', i)));
    n.expenses = await insert(tx, 'Expense', list(d.expenses).map(e => clean('Expense', e, {
      distributorId: dist, lorryId: L.has(e.lorryId) ? e.lorryId : null, loadingId: LD.has(e.loadingId) ? e.loadingId : null
    })));
    const transfers = list(d.lorryTransfers).filter(t => L.has(t.fromLorryId));
    const T = new Set(transfers.map(t => t.id));
    n.lorryTransfers = await insert(tx, 'LorryStockTransfer', transfers.map(t => clean('LorryStockTransfer', t, { distributorId: dist })));
    await insert(tx, 'LorryStockTransferItem', transfers.flatMap(t => list(t.items)).filter(i => T.has(i.transferId)).map(i => clean('LorryStockTransferItem', i)));
    n.lorryStock = await insert(tx, 'LorryStock', list(d.lorryStocks).filter(s => L.has(s.lorryId)).map(s => clean('LorryStock', s)));

    // 9. Branch stock and its history.
    n.branchStock = await insert(tx, 'DistributorInventory', list(d.branchStock).map(s => clean('DistributorInventory', s, { distributorId: dist })));
    n.stockMovements = await insert(tx, 'StockMovement', list(d.stockMovements).map(s => clean('StockMovement', s, { distributorId: dist })));

    return { restored: n, needPassword, skippedLogins };
  }, { timeout: 180_000, maxWait: 20_000 });

  return { ...result, exportedAt: file.exportedAt || null };
}

export function registerBranchBackupRoutes(app: Express) {
  app.post('/api/branch-data/restore', async (req: Request, res: Response) => {
    try {
      const dist = currentDistributorId();
      if (!dist) return res.status(403).json({ error: 'Head office restores from the supplier portal.' });
      if (String(req.body?.confirm || '').trim() !== 'RESTORE') return res.status(400).json({ error: 'Type RESTORE to confirm.' });
      const me = await runUnscoped(() => prisma.user.findUnique({ where: { id: req.authUser!.id }, select: { password: true } }));
      if (!me || !verifyPassword(String(req.body?.password || ''), me.password)) {
        return res.status(403).json({ error: 'Wrong password. Nothing was changed.' });
      }
      const out = await runUnscoped(() => restoreBranch(dist, req.body?.file));
      console.log(`[Branch Restore] by ${req.authUser?.username || '?'} | branch ${dist} | file from ${out.exportedAt || '?'}`);
      await auditEvent('BRANCH_RESTORED', { label: `Backup from ${out.exportedAt || 'unknown date'}`, distributorId: dist });
      res.json({ success: true, ...out });
    } catch (err: any) {
      if (err instanceof RestoreError) return res.status(err.status).json({ error: err.message });
      console.error('[Branch Restore Error]', err);
      const clash = err?.code === 'P2002';
      res.status(clash ? 409 : 500).json({
        error: clash
          ? 'Some records in the backup clash with records added elsewhere since (for example the same bill or vehicle number). Nothing was changed.'
          : 'The restore failed and nothing was changed: ' + (err?.message || 'unknown error')
      });
    }
  });

  app.get('/api/branch-data/backup', async (req: Request, res: Response) => {
    try {
      const dist = currentDistributorId();
      if (!dist) return res.status(403).json({ error: 'Head office downloads the full backup from the supplier portal.' });
      const snapshot = await runUnscoped(() => branchSnapshot(dist));
      console.log(`[Branch Backup] by ${req.authUser?.username || '?'} | branch ${dist}`);
      await auditEvent('BACKUP_DOWNLOADED', { label: 'Branch backup', distributorId: dist });
      res.setHeader('Cache-Control', 'no-store');
      res.json(snapshot);
    } catch (err: any) {
      console.error('[Branch Backup Error]', err);
      res.status(500).json({ error: 'Could not make the backup: ' + (err?.message || 'unknown error') });
    }
  });
}
