import type { Express, Request, Response } from 'express';
import { prisma } from './prisma';
import { withBranchStock } from './branchStock';

/*
 * Built-in data assistant. No AI: nothing leaves the server and there is no cost per question.
 *
 * A question is matched to one of a fixed set of question types by its words; a time period is read
 * from it ("today", "last month", "last 7 days" …); and names of shops, products, lorries and reps
 * found in it narrow the answer. Each question type runs its own database queries.
 *
 * The queries run inside the caller's request, so the usual distributor scope applies: a distributor
 * office sees only its own data; head office sees all. Reps cannot use it (see the REP rules in auth.ts).
 */

// ---------- helpers ----------

const money = (n: number) => `Rs. ${(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
const fmtDate = (d: Date | string | null | undefined) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const startOfDay = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const endOfDay = (d: Date) => { const x = new Date(d); x.setHours(23, 59, 59, 999); return x; };
const pretty = (s: string) => s.replace(/_/g, ' ').toLowerCase();

interface Period { from: Date; to: Date; label: string }

/** Reads a time period from the question; falls back to `fallback` when it names none. */
function readPeriod(q: string, fallback: 'today' | 'month' = 'today'): Period {
  const now = new Date();
  const today = startOfDay(now);
  const day = (offset: number) => { const d = new Date(today); d.setDate(d.getDate() + offset); return d; };
  const monday = day(-((today.getDay() + 6) % 7));
  const lastN = /\b(?:last|past|previous)\s+(\d{1,3})\s+days?\b/.exec(q);
  if (lastN) {
    const n = Math.max(1, Math.min(365, parseInt(lastN[1], 10)));
    return { from: day(-(n - 1)), to: endOfDay(now), label: `in the last ${n} days` };
  }
  if (/\byesterday\b/.test(q)) return { from: day(-1), to: endOfDay(day(-1)), label: 'yesterday' };
  if (/\blast week\b/.test(q)) {
    const from = new Date(monday); from.setDate(from.getDate() - 7);
    return { from, to: new Date(monday.getTime() - 1), label: 'last week' };
  }
  if (/\b(this week|week|weekly)\b/.test(q)) return { from: monday, to: endOfDay(now), label: 'this week' };
  if (/\blast month\b/.test(q)) {
    const from = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    return { from, to: new Date(new Date(today.getFullYear(), today.getMonth(), 1).getTime() - 1), label: `in ${from.toLocaleDateString('en-GB', { month: 'long' })}` };
  }
  if (/\b(this month|month|monthly|mtd)\b/.test(q)) return { from: new Date(today.getFullYear(), today.getMonth(), 1), to: endOfDay(now), label: 'this month' };
  if (/\b(this year|year|ytd)\b/.test(q)) return { from: new Date(today.getFullYear(), 0, 1), to: endOfDay(now), label: 'this year' };
  if (/\b(today|todays)\b/.test(q)) return { from: today, to: endOfDay(now), label: 'today' };
  if (fallback === 'month') return { from: new Date(today.getFullYear(), today.getMonth(), 1), to: endOfDay(now), label: 'this month' };
  return { from: today, to: endOfDay(now), label: 'today' };
}

// Words too common in shop and product names to identify one on their own.
const GENERIC = new Set(['shop', 'shops', 'store', 'stores', 'traders', 'trading', 'enterprises', 'grocery', 'mart', 'center', 'centre', 'hotel', 'road', 'branch', 'stock', 'sales', 'super', 'market', 'supermarket', 'city', 'new', 'pack', 'small', 'large', 'medium']);

/** Finds which of `items` the question names: the whole name scores highest, then its distinctive words. */
function findMentioned<T>(q: string, items: T[], names: (t: T) => (string | null | undefined)[]): T | null {
  let best: T | null = null;
  let bestScore = 0;
  const words = new Set(q.split(' '));
  const padded = ` ${q} `;
  for (const item of items) {
    for (const raw of names(item)) {
      const name = norm(raw || '');
      if (!name) continue;
      let score = 0;
      if (name.length >= 3 && padded.includes(` ${name} `)) score = 100 + name.length;
      else {
        const tokens = name.split(' ').filter(t => t.length >= 4 && !GENERIC.has(t));
        const hits = tokens.filter(t => words.has(t)).length;
        if (hits > 0) score = hits * 10 + (hits === tokens.length ? 5 : 0);
      }
      if (score > bestScore) { bestScore = score; best = item; }
    }
  }
  return best;
}

// ---------- shared queries ----------

async function salesTotals(p: Period, extraWhere: Record<string, unknown> = {}) {
  const orders = await prisma.order.findMany({
    where: { status: { not: 'CANCELLED' }, createdAt: { gte: p.from, lte: p.to }, ...extraWhere },
    select: { netTotal: true, cashReceived: true, paymentMethod: true, lorryId: true }
  });
  let sales = 0, cash = 0, credit = 0, cheque = 0;
  for (const o of orders) {
    const net = o.netTotal || 0;
    sales += net;
    if (o.paymentMethod === 'CHEQUE') cheque += net;
    else {
      const c = Math.min(Math.max(net, 0), Math.max(o.cashReceived || 0, 0));
      cash += c;
      credit += Math.max(0, net - c);
    }
  }
  return { orders, sales, cash, credit, cheque, bills: orders.length };
}

/** Lorry labels like "WP-LB-2041 (Kamal)", using the rep's name when the lorry has one. */
async function lorryLabels() {
  const [lorries, reps] = await Promise.all([
    prisma.lorry.findMany({ select: { id: true, vehicleNumber: true, driverName: true } }),
    prisma.user.findMany({ where: { role: 'REP', lorryId: { not: null } }, select: { fullName: true, lorryId: true, monthlyTarget: true } })
  ]);
  const repOf = new Map(reps.map(r => [r.lorryId as string, r]));
  const name = (id: string | null | undefined) => {
    if (!id) return 'Counter sales';
    const l = lorries.find(x => x.id === id);
    if (!l) return 'Unknown lorry';
    return `${l.vehicleNumber} (${repOf.get(id)?.fullName || l.driverName})`;
  };
  return { reps, repOf, name };
}

// ---------- question types ----------

interface Found { shop: any | null; product: any | null; lorry: any | null }
interface Ctx { q: string; isHeadOffice: boolean }
interface Reply { text: string; suggestions?: string[] }
interface Intent {
  id: string;
  /** Word groups that point to this question type. The first group must match; each match adds to the score. */
  words: RegExp[];
  /** Extra score when the question names something this type answers about. */
  bonus?: (found: Found, ctx: Ctx) => number;
  headOfficeOnly?: boolean;
  /** Every word group must match, not only the first. */
  needAll?: boolean;
  answer: (ctx: Ctx, found: Found) => Promise<Reply>;
}

const SALES = /\b(sale|sales|sold|sell|selling|revenue|turnover|income|business)\b/;
const OWE = /\b(owe|owes|owed|owing|outstanding|debt|debts|credit|receivable|receivables|balance|balances|due|unpaid|arrears)\b/;
const STOCK = /\b(stock|stocks|inventory|units|available|left|remaining|quantity)\b/;

const OFFICE_SUGGESTIONS = [
  'How much did we sell today?',
  'Which rep sold the most this week?',
  'Which shops owe the most?',
  'Which rep is behind their monthly target?',
  'Which products are running low?',
  'Pending cheques',
  'Expenses this month',
  "Who hasn't checked in today?"
];
const HEAD_SUGGESTIONS = [
  'Which distributor sold the most this month?',
  'Sales today',
  'Branch purchase orders waiting',
  'Which products are running low?',
  'Best-selling products this month',
  'Which shops owe the most?'
];

const INTENTS: Intent[] = [
  {
    id: 'help',
    words: [/\b(help|hi|hello|hey|ayubowan|what can you|what do you|how do i use|how to use)\b/],
    answer: async ctx => ({
      text: `I answer questions from your live data${ctx.isHeadOffice ? ' across every distributor' : ''}. Ask in plain words and add a time such as "today", "yesterday", "this week", "last month" or "last 7 days". I can tell you about:\n- Sales, and which rep or lorry sold the most\n- Who owes money, or one shop's balance (type the shop's name)\n- Stock, low stock, one product's stock, or what is on the lorries\n- Where the lorries are and what they sold today\n- Cheques, expenses, collections and returns\n- Rep targets and today's attendance\n- Pre-orders and best-selling products${ctx.isHeadOffice ? '\n- Distributor ranking and branch purchase orders' : ''}`,
      suggestions: ctx.isHeadOffice ? HEAD_SUGGESTIONS : OFFICE_SUGGESTIONS
    })
  },
  {
    id: 'shop',
    words: [OWE, /\b(bill|bills|invoice|invoices|last|bought|buy|account|details|about|paid|payment|phone)\b/],
    bonus: f => (f.shop ? 8 : -100),
    answer: async (_ctx, f) => {
      const c = f.shop;
      const [unpaid, lastBills, lastPay] = await Promise.all([
        prisma.order.findMany({ where: { customerId: c.id, status: { not: 'CANCELLED' }, balanceAmount: { gt: 0.009 } }, select: { orderNumber: true, balanceAmount: true, createdAt: true }, orderBy: { createdAt: 'asc' } }),
        prisma.order.findMany({ where: { customerId: c.id, status: { not: 'CANCELLED' } }, select: { orderNumber: true, netTotal: true, paymentMethod: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 3 }),
        prisma.customerPayment.findFirst({ where: { customerId: c.id }, select: { amount: true, createdAt: true, paymentMethod: true }, orderBy: { createdAt: 'desc' } })
      ]);
      const used = c.creditLimit > 0 ? ` (${Math.round((c.outstandingBalance / c.creditLimit) * 100)}% of the ${money(c.creditLimit)} credit limit)` : '';
      const lines = [c.outstandingBalance > 0.009 ? `${c.name} owes ${money(c.outstandingBalance)}${used}.` : `${c.name} owes nothing right now.`];
      if (unpaid.length) lines.push(`- ${plural(unpaid.length, 'unpaid bill')}; the oldest is ${unpaid[0].orderNumber} from ${fmtDate(unpaid[0].createdAt)} with ${money(unpaid[0].balanceAmount)} left`);
      if (c.returnCreditBalance > 0) lines.push(`- Return credit not yet used: ${money(c.returnCreditBalance)}`);
      lastBills.forEach(b => lines.push(`- Bill ${b.orderNumber}: ${money(b.netTotal)}, ${pretty(b.paymentMethod)}, ${fmtDate(b.createdAt)}`));
      lines.push(lastPay ? `- Last payment: ${money(lastPay.amount)} by ${pretty(lastPay.paymentMethod)} on ${fmtDate(lastPay.createdAt)}` : '- No payments recorded yet');
      if (c.phone) lines.push(`- Phone: ${c.phone}`);
      return { text: lines.join('\n') };
    }
  },
  {
    id: 'sales-by-unit',
    words: [SALES, /\b(rep|reps|lorry|lorries|driver|drivers|who|best|top|each|ranking|rank|most|highest|lowest|compare|breakdown)\b/],
    bonus: (_f, ctx) => (/\b(products?|items?|distributors?|branch|branches)\b/.test(ctx.q) ? -4 : 0),
    answer: async ctx => {
      const p = readPeriod(ctx.q);
      const t = await salesTotals(p);
      if (!t.bills) return { text: `No sales ${p.label} yet.` };
      const { name } = await lorryLabels();
      const by = new Map<string, { sales: number; bills: number }>();
      for (const o of t.orders) {
        const k = o.lorryId || '';
        const cur = by.get(k) || { sales: 0, bills: 0 };
        cur.sales += o.netTotal || 0;
        cur.bills += 1;
        by.set(k, cur);
      }
      const rows = [...by.entries()].sort((a, b) => b[1].sales - a[1].sales);
      const [topId, top] = rows[0];
      return {
        text: [`${name(topId)} sold the most ${p.label}: ${money(top.sales)} from ${plural(top.bills, 'bill')}.`,
          ...rows.map(([id, v]) => `- ${name(id)}: ${money(v.sales)}, ${plural(v.bills, 'bill')}`),
          `Total: ${money(t.sales)}.`].join('\n')
      };
    }
  },
  {
    id: 'sales',
    words: [SALES, /\b(how much|total|cash|cheque|summary)\b/],
    // The default answer for a sales question, so it wins ties with the narrower sales question types.
    bonus: f => 1 + (f.lorry ? 2 : 0),
    answer: async (ctx, f) => {
      const p = readPeriod(ctx.q);
      const lorryWhere = f.lorry ? { lorryId: f.lorry.id } : {};
      const t = await salesTotals(p, lorryWhere);
      const who = f.lorry ? ` for ${f.lorry.vehicleNumber}` : ctx.isHeadOffice ? ' across all distributors' : '';
      if (!t.bills) return { text: `No sales${who} ${p.label} yet.` };
      const paid = await prisma.customerPayment.aggregate({ where: { createdAt: { gte: p.from, lte: p.to }, ...lorryWhere }, _sum: { amount: true } });
      return {
        text: [`Sales${who} ${p.label}: ${money(t.sales)} from ${plural(t.bills, 'bill')} (average ${money(t.sales / t.bills)}).`,
          `- Cash: ${money(t.cash)}`, `- Cheque: ${money(t.cheque)}`, `- Left on credit: ${money(t.credit)}`,
          `Collected from shops on earlier bills ${p.label}: ${money(paid._sum.amount || 0)}.`].join('\n'),
        suggestions: [`Which rep sold the most ${p.label}?`, `Best-selling products ${p.label}`]
      };
    }
  },
  {
    id: 'debtors',
    words: [OWE, /\b(who|which|top|most|highest|list|shops|customers|biggest|all)\b/],
    answer: async () => {
      const shops = await prisma.customer.findMany({ where: { outstandingBalance: { gt: 0.009 } }, select: { name: true, outstandingBalance: true, creditLimit: true }, orderBy: { outstandingBalance: 'desc' } });
      if (!shops.length) return { text: 'No shop owes money right now.' };
      const total = shops.reduce((a, s) => a + s.outstandingBalance, 0);
      const over = shops.filter(s => s.creditLimit > 0 && s.outstandingBalance > s.creditLimit).length;
      return {
        text: [`${plural(shops.length, 'shop')} owe ${money(total)} in total.${shops.length > 10 ? ' The ten biggest:' : ''}`,
          ...shops.slice(0, 10).map(s => `- ${s.name}: ${money(s.outstandingBalance)}${s.creditLimit > 0 ? ` (${Math.round((s.outstandingBalance / s.creditLimit) * 100)}% of limit)` : ''}`),
          ...(over ? [`${plural(over, 'shop')} ${over === 1 ? 'is' : 'are'} over the credit limit.`] : [])].join('\n'),
        suggestions: ['Pending cheques', 'Collections this week']
      };
    }
  },
  {
    id: 'low-stock',
    words: [/\b(low|running out|run out|reorder|short|shortage|finishing|finished|empty|minimum|out of stock)\b/, STOCK],
    answer: async ctx => {
      const products: any[] = await withBranchStock(prisma as any, await prisma.product.findMany({ where: { isRawMaterial: false }, select: { id: true, name: true, currentStock: true, minStockAlert: true } }) as any[]);
      const low = products.filter(p => p.currentStock <= p.minStockAlert).sort((a, b) => a.currentStock - b.currentStock);
      const where = ctx.isHeadOffice ? 'in the head-office warehouse' : 'in your warehouse';
      if (!low.length) return { text: `No product is at or below its minimum ${where}.` };
      return { text: [`${plural(low.length, 'product')} ${low.length === 1 ? 'is' : 'are'} at or below the minimum ${where}:`, ...low.slice(0, 15).map(p => `- ${p.name}: ${p.currentStock} left (minimum ${p.minStockAlert})`)].join('\n') };
    }
  },
  {
    id: 'lorry-stock',
    words: [STOCK, /\b(lorry|lorries|truck|trucks|vehicle|vehicles|on board|loaded|carrying|load)\b/],
    bonus: f => (f.lorry ? 4 : 0),
    answer: async (_ctx, f) => {
      const { name } = await lorryLabels();
      const stocks = await prisma.lorryStock.findMany({
        where: { ...(f.lorry ? { lorryId: f.lorry.id } : {}), OR: [{ quantity: { gt: 0 } }, { freeQuantity: { gt: 0 } }] },
        select: { lorryId: true, quantity: true, freeQuantity: true, product: { select: { name: true } } }
      });
      if (!stocks.length) return { text: f.lorry ? `${name(f.lorry.id)} has no stock on board.` : 'No lorry has stock on board right now.' };
      const byLorry = new Map<string, typeof stocks>();
      stocks.forEach(s => byLorry.set(s.lorryId, [...(byLorry.get(s.lorryId) || []), s]));
      const lines: string[] = [];
      for (const [id, items] of byLorry) {
        const units = items.reduce((a, s) => a + s.quantity, 0);
        const free = items.reduce((a, s) => a + s.freeQuantity, 0);
        lines.push(`${name(id)}: ${units} units${free ? ` + ${free} free` : ''}`);
        items.sort((a, b) => b.quantity - a.quantity).slice(0, f.lorry ? 30 : 5)
          .forEach(s => lines.push(`- ${s.product.name}: ${s.quantity}${s.freeQuantity ? ` + ${s.freeQuantity} free` : ''}`));
      }
      return { text: lines.join('\n') };
    }
  },
  {
    id: 'stock',
    words: [STOCK, /\b(how many|how much|product|products|warehouse|item|items|have)\b/],
    bonus: f => (f.product ? 6 : 0),
    answer: async (ctx, f) => {
      const products: any[] = await withBranchStock(prisma as any, await prisma.product.findMany({ where: { isRawMaterial: false }, select: { id: true, name: true, currentStock: true, freeStock: true, damageStock: true, minStockAlert: true, unitPrice: true } }) as any[]);
      const where = ctx.isHeadOffice ? 'head-office warehouse' : 'warehouse';
      if (f.product) {
        const p = products.find(x => x.id === f.product.id) || f.product;
        const { name } = await lorryLabels();
        const onLorries = await prisma.lorryStock.findMany({ where: { productId: p.id, quantity: { gt: 0 } }, select: { lorryId: true, quantity: true } });
        const lorryTotal = onLorries.reduce((a, s) => a + s.quantity, 0);
        return {
          text: [`${p.name}: ${p.currentStock} in the ${where}${p.currentStock <= p.minStockAlert ? ' (at or below the minimum)' : ''} and ${lorryTotal} on lorries.`,
            ...(p.freeStock ? [`- Free-issue stock: ${p.freeStock}`] : []),
            ...(p.damageStock ? [`- Damaged: ${p.damageStock}`] : []),
            ...onLorries.map(s => `- On ${name(s.lorryId)}: ${s.quantity}`)].join('\n')
        };
      }
      const units = products.reduce((a, p) => a + (p.currentStock || 0), 0);
      const value = products.reduce((a, p) => a + (p.currentStock || 0) * (p.unitPrice || 0), 0);
      const low = products.filter(p => p.currentStock <= p.minStockAlert).length;
      return {
        text: [`The ${where} holds ${units} units, worth ${money(value)} at selling price. Most stocked:`,
          ...[...products].sort((a, b) => b.currentStock - a.currentStock).slice(0, 10).map(p => `- ${p.name}: ${p.currentStock}`),
          `${plural(low, 'product')} ${low === 1 ? 'is' : 'are'} at or below the minimum.`].join('\n'),
        suggestions: ['Which products are running low?', 'What stock is on the lorries?']
      };
    }
  },
  {
    id: 'fleet',
    words: [/\b(lorry|lorries|truck|trucks|vehicle|vehicles|fleet|where|location|gps|route|routes|on the road)\b/],
    bonus: f => (f.lorry ? 3 : 0),
    answer: async (_ctx, f) => {
      const today = readPeriod('today');
      const lorries = await prisma.lorry.findMany({
        where: f.lorry ? { id: f.lorry.id } : {},
        select: {
          id: true, vehicleNumber: true, driverName: true, lastLocationUpdate: true,
          route: { select: { name: true } },
          lorryStocks: { select: { quantity: true } },
          loadings: { where: { date: { gte: today.from } }, select: { status: true }, orderBy: { date: 'desc' }, take: 1 }
        },
        orderBy: { vehicleNumber: 'asc' }
      });
      if (!lorries.length) return { text: 'No lorries are set up yet.' };
      const [t, { repOf }] = await Promise.all([salesTotals(today), lorryLabels()]);
      return {
        text: [`${plural(lorries.length, 'lorry', 'lorries')} today:`, ...lorries.map(l => {
          const sold = t.orders.filter(o => o.lorryId === l.id).reduce((a, o) => a + (o.netTotal || 0), 0);
          const units = l.lorryStocks.reduce((a, s) => a + s.quantity, 0);
          const state = l.loadings[0] ? (l.loadings[0].status === 'SETTLED' ? 'settled' : 'out on the road') : 'not loaded';
          const seen = l.lastLocationUpdate
            ? `, last GPS ${new Date(l.lastLocationUpdate).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} on ${fmtDate(l.lastLocationUpdate)}`
            : '';
          return `- ${l.vehicleNumber} (${repOf.get(l.id)?.fullName || l.driverName}), ${l.route?.name || 'no route'}: ${state}, ${units} units on board, sold ${money(sold)}${seen}`;
        })].join('\n')
      };
    }
  },
  {
    id: 'cheques',
    words: [/\b(cheque|cheques|check|checks|chq|bounce|bounced|bouncing|deposit|deposited)\b/],
    answer: async ctx => {
      const all = await prisma.customerPayment.findMany({
        where: { paymentMethod: 'CHEQUE' },
        select: { amount: true, chequeStatus: true, chequeDate: true, chequeNumber: true, bankName: true, customer: { select: { name: true } } },
        orderBy: { chequeDate: 'asc' }
      });
      if (!all.length) return { text: 'No cheques recorded.' };
      const by = (s: string) => all.filter(c => (c.chequeStatus || 'PENDING') === s);
      const sum = (l: typeof all) => l.reduce((a, c) => a + c.amount, 0);
      const pending = by('PENDING');
      const bounced = by('BOUNCED');
      const in7 = endOfDay(new Date(Date.now() + 7 * 86400000));
      const showBounced = /bounc/.test(ctx.q);
      const list = showBounced ? bounced : pending.filter(c => !c.chequeDate || new Date(c.chequeDate) <= in7);
      const lines = [`${plural(pending.length, 'cheque')} in hand worth ${money(sum(pending))}; ${by('DEPOSITED').length} deposited; ${bounced.length} bounced (${money(sum(bounced))}).`];
      if (list.length) {
        lines.push(showBounced ? 'Bounced cheques:' : 'In hand and due to deposit within 7 days:');
        list.slice(0, 12).forEach(c => lines.push(`- ${c.customer?.name || 'Unknown shop'}: ${money(c.amount)}, ${c.bankName || 'bank not noted'} #${c.chequeNumber || '?'}, dated ${fmtDate(c.chequeDate)}`));
      }
      return { text: lines.join('\n') };
    }
  },
  {
    id: 'expenses',
    words: [/\b(expense|expenses|spent|spend|spending|cost|costs|fuel|diesel|petrol|allowance|allowances)\b/],
    answer: async ctx => {
      const p = readPeriod(ctx.q, 'month');
      const rows = await prisma.expense.findMany({ where: { date: { gte: p.from, lte: p.to } }, select: { amount: true, category: true, lorryId: true } });
      if (!rows.length) return { text: `No expenses ${p.label}.` };
      const total = rows.reduce((a, e) => a + e.amount, 0);
      const byCat = new Map<string, number>();
      rows.forEach(e => byCat.set(e.category, (byCat.get(e.category) || 0) + e.amount));
      const { name } = await lorryLabels();
      const byLorry = new Map<string, number>();
      rows.filter(e => e.lorryId).forEach(e => byLorry.set(e.lorryId as string, (byLorry.get(e.lorryId as string) || 0) + e.amount));
      return {
        text: [`Expenses ${p.label}: ${money(total)} from ${plural(rows.length, 'entry', 'entries')}.`,
          ...[...byCat.entries()].sort((a, b) => b[1] - a[1]).map(([c, v]) => `- ${pretty(c)}: ${money(v)}`),
          ...(byLorry.size ? ['By lorry:', ...[...byLorry.entries()].sort((a, b) => b[1] - a[1]).map(([id, v]) => `- ${name(id)}: ${money(v)}`)] : [])].join('\n')
      };
    }
  },
  {
    id: 'collections',
    words: [/\b(collect|collected|collection|collections|payment|payments|received|receipt|receipts)\b/],
    answer: async ctx => {
      const p = readPeriod(ctx.q);
      const pays = await prisma.customerPayment.findMany({ where: { createdAt: { gte: p.from, lte: p.to } }, select: { amount: true, paymentMethod: true, lorryId: true } });
      if (!pays.length) return { text: `No payments collected from shops ${p.label}.` };
      const total = pays.reduce((a, x) => a + x.amount, 0);
      const byMethod = new Map<string, number>();
      pays.forEach(x => byMethod.set(x.paymentMethod, (byMethod.get(x.paymentMethod) || 0) + x.amount));
      const { name } = await lorryLabels();
      const byLorry = new Map<string, number>();
      pays.forEach(x => byLorry.set(x.lorryId || '', (byLorry.get(x.lorryId || '') || 0) + x.amount));
      return {
        text: [`Collected from shops ${p.label}: ${money(total)} from ${plural(pays.length, 'payment')}.`,
          ...[...byMethod.entries()].map(([m, v]) => `- ${pretty(m)}: ${money(v)}`),
          'By lorry:', ...[...byLorry.entries()].sort((a, b) => b[1] - a[1]).map(([id, v]) => `- ${id ? name(id) : 'Office'}: ${money(v)}`)].join('\n')
      };
    }
  },
  {
    id: 'targets',
    words: [/\b(target|targets|goal|goals|achieve|achieved|achievement|behind|ahead|progress|quota)\b/],
    answer: async () => {
      const now = new Date();
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
      const { reps, name } = await lorryLabels();
      const withTarget = reps.filter(r => (r.monthlyTarget || 0) > 0);
      if (!withTarget.length) return { text: 'No rep has a monthly target set. Set one under Settings, Users.' };
      const orders = await prisma.order.findMany({ where: { status: { not: 'CANCELLED' }, createdAt: { gte: monthStart }, lorryId: { in: withTarget.map(r => r.lorryId as string) } }, select: { lorryId: true, netTotal: true } });
      const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      const expectedPct = Math.round((now.getDate() / daysInMonth) * 100);
      const rows = withTarget.map(r => {
        const sold = orders.filter(o => o.lorryId === r.lorryId).reduce((a, o) => a + (o.netTotal || 0), 0);
        return { r, sold, pct: Math.round((sold / (r.monthlyTarget || 1)) * 100) };
      }).sort((a, b) => a.pct - b.pct);
      return {
        text: [`${expectedPct}% of the month has passed. ${rows[0].r.fullName} is furthest behind at ${rows[0].pct}% of target.`,
          ...rows.map(x => `- ${x.r.fullName} (${name(x.r.lorryId).split(" (")[0]}): ${money(x.sold)} of ${money(x.r.monthlyTarget)}, ${x.pct}%${x.pct >= expectedPct ? ' (on track)' : ''}`)].join('\n')
      };
    }
  },
  {
    id: 'attendance',
    words: [/\b(attendance|present|absent|absence|checked in|check in|checkin|checked out|came|late|staff|employees|working|leave|on duty)\b/],
    answer: async () => {
      const today = readPeriod('today');
      const [employees, att] = await Promise.all([
        prisma.employee.findMany({ where: { status: 'ACTIVE' }, select: { id: true, fullName: true }, orderBy: { fullName: 'asc' } }),
        prisma.attendance.findMany({ where: { date: { gte: today.from, lte: today.to } }, select: { employeeId: true, status: true, checkInTime: true, checkOutTime: true } })
      ]);
      if (!employees.length) return { text: 'No active staff are set up.' };
      const byEmp = new Map(att.map(a => [a.employeeId, a]));
      const isAway = (s?: string) => s === 'ABSENT' || s === 'LEAVE';
      const here = employees.filter(e => byEmp.has(e.id) && !isAway(byEmp.get(e.id)!.status));
      const away = employees.filter(e => isAway(byEmp.get(e.id)?.status));
      const unmarked = employees.filter(e => !byEmp.has(e.id));
      return {
        text: [`Today ${here.length} of ${employees.length} staff are present.`,
          ...here.map(e => { const a = byEmp.get(e.id)!; return `- ${e.fullName}: in at ${a.checkInTime || '—'}${a.checkOutTime ? `, out at ${a.checkOutTime}` : ''}${a.status === 'HALF_DAY' ? ' (half day)' : ''}`; }),
          ...(away.length ? [`Absent or on leave: ${away.map(e => e.fullName).join(', ')}.`] : []),
          ...(unmarked.length ? [`Not checked in yet: ${unmarked.map(e => e.fullName).join(', ')}.`] : [])].join('\n')
      };
    }
  },
  {
    id: 'pre-orders',
    words: [/\b(pre ?orders?|preorders?|advance orders?|booking|bookings|reservation|reservations)\b/],
    answer: async () => {
      const rows = await prisma.preOrder.findMany({ where: { mode: 'RESERVATION' }, select: { status: true, createdAt: true, preOrderNumber: true, customer: { select: { name: true } } }, orderBy: { createdAt: 'asc' } });
      if (!rows.length) return { text: 'No pre-orders yet.' };
      const by = new Map<string, number>();
      rows.forEach(r => by.set(r.status, (by.get(r.status) || 0) + 1));
      const pending = rows.filter(r => r.status === 'PENDING');
      const loaded = rows.filter(r => r.status === 'LOADED');
      return {
        text: [`Pre-orders: ${[...by.entries()].map(([s, n]) => `${n} ${pretty(s)}`).join(', ')}.`,
          ...(pending.length ? ['Waiting to be loaded:', ...pending.slice(0, 10).map(r => `- ${r.preOrderNumber}, ${r.customer?.name || 'Unknown shop'}, taken ${fmtDate(r.createdAt)}`)] : []),
          ...(loaded.length ? [`${plural(loaded.length, 'pre-order')} ${loaded.length === 1 ? 'is' : 'are'} on lorries waiting for the office to confirm.`] : [])].join('\n')
      };
    }
  },
  {
    id: 'top-products',
    words: [/\b(products?|items?|sellers?|brands?)\b/, /\b(best|top|most|popular|fast|fastest|highest|selling|sold|moving)\b/],
    needAll: true,
    answer: async ctx => {
      const p = readPeriod(ctx.q, 'month');
      const items = await prisma.orderItem.findMany({
        where: { order: { status: { not: 'CANCELLED' }, createdAt: { gte: p.from, lte: p.to } } },
        select: { quantity: true, lineTotal: true, product: { select: { name: true } } }
      });
      if (!items.length) return { text: `No sales ${p.label} yet.` };
      const by = new Map<string, { units: number; value: number }>();
      items.forEach(i => {
        const k = i.product?.name || 'Unknown';
        const c = by.get(k) || { units: 0, value: 0 };
        c.units += i.quantity; c.value += i.lineTotal;
        by.set(k, c);
      });
      const rows = [...by.entries()].sort((a, b) => b[1].value - a[1].value);
      return { text: [`Best sellers ${p.label}, by sales value:`, ...rows.slice(0, 8).map(([n, v], i) => `- ${i + 1}. ${n}: ${money(v.value)}, ${v.units} units`)].join('\n') };
    }
  },
  {
    id: 'returns',
    words: [/\b(return|returns|returned|damage|damaged|expired|resale)\b/],
    answer: async ctx => {
      const p = readPeriod(ctx.q, 'month');
      const rows = await prisma.orderReturn.findMany({ where: { createdAt: { gte: p.from, lte: p.to } }, select: { quantity: true, total: true, returnType: true, product: { select: { name: true } } } });
      if (!rows.length) return { text: `No returns ${p.label}.` };
      const total = rows.reduce((a, r) => a + r.total, 0);
      const damage = rows.filter(r => r.returnType === 'DAMAGE').reduce((a, r) => a + r.total, 0);
      const by = new Map<string, { qty: number; value: number }>();
      rows.forEach(r => {
        const k = r.product?.name || 'Unknown';
        const c = by.get(k) || { qty: 0, value: 0 };
        c.qty += r.quantity; c.value += r.total;
        by.set(k, c);
      });
      return {
        text: [`Returns ${p.label}: ${money(total)}, of which ${money(damage)} damaged or expired and ${money(total - damage)} good for resale.`,
          ...[...by.entries()].sort((a, b) => b[1].value - a[1].value).slice(0, 8).map(([n, v]) => `- ${n}: ${v.qty} units, ${money(v.value)}`)].join('\n')
      };
    }
  },
  {
    id: 'distributors',
    headOfficeOnly: true,
    bonus: () => 2,
    words: [/\b(distributor|distributors|branch|branches|dealer|dealers)\b/, /\b(sale|sales|sold|best|top|rank|ranking|compare|most|owe|owed|outstanding|performance|how)\b/],
    answer: async ctx => {
      const p = readPeriod(ctx.q, 'month');
      const [dists, orders, shops] = await Promise.all([
        prisma.distributor.findMany({ select: { id: true, name: true, code: true }, orderBy: { code: 'asc' } }),
        prisma.order.findMany({ where: { status: { not: 'CANCELLED' }, createdAt: { gte: p.from, lte: p.to } }, select: { distributorId: true, netTotal: true } }),
        prisma.customer.findMany({ where: { outstandingBalance: { gt: 0 } }, select: { distributorId: true, outstandingBalance: true } })
      ]);
      if (!dists.length) return { text: 'No distributors are set up.' };
      const rows = dists.map(d => {
        const mine = orders.filter(o => o.distributorId === d.id);
        return {
          d,
          sales: mine.reduce((a, o) => a + (o.netTotal || 0), 0),
          bills: mine.length,
          owed: shops.filter(s => s.distributorId === d.id).reduce((a, s) => a + s.outstandingBalance, 0)
        };
      }).sort((a, b) => b.sales - a.sales);
      return {
        text: [rows[0].sales > 0 ? `${rows[0].d.name} sold the most ${p.label}: ${money(rows[0].sales)}.` : `No distributor has sales ${p.label}.`,
          ...rows.map(r => `- ${r.d.code} ${r.d.name}: ${money(r.sales)} from ${plural(r.bills, 'bill')}; shops owe ${money(r.owed)}`)].join('\n')
      };
    }
  },
  {
    id: 'branch-pos',
    headOfficeOnly: true,
    words: [/\b(purchase orders?|po|pos|branch orders?|restock|requests?)\b/],
    bonus: () => 4,
    answer: async () => {
      const pos = await prisma.distributorPO.findMany({ where: { status: { in: ['SUBMITTED', 'APPROVED'] } }, select: { poNumber: true, status: true, totalAmount: true, createdAt: true, distributor: { select: { name: true } } }, orderBy: { createdAt: 'asc' } });
      if (!pos.length) return { text: 'No branch purchase orders are waiting.' };
      return {
        text: [`${plural(pos.length, 'branch purchase order')} waiting, worth ${money(pos.reduce((a, x) => a + x.totalAmount, 0))}:`,
          ...pos.map(x => `- ${x.poNumber} from ${x.distributor?.name}: ${money(x.totalAmount)}, ${pretty(x.status)}, sent ${fmtDate(x.createdAt)}`)].join('\n')
      };
    }
  }
];

async function answerQuestion(question: string, isHeadOffice: boolean): Promise<Reply> {
  const q = norm(question);
  const ctx: Ctx = { q, isHeadOffice };

  // Names of shops, products, lorries and reps the question mentions (all within the caller's scope).
  const [shops, products, lorries, reps] = await Promise.all([
    prisma.customer.findMany({ select: { id: true, name: true, code: true, phone: true, outstandingBalance: true, creditLimit: true, returnCreditBalance: true } }),
    prisma.product.findMany({ where: { isRawMaterial: false }, select: { id: true, name: true, sku: true } }),
    prisma.lorry.findMany({ select: { id: true, vehicleNumber: true, driverName: true } }),
    prisma.user.findMany({ where: { role: 'REP', lorryId: { not: null } }, select: { fullName: true, lorryId: true } })
  ]);
  const compact = q.replace(/\s/g, '');
  const byNumber = lorries.find(l => {
    const key = norm(l.vehicleNumber).replace(/\s/g, '');
    return key.length >= 4 && compact.includes(key);
  });
  const rep = findMentioned(q, reps, r => [r.fullName]);
  const driverLorry = findMentioned(q, lorries, l => [l.driverName]);
  const found: Found = {
    shop: findMentioned(q, shops.filter(s => !s.code?.startsWith('WALK-IN')), s => [s.name]),
    product: findMentioned(q, products, p => [p.name, p.sku]),
    lorry: byNumber || (rep ? lorries.find(l => l.id === rep.lorryId) : null) || driverLorry || null
  };

  let best: Intent | null = null;
  let bestScore = 0;
  for (const intent of INTENTS) {
    if (intent.headOfficeOnly && !isHeadOffice) continue;
    if (!intent.words[0].test(q)) continue;
    const hits = intent.words.filter(w => w.test(q)).length;
    if (intent.needAll && hits < intent.words.length) continue;
    const score = hits * 3 + (intent.bonus?.(found, ctx) || 0);
    if (score > bestScore) { bestScore = score; best = intent; }
  }
  // A bare name is a question about that shop, product or lorry.
  if (!best && found.shop) best = INTENTS.find(i => i.id === 'shop')!;
  if (!best && found.product) best = INTENTS.find(i => i.id === 'stock')!;
  if (!best && found.lorry) best = INTENTS.find(i => i.id === 'fleet')!;
  if (!best) {
    return {
      text: "Sorry, I didn't understand that. I can answer questions about sales, shops that owe money, stock, lorries, cheques, expenses, collections, targets, attendance, pre-orders and returns. Try one of these:",
      suggestions: isHeadOffice ? HEAD_SUGGESTIONS : OFFICE_SUGGESTIONS
    };
  }
  return best.answer(ctx, found);
}

export function registerAssistantRoutes(app: Express) {
  app.get('/api/assistant/suggestions', (req: Request, res: Response) => {
    res.json({ suggestions: req.authUser?.role === 'SUPPLIER' ? HEAD_SUGGESTIONS : OFFICE_SUGGESTIONS });
  });

  app.post('/api/assistant/ask', async (req: Request, res: Response) => {
    const user = req.authUser;
    if (!user || user.role === 'REP') return res.status(403).json({ error: 'The assistant is for office and head-office users.' });
    const question = String(req.body?.question || '').slice(0, 500).trim();
    if (!question) return res.status(400).json({ error: 'Type a question.' });
    try {
      res.json(await answerQuestion(question, user.role === 'SUPPLIER'));
    } catch (err) {
      console.error('[Assistant] Error:', err);
      res.status(500).json({ error: 'Could not answer that right now. Try again.' });
    }
  });
}
