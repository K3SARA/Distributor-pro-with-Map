import type { Express, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from './prisma';
import { getSettings } from './appSettings';
import { nextDocumentNumber, NUMBERS, dateStamp } from './numbering';
import { lockAndCheckAvailability, normalizeLines, availabilityList, StockLine } from './stock';
import { readStock } from './branchStock';
import { assertOwned } from './ownership';
import { loadLorryInTx, unloadLorryInTx } from './lorryOps';

// ========================================================
// PRE-ORDER SELLING
//   1. A rep takes a pre-order: warehouse stock is reserved, not moved (PENDING).
//   2. The office loads all waiting pre-orders of a lorry in one go: warehouse stock
//      moves onto the lorry (LOADED).
//   3. In the evening the office confirms each delivered bill. Delivered quantities
//      become a real sales bill (CONFIRMED); goods that came back go to the warehouse
//      or stay on the lorry. A bill nobody took is REJECTED.
// Rows from the old out-of-stock wish list (mode WISHLIST) are shown read-only.
// ========================================================

type Db = Prisma.TransactionClient;

export interface PreOrderDeps {
  /** Creates a lorry sales bill inside a transaction (server/index.ts). */
  createLorryBillInTx: (tx: Db, lorryId: string, body: any) => Promise<any>;
  /** Sends 409 with shortfalls for StockShortfallError, else 400. */
  sendStockError: (res: Response, error: any) => any;
}

export type SalesMethod = 'ON_DELIVERY' | 'PRE_ORDER';
const SALES_METHODS: SalesMethod[] = ['ON_DELIVERY', 'PRE_ORDER'];
const PAYMENT_METHODS = ['CASH', 'CREDIT', 'CHEQUE'];
const OFFICE_ROLES = ['ADMIN', 'DISTRIBUTOR'];

const preOrderInclude = {
  customer: { include: { route: true } },
  lorry: true,
  items: { include: { product: true } }
} as const;

function authOf(req: Request) {
  const u = req.authUser;
  if (!u) throw Object.assign(new Error('Please log in to continue.'), { status: 401 });
  return u;
}

function requireOffice(req: Request) {
  const u = authOf(req);
  if (!OFFICE_ROLES.includes(u.role)) {
    throw Object.assign(new Error('Only office users can do this.'), { status: 403 });
  }
  return u;
}

function fail(res: Response, error: any, deps: PreOrderDeps) {
  if (error?.status) return res.status(error.status).json({ error: error.message, ...(error.extra || {}) });
  if (typeof error?.message === 'string' && error.message.startsWith('HARD CREDIT STOP')) {
    return res.status(403).json({ error: error.message, needsPin: true });
  }
  return deps.sendStockError(res, error);
}

/** The selling method that applies to a distributor (or to users without one). */
export async function resolveSalesMethod(distributorId: string | null | undefined): Promise<SalesMethod> {
  if (distributorId) {
    const d = await prisma.distributor.findUnique({ where: { id: distributorId }, select: { salesMethod: true } });
    if (d?.salesMethod && SALES_METHODS.includes(d.salesMethod as SalesMethod)) return d.salesMethod as SalesMethod;
  }
  const fallback = getSettings().defaultSalesMethod;
  return SALES_METHODS.includes(fallback) ? fallback : 'ON_DELIVERY';
}

/** Which pre-orders a user may see: reps their own, distributor staff their branch, others all. */
function visibilityFilter(u: NonNullable<Request['authUser']>): Prisma.PreOrderWhereInput {
  if (u.role === 'REP') return { userId: u.id };
  if (u.role === 'DISTRIBUTOR' && u.distributorId) return { distributorId: u.distributorId };
  return {};
}

/** Adds the numbers screens show: units, value before and after the customer's discount. */
function withTotals(po: any) {
  const subtotal = po.items.reduce((a: number, i: any) => a + i.lineTotal, 0);
  const discountPct = po.customer?.discountPercentage || 0;
  return {
    ...po,
    itemCount: po.items.length,
    totalUnits: po.items.reduce((a: number, i: any) => a + i.quantity + (i.freeQuantity || 0), 0),
    subtotal,
    discountPercentage: discountPct,
    estimatedTotal: Math.max(0, subtotal - (subtotal * discountPct) / 100)
  };
}

async function attachRepNames(rows: any[]) {
  const ids = [...new Set(rows.map(r => r.userId).filter(Boolean))] as string[];
  const users = ids.length
    ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } })
    : [];
  const names = new Map(users.map(u => [u.id, u.fullName]));
  return rows.map(r => ({ ...r, repName: r.userId ? names.get(r.userId) || null : null }));
}

/** Validates and prices request lines; prices fixed now are the prices billed at confirmation. */
async function buildItems(db: Db, rawItems: unknown) {
  const lines = normalizeLines(rawItems);
  if (lines.length === 0) throw Object.assign(new Error('Add at least one item.'), { status: 400 });
  const priceOf = new Map<string, number>();
  for (const raw of (rawItems as any[])) {
    const p = parseFloat(raw?.unitPrice);
    if (raw?.productId && Number.isFinite(p) && p >= 0) priceOf.set(raw.productId, p);
  }
  const products = await db.product.findMany({ where: { id: { in: lines.map(l => l.productId) } } });
  if (products.length !== lines.length) throw Object.assign(new Error('Some items no longer exist.'), { status: 400 });
  const byId = new Map(products.map(p => [p.id, p]));
  return {
    lines,
    items: lines.map(l => {
      const unitPrice = priceOf.has(l.productId) ? priceOf.get(l.productId)! : byId.get(l.productId)!.unitPrice;
      return {
        productId: l.productId,
        quantity: l.quantity,
        freeQuantity: l.freeQuantity,
        unitPrice,
        lineTotal: unitPrice * l.quantity
      };
    })
  };
}

export function registerPreOrderRoutes(app: Express, deps: PreOrderDeps) {
  // ---------- Selling method ----------

  /** The selling method for the signed-in user (or for ?distributorId= when an office user asks). */
  app.get('/api/sales-method', async (req: Request, res: Response) => {
    try {
      const u = authOf(req);
      const asked = typeof req.query.distributorId === 'string' ? req.query.distributorId : null;
      res.json({ method: await resolveSalesMethod(u.distributorId || asked) });
    } catch (error: any) { fail(res, error, deps); }
  });

  /** Sets a distributor's selling method (null = follow the system default). */
  app.patch('/api/distributors/:id/sales-method', async (req: Request, res: Response) => {
    try {
      const value = req.body?.salesMethod ?? null;
      if (value !== null && !SALES_METHODS.includes(value)) {
        return res.status(400).json({ error: 'Selling method must be ON_DELIVERY or PRE_ORDER.' });
      }
      const d = await prisma.distributor.update({ where: { id: req.params.id }, data: { salesMethod: value } });
      res.json(d);
    } catch (error: any) { fail(res, error, deps); }
  });

  // ---------- Stock left for pre-orders ----------

  app.get('/api/products/availability', async (_req: Request, res: Response) => {
    try {
      res.json(await availabilityList(prisma));
    } catch (error: any) { fail(res, error, deps); }
  });

  // ---------- Listing ----------

  /**
   * Pre-orders, newest first. Filters: status (PENDING|LOADED|CONFIRMED|REJECTED|CANCELLED|ALL),
   * lorryId, date (YYYY-MM-DD, by creation day), search, legacy=1 for old wish-list rows.
   */
  app.get('/api/pre-orders', async (req: Request, res: Response) => {
    try {
      const u = authOf(req);
      const { status, lorryId, date, search, legacy } = req.query as Record<string, string | undefined>;
      const where: Prisma.PreOrderWhereInput = {
        ...visibilityFilter(u),
        mode: legacy === '1' ? 'WISHLIST' : 'RESERVATION'
      };
      if (status && status !== 'ALL') where.status = status;
      if (lorryId) where.lorryId = lorryId;
      if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
        const start = new Date(`${date}T00:00:00`);
        const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
        where.createdAt = { gte: start, lt: end };
      }
      if (search?.trim()) {
        const q = search.trim();
        where.OR = [
          { preOrderNumber: { contains: q } },
          { customer: { name: { contains: q } } },
          { customer: { code: { contains: q } } }
        ];
      }
      const rows = await prisma.preOrder.findMany({
        where,
        include: preOrderInclude,
        orderBy: { createdAt: 'desc' },
        take: 500
      });
      res.json(await attachRepNames(rows.map(withTotals)));
    } catch (error: any) { fail(res, error, deps); }
  });

  /** Counts per lorry for the office page: waiting (to load) and on lorry (to confirm). */
  app.get('/api/pre-orders/overview', async (req: Request, res: Response) => {
    try {
      const u = requireOffice(req);
      const rows = await prisma.preOrder.findMany({
        where: { ...visibilityFilter(u), mode: 'RESERVATION', status: { in: ['PENDING', 'LOADED'] } },
        include: { lorry: true, items: true, customer: { select: { discountPercentage: true } } }
      });
      const lorries = new Map<string, any>();
      for (const po of rows) {
        const key = po.lorryId || 'none';
        const entry = lorries.get(key) || {
          lorryId: po.lorryId,
          vehicleNumber: po.lorry?.vehicleNumber || 'No lorry',
          driverName: po.lorry?.driverName || null,
          waitingBills: 0, waitingUnits: 0, waitingValue: 0,
          loadedBills: 0, loadedValue: 0
        };
        const t = withTotals(po);
        if (po.status === 'PENDING') {
          entry.waitingBills += 1;
          entry.waitingUnits += t.totalUnits;
          entry.waitingValue += t.estimatedTotal;
        } else {
          entry.loadedBills += 1;
          entry.loadedValue += t.estimatedTotal;
        }
        lorries.set(key, entry);
      }
      const list = [...lorries.values()].sort((a, b) => a.vehicleNumber.localeCompare(b.vehicleNumber));
      res.json({
        waiting: list.reduce((a, l) => a + l.waitingBills, 0),
        toLoadLorries: list.filter(l => l.waitingBills > 0 && l.lorryId).length,
        toConfirm: list.reduce((a, l) => a + l.loadedBills, 0),
        lorries: list
      });
    } catch (error: any) { fail(res, error, deps); }
  });

  /** Item-wise totals of a lorry's waiting pre-orders: the loading list. */
  app.get('/api/pre-orders/summary', async (req: Request, res: Response) => {
    try {
      const u = requireOffice(req);
      const lorryId = String(req.query.lorryId || '');
      if (!lorryId) return res.status(400).json({ error: 'Choose a lorry.' });
      const rows = await prisma.preOrder.findMany({
        where: { ...visibilityFilter(u), mode: 'RESERVATION', status: 'PENDING', lorryId },
        include: { items: { include: { product: true } }, customer: { select: { discountPercentage: true } } }
      });
      const byProduct = new Map<string, any>();
      for (const po of rows) {
        for (const it of po.items) {
          const e = byProduct.get(it.productId) || {
            productId: it.productId, name: it.product.name, sku: it.product.sku, unit: it.product.unit,
            quantity: 0, freeQuantity: 0, bills: 0, value: 0,
            inStock: 0, freeInStock: 0
          };
          e.quantity += it.quantity;
          e.freeQuantity += it.freeQuantity;
          e.bills += 1;
          e.value += it.lineTotal;
          byProduct.set(it.productId, e);
        }
      }
      const stock = await readStock(prisma, [...byProduct.keys()]);
      for (const e of byProduct.values()) {
        const s = stock.get(e.productId);
        e.inStock = s?.stock || 0;
        e.freeInStock = s?.free || 0;
      }
      const items = [...byProduct.values()]
        .map(e => ({ ...e, short: Math.max(0, e.quantity - e.inStock), shortFree: Math.max(0, e.freeQuantity - e.freeInStock) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const lorry = await prisma.lorry.findUnique({ where: { id: lorryId } });
      res.json({
        lorryId,
        vehicleNumber: lorry?.vehicleNumber || null,
        driverName: lorry?.driverName || null,
        bills: rows.length,
        preOrderIds: rows.map(r => r.id),
        units: items.reduce((a, i) => a + i.quantity + i.freeQuantity, 0),
        value: rows.reduce((a, po) => a + withTotals(po).estimatedTotal, 0),
        items
      });
    } catch (error: any) { fail(res, error, deps); }
  });

  /** A lorry's loaded pre-orders, with what the lorry holds now per product. */
  app.get('/api/pre-orders/loaded', async (req: Request, res: Response) => {
    try {
      const u = requireOffice(req);
      const lorryId = String(req.query.lorryId || '');
      if (!lorryId) return res.status(400).json({ error: 'Choose a lorry.' });
      const [rows, stock] = await Promise.all([
        prisma.preOrder.findMany({
          where: { ...visibilityFilter(u), mode: 'RESERVATION', status: 'LOADED', lorryId },
          include: preOrderInclude,
          orderBy: { createdAt: 'asc' }
        }),
        prisma.lorryStock.findMany({ where: { lorryId } })
      ]);
      const onLorry: Record<string, { quantity: number; freeQuantity: number }> = {};
      for (const s of stock) onLorry[s.productId] = { quantity: s.quantity, freeQuantity: s.freeQuantity };
      res.json({ preOrders: await attachRepNames(rows.map(withTotals)), onLorry });
    } catch (error: any) { fail(res, error, deps); }
  });

  // ---------- 1. Take ----------

  /** Creates a pre-order and reserves its stock. Body: customerId, items[], paymentMethod, notes, lorryId (office). */
  app.post('/api/pre-orders', async (req: Request, res: Response) => {
    try {
      const u = authOf(req);
      const { customerId, items, paymentMethod, notes } = req.body || {};
      if (!customerId) return res.status(400).json({ error: 'Choose a customer.' });
      const lorryId = u.role === 'REP' ? u.lorryId : (req.body.lorryId || null);
      await assertOwned('lorry', lorryId);
      if (!lorryId) {
        return res.status(400).json({
          error: u.role === 'REP' ? 'No lorry is assigned to you. Ask the office to assign one.' : 'Choose the lorry that will deliver this order.'
        });
      }
      const method = PAYMENT_METHODS.includes(paymentMethod) ? paymentMethod : 'CASH';

      const created = await prisma.$transaction(async (tx) => {
        const { lines, items: rows } = await buildItems(tx, items);
        // Lock first: a second rep ordering the same items waits here, then sees what is left.
        await lockAndCheckAvailability(tx, lines);
        const customer = await tx.customer.findUniqueOrThrow({ where: { id: customerId } });
        return tx.preOrder.create({
          data: {
            preOrderNumber: await nextDocumentNumber(tx, NUMBERS.preOrder(dateStamp())),
            mode: 'RESERVATION',
            status: 'PENDING',
            source: u.role === 'REP' ? 'REP' : 'OFFICE',
            customerId,
            lorryId,
            userId: u.id,
            distributorId: u.distributorId || customer.distributorId || null,
            paymentMethod: method,
            notes: typeof notes === 'string' && notes.trim() ? notes.trim() : null,
            items: { create: rows }
          },
          include: preOrderInclude
        });
      }, { timeout: 20000, maxWait: 20000 });

      res.status(201).json(withTotals(created));
    } catch (error: any) { fail(res, error, deps); }
  });

  /** Changes a waiting pre-order: items, payment method, notes or lorry. Re-checks stock. */
  app.patch('/api/pre-orders/:id', async (req: Request, res: Response) => {
    try {
      const u = authOf(req);
      const { items, paymentMethod, notes, lorryId } = req.body || {};
      await assertOwned('lorry', lorryId);
      const updated = await prisma.$transaction(async (tx) => {
        const po = await tx.preOrder.findUnique({ where: { id: req.params.id } });
        if (!po || po.mode !== 'RESERVATION') throw Object.assign(new Error('Pre-order not found.'), { status: 404 });
        if (u.role === 'REP' && po.userId !== u.id) throw Object.assign(new Error('This is not your pre-order.'), { status: 403 });
        if (po.status !== 'PENDING') throw Object.assign(new Error('Only waiting pre-orders can be changed.'), { status: 409 });

        const data: Prisma.PreOrderUpdateInput = {};
        if (paymentMethod !== undefined) {
          if (!PAYMENT_METHODS.includes(paymentMethod)) throw Object.assign(new Error('Unknown payment method.'), { status: 400 });
          data.paymentMethod = paymentMethod;
        }
        if (notes !== undefined) data.notes = typeof notes === 'string' && notes.trim() ? notes.trim() : null;
        if (lorryId !== undefined && u.role !== 'REP') data.lorry = lorryId ? { connect: { id: lorryId } } : { disconnect: true };
        if (items !== undefined) {
          const { lines, items: rows } = await buildItems(tx, items);
          await lockAndCheckAvailability(tx, lines, { excludePreOrderIds: [po.id] });
          await tx.preOrderItem.deleteMany({ where: { preOrderId: po.id } });
          data.items = { create: rows };
        }
        return tx.preOrder.update({ where: { id: po.id }, data, include: preOrderInclude });
      }, { timeout: 20000, maxWait: 20000 });
      res.json(withTotals(updated));
    } catch (error: any) { fail(res, error, deps); }
  });

  /** Cancels a waiting pre-order (also old wish-list rows); its reserved stock is free again at once. */
  app.patch('/api/pre-orders/:id/cancel', async (req: Request, res: Response) => {
    try {
      const u = authOf(req);
      const po = await prisma.preOrder.findUnique({ where: { id: req.params.id } });
      if (!po) return res.status(404).json({ error: 'Pre-order not found.' });
      if (u.role === 'REP' && po.userId !== u.id) return res.status(403).json({ error: 'This is not your pre-order.' });
      const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim() : null;
      const result = await prisma.preOrder.updateMany({
        where: { id: po.id, status: 'PENDING' },
        data: {
          status: 'CANCELLED',
          notes: reason ? (po.notes ? `${po.notes} | Cancelled: ${reason}` : `Cancelled: ${reason}`) : po.notes
        }
      });
      if (result.count === 0) return res.status(409).json({ error: 'Only waiting pre-orders can be cancelled.' });
      const fresh = await prisma.preOrder.findUnique({ where: { id: po.id }, include: preOrderInclude });
      res.json(withTotals(fresh));
    } catch (error: any) { fail(res, error, deps); }
  });

  // ---------- 2. Deliver (load) ----------

  /** Loads a lorry's waiting pre-orders (all, or preOrderIds): warehouse stock moves onto the lorry. */
  app.post('/api/pre-orders/load', async (req: Request, res: Response) => {
    try {
      const u = requireOffice(req);
      const lorryId = req.body?.lorryId;
      if (!lorryId) return res.status(400).json({ error: 'Choose a lorry.' });
      const onlyIds: string[] | null = Array.isArray(req.body?.preOrderIds) && req.body.preOrderIds.length ? req.body.preOrderIds : null;

      const result = await prisma.$transaction(async (tx) => {
        const rows = await tx.preOrder.findMany({
          where: {
            ...visibilityFilter(u), mode: 'RESERVATION', status: 'PENDING', lorryId,
            ...(onlyIds ? { id: { in: onlyIds } } : {})
          },
          include: { items: true }
        });
        if (rows.length === 0) throw Object.assign(new Error('Nothing to load for this lorry.'), { status: 409 });
        const ids = rows.map(r => r.id);

        const totals = new Map<string, StockLine>();
        for (const po of rows) for (const it of po.items) {
          const t = totals.get(it.productId) || { productId: it.productId, quantity: 0, freeQuantity: 0 };
          t.quantity += it.quantity;
          t.freeQuantity += it.freeQuantity;
          totals.set(it.productId, t);
        }

        // These pre-orders' own reservations are what is being loaded, so they don't count against it.
        const loading = await loadLorryInTx(tx, {
          lorryId,
          items: [...totals.values()],
          appendToActiveLoading: true,
          notes: `Pre-orders: ${rows.length} bill${rows.length === 1 ? '' : 's'}`,
          check: { excludePreOrderIds: ids }
        });

        for (const po of rows) for (const it of po.items) {
          await tx.preOrderItem.update({
            where: { id: it.id },
            data: { loadedQty: it.quantity, loadedFreeQty: it.freeQuantity }
          });
        }
        const moved = await tx.preOrder.updateMany({
          where: { id: { in: ids }, status: 'PENDING' },
          data: { status: 'LOADED', loadingId: loading.id, loadedAt: new Date() }
        });
        if (moved.count !== ids.length) {
          throw Object.assign(new Error('Some pre-orders changed while loading. Please try again.'), { status: 409 });
        }
        const units = [...totals.values()].reduce((a, t) => a + t.quantity + t.freeQuantity, 0);
        return { loading, bills: rows.length, units };
      }, { timeout: 30000, maxWait: 20000 });

      res.status(201).json(result);
    } catch (error: any) { fail(res, error, deps); }
  });

  // ---------- 3. Confirm ----------

  /**
   * Confirms a delivered pre-order. Body: lines[{ productId, deliveredQty, deliveredFreeQty }],
   * paymentMethod, cashReceived?, chequeNumber?, bankName?, chequeDate?, returnTo (WAREHOUSE|LORRY),
   * adminOverridePasscode?. Creates the sales bill for what was delivered.
   */
  app.post('/api/pre-orders/:id/confirm', async (req: Request, res: Response) => {
    try {
      const u = requireOffice(req);
      const body = req.body || {};
      const returnTo = body.returnTo === 'LORRY' ? 'LORRY' : 'WAREHOUSE';
      const paymentMethod = PAYMENT_METHODS.includes(body.paymentMethod) ? body.paymentMethod : null;

      const result = await prisma.$transaction(async (tx) => {
        const po = await tx.preOrder.findUnique({ where: { id: req.params.id }, include: { items: { include: { product: true } } } });
        if (!po || po.mode !== 'RESERVATION') throw Object.assign(new Error('Pre-order not found.'), { status: 404 });
        if (po.status === 'CONFIRMED' && po.orderId) {
          // Confirmed already (e.g. a double tap): answer with the same sale.
          return { preOrder: po, order: await tx.order.findUnique({ where: { id: po.orderId } }), alreadyConfirmed: true };
        }
        if (po.status !== 'LOADED' || !po.lorryId) {
          throw Object.assign(new Error('Only pre-orders that are on a lorry can be confirmed.'), { status: 409 });
        }

        // Delivered quantities, defaulting to everything loaded.
        const given = new Map<string, any>();
        for (const l of (Array.isArray(body.lines) ? body.lines : [])) if (l?.productId) given.set(l.productId, l);
        const plan = po.items.map(it => {
          const g = given.get(it.productId);
          const num = (v: any, d: number) => (v === undefined || v === null || v === '' ? d : parseInt(v, 10));
          const delivered = num(g?.deliveredQty, it.loadedQty);
          const deliveredFree = num(g?.deliveredFreeQty, it.loadedFreeQty);
          if (!Number.isInteger(delivered) || delivered < 0 || delivered > it.loadedQty
            || !Number.isInteger(deliveredFree) || deliveredFree < 0 || deliveredFree > it.loadedFreeQty) {
            throw Object.assign(new Error(`"${it.product.name}": delivered can't be more than the ${it.loadedQty} loaded.`), { status: 400 });
          }
          return { it, delivered, deliveredFree, back: it.loadedQty - delivered, backFree: it.loadedFreeQty - deliveredFree };
        });
        if (plan.every(p => p.delivered === 0 && p.deliveredFree === 0)) {
          throw Object.assign(new Error('Nothing was delivered. Use "Reject whole bill" instead.'), { status: 400 });
        }

        // Claim it, so a second confirm cannot run alongside this one.
        const claimed = await tx.preOrder.updateMany({
          where: { id: po.id, status: 'LOADED' },
          data: { status: 'CONFIRMED', confirmedAt: new Date(), confirmedById: u.id }
        });
        if (claimed.count === 0) throw Object.assign(new Error('This pre-order was just confirmed by someone else.'), { status: 409 });

        // Goods that came back go to the warehouse first, so the bill only takes what was sold.
        const backLines = plan.filter(p => p.back > 0 || p.backFree > 0)
          .map(p => ({ productId: p.it.productId, quantity: p.back, freeQuantity: p.backFree }));
        if (backLines.length && returnTo === 'WAREHOUSE') {
          await unloadLorryInTx(tx, { lorryId: po.lorryId, items: backLines, notes: `Returned from pre-order ${po.preOrderNumber}` });
        }

        const method = paymentMethod || po.paymentMethod || 'CASH';
        const order = await deps.createLorryBillInTx(tx, po.lorryId, {
          paperBillNumber: po.preOrderNumber,
          customerId: po.customerId,
          items: plan.filter(p => p.delivered > 0 || p.deliveredFree > 0).map(p => ({
            productId: p.it.productId,
            quantity: p.delivered,
            freeQuantity: p.deliveredFree,
            unitPrice: p.it.unitPrice
          })),
          returnItems: [],
          paymentMethod: method,
          cashReceived: body.cashReceived,
          chequeNumber: body.chequeNumber,
          bankName: body.bankName,
          chequeDate: body.chequeDate,
          notes: `Pre-order ${po.preOrderNumber}${po.notes ? ` | ${po.notes}` : ''}`,
          adminOverridePasscode: body.adminOverridePasscode
        });

        for (const p of plan) {
          await tx.preOrderItem.update({
            where: { id: p.it.id },
            data: {
              deliveredQty: p.delivered,
              deliveredFreeQty: p.deliveredFree,
              returnDisposition: p.back > 0 || p.backFree > 0 ? returnTo : null
            }
          });
        }
        const preOrder = await tx.preOrder.update({
          where: { id: po.id },
          data: { orderId: order.id, paymentMethod: method },
          include: preOrderInclude
        });
        return { preOrder: withTotals(preOrder), order, alreadyConfirmed: false };
      }, { timeout: 30000, maxWait: 20000 });

      res.status(201).json(result);
    } catch (error: any) { fail(res, error, deps); }
  });

  /** Rejects a whole delivered bill: no sale; the goods go to the warehouse or stay on the lorry. */
  app.post('/api/pre-orders/:id/reject', async (req: Request, res: Response) => {
    try {
      const u = requireOffice(req);
      const returnTo = req.body?.returnTo === 'LORRY' ? 'LORRY' : 'WAREHOUSE';
      const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim() : null;

      const result = await prisma.$transaction(async (tx) => {
        const po = await tx.preOrder.findUnique({ where: { id: req.params.id }, include: { items: true } });
        if (!po || po.mode !== 'RESERVATION') throw Object.assign(new Error('Pre-order not found.'), { status: 404 });
        if (po.status === 'REJECTED') return po;
        const claimed = await tx.preOrder.updateMany({
          where: { id: po.id, status: 'LOADED' },
          data: { status: 'REJECTED', confirmedAt: new Date(), confirmedById: u.id, rejectReason: reason }
        });
        if (claimed.count === 0 || !po.lorryId) {
          throw Object.assign(new Error('Only pre-orders that are on a lorry can be rejected.'), { status: 409 });
        }
        const back = po.items
          .filter(it => it.loadedQty > 0 || it.loadedFreeQty > 0)
          .map(it => ({ productId: it.productId, quantity: it.loadedQty, freeQuantity: it.loadedFreeQty }));
        if (back.length && returnTo === 'WAREHOUSE') {
          await unloadLorryInTx(tx, { lorryId: po.lorryId, items: back, notes: `Rejected pre-order ${po.preOrderNumber}` });
        }
        await tx.preOrderItem.updateMany({
          where: { preOrderId: po.id },
          data: { deliveredQty: 0, deliveredFreeQty: 0, returnDisposition: returnTo }
        });
        return tx.preOrder.findUnique({ where: { id: po.id }, include: preOrderInclude });
      }, { timeout: 30000, maxWait: 20000 });

      res.json(result);
    } catch (error: any) { fail(res, error, deps); }
  });
}
