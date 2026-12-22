import type { Express, Request, Response } from 'express';
import { prisma } from './prisma';
import { auditEvent } from './audit';
import {
  HQ,
  closedThrough,
  isMonthKey,
  monthKey,
  monthLabel,
  monthRange,
  previousMonth,
  setClosedThrough
} from './periodLock';

/**
 * Closing a month: branch admins close their own branch; head office closes any branch and its
 * own books, and is the only one who can reopen a month (with a reason, kept in the history).
 */

interface ScopeInfo {
  id: string;   // a distributor id, or "HQ"
  name: string;
}

async function scopesFor(req: Request): Promise<ScopeInfo[]> {
  const me = req.authUser!;
  if (me.role !== 'SUPPLIER') {
    const d = await prisma.distributor.findUnique({ where: { id: me.distributorId! }, select: { id: true, name: true } });
    return d ? [d] : [];
  }
  const branches = await prisma.distributor.findMany({ orderBy: { code: 'asc' }, select: { id: true, name: true } });
  return [{ id: HQ, name: 'Head office' }, ...branches];
}

/** The scope the caller asked for, if they may use it. */
async function allowedScope(req: Request, res: Response, scope: unknown): Promise<ScopeInfo | null> {
  const scopes = await scopesFor(req);
  const found = scopes.find(s => s.id === scope) ?? (scopes.length === 1 && !scope ? scopes[0] : undefined);
  if (!found) {
    res.status(403).json({ error: 'You can only close months for your own branch.' });
    return null;
  }
  return found;
}

/** The most recent month that can be closed: last month (the current month is never closed). */
const latestClosable = () => previousMonth(monthKey(new Date()));

export function registerMonthCloseRoutes(app: Express) {
  app.get('/api/books/status', async (req: Request, res: Response) => {
    try {
      const scopes = await scopesFor(req);
      const rows = [];
      for (const s of scopes) rows.push({ ...s, closedThrough: await closedThrough(s.id) });
      return res.json({
        canReopen: req.authUser!.role === 'SUPPLIER',
        latestClosable: latestClosable(),
        currentMonth: monthKey(new Date()),
        scopes: rows
      });
    } catch (err) {
      console.error('[Books] Status failed:', err);
      return res.status(500).json({ error: 'Could not load the closed months.' });
    }
  });

  // What is in a month, shown before closing it, with anything that looks unfinished.
  app.get('/api/books/summary', async (req: Request, res: Response) => {
    try {
      const scope = await allowedScope(req, res, req.query.scope);
      if (!scope) return;
      const month = String(req.query.month || '');
      if (!isMonthKey(month)) return res.status(400).json({ error: 'Choose a month.' });
      const { start, end } = monthRange(month);
      const dist = scope.id === HQ ? null : scope.id;
      const inMonth = { gte: start, lt: end };

      const [bills, payments, expenses, chequesInHand, openLorryDays] = await Promise.all([
        prisma.order.aggregate({ where: { distributorId: dist, createdAt: inMonth, status: { not: 'CANCELLED' } }, _sum: { netTotal: true }, _count: true }),
        prisma.customerPayment.aggregate({ where: { customer: { distributorId: dist }, createdAt: inMonth }, _sum: { amount: true }, _count: true }),
        prisma.expense.aggregate({ where: { distributorId: dist, date: inMonth }, _sum: { amount: true }, _count: true }),
        prisma.customerPayment.count({ where: { customer: { distributorId: dist }, createdAt: inMonth, paymentMethod: 'CHEQUE', chequeStatus: { in: ['PENDING', 'DEPOSITED'] } } }),
        prisma.lorryLoading.count({ where: { lorry: { distributorId: dist }, date: inMonth, status: { not: 'SETTLED' } } })
      ]);

      const warnings: string[] = [];
      if (openLorryDays) warnings.push(`${openLorryDays} lorry day${openLorryDays === 1 ? ' is' : 's are'} not settled yet. Settle them before closing.`);
      if (chequesInHand) warnings.push(`${chequesInHand} cheque${chequesInHand === 1 ? '' : 's'} from this month ${chequesInHand === 1 ? 'is' : 'are'} not cleared yet. That is fine: cheques can still be deposited, cleared or bounced after closing.`);

      return res.json({
        scope,
        month,
        label: monthLabel(month),
        bills: { count: bills._count, total: bills._sum.netTotal || 0 },
        payments: { count: payments._count, total: payments._sum.amount || 0 },
        expenses: { count: expenses._count, total: expenses._sum.amount || 0 },
        warnings,
        blocking: openLorryDays > 0
      });
    } catch (err) {
      console.error('[Books] Summary failed:', err);
      return res.status(500).json({ error: 'Could not load the month.' });
    }
  });

  // Close every month up to and including `month`.
  app.post('/api/books/close', async (req: Request, res: Response) => {
    try {
      const scope = await allowedScope(req, res, req.body?.scope);
      if (!scope) return;
      const month = String(req.body?.month || '');
      if (!isMonthKey(month)) return res.status(400).json({ error: 'Choose a month.' });
      if (month > latestClosable()) {
        return res.status(400).json({ error: `${monthLabel(month)} has not finished yet. You can close up to ${monthLabel(latestClosable())}.` });
      }
      const before = await closedThrough(scope.id);
      if (before && month <= before) {
        return res.status(400).json({ error: `${monthLabel(month)} is already closed.` });
      }
      // Unsettled lorry days would be stuck: settling changes bills and stock of that day.
      const dist = scope.id === HQ ? null : scope.id;
      const open = await prisma.lorryLoading.count({ where: { lorry: { distributorId: dist }, date: { lt: monthRange(month).end }, status: { not: 'SETTLED' } } });
      if (open) {
        return res.status(400).json({ error: `${open} lorry day${open === 1 ? ' is' : 's are'} from ${monthLabel(month)} or earlier and not settled yet. Settle ${open === 1 ? 'it' : 'them'} first.` });
      }

      await prisma.$transaction(async tx => {
        await setClosedThrough(scope.id, month, tx);
      });
      void auditEvent('MONTH_CLOSED', {
        label: `${scope.name}: closed through ${monthLabel(month)}`,
        distributorId: dist,
        changes: { closedThrough: [before, month] }
      });
      return res.json({ scope: scope.id, closedThrough: month });
    } catch (err) {
      console.error('[Books] Close failed:', err);
      return res.status(500).json({ error: 'Could not close the month.' });
    }
  });

  // Head office only: reopen `month` (and every month after it), with a reason.
  app.post('/api/books/reopen', async (req: Request, res: Response) => {
    try {
      if (req.authUser!.role !== 'SUPPLIER') {
        return res.status(403).json({ error: 'Only head office can reopen a month.' });
      }
      const scope = await allowedScope(req, res, req.body?.scope);
      if (!scope) return;
      const month = String(req.body?.month || '');
      const reason = String(req.body?.reason || '').trim();
      if (!isMonthKey(month)) return res.status(400).json({ error: 'Choose a month.' });
      if (reason.length < 5) return res.status(400).json({ error: 'Write why the month is being reopened.', field: 'reason' });
      const before = await closedThrough(scope.id);
      if (!before || month > before) return res.status(400).json({ error: `${monthLabel(month)} is not closed.` });

      const after = previousMonth(month);
      await prisma.$transaction(async tx => {
        await setClosedThrough(scope.id, after, tx);
      });
      void auditEvent('MONTH_REOPENED', {
        label: `${scope.name}: reopened from ${monthLabel(month)}. Reason: ${reason.slice(0, 150)}`,
        distributorId: scope.id === HQ ? null : scope.id,
        changes: { closedThrough: [before, after], reason: reason.slice(0, 300) }
      });
      return res.json({ scope: scope.id, closedThrough: after });
    } catch (err) {
      console.error('[Books] Reopen failed:', err);
      return res.status(500).json({ error: 'Could not reopen the month.' });
    }
  });
}
