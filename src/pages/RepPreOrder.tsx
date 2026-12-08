import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { usePolling } from '../utils/usePolling';
import {
  ArrowLeft, Search, Plus, Minus, Check, ListChecks, LogOut, Loader2, ChevronRight, X, Gift, UserPlus
} from 'lucide-react';
import { Customer, Lorry, PaymentMethod, PreOrder, Product, StockAvailability, StockShortfall, User } from '../types';
import { CustomerService, LorryService, PreOrderService, ProductService } from '../services/api';
import { resolveTierUnitPrice } from '../utils/pricing';
import { QtyStepper } from '../components/QtyStepper';
import { CustomerModal } from '../components/CustomerModal';
import { useCurrency } from '../context/CurrencyContext';
import { BRAND } from '../config/brand';

// ========================================================
// Rep app for pre-order selling: pick a customer, pick items from what the warehouse
// has left, review, place. "N left" is warehouse stock minus everything already
// pre-ordered, refreshed every 15 seconds; the server re-checks when placing.
// ========================================================

type View = 'customers' | 'items' | 'review' | 'done' | 'mine';
type CartLine = { quantity: number; freeQuantity: number };

const REFRESH_MS = 30000;
const PAYMENTS: { id: PaymentMethod; label: string }[] = [
  { id: 'CASH', label: 'Cash' },
  { id: 'CREDIT', label: 'Credit' },
  { id: 'CHEQUE', label: 'Cheque' }
];

const STATUS_CHIP: Record<string, { label: string; className: string }> = {
  PENDING: { label: 'Waiting', className: 'bg-slate-100 text-slate-600' },
  LOADED: { label: 'On lorry', className: 'bg-[#EAF4EE] text-[#0E5530]' },
  CONFIRMED: { label: 'Delivered', className: 'bg-[#EAF4EE] text-[#0E5530]' },
  REJECTED: { label: 'Rejected', className: 'bg-rose-50 text-rose-700' },
  CANCELLED: { label: 'Cancelled', className: 'bg-slate-100 text-slate-400 line-through' }
};

const errorText = (err: any) => err?.response?.data?.error || err?.message || 'Something went wrong. Please try again.';

/** − n + with the number tappable for typing. Never goes below 0 or above max. */
interface RepPreOrderProps {
  user: User;
  onLogout: () => void;
}

export const RepPreOrder: React.FC<RepPreOrderProps> = ({ user, onLogout }) => {
  const { formatMoney } = useCurrency();

  const [view, setView] = useState<View>('customers');
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [addingCustomer, setAddingCustomer] = useState(false);
  const [products, setProducts] = useState<Product[]>([]);
  const [lorry, setLorry] = useState<Lorry | null>(null);
  const [availability, setAvailability] = useState<Map<string, StockAvailability>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [customer, setCustomer] = useState<Customer | null>(null);
  const [customerSearch, setCustomerSearch] = useState('');
  const [itemSearch, setItemSearch] = useState('');
  const [cart, setCart] = useState<Map<string, CartLine>>(new Map());
  const [freeOpen, setFreeOpen] = useState<Set<string>>(new Set());
  const [payment, setPayment] = useState<PaymentMethod>('CASH');
  const [note, setNote] = useState('');
  const [placing, setPlacing] = useState(false);
  const [shortfalls, setShortfalls] = useState<Map<string, StockShortfall>>(new Map());
  const [placed, setPlaced] = useState<PreOrder | null>(null);

  const [mine, setMine] = useState<PreOrder[]>([]);
  const [mineLoading, setMineLoading] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  // ---------- Data ----------

  const refreshAvailability = useCallback(async () => {
    try {
      const list = await PreOrderService.availability();
      setAvailability(new Map(list.map(a => [a.productId, a])));
    } catch { /* keep the last numbers; the server checks again when placing */ }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const [c, p, lorries] = await Promise.all([
          CustomerService.getAll(),
          ProductService.getAll(),
          LorryService.getAll().catch(() => [] as Lorry[])
        ]);
        setCustomers(c);
        setProducts(p.filter(x => !x.isRawMaterial));
        setLorry(lorries.find(l => l.id === user.lorryId) || null);
        await refreshAvailability();
      } catch (err) {
        setError(errorText(err));
      } finally {
        setLoading(false);
      }
    })();
  }, [user.lorryId, refreshAvailability]);

  // "N left" stays live while picking or reviewing.
  useEffect(() => {
    if (view !== 'items' && view !== 'review') return;
    refreshAvailability();
  }, [view, refreshAvailability]);
  usePolling(refreshAvailability, REFRESH_MS, view === 'items' || view === 'review');

  const loadMine = useCallback(async () => {
    setMineLoading(true);
    try {
      setMine(await PreOrderService.getAll({ status: 'ALL' }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setMineLoading(false);
    }
  }, []);

  // ---------- Derived ----------

  const customerList = useMemo(() => {
    const q = customerSearch.trim().toLowerCase();
    const filtered = q
      ? customers.filter(c => `${c.name} ${c.code} ${c.companyName || ''}`.toLowerCase().includes(q))
      : customers;
    const onRoute = (c: Customer) => (lorry?.routeId && c.routeId === lorry.routeId ? 0 : 1);
    return [...filtered].sort((a, b) => onRoute(a) - onRoute(b) || a.name.localeCompare(b.name));
  }, [customers, customerSearch, lorry]);

  const productList = useMemo(() => {
    const q = itemSearch.trim().toLowerCase();
    const filtered = q ? products.filter(p => `${p.name} ${p.sku}`.toLowerCase().includes(q)) : products;
    // Items in stock first, sold-out last; then by name.
    const left = (p: Product) => availability.get(p.id)?.left ?? 0;
    return [...filtered].sort((a, b) => Number(left(b) === 0 ? 0 : 1) - Number(left(a) === 0 ? 0 : 1) || a.name.localeCompare(b.name));
  }, [products, itemSearch, availability]);

  const priceOf = useCallback((p: Product, qty: number) => resolveTierUnitPrice(p, Math.max(1, qty)).unitPrice, []);

  const lines = useMemo(() => {
    return [...cart.entries()]
      .map(([productId, line]) => {
        const product = products.find(p => p.id === productId);
        if (!product) return null;
        const unitPrice = priceOf(product, line.quantity);
        return { product, ...line, unitPrice, total: unitPrice * line.quantity };
      })
      .filter((l): l is NonNullable<typeof l> => !!l && (l.quantity > 0 || l.freeQuantity > 0));
  }, [cart, products, priceOf]);

  const subtotal = lines.reduce((a, l) => a + l.total, 0);
  const discountPct = customer?.discountPercentage || 0;
  const total = Math.max(0, subtotal - (subtotal * discountPct) / 100);
  const creditRisk = !!customer && payment === 'CREDIT' && (customer.creditLimit || 0) > 0
    && (customer.outstandingBalance || 0) + total > (customer.creditLimit || 0);

  // ---------- Actions ----------

  const setLine = (productId: string, patch: Partial<CartLine>) => {
    setCart(prev => {
      const next = new Map(prev);
      const line = { ...(next.get(productId) || { quantity: 0, freeQuantity: 0 }), ...patch };
      if (line.quantity <= 0 && line.freeQuantity <= 0) next.delete(productId);
      else next.set(productId, line);
      return next;
    });
    setShortfalls(prev => {
      if (!prev.has(productId)) return prev;
      const next = new Map(prev);
      next.delete(productId);
      return next;
    });
  };

  const startOrder = (c: Customer) => {
    setCustomer(c);
    setCart(new Map());
    setFreeOpen(new Set());
    setShortfalls(new Map());
    setNote('');
    setPayment('CASH');
    setItemSearch('');
    setError(null);
    setView('items');
  };

  const place = async () => {
    if (!customer || lines.length === 0) return;
    setPlacing(true);
    setError(null);
    try {
      const created = await PreOrderService.create({
        customerId: customer.id,
        paymentMethod: payment,
        notes: note.trim() || undefined,
        items: lines.map(l => ({
          productId: l.product.id, quantity: l.quantity, freeQuantity: l.freeQuantity, unitPrice: l.unitPrice
        }))
      });
      setPlaced(created);
      setView('done');
      refreshAvailability();
    } catch (err: any) {
      const list: StockShortfall[] | undefined = err?.response?.data?.shortfalls;
      if (err?.response?.status === 409 && Array.isArray(list)) {
        setShortfalls(new Map(list.map(s => [s.productId, s])));
        await refreshAvailability();
      } else {
        setError(errorText(err));
      }
    } finally {
      setPlacing(false);
    }
  };

  const cancelMine = async (po: PreOrder) => {
    if (!window.confirm(`Cancel ${po.preOrderNumber} for ${po.customer?.name}? The stock is freed for others.`)) return;
    setCancellingId(po.id);
    try {
      await PreOrderService.cancel(po.id);
      await loadMine();
      refreshAvailability();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setCancellingId(null);
    }
  };

  // ---------- Layout pieces ----------

  const Header: React.FC<{ title: string; subtitle?: string; onBack?: () => void }> = ({ title, subtitle, onBack }) => (
    <header className="sticky top-0 z-20 bg-white/95 backdrop-blur border-b border-slate-200/70">
      <div className="max-w-xl mx-auto px-4 h-14 flex items-center gap-3">
        {onBack ? (
          <button type="button" onClick={onBack} className="w-9 h-9 -ml-2 rounded-xl flex items-center justify-center text-slate-700 active:bg-slate-100" aria-label="Back">
            <ArrowLeft className="w-5 h-5" />
          </button>
        ) : (
          <img src={BRAND.emblem} alt="" className="w-8 h-8 rounded-lg" />
        )}
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-bold text-slate-900 truncate">{title}</div>
          {subtitle && <div className="text-[11px] text-slate-500 truncate">{subtitle}</div>}
        </div>
        {!onBack && (
          <>
            <button type="button" onClick={() => { setView('mine'); loadMine(); }}
              className="h-9 px-3 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold flex items-center gap-1.5 active:scale-95">
              <ListChecks className="w-4 h-4" /> My orders
            </button>
            <button type="button" onClick={onLogout} className="w-9 h-9 rounded-xl flex items-center justify-center text-slate-500 active:bg-slate-100" aria-label="Log out">
              <LogOut className="w-4 h-4" />
            </button>
          </>
        )}
      </div>
    </header>
  );

  const ErrorLine = () => error ? (
    <div className="mx-4 mt-3 p-3 rounded-2xl bg-rose-50 text-rose-700 text-sm flex items-start gap-2">
      <span className="flex-1">{error}</span>
      <button type="button" onClick={() => setError(null)} aria-label="Dismiss"><X className="w-4 h-4" /></button>
    </div>
  ) : null;

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F1F3F6]">
        <Loader2 className="w-6 h-6 animate-spin text-[#0E5530]" />
      </div>
    );
  }

  // ---------- Views ----------

  if (view === 'customers') {
    return (
      <div className="min-h-screen bg-[#F1F3F6]">
        <Header title="New pre-order" subtitle={`${user.fullName}${lorry ? ` · ${lorry.vehicleNumber}` : ''}`} />
        <ErrorLine />
        {!user.lorryId && (
          <div className="mx-4 mt-3 p-3 rounded-2xl bg-amber-50 text-amber-800 text-sm">
            No lorry is assigned to you, so pre-orders can't be placed. Ask the office to assign one.
          </div>
        )}
        <main className="max-w-xl mx-auto p-4 space-y-3">
          <label className="flex items-center gap-2 bg-white rounded-2xl border border-slate-200/80 px-3 h-12">
            <Search className="w-4 h-4 text-slate-400" />
            <input value={customerSearch} onChange={e => setCustomerSearch(e.target.value)}
              placeholder="Search customers" className="flex-1 bg-transparent outline-none text-sm" />
          </label>
          <button type="button" onClick={() => setAddingCustomer(true)}
            className="w-full h-12 rounded-2xl border border-dashed border-[#0E5530]/40 bg-[#EAF4EE] text-[#0E5530] text-sm font-bold flex items-center justify-center gap-2 active:scale-[0.99]">
            <UserPlus className="w-4 h-4" /> New customer
          </button>
          <div className="bg-white rounded-3xl border border-slate-200/80 divide-y divide-slate-100 overflow-hidden">
            {customerList.length === 0 && <div className="p-6 text-center text-sm text-slate-400">No customers found</div>}
            {customerList.map(c => (
              <button key={c.id} type="button" onClick={() => startOrder(c)}
                className="w-full px-4 py-3.5 flex items-center gap-3 text-left active:bg-slate-50">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-slate-900 truncate">{c.name}</div>
                  <div className="text-[11px] text-slate-500 truncate">{c.route?.name || c.deliveryAddress}</div>
                </div>
                <ChevronRight className="w-4 h-4 text-slate-300" />
              </button>
            ))}
          </div>
        </main>
        <CustomerModal
          customer={null}
          isOpen={addingCustomer}
          onClose={() => setAddingCustomer(false)}
          defaultRouteId={lorry?.routeId || undefined}
          onSaved={async newCust => {
            setAddingCustomer(false);
            if (!newCust?.id) return;
            // Go straight to items for the new customer; refresh the list in the background.
            setCustomers(prev => [newCust, ...prev.filter(c => c.id !== newCust.id)]);
            setCustomerSearch('');
            startOrder(newCust);
            CustomerService.getAll().then(setCustomers).catch(() => {});
          }}
        />
      </div>
    );
  }

  if (view === 'items' && customer) {
    const count = lines.length;
    return (
      <div className="min-h-screen bg-[#F1F3F6] pb-28">
        <Header title={customer.name} subtitle={customer.route?.name || undefined} onBack={() => setView('customers')} />
        <ErrorLine />
        <main className="max-w-xl mx-auto p-4 space-y-3">
          <label className="flex items-center gap-2 bg-white rounded-2xl border border-slate-200/80 px-3 h-12">
            <Search className="w-4 h-4 text-slate-400" />
            <input value={itemSearch} onChange={e => setItemSearch(e.target.value)}
              placeholder="Search items" className="flex-1 bg-transparent outline-none text-sm" />
          </label>
          <div className="bg-white rounded-3xl border border-slate-200/80 divide-y divide-slate-100 overflow-hidden">
            {productList.length === 0 && <div className="p-6 text-center text-sm text-slate-400">No items found</div>}
            {productList.map(p => {
              const a = availability.get(p.id);
              const left = a?.left ?? 0;
              const freeLeft = a?.freeLeft ?? 0;
              const line = cart.get(p.id) || { quantity: 0, freeQuantity: 0 };
              const soldOut = left === 0 && line.quantity === 0;
              const showFree = freeOpen.has(p.id) || line.freeQuantity > 0;
              return (
                <div key={p.id} className={`px-4 py-3 ${soldOut ? 'opacity-50' : ''}`}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-900 truncate">{p.name}</div>
                      <div className="text-[12px] text-slate-500 mt-0.5">
                        {formatMoney(priceOf(p, line.quantity || 1))}
                        <span className="mx-1.5 text-slate-300">·</span>
                        {soldOut ? <span className="text-slate-400">sold out</span> : <span className="font-semibold text-slate-700">{left} left</span>}
                      </div>
                    </div>
                    {!soldOut && (line.quantity > 0 ? (
                      <QtyStepper value={line.quantity} max={left} onChange={v => setLine(p.id, { quantity: v })} />
                    ) : (
                      <button type="button" onClick={() => setLine(p.id, { quantity: 1 })}
                        className="h-9 px-4 rounded-2xl bg-[#0E5530] text-white text-sm font-bold flex items-center gap-1 active:scale-95">
                        <Plus className="w-4 h-4" /> Add
                      </button>
                    ))}
                  </div>
                  {!soldOut && line.quantity > 0 && (
                    <div className="mt-2 flex items-center justify-end gap-2">
                      {showFree ? (
                        <>
                          <span className="text-[11px] text-slate-500">Free <span className="text-slate-400">({freeLeft} left)</span></span>
                          <QtyStepper small value={line.freeQuantity} max={freeLeft} onChange={v => setLine(p.id, { freeQuantity: v })} />
                        </>
                      ) : freeLeft > 0 ? (
                        <button type="button" onClick={() => setFreeOpen(prev => new Set(prev).add(p.id))}
                          className="h-7 px-2.5 rounded-xl bg-[#FBF6E7] text-[#8A6B12] text-[11px] font-bold flex items-center gap-1">
                          <Gift className="w-3.5 h-3.5" /> + free
                        </button>
                      ) : null}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </main>
        <footer className="fixed bottom-0 inset-x-0 z-20 bg-white border-t border-slate-200/80">
          <div className="max-w-xl mx-auto px-4 py-3 flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <div className="text-[11px] text-slate-500">{count} item{count === 1 ? '' : 's'}</div>
              <div className="text-base font-bold text-slate-900">{formatMoney(subtotal)}</div>
            </div>
            <button type="button" disabled={count === 0} onClick={() => setView('review')}
              className="h-12 px-6 rounded-2xl bg-[#0E5530] text-white text-sm font-bold flex items-center gap-1.5 disabled:opacity-30 active:scale-95">
              Review <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </footer>
      </div>
    );
  }

  if (view === 'review' && customer) {
    const blocked = shortfalls.size > 0;
    return (
      <div className="min-h-screen bg-[#F1F3F6] pb-28">
        <Header title="Review" subtitle={customer.name} onBack={() => setView('items')} />
        <ErrorLine />
        <main className="max-w-xl mx-auto p-4 space-y-3">
          <section className="bg-white rounded-3xl border border-slate-200/80 p-4">
            <div className="divide-y divide-slate-100">
              {lines.map(l => {
                const s = shortfalls.get(l.product.id);
                return (
                  <div key={l.product.id} className={`py-2.5 ${s ? '-mx-2 px-2 rounded-xl bg-amber-50' : ''}`}>
                    <div className="flex items-baseline justify-between gap-3 text-sm">
                      <span className="text-slate-800 truncate">{l.product.name}</span>
                      <span className="shrink-0 text-slate-500 tabular-nums">
                        {l.quantity}{l.freeQuantity > 0 ? ` + ${l.freeQuantity}` : ''}
                        <span className="ml-3 font-semibold text-slate-900">{formatMoney(l.total)}</span>
                      </span>
                    </div>
                    {s && (
                      <div className="mt-1.5 flex items-center justify-between gap-2 text-[12px] text-amber-800">
                        <span>Only {s.available}{s.availableFree < s.requestedFree ? ` + ${s.availableFree} free` : ''} left now</span>
                        <button type="button"
                          onClick={() => setLine(l.product.id, { quantity: s.available, freeQuantity: Math.min(l.freeQuantity, s.availableFree) })}
                          className="h-7 px-3 rounded-xl bg-amber-600 text-white font-bold active:scale-95">
                          {s.available > 0 ? `Use ${s.available}` : 'Remove'}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {discountPct > 0 && (
              <div className="flex justify-between pt-3 text-sm text-slate-500">
                <span>Discount {discountPct}%</span>
                <span>− {formatMoney(subtotal - total)}</span>
              </div>
            )}
            <div className="flex justify-between pt-3 mt-1 border-t border-slate-100">
              <span className="text-sm font-semibold text-slate-700">Total</span>
              <span className="text-lg font-bold text-slate-900">{formatMoney(total)}</span>
            </div>
          </section>

          <section className="bg-white rounded-3xl border border-slate-200/80 p-4 space-y-3">
            <div className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Payment</div>
            <div className="grid grid-cols-3 gap-2">
              {PAYMENTS.map(p => (
                <button key={p.id} type="button" onClick={() => setPayment(p.id)}
                  className={`h-11 rounded-2xl text-sm font-bold transition ${payment === p.id ? 'bg-[#0E5530] text-white' : 'bg-slate-100 text-slate-600'}`}>
                  {p.label}
                </button>
              ))}
            </div>
            {creditRisk && (
              <p className="text-[12px] text-slate-500">Credit limit may block this at delivery.</p>
            )}
            <input value={note} onChange={e => setNote(e.target.value)} placeholder="Note (optional)"
              className="w-full h-11 px-3 rounded-2xl bg-slate-50 border border-slate-200/80 text-sm outline-none focus:border-[#0E5530]" />
          </section>
        </main>
        <footer className="fixed bottom-0 inset-x-0 z-20 bg-white border-t border-slate-200/80">
          <div className="max-w-xl mx-auto px-4 py-3">
            <button type="button" onClick={place} disabled={placing || blocked || lines.length === 0}
              className="w-full h-12 rounded-2xl bg-[#0E5530] text-white text-sm font-bold flex items-center justify-center gap-2 disabled:opacity-40 active:scale-[0.99]">
              {placing ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
              {blocked ? 'Fix the amber lines first' : 'Place pre-order'}
            </button>
          </div>
        </footer>
      </div>
    );
  }

  if (view === 'done' && placed) {
    return (
      <div className="min-h-screen bg-[#F1F3F6] flex flex-col">
        <main className="flex-1 max-w-xl w-full mx-auto p-6 flex flex-col items-center justify-center text-center">
          <div className="w-20 h-20 rounded-full bg-[#0E5530] text-white flex items-center justify-center animate-scaleUp">
            <Check className="w-10 h-10" strokeWidth={3} />
          </div>
          <h1 className="mt-6 text-xl font-bold text-slate-900">Pre-order placed</h1>
          <p className="mt-1 text-sm text-slate-500">{placed.customer?.name}</p>
          <p className="mt-3 text-sm font-mono text-slate-700">{placed.preOrderNumber} · {formatMoney(placed.estimatedTotal)}</p>
        </main>
        <footer className="max-w-xl w-full mx-auto p-4 grid grid-cols-2 gap-3">
          <button type="button" onClick={() => { setView('mine'); loadMine(); }}
            className="h-12 rounded-2xl bg-white border border-slate-200 text-slate-700 text-sm font-bold">Done</button>
          <button type="button" onClick={() => { setCustomer(null); setView('customers'); }}
            className="h-12 rounded-2xl bg-[#0E5530] text-white text-sm font-bold">Next customer</button>
        </footer>
      </div>
    );
  }

  // view === 'mine'
  const today = new Date().toDateString();
  const todays = mine.filter(p => new Date(p.createdAt).toDateString() === today);
  const earlier = mine.filter(p => new Date(p.createdAt).toDateString() !== today).slice(0, 30);
  const Row: React.FC<{ po: PreOrder }> = ({ po }) => {
    const chip = STATUS_CHIP[po.status] || STATUS_CHIP.PENDING;
    return (
      <div className="px-4 py-3 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-slate-900 truncate">{po.customer?.name}</div>
          <div className="text-[11px] text-slate-500">{formatMoney(po.estimatedTotal)} · {po.itemCount} item{po.itemCount === 1 ? '' : 's'}</div>
        </div>
        <span className={`px-2.5 py-1 rounded-full text-[11px] font-bold ${chip.className}`}>{chip.label}</span>
        {po.status === 'PENDING' && (
          <button type="button" onClick={() => cancelMine(po)} disabled={cancellingId === po.id}
            className="text-[12px] font-semibold text-rose-600 px-1 disabled:opacity-40">
            {cancellingId === po.id ? '…' : 'Cancel'}
          </button>
        )}
      </div>
    );
  };
  return (
    <div className="min-h-screen bg-[#F1F3F6]">
      <Header title="My pre-orders" onBack={() => setView('customers')} />
      <ErrorLine />
      <main className="max-w-xl mx-auto p-4 space-y-4">
        {mineLoading && mine.length === 0 ? (
          <div className="py-10 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-[#0E5530]" /></div>
        ) : (
          <>
            <section>
              <div className="px-1 pb-2 text-[11px] font-bold text-slate-400 uppercase tracking-wider">Today</div>
              <div className="bg-white rounded-3xl border border-slate-200/80 divide-y divide-slate-100 overflow-hidden">
                {todays.length === 0 && <div className="p-6 text-center text-sm text-slate-400">No pre-orders today</div>}
                {todays.map(po => <Row key={po.id} po={po} />)}
              </div>
            </section>
            {earlier.length > 0 && (
              <section>
                <div className="px-1 pb-2 text-[11px] font-bold text-slate-400 uppercase tracking-wider">Earlier</div>
                <div className="bg-white rounded-3xl border border-slate-200/80 divide-y divide-slate-100 overflow-hidden">
                  {earlier.map(po => <Row key={po.id} po={po} />)}
                </div>
              </section>
            )}
          </>
        )}
      </main>
    </div>
  );
};
