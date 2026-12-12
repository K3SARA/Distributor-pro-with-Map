import React, { useEffect, useMemo, useState } from 'react';
import { X, Trash2, Loader2, AlertTriangle, Lock, CheckCircle2 } from 'lucide-react';
import { BackupService, DistributorService, WipePart, WipePreview } from '../services/api';
import { Distributor } from '../types';

type Choice = Exclude<WipePart, 'ALL'>;

const CHOICES: { id: WipePart; title: string; removes: string; keeps: string }[] = [
  { id: 'CUSTOMERS', title: 'Customers', removes: 'Every shop, with its order link.', keeps: 'Needs Sales & Bills: a shop\'s bills go with it.' },
  { id: 'STOCK', title: 'Stock', removes: 'All stock figures go to zero (branch, lorry and, for all branches, the head-office warehouse) and the stock history.', keeps: 'Products and prices stay.' },
  { id: 'REPS', title: 'Reps', removes: 'Rep logins and their personal incentive targets.', keeps: 'Office and head-office logins stay. Bills they made stay.' },
  { id: 'LORRIES', title: 'Lorries', removes: 'Lorries, their stock, loading sheets, GPS history and stock transfers.', keeps: 'Bills, payments and expenses stay, without the lorry.' },
  { id: 'SALES', title: 'Sales & Bills', removes: 'Bills, returns, payments and cheques, pre-orders, loading sheets, visits.', keeps: 'Shops stay, with their balance set to zero.' },
  { id: 'ALL', title: 'All', removes: 'Everything above, plus routes, expenses, staff and payroll, bank accounts, incentive schemes, branch orders and dispatches. For all branches also the product catalog, purchase orders and manufacturing.', keeps: 'Branches, office and head-office logins, suppliers and settings always stay.' }
];

const n = (v: number) => v.toLocaleString();

/** For a branch office: drop the parts of a description that only apply to head office. */
const branchText = (t: string) => t
  .replace(' For all branches also the product catalog, purchase orders and manufacturing.', '')
  .replace(' (branch, lorry and, for all branches, the head-office warehouse)', ' (your branch and your lorries)');

function countLine(id: WipePart, p: WipePreview | null, allBranches: boolean): string {
  if (!p) return '';
  switch (id) {
    case 'CUSTOMERS': return `${n(p.CUSTOMERS.customers)} shops`;
    case 'STOCK': return `${n(p.STOCK.branchStockRows)} branch stock lines, ${n(p.STOCK.lorryStockRows)} lorry stock lines${allBranches ? ', warehouse stock' : ''}`;
    case 'REPS': return `${n(p.REPS.reps)} reps`;
    case 'LORRIES': return `${n(p.LORRIES.lorries)} lorries`;
    case 'SALES': return `${n(p.SALES.bills)} bills, ${n(p.SALES.payments)} payments, ${n(p.SALES.preOrders)} pre-orders, ${n(p.SALES.loadings)} loadings`;
    case 'ALL': return `also ${n(p.ALL.routes)} routes, ${n(p.ALL.expenses)} expenses, ${n(p.ALL.employees)} staff, ${n(p.ALL.bankAccounts)} bank accounts${allBranches ? `, ${n(p.ALL.products)} products` : ''}`;
  }
}

const REMOVED_LABELS: Record<string, string> = {
  bills: 'bills', payments: 'payments', preOrders: 'pre-orders', loadings: 'loading sheets', customers: 'shops', reps: 'reps',
  lorries: 'lorries', lorryStock: 'lorry stock lines', stockHistory: 'stock history lines', branchStock: 'branch stock lines',
  warehouseStock: 'warehouse products zeroed', expenses: 'expenses', staff: 'staff', bankAccounts: 'bank accounts', routes: 'routes',
  products: 'products', recipes: 'recipes', productionRuns: 'production runs', purchaseOrders: 'purchase orders',
  branchOrders: 'branch orders', dispatches: 'dispatches', incentives: 'incentive schemes', repIncentives: 'rep incentive targets',
  visits: 'visits', returns: 'returns', transfers: 'lorry transfers'
};

/**
 * Wipe chosen data. Head office: every branch or one branch. Branch office (mode "branch"): its own
 * branch only, with its password. Each kind of data has its own tick; ticking Customers also ticks
 * Sales & Bills (bills belong to shops), All ticks everything.
 */
export const WipeDataModal: React.FC<{ onClose: () => void; onDone: (summary: string) => void; mode?: 'headOffice' | 'branch' }> = ({ onClose, onDone, mode = 'headOffice' }) => {
  const isBranch = mode === 'branch';
  const [password, setPassword] = useState('');
  const [branches, setBranches] = useState<Distributor[]>([]);
  const [branch, setBranch] = useState<string>('ALL');
  const [ticked, setTicked] = useState<Set<WipePart>>(new Set());
  const [preview, setPreview] = useState<WipePreview | null>(null);
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isBranch) DistributorService.list().then(r => setBranches(r.distributors || [])).catch(() => {});
  }, [isBranch]);
  useEffect(() => {
    setPreview(null);
    (isBranch ? BackupService.branchWipePreview() : BackupService.wipePreview(branch)).then(setPreview).catch(() => {});
  }, [branch, isBranch]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, busy]);

  // What will really be removed: All means everything, Customers brings Sales & Bills.
  const effective = useMemo(() => {
    const s = new Set<WipePart>(ticked);
    if (s.has('ALL')) CHOICES.forEach(c => s.add(c.id));
    if (s.has('CUSTOMERS')) s.add('SALES');
    return s;
  }, [ticked]);
  const lockedBy = (id: WipePart): string | null => {
    if (id !== 'ALL' && ticked.has('ALL')) return 'Included in All';
    if (id === 'SALES' && ticked.has('CUSTOMERS')) return 'Needed when removing customers';
    return null;
  };

  const toggle = (id: WipePart) => {
    if (lockedBy(id)) return;
    setTicked(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const allBranches = !isBranch && branch === 'ALL';
  const branchName = isBranch ? 'your branch' : allBranches ? 'every branch' : branches.find(b => b.id === branch)?.name || 'this branch';
  const chosen = CHOICES.filter(c => effective.has(c.id) && c.id !== 'ALL').map(c => c.title);
  const kept = CHOICES.filter(c => c.id !== 'ALL' && !effective.has(c.id as Choice)).map(c => c.title);
  const ready = effective.size > 0 && confirm.trim() === 'DELETE' && (!isBranch || password.length > 0) && !busy;

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = isBranch
        ? await BackupService.branchWipe({ parts: [...ticked], confirm: confirm.trim(), password })
        : await BackupService.wipe({ parts: [...ticked], distributorId: branch, confirm: confirm.trim() });
      const removed = Object.entries(res.removed)
        .filter(([k, v]) => v > 0 && REMOVED_LABELS[k])
        .map(([k, v]) => `${n(v)} ${REMOVED_LABELS[k]}`);
      onDone(`Wiped for ${branchName}: ${removed.length ? removed.join(', ') : 'nothing to remove'}.`);
    } catch (e: any) {
      setError(e?.response?.data?.error || e?.message || 'The wipe failed.');
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[1200] bg-slate-900/50 flex items-end sm:items-center justify-center p-0 sm:p-6" onClick={() => !busy && onClose()}>
      <div className="bg-white w-full sm:max-w-2xl rounded-t-3xl sm:rounded-3xl shadow-2xl max-h-[94vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-3 border-b border-slate-100">
          <div>
            <p className="text-lg font-bold text-slate-900 flex items-center gap-2"><Trash2 className="w-5 h-5 text-rose-600" /> Wipe data</p>
            <p className="text-sm text-slate-500 mt-0.5">Tick what to remove. Anything not ticked stays.</p>
          </div>
          <button onClick={onClose} disabled={busy} className="p-2 -m-2 rounded-xl text-slate-400 hover:text-slate-700" aria-label="Close"><X className="w-5 h-5" /></button>
        </div>

        <div className="px-6 py-4 overflow-y-auto space-y-4">
          <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              {isBranch
                ? 'This cannot be undone, and only your branch\'s data is affected. Download a backup of your branch first (Download Backup button) so you keep a record.'
                : 'This cannot be undone. Download a full backup first (button above) so you can restore if needed.'}
            </span>
          </div>

          {!isBranch && <label className="block">
            <span className="text-xs font-bold text-slate-700">Which branch</span>
            <select value={branch} onChange={e => setBranch(e.target.value)} disabled={busy}
              className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm bg-white">
              <option value="ALL">All branches (whole system)</option>
              {branches.map(b => <option key={b.id} value={b.id}>{b.name} ({b.code})</option>)}
            </select>
          </label>}

          <div className="space-y-2">
            {CHOICES.map(c => {
              const on = effective.has(c.id);
              const lock = lockedBy(c.id);
              return (
                <label key={c.id}
                  className={`flex gap-3 p-3 rounded-2xl border transition ${lock ? 'cursor-not-allowed' : 'cursor-pointer'} ${on ? 'border-rose-300 bg-rose-50/60' : 'border-slate-200 hover:bg-slate-50'} ${c.id === 'ALL' ? 'mt-3' : ''}`}>
                  <input type="checkbox" className="mt-1 w-4 h-4 accent-rose-600" checked={on} disabled={!!lock || busy} onChange={() => toggle(c.id)} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className={`text-sm font-bold ${c.id === 'ALL' ? 'text-rose-700' : 'text-slate-900'}`}>{c.title}</span>
                      {lock && <span className="text-[10px] font-semibold text-slate-500 flex items-center gap-1"><Lock className="w-3 h-3" />{lock}</span>}
                    </div>
                    <p className="text-xs text-slate-600 mt-0.5">{isBranch ? branchText(c.removes) : c.removes}</p>
                    <p className="text-[11px] text-slate-400 mt-0.5">{c.keeps}</p>
                    <p className="text-[11px] font-semibold text-slate-500 mt-1">{preview ? countLine(c.id, preview, allBranches) : 'Counting…'}</p>
                  </div>
                </label>
              );
            })}
          </div>

          {effective.size > 0 && (
            <div className="grid sm:grid-cols-2 gap-2 text-xs">
              <div className="p-3 rounded-2xl bg-rose-50 border border-rose-200">
                <p className="font-bold text-rose-800 mb-1">Will be removed ({branchName})</p>
                <p className="text-rose-900">{chosen.join(', ')}{effective.has('ALL') ? ', and everything else listed under All' : ''}</p>
              </div>
              <div className="p-3 rounded-2xl bg-emerald-50 border border-emerald-200">
                <p className="font-bold text-emerald-800 mb-1 flex items-center gap-1"><CheckCircle2 className="w-3.5 h-3.5" /> Will stay</p>
                <p className="text-emerald-900">{[...kept, 'branches', 'office and head-office logins', 'suppliers', 'settings'].join(', ')}</p>
              </div>
            </div>
          )}

          <label className="block">
            <span className="text-xs font-bold text-slate-700">Type <span className="font-mono text-rose-700">DELETE</span> to confirm</span>
            <input value={confirm} onChange={e => setConfirm(e.target.value)} disabled={busy} autoComplete="off" placeholder="DELETE"
              className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm font-mono" />
          </label>

          {isBranch && (
            <label className="block">
              <span className="text-xs font-bold text-slate-700">Your login password</span>
              <input type="password" value={password} onChange={e => setPassword(e.target.value)} disabled={busy} autoComplete="current-password"
                className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm" />
            </label>
          )}

          {error && <p className="text-sm text-rose-600">{error}</p>}
        </div>

        <div className="px-6 py-4 border-t border-slate-100 flex items-center justify-end gap-2">
          <button onClick={onClose} disabled={busy} className="px-4 py-2.5 rounded-xl text-sm font-semibold text-slate-600 hover:bg-slate-100">Cancel</button>
          <button onClick={run} disabled={!ready}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold text-sm disabled:opacity-40">
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />} {busy ? 'Wiping…' : 'Wipe ticked data'}
          </button>
        </div>
      </div>
    </div>
  );
};
