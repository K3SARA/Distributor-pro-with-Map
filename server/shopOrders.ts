import type { Express, Request, Response } from 'express';
import { randomBytes, randomUUID } from 'crypto';
import { prisma } from './prisma';
import { runInScope, runAsActor } from './tenancy';
import { SUPPLIER_BRAND } from './appSettings';
import { nextDocumentNumber, NUMBERS, dateStamp } from './numbering';
import { lockAndCheckAvailability, normalizeLines, availabilityList, StockShortfallError } from './stock';
import { shopOrderPage } from './shopOrderPage';
import { clientIp } from './security';

/*
 * Shop ordering link.
 *
 * Each shop can get a private link (/o/<token>). It opens a small page, no app and no login, where
 * the shop reorders its usual items or picks from the catalogue. The order becomes a waiting
 * pre-order (source SHOP) on the lorry that serves the shop's route, so it follows the normal
 * pre-order flow: stock reserved -> loaded -> delivered and confirmed.
 *
 * The token is the only key: anyone with the link can order for that shop and see its recent
 * orders, and nothing else (no balances). The office can make a new link (the old one stops
 * working) or turn it off.
 */

const MAX_LINES = 60;
const MAX_QTY = 10_000;
const MAX_ORDERS_PER_DAY = 10;
const PAYMENT_METHODS = ['CASH', 'CREDIT', 'CHEQUE'];

const newToken = () => randomBytes(18).toString('base64url');
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

// ---- Simple in-memory rate limit for the public routes (per IP).
const hits = new Map<string, number[]>();
function rateLimited(req: Request, limit: number, windowMs: number) {
  // req.ip, not the raw X-Forwarded-For header: anyone can send that header with any value.
  const ip = clientIp(req);
  const key = `${ip}:${limit}`;
  const now = Date.now();
  const list = (hits.get(key) || []).filter(t => now - t < windowMs);
  list.push(now);
  hits.set(key, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(t => now - t < windowMs)) hits.delete(k);
  return list.length > limit;
}

/** The shop for a token, or null. Runs unscoped: the token itself decides the distributor. */
async function shopFor(token: string) {
  if (!TOKEN_RE.test(token)) return null;
  const shop = await prisma.customer.findUnique({
    where: { orderLinkToken: token },
    include: { route: { select: { id: true, name: true } }, distributor: { select: { id: true, name: true, phone: true } } }
  });
  if (!shop || !shop.distributorId) return null;
  return shop;
}
type Shop = NonNullable<Awaited<ReturnType<typeof shopFor>>>;

/** Runs fn limited to the shop's distributor, like a signed-in user of that distributor. */
const inShopScope = <T>(shop: Shop, fn: () => Promise<T>, req?: Request) =>
  runAsActor(
    {
      userId: null,
      username: `Shop link: ${shop.name}`,
      role: 'SHOP',
      distributorId: shop.distributorId,
      requestId: randomUUID(),
      route: req ? `${req.method} /o/<link>${req.path.replace(/^\/o\/[^/]+/, '')}` : undefined,
      ip: req ? clientIp(req) : undefined
    },
    () => runInScope({ distributorId: shop.distributorId!, userId: `shop:${shop.id}`, role: 'SHOP' }, fn)
  );

/** Volume price: the highest price break the quantity reaches, else the base price. */
function priceFor(p: { unitPrice: number; priceTiers: { minQty: number; unitPrice: number }[] }, qty: number) {
  const tier = [...p.priceTiers].sort((a, b) => b.minQty - a.minQty).find(t => qty >= t.minQty);
  return tier ? tier.unitPrice : p.unitPrice;
}

/** The lorry that serves the shop's route (one with a rep first). */
async function lorryForShop(shop: Shop) {
  if (!shop.routeId) return null;
  const lorries = await prisma.lorry.findMany({
    where: { routeId: shop.routeId, status: 'ACTIVE' },
    select: { id: true, vehicleNumber: true, users: { where: { role: 'REP' }, select: { id: true } } },
    orderBy: { vehicleNumber: 'asc' }
  });
  return lorries.find(l => l.users.length > 0) || lorries[0] || null;
}

const STATUS_TEXT: Record<string, string> = {
  PENDING: 'Received, waiting to be loaded',
  LOADED: 'On the lorry',
  CONFIRMED: 'Delivered',
  REJECTED: 'Not delivered',
  CANCELLED: 'Cancelled'
};

async function pageData(shop: Shop) {
  const since = new Date(Date.now() - 120 * 86_400_000);
  const [products, availability, bills, recent] = await Promise.all([
    prisma.product.findMany({
      where: { isRawMaterial: false },
      select: { id: true, name: true, sku: true, unit: true, category: true, unitPrice: true, priceTiers: { select: { minQty: true, unitPrice: true }, orderBy: { minQty: 'asc' } } },
      orderBy: { name: 'asc' }
    }),
    availabilityList(prisma as any),
    prisma.order.findMany({
      where: { customerId: shop.id, status: { not: 'CANCELLED' }, createdAt: { gte: since } },
      select: { createdAt: true, items: { select: { productId: true, quantity: true } } },
      orderBy: { createdAt: 'desc' },
      take: 60
    }),
    prisma.preOrder.findMany({
      where: { customerId: shop.id, mode: 'RESERVATION' },
      select: { preOrderNumber: true, status: true, createdAt: true, source: true, items: { select: { quantity: true, lineTotal: true } }, lorry: { select: { vehicleNumber: true } } },
      orderBy: { createdAt: 'desc' },
      take: 6
    })
  ]);

  const left = new Map(availability.map(a => [a.productId, a.left]));
  // Usual items: products on the shop's recent bills, most often bought first, with the last quantity.
  const usual = new Map<string, { productId: string; bills: number; lastQty: number; lastAt: Date }>();
  for (const b of bills) {
    for (const it of b.items) {
      if (it.quantity <= 0) continue;
      const u = usual.get(it.productId);
      if (u) u.bills += 1;
      else usual.set(it.productId, { productId: it.productId, bills: 1, lastQty: it.quantity, lastAt: b.createdAt });
    }
  }
  const productIds = new Set(products.map(p => p.id));
  const lastBill = bills.find(b => b.items.some(i => i.quantity > 0));
  const discount = shop.discountPercentage || 0;

  return {
    brand: SUPPLIER_BRAND.name,
    distributor: { name: shop.distributor?.name || '', phone: shop.distributor?.phone || '' },
    shop: { name: shop.name, route: shop.route?.name || null, discountPercentage: discount, cashOnly: shop.creditFrozen },
    products: products.map(p => ({
      id: p.id, name: p.name, sku: p.sku, unit: p.unit, category: p.category,
      price: p.unitPrice, tiers: p.priceTiers, available: left.get(p.id) || 0
    })),
    usual: [...usual.values()].filter(u => productIds.has(u.productId))
      .sort((a, b) => b.bills - a.bills || b.lastAt.getTime() - a.lastAt.getTime())
      .slice(0, 24)
      .map(u => ({ productId: u.productId, bills: u.bills, lastQty: u.lastQty, lastAt: u.lastAt })),
    lastOrder: lastBill ? { at: lastBill.createdAt, items: lastBill.items.filter(i => i.quantity > 0 && productIds.has(i.productId)).map(i => ({ productId: i.productId, quantity: i.quantity })) } : null,
    recent: recent.map(r => {
      const sub = r.items.reduce((a, i) => a + i.lineTotal, 0);
      return {
        number: r.preOrderNumber, status: r.status, statusText: STATUS_TEXT[r.status] || r.status, at: r.createdAt,
        fromLink: r.source === 'SHOP', units: r.items.reduce((a, i) => a + i.quantity, 0),
        total: Math.round((sub - (sub * discount) / 100) * 100) / 100, lorry: r.lorry?.vehicleNumber || null
      };
    })
  };
}

async function placeOrder(shop: Shop, body: any) {
  const raw = Array.isArray(body?.items) ? body.items : [];
  if (raw.length > MAX_LINES) throw Object.assign(new Error(`An order can have at most ${MAX_LINES} items.`), { status: 400 });
  const lines = normalizeLines(raw.map((i: any) => ({ productId: i?.productId, quantity: i?.quantity }))).map(l => ({ ...l, freeQuantity: 0 }));
  if (!lines.length) throw Object.assign(new Error('Add at least one item.'), { status: 400 });
  if (lines.some(l => l.quantity > MAX_QTY)) throw Object.assign(new Error(`At most ${MAX_QTY} of one item per order.`), { status: 400 });

  let method = PAYMENT_METHODS.includes(body?.paymentMethod) ? body.paymentMethod : 'CASH';
  if (shop.creditFrozen && method !== 'CASH') throw Object.assign(new Error('Your account is cash only for now. Choose cash on delivery.'), { status: 400 });
  const note = typeof body?.notes === 'string' ? body.notes.trim().slice(0, 300) : '';

  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const today = await prisma.preOrder.count({ where: { customerId: shop.id, source: 'SHOP', createdAt: { gte: dayStart } } });
  if (today >= MAX_ORDERS_PER_DAY) throw Object.assign(new Error('Too many orders today. Please call the office.'), { status: 429 });

  const lorry = await lorryForShop(shop);
  const products = await prisma.product.findMany({
    where: { id: { in: lines.map(l => l.productId) }, isRawMaterial: false },
    select: { id: true, unitPrice: true, priceTiers: { select: { minQty: true, unitPrice: true } } }
  });
  if (products.length !== lines.length) throw Object.assign(new Error('Some items are no longer sold. Refresh the page.'), { status: 400 });
  const byId = new Map(products.map(p => [p.id, p]));

  const created = await prisma.$transaction(async (tx) => {
    await lockAndCheckAvailability(tx, lines);
    return tx.preOrder.create({
      data: {
        preOrderNumber: await nextDocumentNumber(tx, NUMBERS.preOrder(dateStamp())),
        mode: 'RESERVATION',
        status: 'PENDING',
        source: 'SHOP',
        customerId: shop.id,
        lorryId: lorry?.id || null,
        userId: null,
        distributorId: shop.distributorId,
        paymentMethod: method,
        notes: ['Ordered by the shop through its order link.', note].filter(Boolean).join(' Note: '),
        items: {
          create: lines.map(l => {
            const unitPrice = priceFor(byId.get(l.productId)!, l.quantity);
            return { productId: l.productId, quantity: l.quantity, freeQuantity: 0, unitPrice, lineTotal: unitPrice * l.quantity };
          })
        }
      },
      include: { items: true }
    });
  }, { timeout: 20000, maxWait: 20000 });

  const sub = created.items.reduce((a, i) => a + i.lineTotal, 0);
  return {
    number: created.preOrderNumber,
    total: Math.round((sub - (sub * (shop.discountPercentage || 0)) / 100) * 100) / 100,
    units: created.items.reduce((a, i) => a + i.quantity, 0),
    lorry: lorry?.vehicleNumber || null
  };
}

function publicError(res: Response, err: any) {
  if (err instanceof StockShortfallError) {
    return res.status(409).json({
      error: 'Some items are not available in that quantity right now.',
      shortfalls: err.shortfalls.map(s => ({ productId: s.productId, name: s.name, available: s.available, requested: s.requested }))
    });
  }
  if (err?.status) return res.status(err.status).json({ error: err.message });
  console.error('[ShopOrder] Error:', err);
  res.status(500).json({ error: 'Something went wrong. Please try again or call the office.' });
}

export function registerShopOrderRoutes(app: Express) {
  // ---------- Office and reps: a shop's link (behind login). Reps may make and send a link;
  // replacing or turning one off stays with the office (the rep allowlist has no DELETE).
  app.post('/api/customers/:id/order-link', async (req: Request, res: Response) => {
    try {
      const shop = await prisma.customer.findUnique({ where: { id: req.params.id }, select: { id: true, orderLinkToken: true } });
      if (!shop) return res.status(404).json({ error: 'Shop not found.' });
      if (shop.orderLinkToken && !req.body?.regenerate) return res.json({ token: shop.orderLinkToken });
      if (shop.orderLinkToken && req.authUser?.role === 'REP') {
        return res.status(403).json({ error: "Only the office can replace a shop's order link." });
      }
      const updated = await prisma.customer.update({
        where: { id: shop.id },
        data: { orderLinkToken: newToken(), orderLinkCreatedAt: new Date() },
        select: { orderLinkToken: true }
      });
      res.json({ token: updated.orderLinkToken });
    } catch (err) { publicError(res, err); }
  });

  app.delete('/api/customers/:id/order-link', async (req: Request, res: Response) => {
    try {
      const shop = await prisma.customer.findUnique({ where: { id: req.params.id }, select: { id: true } });
      if (!shop) return res.status(404).json({ error: 'Shop not found.' });
      await prisma.customer.update({ where: { id: shop.id }, data: { orderLinkToken: null, orderLinkCreatedAt: null } });
      res.json({ ok: true });
    } catch (err) { publicError(res, err); }
  });

  // ---------- Public (no login): outside /api, so the login check does not apply.
  const noStore = (res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  };

  app.get('/o/:token', async (req: Request, res: Response) => {
    noStore(res);
    if (rateLimited(req, 120, 60_000)) return res.status(429).send('Too many requests. Try again in a minute.');
    res.type('html').send(shopOrderPage());
  });

  app.get('/o/:token/manifest.webmanifest', async (req: Request, res: Response) => {
    noStore(res);
    const shop = await shopFor(req.params.token);
    if (!shop) return res.status(404).json({});
    res.type('application/manifest+json').send(JSON.stringify({
      name: `${SUPPLIER_BRAND.name} order`,
      short_name: 'Order',
      start_url: `/o/${req.params.token}`,
      scope: `/o/${req.params.token}`,
      display: 'standalone',
      background_color: '#f4f5f7',
      theme_color: '#0E5530',
      icons: [{ src: '/wasthra-emblem.png', sizes: '512x512', type: 'image/png', purpose: 'any' }]
    }));
  });

  app.get('/o/:token/data', async (req: Request, res: Response) => {
    noStore(res);
    try {
      if (rateLimited(req, 120, 60_000)) return res.status(429).json({ error: 'Too many requests. Try again in a minute.' });
      const shop = await shopFor(req.params.token);
      if (!shop) return res.status(404).json({ error: 'This order link is not valid any more. Ask the office for a new one.' });
      res.json(await inShopScope(shop, () => pageData(shop)));
    } catch (err) { publicError(res, err); }
  });

  app.post('/o/:token/order', async (req: Request, res: Response) => {
    noStore(res);
    try {
      if (rateLimited(req, 20, 10 * 60_000)) return res.status(429).json({ error: 'Too many orders from this phone. Try again later.' });
      const shop = await shopFor(req.params.token);
      if (!shop) return res.status(404).json({ error: 'This order link is not valid any more. Ask the office for a new one.' });
      res.status(201).json(await inShopScope(shop, () => placeOrder(shop, req.body), req));
    } catch (err) { publicError(res, err); }
  });
}
