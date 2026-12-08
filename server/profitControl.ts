import type { Express, Request, Response } from 'express';
import { prisma } from './prisma';

/*
 * Profit & Control page:
 *  1. Net route profitability: margin per route minus vehicle costs, damaged-return write-offs and
 *     rep commission.
 *  2. Rep incentive schemes: the office sets "sell N to earn Rs. X" tiers; reps see live progress.
 *  3. Cheque and cash control: post-dated cheques, bounced cheques and frozen shops, and the cash
 *     handed over by drivers compared with cash banked.
 *
 * Every query runs inside the caller's request, so the distributor scope applies as everywhere else.
 */

const DAY = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const startOfDay = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const endOfDay = (d: Date) => { const x = new Date(d); x.setHours(23, 59, 59, 999); return x; };
const dayKey = (d: Date | string) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

/** Reads ?from=&to= (YYYY-MM-DD); defaults to the last `defaultDays` days. */
function readRange(req: Request, defaultDays: number) {
  const to = req.query.to ? endOfDay(new Date(String(req.query.to))) : endOfDay(new Date());
  const from = req.query.from ? startOfDay(new Date(String(req.query.from))) : startOfDay(new Date(to.getTime() - (defaultDays - 1) * DAY));
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) throw new Error('Invalid date range.');
  if (to.getTime() - from.getTime() > 400 * DAY) throw new Error('Choose a range of at most 400 days.');
  return { from, to };
}

const VEHICLE_CATEGORIES = new Set(['FUEL', 'VEHICLE_MAINTENANCE']);

// =====================================================================================
// 1. NET ROUTE PROFITABILITY
// =====================================================================================

interface ProductLine { productId: string; name: string; unit: string; units: number; freeUnits: number; sales: number; cost: number }

interface RouteRow {
  id: string;
  name: string;
  code: string | null;
  bills: number;
  shops: number;
  sales: number;          // goods sold, after bill discounts
  resaleReturns: number;  // credit given for good returns (goods back in stock)
  netSales: number;
  cogs: number;           // cost of goods sold and free issues, less cost of goods returned for resale
  grossMargin: number;
  fuelVehicle: number;
  otherRouteCosts: number;
  damageWriteOff: number; // credit given for damaged / expired returns
  commission: number;
  netProfit: number;
  products: Map<string, ProductLine>;
}

async function routeProfitability(from: Date, to: Date) {
  const [routes, orders, expenses, employees, lorries] = await Promise.all([
    prisma.route.findMany({ select: { id: true, name: true, code: true } }),
    prisma.order.findMany({
      where: { status: { not: 'CANCELLED' }, createdAt: { gte: from, lte: to } },
      select: {
        id: true, routeId: true, lorryId: true, repId: true, customerId: true, netTotal: true, discountAmount: true,
        customer: { select: { routeId: true } },
        items: { select: { quantity: true, freeQuantity: true, lineTotal: true, productId: true, product: { select: { name: true, unit: true, costPrice: true } } } },
        returns: { select: { quantity: true, total: true, returnType: true, product: { select: { costPrice: true } } } }
      }
    }),
    prisma.expense.findMany({
      where: { date: { gte: from, lte: to }, OR: [{ lorryId: { not: null } }, { loadingId: { not: null } }] },
      select: { amount: true, category: true, lorryId: true, loading: { select: { routeId: true, lorryId: true } } }
    }),
    prisma.employee.findMany({ where: { status: 'ACTIVE', commissionRate: { gt: 0 } }, select: { lorryId: true, userId: true, commissionRate: true } }),
    prisma.lorry.findMany({ select: { id: true, routeId: true } })
  ]);

  const NO_ROUTE = '__none__';
  const rows = new Map<string, RouteRow>();
  const row = (id: string | null) => {
    const key = id || NO_ROUTE;
    let r = rows.get(key);
    if (!r) {
      const route = routes.find(x => x.id === id);
      r = {
        id: key, name: route?.name || 'No route (counter / office)', code: route?.code || null,
        bills: 0, shops: 0, sales: 0, resaleReturns: 0, netSales: 0, cogs: 0, grossMargin: 0,
        fuelVehicle: 0, otherRouteCosts: 0, damageWriteOff: 0, commission: 0, netProfit: 0, products: new Map()
      };
      rows.set(key, r);
    }
    return r;
  };
  routes.forEach(r => row(r.id));

  // Commission rates the same way payroll works them out: lorry staff earn on the lorry's sales,
  // a rep without a lorry earns on their own bills.
  const lorryRate = new Map<string, number>();
  const repRate = new Map<string, number>();
  for (const e of employees) {
    if (e.lorryId) lorryRate.set(e.lorryId, (lorryRate.get(e.lorryId) || 0) + e.commissionRate);
    else if (e.userId) repRate.set(e.userId, (repRate.get(e.userId) || 0) + e.commissionRate);
  }

  const shopsByRoute = new Map<string, Set<string>>();
  // Each lorry's sales per route, to share lorry costs that are not tied to a loading sheet.
  const lorrySalesByRoute = new Map<string, Map<string, number>>();

  const lorryRoute = new Map(lorries.map(l => [l.id, l.routeId]));
  for (const o of orders) {
    // The beat a bill belongs to: the route on the bill, else the shop's route, else the lorry's route.
    const r = row(o.routeId || o.customer?.routeId || (o.lorryId ? lorryRoute.get(o.lorryId) || null : null));
    r.bills += 1;
    (shopsByRoute.get(r.id) || shopsByRoute.set(r.id, new Set()).get(r.id)!).add(o.customerId);

    const goods = o.items.reduce((a, i) => a + (i.lineTotal || 0), 0);
    const sold = Math.max(0, goods - (o.discountAmount || 0));
    r.sales += sold;
    const discountShare = goods > 0 ? sold / goods : 1;
    for (const i of o.items) {
      const cost = (i.product?.costPrice || 0) * ((i.quantity || 0) + (i.freeQuantity || 0));
      r.cogs += cost;
      const p = r.products.get(i.productId) || { productId: i.productId, name: i.product?.name || 'Unknown', unit: i.product?.unit || 'Unit', units: 0, freeUnits: 0, sales: 0, cost: 0 };
      p.units += i.quantity || 0;
      p.freeUnits += i.freeQuantity || 0;
      p.sales += (i.lineTotal || 0) * discountShare;
      p.cost += cost;
      r.products.set(i.productId, p);
    }
    for (const ret of o.returns) {
      if (ret.returnType === 'DAMAGE') r.damageWriteOff += ret.total || 0;
      else {
        r.resaleReturns += ret.total || 0;
        r.cogs -= (ret.product?.costPrice || 0) * (ret.quantity || 0);
      }
    }

    const rate = (o.lorryId ? lorryRate.get(o.lorryId) : undefined) ?? (o.repId ? repRate.get(o.repId) : undefined) ?? 0;
    if (rate > 0) r.commission += ((o.netTotal || 0) * rate) / 100;

    if (o.lorryId) {
      const m = lorrySalesByRoute.get(o.lorryId) || new Map<string, number>();
      m.set(r.id, (m.get(r.id) || 0) + (o.netTotal || 0));
      lorrySalesByRoute.set(o.lorryId, m);
    }
  }

  // Route costs: a loading sheet names its route; otherwise the lorry's costs are shared over the
  // routes it sold on in the period (by sales), or go to the lorry's own route.
  let unallocated = 0;
  for (const e of expenses) {
    const add = (r: RouteRow, amount: number) => {
      if (VEHICLE_CATEGORIES.has(e.category)) r.fuelVehicle += amount;
      else r.otherRouteCosts += amount;
    };
    if (e.loading?.routeId) { add(row(e.loading.routeId), e.amount); continue; }
    const lorryId = e.lorryId || e.loading?.lorryId || null;
    const shares = lorryId ? lorrySalesByRoute.get(lorryId) : undefined;
    const total = shares ? [...shares.values()].reduce((a, v) => a + v, 0) : 0;
    if (shares && total > 0) {
      for (const [routeKey, v] of shares) add(rows.get(routeKey)!, (e.amount * v) / total);
      continue;
    }
    const home = lorries.find(l => l.id === lorryId)?.routeId;
    if (home) add(row(home), e.amount);
    else unallocated += e.amount;
  }

  const out = [...rows.values()].map(r => {
    r.shops = shopsByRoute.get(r.id)?.size || 0;
    r.netSales = r.sales - r.resaleReturns;
    r.grossMargin = r.netSales - r.cogs;
    r.netProfit = r.grossMargin - r.fuelVehicle - r.otherRouteCosts - r.damageWriteOff - r.commission;
    const costToServe = r.fuelVehicle + r.otherRouteCosts + r.commission;
    return {
      id: r.id, name: r.name, code: r.code, bills: r.bills, shops: r.shops,
      sales: round2(r.sales), resaleReturns: round2(r.resaleReturns), netSales: round2(r.netSales),
      cogs: round2(r.cogs), grossMargin: round2(r.grossMargin),
      grossMarginPct: r.netSales > 0 ? round2((r.grossMargin / r.netSales) * 100) : null,
      fuelVehicle: round2(r.fuelVehicle), otherRouteCosts: round2(r.otherRouteCosts),
      damageWriteOff: round2(r.damageWriteOff), commission: round2(r.commission),
      netProfit: round2(r.netProfit),
      netMarginPct: r.netSales > 0 ? round2((r.netProfit / r.netSales) * 100) : null,
      costToServe: round2(costToServe),
      costToServePerBill: r.bills > 0 ? round2(costToServe / r.bills) : null,
      products: [...r.products.values()]
        .map(p => ({ ...p, sales: round2(p.sales), cost: round2(p.cost), margin: round2(p.sales - p.cost), marginPct: p.sales > 0 ? round2(((p.sales - p.cost) / p.sales) * 100) : null }))
        .sort((a, b) => b.margin - a.margin)
    };
  }).filter(r => r.bills > 0 || r.fuelVehicle + r.otherRouteCosts > 0)
    .sort((a, b) => b.netProfit - a.netProfit);

  const sum = (k: keyof typeof out[number]) => round2(out.reduce((a, r) => a + (Number(r[k]) || 0), 0));
  const totals = {
    bills: sum('bills'), sales: sum('sales'), resaleReturns: sum('resaleReturns'), netSales: sum('netSales'),
    cogs: sum('cogs'), grossMargin: sum('grossMargin'), fuelVehicle: sum('fuelVehicle'), otherRouteCosts: sum('otherRouteCosts'),
    damageWriteOff: sum('damageWriteOff'), commission: sum('commission'), netProfit: sum('netProfit'), costToServe: sum('costToServe')
  };
  return {
    from, to, routes: out, totals,
    grossMarginPct: totals.netSales > 0 ? round2((totals.grossMargin / totals.netSales) * 100) : null,
    netMarginPct: totals.netSales > 0 ? round2((totals.netProfit / totals.netSales) * 100) : null,
    unallocatedLorryCosts: round2(unallocated)
  };
}

// =====================================================================================
// 2. REP INCENTIVES
// =====================================================================================

type Period = 'DAILY' | 'WEEKLY' | 'MONTHLY';
type Metric = 'UNITS' | 'SALES_VALUE' | 'BILLS';
interface Tier { target: number; reward: number }

function periodBounds(period: Period, at: Date) {
  const d = startOfDay(at);
  if (period === 'DAILY') return { from: d, to: endOfDay(d) };
  if (period === 'WEEKLY') {
    const from = new Date(d); from.setDate(from.getDate() - ((from.getDay() + 6) % 7));
    const to = new Date(from); to.setDate(to.getDate() + 6);
    return { from, to: endOfDay(to) };
  }
  return { from: new Date(d.getFullYear(), d.getMonth(), 1), to: endOfDay(new Date(d.getFullYear(), d.getMonth() + 1, 0)) };
}

function parseTiers(raw: unknown): Tier[] {
  let list: any = raw;
  if (typeof raw === 'string') { try { list = JSON.parse(raw); } catch { list = []; } }
  if (!Array.isArray(list)) return [];
  return list
    .map(t => ({ target: Number(t?.target), reward: Number(t?.reward) }))
    .filter(t => Number.isFinite(t.target) && t.target > 0 && Number.isFinite(t.reward) && t.reward >= 0)
    .sort((a, b) => a.target - b.target);
}

/** Bills that count for a rep: their own, and office-entered bills on their lorry with no rep named. */
function repOrderWhere(userId: string, lorryId: string | null, from: Date, to: Date) {
  return {
    status: { not: 'CANCELLED' },
    createdAt: { gte: from, lte: to },
    OR: [{ repId: userId }, ...(lorryId ? [{ repId: null, lorryId }] : [])]
  };
}

async function achieved(scheme: { metric: string; productId: string | null }, userId: string, lorryId: string | null, from: Date, to: Date) {
  const where = repOrderWhere(userId, lorryId, from, to);
  if (scheme.metric === 'UNITS') {
    if (!scheme.productId) return 0;
    const agg = await prisma.orderItem.aggregate({ where: { productId: scheme.productId, order: where as any }, _sum: { quantity: true } });
    return agg._sum.quantity || 0;
  }
  if (scheme.metric === 'BILLS') return prisma.order.count({ where: { ...(where as any), netTotal: { gt: 0 } } });
  const agg = await prisma.order.aggregate({ where: where as any, _sum: { netTotal: true } });
  return round2(agg._sum.netTotal || 0);
}

function schemeAppliesTo(s: { userId: string | null; startsAt: Date | null; endsAt: Date | null }, userId: string, at: Date) {
  if (s.userId && s.userId !== userId) return false;
  if (s.startsAt && at < startOfDay(s.startsAt)) return false;
  if (s.endsAt && at > endOfDay(s.endsAt)) return false;
  return true;
}

async function progressFor(userId: string, lorryId: string | null, at = new Date()) {
  const schemes = await prisma.incentiveScheme.findMany({
    where: { active: true },
    include: { product: { select: { name: true, unit: true, sku: true } } },
    orderBy: { createdAt: 'asc' }
  });
  const out = [];
  for (const s of schemes) {
    if (!schemeAppliesTo(s, userId, at)) continue;
    const tiers = parseTiers(s.tiers);
    if (!tiers.length) continue;
    const { from, to } = periodBounds(s.period as Period, at);
    const value = await achieved(s, userId, lorryId, from, to);
    const reached = tiers.filter(t => value >= t.target);
    const next = tiers.find(t => value < t.target) || null;
    out.push({
      schemeId: s.id, name: s.name, period: s.period, metric: s.metric,
      product: s.product ? { name: s.product.name, unit: s.product.unit, sku: s.product.sku } : null,
      periodFrom: from, periodTo: to,
      achieved: value, tiers,
      earned: reached.length ? reached[reached.length - 1].reward : 0,
      next: next ? { target: next.target, reward: next.reward, remaining: round2(next.target - value) } : null,
      notes: s.notes
    });
  }
  return out;
}

/** Total incentive rewards a rep earned between two dates (each day, week or month counted once). */
export async function earnedIncentives(userId: string, lorryId: string | null, from: Date, to: Date): Promise<number> {
  const schemes = await prisma.incentiveScheme.findMany({ where: { OR: [{ userId: null }, { userId }] } });
  let total = 0;
  for (const s of schemes) {
    const tiers = parseTiers(s.tiers);
    if (!tiers.length) continue;
    let cursor = startOfDay(from);
    const seen = new Set<string>();
    while (cursor <= to) {
      const b = periodBounds(s.period as Period, cursor);
      const key = dayKey(b.from);
      if (!seen.has(key) && schemeAppliesTo(s, userId, b.from) && (s.active || b.to < s.updatedAt)) {
        seen.add(key);
        const value = await achieved(s, userId, lorryId, b.from < from ? from : b.from, b.to > to ? to : b.to);
        const reached = tiers.filter(t => value >= t.target);
        if (reached.length) total += reached[reached.length - 1].reward;
      }
      cursor = new Date(b.to.getTime() + 1);
    }
  }
  return round2(total);
}

function readScheme(body: any) {
  const name = String(body?.name || '').trim();
  const period = String(body?.period || 'DAILY').toUpperCase();
  const metric = String(body?.metric || 'UNITS').toUpperCase();
  const tiers = parseTiers(body?.tiers);
  if (!name) throw new Error('Give the scheme a name.');
  if (!['DAILY', 'WEEKLY', 'MONTHLY'].includes(period)) throw new Error('Period must be daily, weekly or monthly.');
  if (!['UNITS', 'SALES_VALUE', 'BILLS'].includes(metric)) throw new Error('Choose what is counted: units of a product, sales value or bills.');
  if (metric === 'UNITS' && !body?.productId) throw new Error('Choose the product whose units are counted.');
  if (!tiers.length) throw new Error('Add at least one tier with a target and a reward.');
  if (new Set(tiers.map(t => t.target)).size !== tiers.length) throw new Error('Two tiers have the same target.');
  return {
    name,
    period,
    metric,
    productId: metric === 'UNITS' ? String(body.productId) : null,
    tiers: JSON.stringify(tiers),
    userId: body?.userId ? String(body.userId) : null,
    active: body?.active === undefined ? true : Boolean(body.active),
    startsAt: body?.startsAt ? startOfDay(new Date(body.startsAt)) : null,
    endsAt: body?.endsAt ? endOfDay(new Date(body.endsAt)) : null,
    notes: body?.notes ? String(body.notes).trim() || null : null
  };
}

// =====================================================================================
// 3. CHEQUES AND CASH
// =====================================================================================

async function cashControl(from: Date, to: Date) {
  const today = startOfDay(new Date());
  const in7 = endOfDay(new Date(today.getTime() + 6 * DAY));
  const in30 = endOfDay(new Date(today.getTime() + 29 * DAY));

  const [pending, bounced, frozen, loadings, deposits, officeCashPayments, counterOrders] = await Promise.all([
    prisma.customerPayment.findMany({
      where: { paymentMethod: 'CHEQUE', OR: [{ chequeStatus: 'PENDING' }, { chequeStatus: null }] } as any,
      select: { id: true, amount: true, chequeNumber: true, bankName: true, chequeDate: true, createdAt: true, customer: { select: { id: true, name: true } } },
      orderBy: { chequeDate: 'asc' }
    }),
    prisma.customerPayment.findMany({
      where: { paymentMethod: 'CHEQUE', chequeStatus: 'BOUNCED' } as any,
      select: { id: true, amount: true, chequeNumber: true, bankName: true, chequeDate: true, bouncedDate: true, bounceReason: true, customer: { select: { id: true, name: true, creditFrozen: true } } } as any,
      orderBy: { bouncedDate: 'desc' } as any
    }),
    prisma.customer.findMany({
      where: { creditFrozen: true },
      select: { id: true, name: true, phone: true, outstandingBalance: true, creditFrozenReason: true, creditFrozenAt: true, route: { select: { name: true } } },
      orderBy: { creditFrozenAt: 'desc' }
    }),
    prisma.lorryLoading.findMany({
      where: { status: 'SETTLED', settledAt: { gte: from, lte: to } },
      select: { id: true, loadingNumber: true, settledAt: true, cashCollected: true, cashHandedOver: true, lorry: { select: { vehicleNumber: true, driverName: true } }, expenses: { select: { amount: true } } }
    }),
    prisma.bankTransaction.findMany({
      where: { type: 'DEPOSIT', category: 'CASH_DEPOSIT', transactedAt: { gte: from, lte: to } },
      select: { amount: true, transactedAt: true, reference: true, account: { select: { name: true } } }
    }),
    // Cash paid by shops at the office (no lorry), and cash counter sales: office cash that is banked too.
    prisma.customerPayment.findMany({ where: { paymentMethod: 'CASH', lorryId: null, createdAt: { gte: from, lte: to } }, select: { amount: true, createdAt: true } }),
    prisma.order.findMany({ where: { lorryId: null, status: { not: 'CANCELLED' }, paymentMethod: { not: 'CHEQUE' }, createdAt: { gte: from, lte: to } }, select: { cashReceived: true, netTotal: true, createdAt: true } })
  ]);

  // --- Post-dated cheques in hand
  const bucket = (d: Date | null) => {
    if (!d) return 'NO_DATE';
    const t = new Date(d);
    if (t < today) return 'OVERDUE';
    if (t <= in7) return 'THIS_WEEK';
    if (t <= in30) return 'NEXT_30';
    return 'LATER';
  };
  const buckets: Record<string, { count: number; amount: number }> = {
    OVERDUE: { count: 0, amount: 0 }, THIS_WEEK: { count: 0, amount: 0 }, NEXT_30: { count: 0, amount: 0 }, LATER: { count: 0, amount: 0 }, NO_DATE: { count: 0, amount: 0 }
  };
  const pdcs = pending.map(c => {
    const b = bucket(c.chequeDate);
    buckets[b].count += 1;
    buckets[b].amount = round2(buckets[b].amount + c.amount);
    return {
      id: c.id, amount: c.amount, chequeNumber: c.chequeNumber, bankName: c.bankName, chequeDate: c.chequeDate, receivedAt: c.createdAt,
      shop: c.customer?.name || 'Unknown shop', shopId: c.customer?.id || null, bucket: b,
      daysToDate: c.chequeDate ? Math.round((startOfDay(new Date(c.chequeDate)).getTime() - today.getTime()) / DAY) : null
    };
  });

  // --- Cash reconciliation by day
  const days = new Map<string, { date: string; lorries: { loadingNumber: string; vehicle: string; driver: string; expected: number; handedOver: number; shortage: number }[]; expected: number; driverCash: number; officeCash: number; banked: number; deposits: { amount: number; account: string; reference: string | null }[] }>();
  const dayRow = (d: Date | string) => {
    const k = dayKey(d);
    let r = days.get(k);
    if (!r) { r = { date: k, lorries: [], expected: 0, driverCash: 0, officeCash: 0, banked: 0, deposits: [] }; days.set(k, r); }
    return r;
  };
  for (let t = startOfDay(from).getTime(); t <= to.getTime(); t += DAY) dayRow(new Date(t));

  for (const l of loadings) {
    const expected = Math.max(0, (l.cashCollected || 0) - l.expenses.reduce((a, e) => a + e.amount, 0));
    const handed = l.cashHandedOver ?? 0;
    const r = dayRow(l.settledAt!);
    r.lorries.push({ loadingNumber: l.loadingNumber, vehicle: l.lorry.vehicleNumber, driver: l.lorry.driverName, expected: round2(expected), handedOver: round2(handed), shortage: round2(handed - expected) });
    r.expected += expected;
    r.driverCash += handed;
  }
  for (const p of officeCashPayments) dayRow(p.createdAt).officeCash += p.amount;
  for (const o of counterOrders) dayRow(o.createdAt).officeCash += Math.min(o.netTotal || 0, o.cashReceived || 0);
  for (const d of deposits) {
    const r = dayRow(d.transactedAt);
    r.banked += d.amount;
    r.deposits.push({ amount: d.amount, account: d.account?.name || '', reference: d.reference });
  }

  // Cash collected but not banked before the period: the running total starts from it.
  const [handedBefore, officePaidBefore, counterBefore, bankedBefore] = await Promise.all([
    prisma.lorryLoading.aggregate({ where: { status: 'SETTLED', settledAt: { lt: from } }, _sum: { cashHandedOver: true } }),
    prisma.customerPayment.aggregate({ where: { paymentMethod: 'CASH', lorryId: null, createdAt: { lt: from } }, _sum: { amount: true } }),
    prisma.order.findMany({ where: { lorryId: null, status: { not: 'CANCELLED' }, paymentMethod: { not: 'CHEQUE' }, createdAt: { lt: from } }, select: { cashReceived: true, netTotal: true } }),
    prisma.bankTransaction.aggregate({ where: { type: 'DEPOSIT', category: 'CASH_DEPOSIT', transactedAt: { lt: from } }, _sum: { amount: true } })
  ]);
  const opening = round2((handedBefore._sum.cashHandedOver || 0) + (officePaidBefore._sum.amount || 0)
    + counterBefore.reduce((a, o) => a + Math.min(o.netTotal || 0, o.cashReceived || 0), 0) - (bankedBefore._sum.amount || 0));

  let notBanked = opening;
  const recon = [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map(r => {
    const cashIn = r.driverCash + r.officeCash;
    notBanked += cashIn - r.banked;
    return {
      date: r.date, lorries: r.lorries,
      expected: round2(r.expected), driverCash: round2(r.driverCash), driverShortage: round2(r.driverCash - r.expected),
      officeCash: round2(r.officeCash), cashIn: round2(cashIn), banked: round2(r.banked), deposits: r.deposits,
      notBankedRunning: round2(notBanked)
    };
  });
  const totals = recon.reduce((a, r) => ({
    expected: a.expected + r.expected, driverCash: a.driverCash + r.driverCash, officeCash: a.officeCash + r.officeCash, banked: a.banked + r.banked
  }), { expected: 0, driverCash: 0, officeCash: 0, banked: 0 });

  return {
    from, to,
    pdc: { buckets, total: round2(pending.reduce((a, c) => a + c.amount, 0)), cheques: pdcs },
    bounced: (bounced as any[]).map(b => ({
      id: b.id, amount: b.amount, chequeNumber: b.chequeNumber, bankName: b.bankName, chequeDate: b.chequeDate,
      bouncedDate: b.bouncedDate, reason: b.bounceReason, shop: b.customer?.name || 'Unknown shop', shopId: b.customer?.id || null, shopFrozen: Boolean(b.customer?.creditFrozen)
    })),
    bouncedTotal: round2((bounced as any[]).reduce((a, b) => a + b.amount, 0)),
    frozen: frozen.map(f => ({ id: f.id, name: f.name, phone: f.phone, route: f.route?.name || null, balance: f.outstandingBalance, reason: f.creditFrozenReason, since: f.creditFrozenAt })),
    recon: recon.reverse(),
    reconTotals: {
      expected: round2(totals.expected), driverCash: round2(totals.driverCash), driverShortage: round2(totals.driverCash - totals.expected),
      officeCash: round2(totals.officeCash), cashIn: round2(totals.driverCash + totals.officeCash), banked: round2(totals.banked),
      opening,
      notBanked: round2(opening + totals.driverCash + totals.officeCash - totals.banked)
    }
  };
}

// =====================================================================================
// ROUTES
// =====================================================================================

const fail = (res: Response, err: any, what: string) => {
  const msg = String(err?.message || '');
  const known = /^(Give|Period|Choose|Add|Two|Invalid|Scheme)/.test(msg);
  if (!known) console.error(`[ProfitControl] ${what}:`, err);
  res.status(known ? 400 : 500).json({ error: known ? msg : `Failed to ${what}.` });
};

export function registerProfitControlRoutes(app: Express) {
  app.get('/api/profit/routes', async (req: Request, res: Response) => {
    try {
      const { from, to } = readRange(req, 30);
      res.json(await routeProfitability(from, to));
    } catch (err) { fail(res, err, 'load route profitability'); }
  });

  // --- Incentive schemes (office)
  app.get('/api/incentives', async (_req: Request, res: Response) => {
    try {
      const [schemes, reps] = await Promise.all([
        prisma.incentiveScheme.findMany({ include: { product: { select: { name: true, unit: true, sku: true } } }, orderBy: [{ active: 'desc' }, { createdAt: 'desc' }] }),
        prisma.user.findMany({ where: { role: 'REP' }, select: { id: true, fullName: true } })
      ]);
      res.json(schemes.map(s => ({ ...s, tiers: parseTiers(s.tiers), repName: s.userId ? reps.find(r => r.id === s.userId)?.fullName || 'Unknown rep' : null })));
    } catch (err) { fail(res, err, 'load incentive schemes'); }
  });

  app.post('/api/incentives', async (req: Request, res: Response) => {
    try {
      const data = readScheme(req.body);
      if (data.userId && !(await prisma.user.findFirst({ where: { id: data.userId, role: 'REP' } }))) throw new Error('Choose a rep from this distributor.');
      res.status(201).json(await prisma.incentiveScheme.create({ data }));
    } catch (err) { fail(res, err, 'save the incentive scheme'); }
  });

  app.put('/api/incentives/:id', async (req: Request, res: Response) => {
    try {
      const existing = await prisma.incentiveScheme.findUnique({ where: { id: req.params.id } });
      if (!existing) return res.status(404).json({ error: 'Scheme not found.' });
      const data = readScheme({ ...existing, tiers: existing.tiers, ...req.body });
      if (data.userId && !(await prisma.user.findFirst({ where: { id: data.userId, role: 'REP' } }))) throw new Error('Choose a rep from this distributor.');
      res.json(await prisma.incentiveScheme.update({ where: { id: existing.id }, data }));
    } catch (err) { fail(res, err, 'update the incentive scheme'); }
  });

  app.delete('/api/incentives/:id', async (req: Request, res: Response) => {
    try {
      const existing = await prisma.incentiveScheme.findUnique({ where: { id: req.params.id } });
      if (!existing) return res.status(404).json({ error: 'Scheme not found.' });
      await prisma.incentiveScheme.delete({ where: { id: existing.id } });
      res.json({ ok: true });
    } catch (err) { fail(res, err, 'delete the incentive scheme'); }
  });

  // Live progress of every rep (office board).
  app.get('/api/incentives/progress', async (_req: Request, res: Response) => {
    try {
      const reps = await prisma.user.findMany({ where: { role: 'REP' }, select: { id: true, fullName: true, lorryId: true, lorry: { select: { vehicleNumber: true } } }, orderBy: { fullName: 'asc' } });
      const rows = [];
      for (const r of reps) {
        const schemes = await progressFor(r.id, r.lorryId);
        if (schemes.length) rows.push({ repId: r.id, repName: r.fullName, vehicle: r.lorry?.vehicleNumber || null, earned: round2(schemes.reduce((a, s) => a + s.earned, 0)), schemes });
      }
      res.json(rows);
    } catch (err) { fail(res, err, 'load incentive progress'); }
  });

  // The signed-in rep's own progress (rep phone).
  app.get('/api/incentives/my-progress', async (req: Request, res: Response) => {
    try {
      const user = req.authUser!;
      const me = await prisma.user.findUnique({ where: { id: user.id }, select: { lorryId: true } });
      const schemes = await progressFor(user.id, me?.lorryId || user.lorryId || null);
      res.json({ earned: round2(schemes.reduce((a, s) => a + s.earned, 0)), schemes });
    } catch (err) { fail(res, err, 'load your incentives'); }
  });

  // --- Cheques and cash
  app.get('/api/cash-control', async (req: Request, res: Response) => {
    try {
      const { from, to } = readRange(req, 14);
      res.json(await cashControl(from, to));
    } catch (err) { fail(res, err, 'load cheque and cash control'); }
  });

  // Freeze or lift a shop's credit by hand.
  app.post('/api/customers/:id/credit-freeze', async (req: Request, res: Response) => {
    try {
      const shop = await prisma.customer.findUnique({ where: { id: req.params.id }, select: { id: true } });
      if (!shop) return res.status(404).json({ error: 'Shop not found.' });
      const frozen = Boolean(req.body?.frozen);
      const reason = String(req.body?.reason || '').trim();
      const updated = await prisma.customer.update({
        where: { id: shop.id },
        data: frozen
          ? { creditFrozen: true, creditFrozenAt: new Date(), creditFrozenReason: reason || `Frozen by ${req.authUser?.fullName || 'the office'}` }
          : { creditFrozen: false, creditFrozenAt: null, creditFrozenReason: null },
        select: { id: true, name: true, creditFrozen: true, creditFrozenReason: true, creditFrozenAt: true }
      });
      res.json(updated);
    } catch (err) { fail(res, err, 'change the credit freeze'); }
  });
}
