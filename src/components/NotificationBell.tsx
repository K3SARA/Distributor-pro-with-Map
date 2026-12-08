import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, Package, Store, X, ChevronRight, RefreshCw, ShoppingBag } from 'lucide-react';
import { NotificationService, NotificationsData, DueCustomerAlert } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { usePolling } from '../utils/usePolling';

type Tab = 'stock' | 'due' | 'shop';

const STATUS: Record<DueCustomerAlert['status'], { label: (c: DueCustomerAlert) => string; className: string }> = {
  OVERDUE: { label: c => `${-c.daysLeft}d overdue`, className: 'bg-red-50 text-red-700 border-red-200' },
  DUE_SOON: { label: c => (c.daysLeft === 0 ? 'Due today' : `Due in ${c.daysLeft}d`), className: 'bg-amber-50 text-amber-800 border-amber-200' },
  OVER_LIMIT: { label: () => 'Over limit', className: 'bg-orange-50 text-orange-700 border-orange-200' }
};

/**
 * Bell on the office dashboard: low-stock products and shops whose payment is overdue, due soon or
 * over the credit limit, and orders shops sent through their order link. Refreshes every 2 minutes
 * while the screen is visible.
 */
export const NotificationBell: React.FC<{ onOpenInventory?: () => void; onOpenCustomers?: () => void; onOpenPreOrders?: () => void }> = ({ onOpenInventory, onOpenCustomers, onOpenPreOrders }) => {
  const { formatMoney } = useCurrency();
  const [data, setData] = useState<NotificationsData | null>(null);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>('due');
  const [loading, setLoading] = useState(false);
  const boxRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try { setData(await NotificationService.get()); } catch { /* keep the last list */ } finally { setLoading(false); }
  }, []);

  useEffect(() => { load(); }, [load]);
  usePolling(load, 120_000);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const stockCount = data?.lowStock.length || 0;
  const dueCount = data?.dueCustomers.length || 0;
  const shopCount = data?.shopOrders?.length || 0;
  const total = stockCount + dueCount + shopCount;
  const urgent = (data?.dueCustomers.some(c => c.status === 'OVERDUE') || data?.lowStock.some(p => p.stock <= 0)) ?? false;

  const toggle = () => {
    if (!open) {
      // Open on whichever list has something: new shop orders first, then money owed.
      setTab(shopCount ? 'shop' : dueCount || !stockCount ? 'due' : 'stock');
      load();
    }
    setOpen(o => !o);
  };

  const go = (fn?: () => void) => { setOpen(false); fn?.(); };

  return (
    <div ref={boxRef} className="relative">
      <button
        type="button"
        onClick={toggle}
        aria-label={`Notifications${total ? `, ${total}` : ''}`}
        title="Notifications"
        className={`relative inline-flex items-center justify-center w-10 h-10 rounded-2xl border transition ${open ? 'bg-slate-100 border-slate-300' : 'bg-white border-slate-200 hover:bg-slate-50'} shadow-2xs`}
      >
        <Bell className="w-[18px] h-[18px] text-slate-700" />
        {total > 0 && (
          <span className={`absolute -top-1.5 -right-1.5 min-w-[20px] h-5 px-1 rounded-full text-[11px] font-bold text-white flex items-center justify-center ring-2 ring-[#f2f3f7] ${urgent ? 'bg-red-600' : 'bg-amber-500'}`}>
            {total > 99 ? '99+' : total}
          </span>
        )}
      </button>

      {open && (
        <div className="fixed inset-x-3 top-20 sm:absolute sm:inset-x-auto sm:top-auto sm:right-0 sm:mt-2 sm:w-[380px] z-[1100] bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden flex flex-col max-h-[70vh]">
          <div className="flex items-center justify-between px-4 pt-3 pb-2">
            <p className="text-sm font-bold text-slate-900">Notifications</p>
            <div className="flex items-center gap-1">
              <button type="button" onClick={load} title="Refresh" className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100">
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
              <button type="button" onClick={() => setOpen(false)} title="Close" className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100">
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="flex gap-1 px-3 border-b border-slate-100">
            {([['shop', 'Shop orders', shopCount], ['due', 'Due shops', dueCount], ['stock', 'Low stock', stockCount]] as [Tab, string, number][]).map(([id, label, n]) => (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id)}
                className={`flex items-center gap-1.5 px-2.5 py-2 text-xs font-semibold border-b-2 -mb-px transition ${tab === id ? 'border-blue-600 text-slate-900' : 'border-transparent text-slate-500 hover:text-slate-800'}`}
              >
                {label}
                <span className={`px-1.5 rounded-full text-[10px] ${tab === id ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600'}`}>{n}</span>
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto">
            {!data && <p className="px-4 py-8 text-center text-xs text-slate-400">Loading…</p>}

            {data && tab === 'shop' && (shopCount === 0 ? (
              <p className="px-4 py-8 text-center text-xs text-slate-500">No new orders from shop order links.</p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {data.shopOrders!.map(o => (
                  <li key={o.id}>
                    <button type="button" onClick={() => go(onOpenPreOrders)} className="w-full text-left px-4 py-2.5 hover:bg-slate-50 flex items-start gap-3">
                      <div className="mt-0.5 w-7 h-7 rounded-lg bg-emerald-50 flex items-center justify-center shrink-0"><ShoppingBag className="w-3.5 h-3.5 text-emerald-700" /></div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-[13px] font-semibold text-slate-900 truncate">{o.shop}</p>
                          {o.needsLorry && <span className="shrink-0 px-1.5 py-0.5 rounded-md border text-[10px] font-semibold bg-amber-50 text-amber-800 border-amber-200">No lorry</span>}
                        </div>
                        <p className="text-[11.5px] text-slate-500 mt-0.5">
                          <span className="font-semibold text-slate-800">{formatMoney(o.total)}</span> · {o.units} units · {o.number}
                        </p>
                        <p className="text-[11px] text-slate-400 truncate">{[o.route, new Date(o.at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })].filter(Boolean).join(' · ')}</p>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            ))}

            {data && tab === 'due' && (dueCount === 0 ? (
              <p className="px-4 py-8 text-center text-xs text-slate-500">No shop is overdue, due soon or over its credit limit.</p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {data.dueCustomers.map(c => {
                  const s = STATUS[c.status];
                  return (
                    <li key={c.id}>
                      <button type="button" onClick={() => go(onOpenCustomers)} className="w-full text-left px-4 py-2.5 hover:bg-slate-50 flex items-start gap-3">
                        <div className="mt-0.5 w-7 h-7 rounded-lg bg-slate-100 flex items-center justify-center shrink-0"><Store className="w-3.5 h-3.5 text-slate-600" /></div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <p className="text-[13px] font-semibold text-slate-900 truncate">{c.name}</p>
                            <span className={`shrink-0 px-1.5 py-0.5 rounded-md border text-[10px] font-semibold ${s.className}`}>{s.label(c)}</span>
                          </div>
                          <p className="text-[11.5px] text-slate-500 mt-0.5">
                            Owes <span className="font-semibold text-slate-800">{formatMoney(c.balance)}</span>
                            {c.unpaidBills > 0 && <> · {c.unpaidBills} unpaid bill{c.unpaidBills === 1 ? '' : 's'}, oldest {c.oldestDays}d</>}
                            {c.overLimit && c.status !== 'OVER_LIMIT' && <> · over limit</>}
                          </p>
                          {(c.route || c.phone) && <p className="text-[11px] text-slate-400 truncate">{[c.route, c.phone].filter(Boolean).join(' · ')}</p>}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ))}

            {data && tab === 'stock' && (stockCount === 0 ? (
              <p className="px-4 py-8 text-center text-xs text-slate-500">No product is at or below its minimum stock.</p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {data.lowStock.map(p => (
                  <li key={p.id}>
                    <button type="button" onClick={() => go(onOpenInventory)} className="w-full text-left px-4 py-2.5 hover:bg-slate-50 flex items-center gap-3">
                      <div className="w-7 h-7 rounded-lg bg-slate-100 flex items-center justify-center shrink-0"><Package className="w-3.5 h-3.5 text-slate-600" /></div>
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-semibold text-slate-900 truncate">{p.name}</p>
                        <p className="text-[11px] text-slate-400">{p.sku} · minimum {p.minimum}</p>
                      </div>
                      <span className={`shrink-0 px-1.5 py-0.5 rounded-md border text-[10px] font-semibold ${p.stock <= 0 ? 'bg-red-50 text-red-700 border-red-200' : 'bg-amber-50 text-amber-800 border-amber-200'}`}>
                        {p.stock <= 0 ? 'Out of stock' : `${p.stock} left`}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ))}
          </div>

          {data && (
            <button
              type="button"
              onClick={() => go(tab === 'shop' ? onOpenPreOrders : tab === 'due' ? onOpenCustomers : onOpenInventory)}
              className="flex items-center justify-center gap-1 px-4 py-2.5 border-t border-slate-100 text-xs font-semibold text-blue-700 hover:bg-blue-50/50"
            >
              {tab === 'shop' ? 'Open pre-orders' : tab === 'due' ? 'Open customers' : 'Open stock'} <ChevronRight className="w-3.5 h-3.5" />
            </button>
          )}
          {data && tab === 'due' && (
            <p className="px-4 pb-2.5 -mt-1 text-center text-[10.5px] text-slate-400">Credit terms: {data.creditDays} days. "Due soon" means within 3 days.</p>
          )}
        </div>
      )}
    </div>
  );
};
