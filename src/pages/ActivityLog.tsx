import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { History, Search, Download, ChevronDown, ChevronRight, RefreshCw, LogIn, ShieldAlert, Database, Plus, Pencil, Trash2 } from 'lucide-react';
import { AuditService, AuditEntry, AuditFilters } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';

/**
 * Activity history: who changed what, and when (the audit trail kept by the server).
 * Branch admins see their own branch; head office passes `branches` and can pick one.
 */

// ---------- plain-language names

const ENTITY: Record<string, string> = {
  Order: 'bill', OrderItem: 'bill item', OrderReturn: 'return', PreOrder: 'pre-order', PreOrderItem: 'pre-order item',
  CustomerPayment: 'payment', BillPaymentAllocation: 'payment allocation', Customer: 'shop',
  Product: 'product', ProductPriceTier: 'price break', LorryStock: 'lorry stock', LorryLoading: 'lorry load',
  LorryLoadingItem: 'lorry load item', DistributorInventory: 'branch stock', User: 'login account',
  Employee: 'staff member', Attendance: 'attendance', SalaryAdvance: 'salary advance', Payroll: 'payroll',
  Expense: 'expense', BankAccount: 'bank account', BankTransaction: 'bank entry', AppSetting: 'settings',
  Distributor: 'branch', Route: 'route', Lorry: 'lorry', IncentiveScheme: 'incentive',
  LorryStockTransfer: 'stock transfer', LorryStockTransferItem: 'stock transfer item',
  StockDispatch: 'stock sent to a branch', StockDispatchItem: 'sent stock item', DistributorPO: 'stock order',
  DistributorPOItem: 'stock order item', Supplier: 'supplier', PurchaseOrder: 'purchase order',
  PurchaseOrderItem: 'purchase order item', Recipe: 'recipe', RecipeItem: 'recipe item',
  ProductionRun: 'production run', ProductionRunItem: 'production item'
};

const EVENT: Record<string, string> = {
  LOGIN: 'signed in',
  LOGIN_FAILED: 'typed a wrong password for',
  LOGIN_LOCKED: 'was locked out (too many wrong passwords) for',
  LOGIN_2FA_FAILED: 'typed a wrong two-step code for',
  RECOVERY_CODE_USED: 'signed in with a backup code:',
  TWO_FACTOR_ENABLED: 'turned on two-step sign-in for',
  TWO_FACTOR_DISABLED: 'turned off two-step sign-in for',
  TWO_FACTOR_RESET: 'reset two-step sign-in for',
  RECOVERY_CODES_RENEWED: 'made new backup codes for',
  PASSWORD_CHANGED: 'changed the password of',
  PASSWORD_RESET: 'reset the password of',
  SIGNED_OUT_EVERYWHERE: 'signed out everywhere:',
  SECURITY_POLICY_CHANGED: 'changed the sign-in rules:',
  SECURITY_RESET_BY_SCRIPT: 'reset a login from the server:',
  MONTH_CLOSED: 'closed the books:',
  MONTH_REOPENED: 'reopened a closed month:',
  CREDIT_OVERRIDE_APPROVED: 'approved credit over the limit for',
  CREDIT_OVERRIDE_REJECTED: 'entered a wrong credit PIN for',
  BACKUP_DOWNLOADED: 'downloaded a backup',
  BACKUP_RESTORE_STARTED: 'restored a full backup',
  BRANCH_RESTORED: 'restored the branch from a backup',
  DATA_WIPED: 'wiped data'
};

const ROLE: Record<string, string> = { ADMIN: 'Branch admin', DISTRIBUTOR: 'Branch office', REP: 'Rep', SUPPLIER: 'Head office', SHOP: 'Shop order link', SYSTEM: 'System' };

// The record a group of changes is "about": a bill before the stock it moved, and so on.
const PRIMARY = ['Order', 'PreOrder', 'CustomerPayment', 'OrderReturn', 'Customer', 'Product', 'User', 'Employee', 'Expense', 'BankTransaction', 'Payroll', 'SalaryAdvance', 'StockDispatch', 'DistributorPO', 'LorryStockTransfer', 'LorryLoading', 'PurchaseOrder', 'ProductionRun', 'AppSetting', 'Lorry', 'Route'];

const isEvent = (e: AuditEntry) => e.entity === 'EVENT' || e.action in EVENT;
const entityName = (e: string) => ENTITY[e] || e.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();

function verb(e: AuditEntry): string {
  if (isEvent(e)) return EVENT[e.action] || e.action.toLowerCase().replace(/_/g, ' ');
  switch (e.action) {
    case 'CREATE': return `added ${entityName(e.entity)}`;
    case 'UPDATE': return `changed ${entityName(e.entity)}`;
    case 'DELETE': return `deleted ${entityName(e.entity)}`;
    case 'CREATE_MANY': return `added ${entityName(e.entity)} records:`;
    case 'UPDATE_MANY': return `changed ${entityName(e.entity)} records:`;
    case 'DELETE_MANY': return `deleted ${entityName(e.entity)} records:`;
    default: return `${e.action.toLowerCase()} ${entityName(e.entity)}`;
  }
}

/** "unitPrice" -> "Unit price"; a few renamed so they read naturally. */
const FIELD: Record<string, string> = {
  outstandingBalance: 'Owes', creditLimit: 'Credit limit', creditFrozen: 'Credit stopped', netTotal: 'Bill total',
  currentStock: 'Stock', freeStock: 'Free stock', damageStock: 'Damaged stock', unitPrice: 'Selling price',
  costPrice: 'Cost price', password_changed: 'Password', status: 'Status', distributorId: 'Branch',
  discountPercentage: 'Discount %', pricingTier: 'Price group', deliveryAddress: 'Address', lorryId: 'Lorry',
  routeId: 'Route', customerId: 'Shop', productId: 'Product', userId: 'User'
};
function fieldName(k: string) {
  if (FIELD[k]) return FIELD[k];
  if (k.endsWith('_changed')) return fieldName(k.slice(0, -'_changed'.length));
  const tail = k.includes('.') ? k.split('.').pop()! : k;
  const words = tail.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const MONEY = /price|amount|total|balance|cost|salary|limit|cash|paid|due|value|revenue|advance/i;
const HIDDEN_IN_RECORD = /^(id|createdAt|updatedAt)$|Id$/;

const timeText = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

const dateInput = (d: Date) => d.toISOString().slice(0, 10);

// ---------- page

interface Props {
  /** Head office only: branches to filter by. */
  branches?: { id: string; name: string }[];
}

interface Group {
  key: string;
  at: string;
  who: string;
  role: string | null;
  ip: string | null;
  main: AuditEntry;
  entries: AuditEntry[];
  branchId: string | null;
}

export const ActivityLog: React.FC<Props> = ({ branches }) => {
  const { formatMoney } = useCurrency();
  const today = new Date();
  const weekAgo = new Date(Date.now() - 6 * 86_400_000);
  const [filters, setFilters] = useState<AuditFilters>({ from: dateInput(weekAgo), to: dateInput(today) });
  const [search, setSearch] = useState('');
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [users, setUsers] = useState<{ id: string; name: string }[]>([]);
  const [areas, setAreas] = useState<{ id: string; label: string }[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());

  const load = useCallback(async (f: AuditFilters, p: number) => {
    setLoading(true);
    setError('');
    try {
      const data = await AuditService.list(f, p);
      setEntries(prev => (p === 1 ? data.entries : [...prev, ...data.entries]));
      setTotal(data.total);
      setPage(p);
      setUsers(data.users.filter(u => u.id));
      setAreas(data.areas);
    } catch (err: any) {
      setError(err?.response?.data?.error || 'Could not load the activity history.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(filters, 1); }, [filters, load]);

  // Search as you type, after a short pause.
  useEffect(() => {
    const t = setTimeout(() => setFilters(f => (f.q === (search.trim() || undefined) ? f : { ...f, q: search.trim() || undefined })), 400);
    return () => clearTimeout(t);
  }, [search]);

  const set = (k: keyof AuditFilters, v: string) => setFilters(f => ({ ...f, [k]: v || undefined }));

  // One card per action: a bill and the stock it moved belong together.
  const groups = useMemo<Group[]>(() => {
    const map = new Map<string, Group>();
    for (const e of entries) {
      const key = e.requestId || e.id;
      let g = map.get(key);
      if (!g) {
        g = { key, at: e.createdAt, who: e.userName || 'System', role: e.role, ip: e.ip, main: e, entries: [], branchId: e.distributorId };
        map.set(key, g);
      }
      g.entries.push(e);
    }
    for (const g of map.values()) {
      g.entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      g.main = g.entries.find(isEvent)
        || [...g.entries].sort((a, b) => rank(a) - rank(b))[0];
    }
    return [...map.values()].sort((a, b) => b.at.localeCompare(a.at));
  }, [entries]);

  const toggle = (k: string) => setOpen(s => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n; });
  const branchName = (id: string | null) => (id ? branches?.find(b => b.id === id)?.name || 'Branch' : 'Head office');

  const value = (field: string, v: unknown): string => {
    if (v === null || v === undefined || v === '') return '—';
    if (typeof v === 'boolean') return v ? 'Yes' : 'No';
    if (typeof v === 'number') return MONEY.test(field) ? formatMoney(v) : v.toLocaleString('en-GB');
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) return timeText(v);
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-[#1D1D1F]">Activity history</h1>
          <p className="text-slate-500 text-xs sm:text-sm mt-0.5 sm:mt-1">
            Who added, changed or deleted what, and when. Nobody can edit or remove this history.
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => load(filters, 1)}
            className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl border border-slate-200 bg-white text-sm font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
          <button
            type="button"
            onClick={() => AuditService.exportCsv(filters).catch(() => setError('Could not download the file.'))}
            className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-[#0E5530] text-white text-sm font-semibold hover:bg-[#0A4225] cursor-pointer"
          >
            <Download className="w-4 h-4" /> Download (Excel)
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white rounded-2xl border border-slate-200 p-4 grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <label className="text-xs font-semibold text-slate-500 space-y-1">
          <span>From</span>
          <input type="date" value={filters.from || ''} max={filters.to} onChange={e => set('from', e.target.value)}
            className="w-full px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-800" />
        </label>
        <label className="text-xs font-semibold text-slate-500 space-y-1">
          <span>To</span>
          <input type="date" value={filters.to || ''} min={filters.from} onChange={e => set('to', e.target.value)}
            className="w-full px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-800" />
        </label>
        <label className="text-xs font-semibold text-slate-500 space-y-1">
          <span>Person</span>
          <select value={filters.userId || ''} onChange={e => set('userId', e.target.value)}
            className="w-full px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-800 bg-white">
            <option value="">Everyone</option>
            {users.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </label>
        <label className="text-xs font-semibold text-slate-500 space-y-1">
          <span>What</span>
          <select value={filters.area || ''} onChange={e => set('area', e.target.value)}
            className="w-full px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-800 bg-white">
            <option value="">All changes</option>
            {areas.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
          </select>
        </label>
        <label className="text-xs font-semibold text-slate-500 space-y-1">
          <span>Kind</span>
          <select value={filters.kind || ''} onChange={e => set('kind', e.target.value)}
            className="w-full px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-800 bg-white">
            <option value="">All</option>
            <option value="creates">Added</option>
            <option value="changes">Changed</option>
            <option value="deletes">Deleted</option>
          </select>
        </label>
        {branches ? (
          <label className="text-xs font-semibold text-slate-500 space-y-1">
            <span>Branch</span>
            <select value={filters.branch || ''} onChange={e => set('branch', e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-800 bg-white">
              <option value="">All branches</option>
              <option value="none">Head office</option>
              {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </label>
        ) : null}
        <label className={`text-xs font-semibold text-slate-500 space-y-1 col-span-2 ${branches ? 'md:col-span-3 xl:col-span-6' : 'md:col-span-3 xl:col-span-1'}`}>
          <span>Search</span>
          <span className="relative block">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Bill number, shop, product…"
              className="w-full pl-9 pr-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-800" />
          </span>
        </label>
      </div>

      {error ? <div className="rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-sm px-4 py-3">{error}</div> : null}

      <div className="text-sm text-slate-500">
        {total === 0 && !loading ? 'Nothing happened in this period with these filters.' : `${total.toLocaleString('en-GB')} recorded change${total === 1 ? '' : 's'}`}
      </div>

      {/* Timeline */}
      <div className="space-y-2.5">
        {groups.map(g => {
          const isOpen = open.has(g.key);
          const e = g.main;
          const others = g.entries.length - 1;
          return (
            <div key={g.key} className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
              <button type="button" onClick={() => toggle(g.key)} className="w-full text-left px-4 py-3.5 flex items-start gap-3 hover:bg-slate-50 cursor-pointer">
                <Badge entry={e} />
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-slate-800 leading-snug">
                    <span className="font-bold">{g.who}</span>{' '}
                    {verb(e)}{' '}
                    {e.label && e.label !== g.who ? <span className="font-semibold">“{e.label}”</span> : null}
                    {others > 0 ? <span className="text-slate-500"> and {others} related change{others === 1 ? '' : 's'}</span> : null}
                  </div>
                  <div className="text-xs text-slate-500 mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
                    <span>{timeText(g.at)}</span>
                    {g.role ? <span>{ROLE[g.role] || g.role}</span> : null}
                    {branches && g.role !== 'SUPPLIER' ? <span>{branchName(g.branchId)}</span> : null}
                    {e.action === 'UPDATE' && e.changes ? <span>{Object.keys(e.changes).map(fieldName).slice(0, 4).join(', ')}</span> : null}
                  </div>
                </div>
                {isOpen ? <ChevronDown className="w-4 h-4 text-slate-400 mt-1 shrink-0" /> : <ChevronRight className="w-4 h-4 text-slate-400 mt-1 shrink-0" />}
              </button>

              {isOpen ? (
                <div className="border-t border-slate-100 bg-slate-50/60 px-4 py-3 space-y-3">
                  {[g.main, ...g.entries.filter(x => x !== g.main)].map(x => (
                    <div key={x.id} className="text-sm">
                      <div className="font-semibold text-slate-700 mb-1">
                        {verb(x).replace(/^./, c => c.toUpperCase())} {x.label ? `“${x.label}”` : ''}
                      </div>
                      <Details entry={x} value={value} />
                    </div>
                  ))}
                  <div className="text-xs text-slate-400 pt-1">
                    {g.ip ? `From ${g.ip}` : ''}{g.ip && e.route ? ' · ' : ''}{e.route || ''}
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {entries.length < total ? (
        <div className="flex justify-center">
          <button type="button" disabled={loading} onClick={() => load(filters, page + 1)}
            className="px-5 py-2.5 rounded-xl border border-slate-200 bg-white text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60 cursor-pointer">
            {loading ? 'Loading…' : 'Show more'}
          </button>
        </div>
      ) : null}
    </div>
  );
};

function rank(e: AuditEntry) {
  const i = PRIMARY.indexOf(e.entity);
  const base = i === -1 ? PRIMARY.length : i;
  return base * 10 + (e.action === 'CREATE' ? 0 : e.action === 'DELETE' ? 1 : 2);
}

const Badge: React.FC<{ entry: AuditEntry }> = ({ entry }) => {
  const a = entry.action;
  const [Icon, tone] =
    a.startsWith('LOGIN') ? [LogIn, a === 'LOGIN' ? 'bg-slate-100 text-slate-600' : 'bg-amber-50 text-amber-700']
    : /TWO_FACTOR|PASSWORD|RECOVERY|SIGNED_OUT|SECURITY_/.test(a) ? [ShieldAlert, 'bg-violet-50 text-violet-700']
    : a.startsWith('CREDIT_OVERRIDE') ? [ShieldAlert, a.endsWith('APPROVED') ? 'bg-amber-50 text-amber-700' : 'bg-rose-50 text-rose-700']
    : a.includes('BACKUP') || a.includes('RESTORE') || a === 'DATA_WIPED' ? [Database, a === 'DATA_WIPED' ? 'bg-rose-50 text-rose-700' : 'bg-indigo-50 text-indigo-700']
    : a.startsWith('CREATE') ? [Plus, 'bg-emerald-50 text-emerald-700']
    : a.startsWith('DELETE') ? [Trash2, 'bg-rose-50 text-rose-700']
    : a.startsWith('UPDATE') ? [Pencil, 'bg-sky-50 text-sky-700']
    : [History, 'bg-slate-100 text-slate-600'];
  return (
    <span className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${tone}`}>
      <Icon className="w-4 h-4" />
    </span>
  );
};

const Details: React.FC<{ entry: AuditEntry; value: (f: string, v: unknown) => string }> = ({ entry, value }) => {
  const c = entry.changes;
  if (!c || typeof c !== 'object') return null;

  if (entry.action === 'UPDATE') {
    return (
      <table className="w-full text-xs">
        <thead>
          <tr className="text-left text-slate-400">
            <th className="font-semibold py-1 pr-3 w-1/3">What</th>
            <th className="font-semibold py-1 pr-3">Before</th>
            <th className="font-semibold py-1">After</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(c as Record<string, [unknown, unknown]>).map(([k, [b, a]]) => (
            <tr key={k} className="border-t border-slate-200/70 align-top">
              <td className="py-1.5 pr-3 font-medium text-slate-600">{fieldName(k)}</td>
              <td className="py-1.5 pr-3 text-rose-700 break-all">{k.endsWith('_changed') ? 'hidden' : value(k, b)}</td>
              <td className="py-1.5 text-emerald-700 break-all">{k.endsWith('_changed') ? 'changed' : value(k, a)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  if (entry.action.endsWith('_MANY')) {
    const records: { id: string | null; label: string | null }[] = Array.isArray(c.records) ? c.records : [];
    const named = records.map(r => r.label).filter(Boolean);
    return (
      <div className="text-xs text-slate-600 space-y-1">
        <div>{c.count} record{c.count === 1 ? '' : 's'}</div>
        {named.length ? <div className="text-slate-500 break-words">{named.slice(0, 30).join(', ')}{named.length > 30 ? ` and ${named.length - 30} more` : ''}</div> : null}
        {c.set ? <div className="text-slate-500 break-all">Set: {JSON.stringify(c.set)}</div> : null}
      </div>
    );
  }

  // A record added or deleted, or an event's details: show its fields.
  const rows = Object.entries(c as Record<string, unknown>).filter(([k, v]) => !HIDDEN_IN_RECORD.test(k) && v !== null && v !== '' && typeof v !== 'object');
  if (!rows.length) {
    return entry.entity === 'EVENT' || !entry.changes ? null : <div className="text-xs text-slate-500 break-all">{JSON.stringify(c)}</div>;
  }
  return (
    <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-3 gap-y-1 text-xs">
      {rows.slice(0, 24).map(([k, v]) => (
        <React.Fragment key={k}>
          <dt className="font-medium text-slate-500">{fieldName(k)}</dt>
          <dd className="text-slate-800 break-all">{value(k, v)}</dd>
        </React.Fragment>
      ))}
    </dl>
  );
};
