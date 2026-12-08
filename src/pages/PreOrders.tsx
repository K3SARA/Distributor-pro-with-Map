import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Search, X, Loader2, Check, Truck, Printer, Bluetooth, AlertTriangle, ChevronRight, PackageCheck, Lock
} from 'lucide-react';
import {
  Lorry, PaymentMethod, PreOrder, PreOrderOverview, PreOrderStatus, PreOrderSummary, StockShortfall, SystemSettings
} from '../types';
import { LorryService, PreOrderService, SettingsService } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { QtyStepper } from '../components/QtyStepper';
import { BluetoothPrinterModal } from '../components/BluetoothPrinterModal';
import {
  build80mmEscPosLoadingList, executeSystemPrint, getLastUsedPrinter, sendEscPosToBluetoothDevice
} from '../utils/bluetoothPrinter';
import { Capacitor } from '@capacitor/core';
import { BRAND } from '../config/brand';

// ---------- Shared bits ----------

type Step = 'orders' | 'load' | 'confirm';

const errorText = (err: any, fallback = 'Something went wrong. Try again.') =>
  err?.response?.data?.error || err?.message || fallback;

const STATUS_LABEL: Record<PreOrderStatus, string> = {
  PENDING: 'Waiting', LOADED: 'On lorry', CONFIRMED: 'Delivered', REJECTED: 'Rejected', CANCELLED: 'Cancelled', FULFILLED: 'Delivered'
};
const STATUS_STYLE: Record<PreOrderStatus, string> = {
  PENDING: 'bg-slate-100 text-slate-600',
  LOADED: 'bg-[#EAF4EE] text-[#0E5530]',
  CONFIRMED: 'bg-[#0E5530] text-white',
  FULFILLED: 'bg-[#0E5530] text-white',
  REJECTED: 'bg-rose-50 text-rose-600',
  CANCELLED: 'bg-slate-100 text-slate-400'
};
const StatusChip: React.FC<{ status: PreOrderStatus }> = ({ status }) => (
  <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold ${STATUS_STYLE[status]}`}>
    {(status === 'CONFIRMED' || status === 'FULFILLED') && <Check className="w-3 h-3" />}
    {STATUS_LABEL[status]}
  </span>
);

const Pill: React.FC<{ active: boolean; onClick: () => void; children: React.ReactNode }> = ({ active, onClick, children }) => (
  <button
    type="button"
    onClick={onClick}
    className={`px-4 py-2 rounded-full text-sm font-semibold transition-colors whitespace-nowrap ${
      active ? 'bg-[#0E5530] text-white' : 'bg-white border border-slate-200 text-slate-600 hover:border-slate-300'
    }`}
  >
    {children}
  </button>
);

const PrimaryButton: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean }> = ({ busy, children, className = '', disabled, ...rest }) => (
  <button
    {...rest}
    disabled={disabled || busy}
    className={`inline-flex items-center justify-center gap-2 px-6 py-3 rounded-2xl bg-[#0E5530] hover:bg-[#0A4225] text-white font-bold text-sm transition-colors disabled:opacity-40 ${className}`}
  >
    {busy && <Loader2 className="w-4 h-4 animate-spin" />}
    {children}
  </button>
);

const QuietButton: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>> = ({ children, className = '', ...rest }) => (
  <button
    {...rest}
    className={`inline-flex items-center justify-center gap-2 px-5 py-3 rounded-2xl bg-white border border-slate-200 hover:border-slate-300 text-slate-700 font-semibold text-sm transition-colors disabled:opacity-40 ${className}`}
  >
    {children}
  </button>
);

const Empty: React.FC<{ title: string; hint?: string }> = ({ title, hint }) => (
  <div className="py-16 text-center">
    <p className="text-slate-700 font-semibold">{title}</p>
    {hint && <p className="text-sm text-slate-400 mt-1">{hint}</p>}
  </div>
);

const ErrorLine: React.FC<{ text: string | null }> = ({ text }) =>
  text ? <p className="text-sm text-rose-600 bg-rose-50 rounded-2xl px-4 py-3">{text}</p> : null;

const Sheet: React.FC<{ title: React.ReactNode; subtitle?: React.ReactNode; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode }> = ({ title, subtitle, onClose, children, footer }) => (
  <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/40 p-0 sm:p-6" onClick={onClose}>
    <div className="bg-white w-full sm:max-w-xl rounded-t-3xl sm:rounded-3xl max-h-[92vh] flex flex-col" onClick={e => e.stopPropagation()}>
      <div className="flex items-start justify-between gap-4 px-6 pt-6 pb-4">
        <div className="min-w-0">
          <h3 className="text-lg font-bold text-slate-900 truncate">{title}</h3>
          {subtitle && <p className="text-sm text-slate-400 mt-0.5">{subtitle}</p>}
        </div>
        <button onClick={onClose} className="p-2 -m-2 rounded-xl text-slate-400 hover:text-slate-700" aria-label="Close">
          <X className="w-5 h-5" />
        </button>
      </div>
      <div className="px-6 pb-4 overflow-y-auto flex-1">{children}</div>
      {footer && <div className="px-6 py-5 border-t border-slate-100">{footer}</div>}
    </div>
  </div>
);

// ---------- Page ----------

export const PreOrders: React.FC = () => {
  const [step, setStep] = useState<Step>('orders');
  const [overview, setOverview] = useState<PreOrderOverview | null>(null);

  const refreshOverview = useCallback(() => {
    PreOrderService.overview().then(setOverview).catch(() => {});
  }, []);
  useEffect(() => { refreshOverview(); }, [refreshOverview]);

  const steps: { id: Step; n: number; label: string; count: string }[] = [
    { id: 'orders', n: 1, label: 'Orders', count: overview ? String(overview.waiting) : '' },
    { id: 'load', n: 2, label: 'Load', count: overview ? `${overview.toLoadLorries} ${overview.toLoadLorries === 1 ? 'lorry' : 'lorries'}` : '' },
    { id: 'confirm', n: 3, label: 'Confirm', count: overview ? String(overview.toConfirm) : '' }
  ];

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Pre-Orders</h1>
        <p className="text-sm text-slate-400 mt-1">Take orders, load the lorry, then confirm what was delivered.</p>
      </div>

      <div className="grid grid-cols-3 gap-2 p-1.5 bg-white rounded-3xl border border-slate-200/80">
        {steps.map(s => (
          <button
            key={s.id}
            onClick={() => setStep(s.id)}
            className={`flex items-center justify-center gap-2 px-3 py-3 rounded-2xl text-sm font-semibold transition-colors ${
              step === s.id ? 'bg-[#0E5530] text-white' : 'text-slate-500 hover:bg-slate-50'
            }`}
          >
            <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold ${
              step === s.id ? 'bg-white/20' : 'bg-slate-100 text-slate-500'
            }`}>{s.n}</span>
            <span>{s.label}</span>
            {s.count && (
              <span className={`hidden sm:inline text-xs ${step === s.id ? 'text-white/70' : 'text-slate-400'}`}>{s.count}</span>
            )}
          </button>
        ))}
      </div>

      {step === 'orders' && <OrdersStep onChanged={refreshOverview} />}
      {step === 'load' && <LoadStep overview={overview} onChanged={refreshOverview} />}
      {step === 'confirm' && <ConfirmStep overview={overview} onChanged={refreshOverview} />}
    </div>
  );
};

// ---------- ① Orders ----------

const STATUS_FILTERS: { id: string; label: string }[] = [
  { id: 'PENDING', label: 'Waiting' },
  { id: 'LOADED', label: 'On lorry' },
  { id: 'CONFIRMED', label: 'Delivered' },
  { id: 'ALL', label: 'All' }
];

const OrdersStep: React.FC<{ onChanged: () => void }> = ({ onChanged }) => {
  const { formatMoney } = useCurrency();
  const [status, setStatus] = useState('PENDING');
  const [date, setDate] = useState('');
  const [lorryId, setLorryId] = useState('');
  const [search, setSearch] = useState('');
  const [lorries, setLorries] = useState<Lorry[]>([]);
  const [rows, setRows] = useState<PreOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<PreOrder | null>(null);

  useEffect(() => { LorryService.getAll().then(setLorries).catch(() => {}); }, []);

  const load = useCallback(() => {
    setLoading(true);
    PreOrderService.getAll({ status, date: date || undefined, lorryId: lorryId || undefined, search: search.trim() || undefined })
      .then(r => { setRows(r); setError(null); })
      .catch(e => setError(errorText(e)))
      .finally(() => setLoading(false));
  }, [status, date, lorryId, search]);

  useEffect(() => {
    const t = setTimeout(load, search ? 300 : 0);
    return () => clearTimeout(t);
  }, [load, search]);

  const total = rows.reduce((a, r) => a + r.estimatedTotal, 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {STATUS_FILTERS.map(f => (
          <Pill key={f.id} active={status === f.id} onClick={() => setStatus(f.id)}>{f.label}</Pill>
        ))}
      </div>

      <div className="flex flex-wrap gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-4 h-4 text-slate-400 absolute left-4 top-1/2 -translate-y-1/2" />
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search customer or number"
            className="w-full pl-10 pr-4 py-3 rounded-2xl bg-white border border-slate-200 text-sm outline-none focus:border-[#0E5530]"
          />
        </div>
        <input
          type="date"
          value={date}
          onChange={e => setDate(e.target.value)}
          className="px-4 py-3 rounded-2xl bg-white border border-slate-200 text-sm text-slate-600 outline-none focus:border-[#0E5530]"
          aria-label="Date taken"
        />
        <select
          value={lorryId}
          onChange={e => setLorryId(e.target.value)}
          className="px-4 py-3 rounded-2xl bg-white border border-slate-200 text-sm text-slate-600 outline-none focus:border-[#0E5530]"
          aria-label="Lorry"
        >
          <option value="">All lorries</option>
          {lorries.map(l => <option key={l.id} value={l.id}>{l.vehicleNumber}</option>)}
        </select>
      </div>

      <ErrorLine text={error} />

      <div className="bg-white rounded-3xl border border-slate-200/80 overflow-hidden">
        {loading && rows.length === 0 ? (
          <div className="py-16 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-[#0E5530]" /></div>
        ) : rows.length === 0 ? (
          <Empty title="No pre-orders here" hint={status === 'PENDING' ? 'Orders the reps take will show up here.' : undefined} />
        ) : (
          <>
            <ul className="divide-y divide-slate-100">
              {rows.map(r => (
                <li key={r.id}>
                  <button onClick={() => setOpen(r)} className="w-full text-left px-5 py-4 hover:bg-slate-50 flex items-center gap-4">
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-slate-900 truncate">{r.customer?.name}</p>
                      <p className="text-xs text-slate-400 mt-0.5 truncate">
                        {r.preOrderNumber} · {takenBy(r)} · {r.lorry?.vehicleNumber || 'No lorry'} · {r.itemCount} {r.itemCount === 1 ? 'item' : 'items'}
                      </p>
                    </div>
                    <span className="font-bold text-slate-900 text-sm tabular-nums">{formatMoney(r.estimatedTotal)}</span>
                    <StatusChip status={r.status} />
                  </button>
                </li>
              ))}
            </ul>
            <div className="px-5 py-3 bg-slate-50 text-sm text-slate-500 flex justify-between">
              <span>{rows.length} {rows.length === 1 ? 'order' : 'orders'}</span>
              <span className="font-semibold text-slate-700 tabular-nums">{formatMoney(total)}</span>
            </div>
          </>
        )}
      </div>

      {open && (
        <OrderDetail
          order={open}
          lorries={lorries}
          onClose={() => setOpen(null)}
          onCancelled={() => { setOpen(null); load(); onChanged(); }}
          onUpdated={updated => { setOpen(o => (o ? { ...o, ...updated } : o)); load(); onChanged(); }}
        />
      )}
    </div>
  );
};

/** Who took the order: the rep, the office, or the shop itself through its order link. */
const takenBy = (o: PreOrder) => (o.source === 'SHOP' ? 'Shop order (link)' : o.repName || 'Office');

const OrderDetail: React.FC<{
  order: PreOrder;
  lorries: Lorry[];
  onClose: () => void;
  onCancelled: () => void;
  onUpdated: (o: PreOrder) => void;
}> = ({ order, lorries, onClose, onCancelled, onUpdated }) => {
  const { formatMoney } = useCurrency();
  const [asking, setAsking] = useState(false);
  const [savingLorry, setSavingLorry] = useState(false);

  const changeLorry = async (lorryId: string) => {
    setSavingLorry(true);
    setError(null);
    try {
      onUpdated(await PreOrderService.setLorry(order.id, lorryId || null));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSavingLorry(false);
    }
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const done = order.status === 'CONFIRMED' || order.status === 'REJECTED';

  const cancel = async () => {
    setBusy(true);
    try {
      await PreOrderService.cancel(order.id, 'Cancelled by office');
      onCancelled();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <Sheet
      title={order.customer?.name}
      subtitle={`${order.preOrderNumber} · ${takenBy(order)} · ${new Date(order.createdAt).toLocaleString()}`}
      onClose={onClose}
      footer={order.status === 'PENDING' ? (
        asking ? (
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm text-slate-600">Cancel this order? Its stock is freed for others.</p>
            <div className="flex gap-2 shrink-0">
              <QuietButton onClick={() => setAsking(false)}>Keep</QuietButton>
              <button onClick={cancel} disabled={busy}
                className="inline-flex items-center gap-2 px-5 py-3 rounded-2xl bg-rose-600 hover:bg-rose-700 text-white font-bold text-sm disabled:opacity-40">
                {busy && <Loader2 className="w-4 h-4 animate-spin" />} Cancel order
              </button>
            </div>
          </div>
        ) : (
          <button onClick={() => setAsking(true)} className="text-sm font-semibold text-rose-600 hover:text-rose-700">Cancel order</button>
        )
      ) : undefined}
    >
      <div className="flex items-center gap-2 mb-4">
        <StatusChip status={order.status} />
        {order.status === 'PENDING' ? (
          <select
            value={order.lorryId || ''}
            disabled={savingLorry}
            onChange={e => changeLorry(e.target.value)}
            aria-label="Lorry"
            className={`text-xs rounded-lg border px-2 py-1 bg-white ${order.lorryId ? 'border-slate-200 text-slate-600' : 'border-amber-300 text-amber-800'}`}
          >
            <option value="">No lorry: choose one</option>
            {lorries.map(l => <option key={l.id} value={l.id}>{l.vehicleNumber}</option>)}
          </select>
        ) : (
          <span className="text-xs text-slate-400">{order.lorry?.vehicleNumber || 'No lorry'}</span>
        )}
        {order.paymentMethod && <span className="text-xs text-slate-400">· {order.paymentMethod.toLowerCase()}</span>}
      </div>

      <ul className="divide-y divide-slate-100">
        {order.items.map(it => {
          const changed = done && it.deliveredQty != null && (it.deliveredQty !== it.quantity || (it.deliveredFreeQty ?? 0) !== it.freeQuantity);
          return (
            <li key={it.id} className="py-3 flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-800">{it.product?.name}</p>
                <p className="text-xs text-slate-400 mt-0.5">
                  {it.quantity}{it.freeQuantity ? ` + ${it.freeQuantity} free` : ''} × {formatMoney(it.unitPrice)}
                </p>
                {changed && (
                  <p className="text-xs text-amber-600 mt-0.5">
                    Delivered {it.deliveredQty}{it.deliveredFreeQty ? ` + ${it.deliveredFreeQty} free` : ''}
                    {it.returnDisposition ? ` · rest ${it.returnDisposition === 'WAREHOUSE' ? 'to warehouse' : 'kept on lorry'}` : ''}
                  </p>
                )}
              </div>
              <span className="text-sm font-semibold text-slate-700 tabular-nums">{formatMoney(it.lineTotal)}</span>
            </li>
          );
        })}
      </ul>

      <div className="mt-3 pt-3 border-t border-slate-100 space-y-1 text-sm">
        {order.discountPercentage > 0 && (
          <div className="flex justify-between text-slate-500">
            <span>Discount {order.discountPercentage}%</span>
            <span className="tabular-nums">− {formatMoney(order.subtotal - order.estimatedTotal)}</span>
          </div>
        )}
        <div className="flex justify-between font-bold text-slate-900">
          <span>Total ordered</span>
          <span className="tabular-nums">{formatMoney(order.estimatedTotal)}</span>
        </div>
      </div>

      {order.notes && <p className="mt-4 text-sm text-slate-500 bg-slate-50 rounded-2xl px-4 py-3">{order.notes}</p>}
      {order.rejectReason && <p className="mt-4 text-sm text-rose-600 bg-rose-50 rounded-2xl px-4 py-3">Rejected: {order.rejectReason}</p>}
      <div className="mt-4"><ErrorLine text={error} /></div>
    </Sheet>
  );
};

// ---------- Lorry chooser (② and ③) ----------

const LorryChips: React.FC<{
  items: { lorryId: string; label: string; count: string }[];
  value: string;
  onChange: (id: string) => void;
}> = ({ items, value, onChange }) => (
  <div className="flex gap-2 overflow-x-auto scrollbar-none pb-1">
    {items.map(l => (
      <Pill key={l.lorryId} active={value === l.lorryId} onClick={() => onChange(l.lorryId)}>
        <span className="inline-flex items-center gap-2">
          <Truck className="w-4 h-4" />
          {l.label}
          <span className={value === l.lorryId ? 'text-white/70' : 'text-slate-400'}>· {l.count}</span>
        </span>
      </Pill>
    ))}
  </div>
);

// ---------- ② Load ----------

const LoadStep: React.FC<{ overview: PreOrderOverview | null; onChanged: () => void }> = ({ overview, onChanged }) => {
  const { formatMoney } = useCurrency();
  const lorries = useMemo(
    () => (overview?.lorries || []).filter(l => l.lorryId && l.waitingBills > 0)
      .map(l => ({ lorryId: l.lorryId as string, label: l.vehicleNumber, count: `${l.waitingBills} ${l.waitingBills === 1 ? 'bill' : 'bills'}` })),
    [overview]
  );
  const [lorryId, setLorryId] = useState('');
  const [summary, setSummary] = useState<PreOrderSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shortfalls, setShortfalls] = useState<StockShortfall[]>([]);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState<{ vehicle: string; units: number; bills: number; sheet: string } | null>(null);
  const [printing, setPrinting] = useState(false);

  useEffect(() => {
    if (!lorryId && lorries.length) setLorryId(lorries[0].lorryId);
  }, [lorries, lorryId]);

  useEffect(() => {
    if (!lorryId) { setSummary(null); return; }
    setLoading(true);
    setAsking(false);
    setShortfalls([]);
    setError(null);
    PreOrderService.summary(lorryId)
      .then(setSummary)
      .catch(e => setError(errorText(e)))
      .finally(() => setLoading(false));
  }, [lorryId]);

  const doLoad = async () => {
    if (!summary) return;
    setBusy(true);
    setError(null);
    setShortfalls([]);
    try {
      const r = await PreOrderService.load(summary.lorryId, summary.preOrderIds);
      setLoaded({ vehicle: summary.vehicleNumber || 'the lorry', units: r.units, bills: r.bills, sheet: r.loading?.loadingNumber });
      setAsking(false);
      setLorryId('');
      setSummary(null);
      onChanged();
    } catch (e: any) {
      setError(errorText(e));
      setShortfalls(e?.response?.data?.shortfalls || []);
      setAsking(false);
    } finally {
      setBusy(false);
    }
  };

  if (loaded) {
    return (
      <div className="bg-white rounded-3xl border border-slate-200/80 py-14 px-6 text-center">
        <div className="w-16 h-16 rounded-full bg-[#EAF4EE] flex items-center justify-center mx-auto">
          <Check className="w-8 h-8 text-[#0E5530]" />
        </div>
        <p className="text-xl font-bold text-slate-900 mt-5">Loaded</p>
        <p className="text-sm text-slate-500 mt-1">
          {loaded.units} units · {loaded.bills} {loaded.bills === 1 ? 'bill' : 'bills'} on {loaded.vehicle}
          {loaded.sheet ? ` · ${loaded.sheet}` : ''}
        </p>
        <p className="text-sm text-slate-400 mt-1">Confirm the bills in step 3 when the lorry comes back.</p>
        <PrimaryButton className="mt-6" onClick={() => setLoaded(null)}>
          {lorries.length ? 'Load next lorry' : 'Done'}
        </PrimaryButton>
      </div>
    );
  }

  if (overview && lorries.length === 0) {
    return (
      <div className="bg-white rounded-3xl border border-slate-200/80">
        <Empty title="Nothing to load" hint="Waiting pre-orders will show here, grouped by lorry." />
      </div>
    );
  }

  const shortItems = summary?.items.filter(i => i.short > 0 || i.shortFree > 0) || [];

  return (
    <div className="space-y-4">
      <LorryChips items={lorries} value={lorryId} onChange={setLorryId} />

      <div className="bg-white rounded-3xl border border-slate-200/80 overflow-hidden">
        {loading || !summary ? (
          <div className="py-16 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-[#0E5530]" /></div>
        ) : (
          <>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-slate-400 uppercase tracking-wide">
                  <th className="px-5 pt-5 pb-3 font-semibold">Item</th>
                  <th className="px-3 pt-5 pb-3 font-semibold text-right">Qty</th>
                  <th className="px-3 pt-5 pb-3 font-semibold text-right">Free</th>
                  <th className="px-5 pt-5 pb-3 font-semibold text-right">Bills</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {summary.items.map(i => (
                  <tr key={i.productId}>
                    <td className="px-5 py-3">
                      <p className="font-semibold text-slate-800">{i.name}</p>
                      {(i.short > 0 || i.shortFree > 0) && (
                        <p className="text-xs text-amber-600 mt-0.5">
                          Only {i.short > 0 ? `${i.inStock} ${i.unit}` : `${i.freeInStock} free`} in the warehouse
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-3 text-right font-bold text-slate-900 tabular-nums">{i.quantity}</td>
                    <td className="px-3 py-3 text-right text-slate-500 tabular-nums">{i.freeQuantity || '—'}</td>
                    <td className="px-5 py-3 text-right text-slate-500 tabular-nums">{i.bills}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="px-5 py-4 bg-slate-50 text-sm text-slate-500 flex flex-wrap justify-between gap-2">
              <span>{summary.items.length} items · {summary.units} units · {summary.bills} {summary.bills === 1 ? 'bill' : 'bills'}</span>
              <span className="font-semibold text-slate-700 tabular-nums">{formatMoney(summary.value)}</span>
            </div>
          </>
        )}
      </div>

      {shortItems.length > 0 && !error && (
        <p className="text-sm text-amber-700 bg-amber-50 rounded-2xl px-4 py-3 flex gap-2">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          The warehouse is short for {shortItems.length === 1 ? 'one item' : `${shortItems.length} items`}. Add stock first, or cancel some orders in step 1.
        </p>
      )}
      <ErrorLine text={error} />
      {shortfalls.length > 0 && (
        <ul className="text-sm text-rose-600 space-y-1 px-4">
          {shortfalls.map(s => <li key={s.productId}>{s.name}: needs {s.requested + s.requestedFree}, only {s.available + s.availableFree} available</li>)}
        </ul>
      )}

      {summary && !loading && (
        asking ? (
          <div className="bg-white rounded-3xl border border-slate-200/80 p-5 flex flex-wrap items-center justify-between gap-4">
            <p className="text-sm text-slate-700">
              Load <b>{summary.units} units</b> onto <b>{summary.vehicleNumber}</b>? Warehouse stock will go down.
            </p>
            <div className="flex gap-2">
              <QuietButton onClick={() => setAsking(false)}>Not yet</QuietButton>
              <PrimaryButton busy={busy} onClick={doLoad}>Yes, load</PrimaryButton>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap justify-between gap-3">
            <QuietButton onClick={() => setPrinting(true)}><Printer className="w-4 h-4" /> Print list</QuietButton>
            <PrimaryButton onClick={() => setAsking(true)}>
              <Truck className="w-4 h-4" /> Load onto {summary.vehicleNumber}
            </PrimaryButton>
          </div>
        )
      )}

      {printing && summary && <LoadingListPrint summary={summary} onClose={() => setPrinting(false)} />}
    </div>
  );
};

/** Paper loading list: system print (A4 or 80mm) or the Bluetooth thermal printer. */
const LoadingListPrint: React.FC<{ summary: PreOrderSummary; onClose: () => void }> = ({ summary, onClose }) => {
  const [settings, setSettings] = useState<SystemSettings | null>(null);
  const [btStatus, setBtStatus] = useState<string | null>(null);
  const [btBusy, setBtBusy] = useState(false);
  const [showPicker, setShowPicker] = useState(false);
  const printedAt = useMemo(() => new Date().toLocaleString(), []);

  useEffect(() => { SettingsService.get().then(setSettings).catch(() => {}); }, []);
  useEffect(() => () => document.body.classList.remove('print-isolate'), []);

  const systemPrint = async () => {
    document.body.classList.add('print-isolate');
    try { await executeSystemPrint(); } finally {
      setTimeout(() => document.body.classList.remove('print-isolate'), 500);
    }
  };

  const bytes = () => build80mmEscPosLoadingList(summary, settings);

  const bluetoothPrint = async () => {
    if (Capacitor.isNativePlatform() && !getLastUsedPrinter()) { setShowPicker(true); return; }
    setBtBusy(true);
    const r = await sendEscPosToBluetoothDevice(bytes(), s => setBtStatus(s));
    setBtBusy(false);
    if (r.success) setBtStatus('Printed');
    else if (r.needsPicker) { setBtStatus(null); setShowPicker(true); }
    else setBtStatus(r.message);
  };

  return (
    <>
      <Sheet
        title="Loading list"
        subtitle={summary.vehicleNumber || undefined}
        onClose={onClose}
        footer={
          <div className="space-y-3">
            {btStatus && <p className="text-sm text-slate-500 text-center">{btStatus}</p>}
            <div className="grid grid-cols-2 gap-2">
              <QuietButton onClick={bluetoothPrint} disabled={btBusy}>
                {btBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Bluetooth className="w-4 h-4" />} Bluetooth
              </QuietButton>
              <PrimaryButton onClick={systemPrint}><Printer className="w-4 h-4" /> Print</PrimaryButton>
            </div>
          </div>
        }
      >
        <div id="print-isolate-target" className="bg-slate-50 rounded-2xl p-4">
          <div className="receipt-80mm mx-auto bg-white p-4 font-mono text-[12px] leading-snug text-slate-900 max-w-[340px]">
            <p className="text-center font-bold">{settings?.companyName || BRAND.legalName}</p>
            <p className="text-center font-bold text-base mt-1">LOADING LIST</p>
            <p className="text-center">{summary.vehicleNumber}{summary.driverName ? ` - ${summary.driverName}` : ''}</p>
            <p className="text-center text-[11px]">{printedAt}</p>
            <div className="receipt-divider-double border-t-2 border-double border-slate-400 my-2" />
            <div className="flex justify-between font-bold"><span>Item</span><span>Qty&nbsp;&nbsp;Free</span></div>
            <div className="receipt-divider border-t border-dashed border-slate-400 my-1" />
            {summary.items.map(i => (
              <div key={i.productId} className="flex justify-between gap-2">
                <span className="truncate">{i.name}</span>
                <span className="shrink-0 tabular-nums whitespace-pre">{String(i.quantity).padStart(4)}  {(i.freeQuantity ? String(i.freeQuantity) : '-').padStart(4)}</span>
              </div>
            ))}
            <div className="receipt-divider border-t border-dashed border-slate-400 my-1" />
            <div className="flex justify-between font-bold"><span>{summary.items.length} items</span><span>{summary.units} units</span></div>
            <div className="flex justify-between"><span>Bills</span><span>{summary.bills}</span></div>
            <div className="receipt-divider-double border-t-2 border-double border-slate-400 my-2" />
            <p className="mt-4">Loaded by: ..................</p>
            <p className="mt-4">Checked by: .................</p>
          </div>
        </div>
      </Sheet>
      <BluetoothPrinterModal
        isOpen={showPicker}
        onClose={() => setShowPicker(false)}
        rawBytes={bytes()}
        onSelectAndPrint={async address => {
          const r = await sendEscPosToBluetoothDevice(bytes(), undefined, address);
          if (!r.success) throw new Error(r.message);
          setBtStatus('Printed');
        }}
      />
    </>
  );
};

// ---------- ③ Confirm ----------

const ConfirmStep: React.FC<{ overview: PreOrderOverview | null; onChanged: () => void }> = ({ overview, onChanged }) => {
  const { formatMoney } = useCurrency();
  const lorries = useMemo(
    () => (overview?.lorries || []).filter(l => l.lorryId && l.loadedBills > 0)
      .map(l => ({ lorryId: l.lorryId as string, label: l.vehicleNumber, count: `${l.loadedBills} to confirm` })),
    [overview]
  );
  const [lorryId, setLorryId] = useState('');
  const [bills, setBills] = useState<PreOrder[]>([]);
  const [onLorry, setOnLorry] = useState<Record<string, { quantity: number; freeQuantity: number }>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [doneCount, setDoneCount] = useState(0);

  useEffect(() => {
    if (lorries.length && !lorries.some(l => l.lorryId === lorryId)) setLorryId(lorries[0].lorryId);
  }, [lorries, lorryId]);

  const fetchBills = useCallback(async (id: string) => {
    setLoading(true);
    try {
      const r = await PreOrderService.loaded(id);
      setBills(r.preOrders);
      setOnLorry(r.onLorry);
      setError(null);
      return r.preOrders;
    } catch (e) {
      setError(errorText(e));
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setOpenId(null);
    setNotice(null);
    setDoneCount(0);
    if (lorryId) fetchBills(lorryId);
    else setBills([]);
  }, [lorryId, fetchBills]);

  const afterDone = async (message: string) => {
    const doneId = openId;
    setNotice(message);
    setDoneCount(c => c + 1);
    const left = await fetchBills(lorryId);
    onChanged();
    // Open the next bill straight away.
    const idx = bills.findIndex(b => b.id === doneId);
    const next = left.find((b, i) => i >= idx) || left[0];
    setOpenId(next ? next.id : null);
  };

  const open = bills.find(b => b.id === openId) || null;

  if (overview && lorries.length === 0 && !lorryId) {
    return (
      <div className="bg-white rounded-3xl border border-slate-200/80">
        <Empty title="Nothing to confirm" hint="Bills show here after the lorry is loaded." />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <LorryChips items={lorries} value={lorryId} onChange={setLorryId} />

      {notice && (
        <p className="text-sm text-[#0E5530] bg-[#EAF4EE] rounded-2xl px-4 py-3 flex items-center gap-2">
          <Check className="w-4 h-4" /> {notice}
        </p>
      )}
      <ErrorLine text={error} />

      <div className="bg-white rounded-3xl border border-slate-200/80 overflow-hidden">
        {loading && bills.length === 0 ? (
          <div className="py-16 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-[#0E5530]" /></div>
        ) : bills.length === 0 ? (
          <div className="py-14 text-center">
            <div className="w-14 h-14 rounded-full bg-[#EAF4EE] flex items-center justify-center mx-auto">
              <PackageCheck className="w-7 h-7 text-[#0E5530]" />
            </div>
            <p className="text-slate-800 font-semibold mt-4">
              {doneCount ? `All ${doneCount} ${doneCount === 1 ? 'bill' : 'bills'} confirmed` : 'Nothing to confirm on this lorry'}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-slate-100">
            {bills.map(b => (
              <li key={b.id}>
                <button onClick={() => { setNotice(null); setOpenId(b.id); }} className="w-full text-left px-5 py-4 hover:bg-slate-50 flex items-center gap-4">
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold text-slate-900 truncate">{b.customer?.name}</p>
                    <p className="text-xs text-slate-400 mt-0.5 truncate">
                      {b.preOrderNumber} · {b.itemCount} {b.itemCount === 1 ? 'item' : 'items'} · {b.repName || 'Office'}
                    </p>
                  </div>
                  <span className="font-bold text-slate-900 text-sm tabular-nums">{formatMoney(b.estimatedTotal)}</span>
                  <ChevronRight className="w-4 h-4 text-slate-300" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {open && (
        <ConfirmSheet
          key={open.id}
          bill={open}
          onLorry={onLorry}
          onClose={() => setOpenId(null)}
          onDone={afterDone}
        />
      )}
    </div>
  );
};

type LineState = Record<string, { qty: number; free: number }>;

const ConfirmSheet: React.FC<{
  bill: PreOrder;
  onLorry: Record<string, { quantity: number; freeQuantity: number }>;
  onClose: () => void;
  onDone: (message: string) => void;
}> = ({ bill, onLorry, onClose, onDone }) => {
  const { formatMoney } = useCurrency();
  const [lines, setLines] = useState<LineState>(() =>
    Object.fromEntries(bill.items.map(it => {
      const lorry = onLorry[it.productId];
      return [it.productId, {
        qty: Math.min(it.loadedQty, lorry ? lorry.quantity : it.loadedQty),
        free: Math.min(it.loadedFreeQty, lorry ? lorry.freeQuantity : it.loadedFreeQty)
      }];
    }))
  );
  const [payment, setPayment] = useState<PaymentMethod>(bill.paymentMethod || 'CASH');
  const [chequeNumber, setChequeNumber] = useState('');
  const [bankName, setBankName] = useState('');
  const [mode, setMode] = useState<'edit' | 'where' | 'reject'>('edit');
  const [rejectReason, setRejectReason] = useState('');
  const [pinFor, setPinFor] = useState<'WAREHOUSE' | 'LORRY' | null>(null);
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const returned = bill.items.reduce((a, it) => a + (it.loadedQty - lines[it.productId].qty) + (it.loadedFreeQty - lines[it.productId].free), 0);
  const delivered = bill.items.reduce((a, it) => a + lines[it.productId].qty + lines[it.productId].free, 0);
  const subtotal = bill.items.reduce((a, it) => a + lines[it.productId].qty * it.unitPrice, 0);
  const total = subtotal * (1 - (bill.discountPercentage || 0) / 100);

  const submit = async (returnTo: 'WAREHOUSE' | 'LORRY', passcode?: string) => {
    setBusy(true);
    setError(null);
    try {
      const r = await PreOrderService.confirm(bill.id, {
        lines: bill.items.map(it => ({ productId: it.productId, deliveredQty: lines[it.productId].qty, deliveredFreeQty: lines[it.productId].free })),
        paymentMethod: payment,
        returnTo,
        chequeNumber: payment === 'CHEQUE' ? chequeNumber.trim() || undefined : undefined,
        bankName: payment === 'CHEQUE' ? bankName.trim() || undefined : undefined,
        adminOverridePasscode: passcode
      });
      onDone(`${bill.customer?.name}: sale ${r.order?.orderNumber || ''} created`);
    } catch (e: any) {
      if (e?.response?.status === 403 && e?.response?.data?.needsPin) {
        setPinFor(returnTo);
        setError(passcode ? 'That PIN is not right.' : errorText(e));
      } else {
        setError(errorText(e));
      }
      setMode('edit');
    } finally {
      setBusy(false);
    }
  };

  const reject = async (returnTo: 'WAREHOUSE' | 'LORRY') => {
    setBusy(true);
    setError(null);
    try {
      await PreOrderService.reject(bill.id, { returnTo, reason: rejectReason.trim() || undefined });
      onDone(`${bill.customer?.name}: bill rejected`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  const onConfirm = () => {
    if (delivered === 0) { setError('Nothing delivered. Use "Reject whole bill" instead.'); return; }
    if (returned > 0) setMode('where');
    else submit('WAREHOUSE');
  };

  const whereButtons = (onPick: (to: 'WAREHOUSE' | 'LORRY') => void, danger = false) => (
    <div className="grid grid-cols-2 gap-2">
      <QuietButton disabled={busy} onClick={() => onPick('LORRY')}>Keep on lorry</QuietButton>
      <button
        disabled={busy}
        onClick={() => onPick('WAREHOUSE')}
        className={`inline-flex items-center justify-center gap-2 px-5 py-3 rounded-2xl text-white font-bold text-sm disabled:opacity-40 ${
          danger ? 'bg-rose-600 hover:bg-rose-700' : 'bg-[#0E5530] hover:bg-[#0A4225]'
        }`}
      >
        {busy && <Loader2 className="w-4 h-4 animate-spin" />} Back to warehouse
      </button>
    </div>
  );

  let footer: React.ReactNode;
  if (mode === 'where') {
    footer = (
      <div className="space-y-3">
        <p className="text-sm font-semibold text-slate-800 text-center">
          {returned} {returned === 1 ? 'item' : 'items'} came back. Where do they go?
        </p>
        {whereButtons(to => submit(to))}
        <button onClick={() => setMode('edit')} className="w-full text-sm text-slate-400 hover:text-slate-600">Back</button>
      </div>
    );
  } else if (mode === 'reject') {
    footer = (
      <div className="space-y-3">
        <p className="text-sm font-semibold text-slate-800 text-center">Reject the whole bill? No sale is made. Where do the goods go?</p>
        <input
          value={rejectReason}
          onChange={e => setRejectReason(e.target.value)}
          placeholder="Reason (optional), e.g. shop closed"
          className="w-full px-4 py-3 rounded-2xl border border-slate-200 text-sm outline-none focus:border-rose-400"
        />
        {whereButtons(reject, true)}
        <button onClick={() => setMode('edit')} className="w-full text-sm text-slate-400 hover:text-slate-600">Back</button>
      </div>
    );
  } else {
    footer = (
      <div className="space-y-4">
        <div className="flex items-baseline justify-between">
          <span className="text-sm text-slate-500">Delivered total</span>
          <span className="text-xl font-bold text-slate-900 tabular-nums">{formatMoney(total)}</span>
        </div>
        {pinFor ? (
          <div className="flex gap-2">
            <div className="relative flex-1">
              <Lock className="w-4 h-4 text-slate-400 absolute left-4 top-1/2 -translate-y-1/2" />
              <input
                type="password" inputMode="numeric" autoFocus value={pin}
                onChange={e => setPin(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && pin) submit(pinFor, pin); }}
                placeholder="Admin PIN to allow credit"
                className="w-full pl-10 pr-4 py-3 rounded-2xl border border-slate-200 text-sm outline-none focus:border-[#0E5530]"
              />
            </div>
            <PrimaryButton busy={busy} disabled={!pin} onClick={() => submit(pinFor, pin)}>Confirm</PrimaryButton>
          </div>
        ) : (
          <PrimaryButton busy={busy} className="w-full" onClick={onConfirm}>Confirm delivery</PrimaryButton>
        )}
        <button onClick={() => { setError(null); setMode('reject'); }} className="text-sm font-semibold text-rose-600 hover:text-rose-700">
          Reject whole bill
        </button>
      </div>
    );
  }

  return (
    <Sheet title={bill.customer?.name} subtitle={`${bill.preOrderNumber} · ${bill.repName || 'Office'}`} onClose={onClose} footer={footer}>
      <ul className="divide-y divide-slate-100">
        {bill.items.map(it => {
          const lorry = onLorry[it.productId];
          const maxQty = Math.min(it.loadedQty, lorry ? lorry.quantity : it.loadedQty);
          const maxFree = Math.min(it.loadedFreeQty, lorry ? lorry.freeQuantity : it.loadedFreeQty);
          const l = lines[it.productId];
          const back = (it.loadedQty - l.qty) + (it.loadedFreeQty - l.free);
          const set = (patch: Partial<{ qty: number; free: number }>) => {
            setPinFor(null);
            setLines(prev => ({ ...prev, [it.productId]: { ...prev[it.productId], ...patch } }));
          };
          return (
            <li key={it.id} className={`py-3 -mx-3 px-3 rounded-2xl ${back > 0 ? 'bg-amber-50' : ''}`}>
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-slate-800 truncate">{it.product?.name}</p>
                  <p className="text-xs text-slate-400 mt-0.5">
                    ordered {it.loadedQty}{it.loadedFreeQty ? ` + ${it.loadedFreeQty}` : ''}
                    {lorry && (lorry.quantity < it.loadedQty || lorry.freeQuantity < it.loadedFreeQty) ? ` · on lorry ${lorry.quantity}` : ''}
                  </p>
                </div>
                <QtyStepper value={l.qty} max={maxQty} onChange={v => set({ qty: v })} small />
              </div>
              {it.loadedFreeQty > 0 && (
                <div className="flex items-center justify-end gap-2 mt-2">
                  <span className="text-xs text-slate-400">free</span>
                  <QtyStepper value={l.free} max={maxFree} onChange={v => set({ free: v })} small />
                </div>
              )}
              {back > 0 && <p className="text-xs font-semibold text-amber-700 text-right mt-1">{back} returned</p>}
            </li>
          );
        })}
      </ul>

      <div className="mt-5">
        <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-2">Payment</p>
        <div className="flex gap-2">
          {(['CASH', 'CREDIT', 'CHEQUE'] as PaymentMethod[]).map(p => (
            <Pill key={p} active={payment === p} onClick={() => { setPayment(p); setPinFor(null); }}>
              {p.charAt(0) + p.slice(1).toLowerCase()}
            </Pill>
          ))}
        </div>
        {payment === 'CHEQUE' && (
          <div className="grid grid-cols-2 gap-2 mt-3">
            <input value={chequeNumber} onChange={e => setChequeNumber(e.target.value)} placeholder="Cheque no."
              className="px-4 py-3 rounded-2xl border border-slate-200 text-sm outline-none focus:border-[#0E5530]" />
            <input value={bankName} onChange={e => setBankName(e.target.value)} placeholder="Bank"
              className="px-4 py-3 rounded-2xl border border-slate-200 text-sm outline-none focus:border-[#0E5530]" />
          </div>
        )}
      </div>

      {bill.notes && <p className="mt-4 text-sm text-slate-500 bg-slate-50 rounded-2xl px-4 py-3">{bill.notes}</p>}
      <div className="mt-4"><ErrorLine text={error} /></div>
    </Sheet>
  );
};
