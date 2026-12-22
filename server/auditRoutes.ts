import type { Express, Request, Response } from 'express';
import { prisma } from './prisma';

/**
 * Reading the audit trail (see ./audit.ts). Branch admins see their own branch (the distributor
 * scope does that); head office sees every branch and can pick one.
 */

/** Groups of record types, as the filter on the Activity page offers them. */
export const AUDIT_AREAS: Record<string, { label: string; entities?: string[]; actions?: string[] }> = {
  bills: { label: 'Bills & pre-orders', entities: ['Order', 'OrderItem', 'OrderReturn', 'PreOrder', 'PreOrderItem'] },
  payments: { label: 'Payments & bank', entities: ['CustomerPayment', 'BillPaymentAllocation', 'BankAccount', 'BankTransaction'] },
  stock: { label: 'Stock & lorries', entities: ['LorryStock', 'LorryLoading', 'LorryLoadingItem', 'DistributorInventory', 'LorryStockTransfer', 'LorryStockTransferItem', 'StockDispatch', 'StockDispatchItem', 'DistributorPO', 'DistributorPOItem'] },
  products: { label: 'Products & prices', entities: ['Product', 'ProductPriceTier'] },
  customers: { label: 'Shops', entities: ['Customer'] },
  staff: { label: 'Users & staff', entities: ['User', 'Employee', 'Attendance', 'SalaryAdvance', 'Payroll', 'IncentiveScheme'] },
  expenses: { label: 'Expenses', entities: ['Expense'] },
  setup: { label: 'Settings, routes & vehicles', entities: ['AppSetting', 'Distributor', 'Route', 'Lorry'] },
  supply: { label: 'Suppliers & manufacturing', entities: ['Supplier', 'PurchaseOrder', 'PurchaseOrderItem', 'Recipe', 'RecipeItem', 'ProductionRun', 'ProductionRunItem'] },
  signins: {
    label: 'Sign-ins & security',
    actions: [
      'LOGIN', 'LOGIN_FAILED', 'LOGIN_LOCKED', 'LOGIN_2FA_FAILED', 'RECOVERY_CODE_USED',
      'TWO_FACTOR_ENABLED', 'TWO_FACTOR_DISABLED', 'TWO_FACTOR_RESET', 'RECOVERY_CODES_RENEWED',
      'PASSWORD_CHANGED', 'PASSWORD_RESET', 'SIGNED_OUT_EVERYWHERE', 'SECURITY_POLICY_CHANGED', 'SECURITY_RESET_BY_SCRIPT'
    ]
  },
  overrides: { label: 'Credit overrides', actions: ['CREDIT_OVERRIDE_APPROVED', 'CREDIT_OVERRIDE_REJECTED'] },
  data: { label: 'Backups & wipes', actions: ['BACKUP_DOWNLOADED', 'BACKUP_RESTORE_STARTED', 'BRANCH_RESTORED', 'DATA_WIPED'] },
  months: { label: 'Closed months', actions: ['MONTH_CLOSED', 'MONTH_REOPENED'] }
};

const PAGE_SIZE = 50;
const IS_POSTGRES = /^postgres(ql)?:\/\//.test(process.env.DATABASE_URL || '');
const EXPORT_LIMIT = 10_000;

function filters(req: Request) {
  const q = req.query;
  const where: any = { AND: [] as any[] };
  const from = typeof q.from === 'string' && q.from ? new Date(q.from) : null;
  const to = typeof q.to === 'string' && q.to ? new Date(q.to) : null;
  if (from && !isNaN(+from)) where.AND.push({ createdAt: { gte: from } });
  if (to && !isNaN(+to)) {
    // A date without a time means "up to the end of that day".
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(q.to))) to.setHours(23, 59, 59, 999);
    where.AND.push({ createdAt: { lte: to } });
  }
  if (typeof q.userId === 'string' && q.userId) where.AND.push({ userId: q.userId });
  if (typeof q.kind === 'string' && q.kind) {
    if (q.kind === 'changes') where.AND.push({ action: { in: ['UPDATE', 'UPDATE_MANY'] } });
    else if (q.kind === 'deletes') where.AND.push({ action: { in: ['DELETE', 'DELETE_MANY'] } });
    else if (q.kind === 'creates') where.AND.push({ action: { in: ['CREATE', 'CREATE_MANY'] } });
  }
  const area = typeof q.area === 'string' ? AUDIT_AREAS[q.area] : undefined;
  if (area?.entities) where.AND.push({ entity: { in: area.entities } });
  if (area?.actions) where.AND.push({ action: { in: area.actions } });
  // Successful sign-ins would bury the changes: shown only under "Sign-ins" (failed ones always show).
  if (!area) where.AND.push({ action: { not: 'LOGIN' } });
  // Head office may look at one branch; for branch users the scope already limits it.
  if (typeof q.branch === 'string' && q.branch && req.authUser?.role === 'SUPPLIER') {
    where.AND.push({ distributorId: q.branch === 'none' ? null : q.branch });
  }
  if (typeof q.q === 'string' && q.q.trim()) {
    const text = q.q.trim().slice(0, 100);
    // SQLite already ignores case in contains; PostgreSQL needs to be told.
    const like = IS_POSTGRES ? { contains: text, mode: 'insensitive' } : { contains: text };
    where.AND.push({ OR: [{ label: like }, { userName: like }, { changes: like }, { entityId: text }] });
  }
  return where;
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  // Quote, and stop spreadsheet formulas from running when the file is opened.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};

export function registerAuditRoutes(app: Express) {
  app.get('/api/audit', async (req: Request, res: Response) => {
    try {
      const where = filters(req);
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const [total, entries, users] = await Promise.all([
        prisma.auditLog.count({ where }),
        prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
        prisma.auditLog.groupBy({ by: ['userId', 'userName'], where: { userId: { not: null } }, orderBy: { userName: 'asc' } })
      ]);
      res.json({
        total,
        page,
        pageSize: PAGE_SIZE,
        entries: entries.map(e => ({ ...e, changes: e.changes ? safeParse(e.changes) : null })),
        users: users.map(u => ({ id: u.userId, name: u.userName })),
        areas: Object.entries(AUDIT_AREAS).map(([id, a]) => ({ id, label: a.label }))
      });
    } catch (err: any) {
      console.error('[Audit] list failed', err);
      res.status(500).json({ error: 'Could not load the activity history.' });
    }
  });

  // The full history of one record (a bill, a shop, a product...), oldest first.
  app.get('/api/audit/record/:entity/:id', async (req: Request, res: Response) => {
    try {
      const entries = await prisma.auditLog.findMany({
        where: { entity: req.params.entity, entityId: req.params.id },
        orderBy: { createdAt: 'asc' },
        take: 500
      });
      res.json(entries.map(e => ({ ...e, changes: e.changes ? safeParse(e.changes) : null })));
    } catch (err: any) {
      console.error('[Audit] record history failed', err);
      res.status(500).json({ error: 'Could not load the history.' });
    }
  });

  app.get('/api/audit/export', async (req: Request, res: Response) => {
    try {
      const entries = await prisma.auditLog.findMany({ where: filters(req), orderBy: { createdAt: 'desc' }, take: EXPORT_LIMIT });
      const head = ['Time', 'User', 'Role', 'Action', 'Record type', 'Record', 'Record ID', 'Details', 'Address', 'IP', 'Branch ID'];
      const lines = [head.map(csvCell).join(',')];
      for (const e of entries) {
        lines.push([e.createdAt.toISOString(), e.userName, e.role, e.action, e.entity, e.label, e.entityId, e.changes, e.route, e.ip, e.distributorId].map(csvCell).join(','));
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="activity-${new Date().toISOString().slice(0, 10)}.csv"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send('\uFEFF' + lines.join('\r\n'));
    } catch (err: any) {
      console.error('[Audit] export failed', err);
      res.status(500).json({ error: 'Could not export the activity history.' });
    }
  });
}

function safeParse(s: string) {
  try { return JSON.parse(s); } catch { return s; }
}
