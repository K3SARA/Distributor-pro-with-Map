import React, { useEffect, useState } from 'react';
import { X, Upload, Loader2, AlertTriangle, FileCheck2, Download } from 'lucide-react';
import { BackupService } from '../services/api';

type BranchFile = {
  scope?: string;
  branch?: { id?: string; code?: string; name?: string };
  exportedAt?: string;
  counts?: Record<string, number>;
  data?: unknown;
};

const SHOWN: [string, string][] = [
  ['customers', 'shops'], ['orders', 'bills'], ['customerPayments', 'payments'], ['preOrders', 'pre-orders'],
  ['lorries', 'lorries'], ['loadings', 'loading sheets'], ['employees', 'staff'], ['expenses', 'expenses'], ['routes', 'routes']
];

/**
 * Branch office: put the branch back to one of its own backup files. Replaces the branch's
 * current data. Logins are not overwritten; missing ones come back with a new password.
 */
export const RestoreBranchModal: React.FC<{ myBranchId?: string | null; onClose: () => void; onDone: (summary: string) => void }> = ({ myBranchId, onClose, onDone }) => {
  const [file, setFile] = useState<BranchFile | null>(null);
  const [fileName, setFileName] = useState('');
  const [fileError, setFileError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, busy]);

  const pick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setFile(null); setFileError(null); setError(null); setFileName(f.name);
    try {
      const json: BranchFile = JSON.parse(await f.text());
      if (json.scope !== 'BRANCH' || !json.data) return setFileError('This is not a branch backup file. Use a file from "Download Backup".');
      if (myBranchId && json.branch?.id !== myBranchId) {
        return setFileError(`This backup is from another branch (${json.branch?.name || json.branch?.code || 'unknown'}). You can only restore your own branch.`);
      }
      setFile(json);
    } catch {
      setFileError('Could not read this file. Choose a .json backup file.');
    }
  };

  const saveCurrent = async () => {
    setSaving(true);
    try { await BackupService.exportBranchData(); } catch { /* the main screen shows download errors */ } finally { setSaving(false); }
  };

  const ready = !!file && confirm.trim() === 'RESTORE' && password.length > 0 && !busy;

  const run = async () => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const r = await BackupService.restoreBranchData({ file, confirm: confirm.trim(), password });
      const c = r.restored || {};
      let summary = `Restored the backup from ${file.exportedAt ? new Date(file.exportedAt).toLocaleString() : 'the file'}: ${c.customers || 0} shops, ${c.orders || 0} bills, ${c.payments || 0} payments, ${c.lorries || 0} lorries, ${c.employees || 0} staff.`;
      if (r.needPassword?.length) summary += ` These logins came back and need a new password (set it with Edit & Targets under Route Sales Reps above):${r.needPassword.join(', ')}.`;
      if (r.skippedLogins?.length) summary += ` Not restored because the username is now used by someone else: ${r.skippedLogins.join(', ')}.`;
      summary += ' Shop order links were not restored: make new ones from Customers.';
      onDone(summary);
    } catch (e: any) {
      setError(e?.response?.data?.error || e?.message || 'The restore failed.');
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[1200] bg-slate-900/50 flex items-end sm:items-center justify-center p-0 sm:p-6" onClick={() => !busy && onClose()}>
      <div className="bg-white w-full sm:max-w-xl rounded-t-3xl sm:rounded-3xl shadow-2xl max-h-[94vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-3 border-b border-slate-100">
          <div>
            <p className="text-lg font-bold text-slate-900 flex items-center gap-2"><Upload className="w-5 h-5 text-blue-600" /> Restore branch backup</p>
            <p className="text-sm text-slate-500 mt-0.5">Put your branch back to how it was when the backup was made.</p>
          </div>
          <button onClick={onClose} disabled={busy} className="p-2 -m-2 rounded-xl text-slate-400 hover:text-slate-700" aria-label="Close"><X className="w-5 h-5" /></button>
        </div>

        <div className="px-6 py-4 overflow-y-auto space-y-4">
          <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs space-y-1.5">
            <p className="flex gap-2 font-semibold"><AlertTriangle className="w-4 h-4 shrink-0" /> This replaces your branch's current data with the backup.</p>
            <p>Anything added after the backup was made (new bills, payments, shops) will be gone. Other branches and head office are not affected.</p>
            <button type="button" onClick={saveCurrent} disabled={saving || busy}
              className="inline-flex items-center gap-1.5 font-bold text-amber-900 underline disabled:opacity-50">
              {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />} Download a backup of the current data first
            </button>
          </div>

          <label className="flex items-center justify-center gap-2 w-full py-3 px-4 rounded-2xl border-2 border-dashed border-slate-300 hover:bg-slate-50 cursor-pointer text-sm font-semibold text-slate-700">
            <Upload className="w-4 h-4 text-blue-600" />
            {fileName ? `Change file (${fileName})` : 'Choose backup file (.json)'}
            <input type="file" accept=".json,application/json" className="hidden" onChange={pick} disabled={busy} />
          </label>
          {fileError && <p className="text-sm text-rose-600">{fileError}</p>}

          {file && (
            <div className="p-3 rounded-2xl bg-slate-50 border border-slate-200 text-xs">
              <p className="font-bold text-slate-800 flex items-center gap-1.5"><FileCheck2 className="w-4 h-4 text-emerald-600" />
                {file.branch?.name || 'Branch'} {file.branch?.code ? `(${file.branch.code})` : ''}
              </p>
              <p className="text-slate-500 mt-0.5">Made {file.exportedAt ? new Date(file.exportedAt).toLocaleString() : 'at an unknown time'}</p>
              <p className="text-slate-700 mt-1.5">
                {SHOWN.map(([k, label]) => `${file.counts?.[k] ?? 0} ${label}`).join(' · ')}
              </p>
            </div>
          )}

          <ul className="text-[11px] text-slate-500 list-disc pl-4 space-y-0.5">
            <li>Logins are not changed. A login that was deleted since comes back with a new password, which you then set.</li>
            <li>Shop order links are not restored; make new ones from Customers.</li>
            <li>Your orders to head office and their dispatches are left as they are now.</li>
          </ul>

          <label className="block">
            <span className="text-xs font-bold text-slate-700">Type <span className="font-mono text-blue-700">RESTORE</span> to confirm</span>
            <input value={confirm} onChange={e => setConfirm(e.target.value)} disabled={busy} autoComplete="off" placeholder="RESTORE"
              className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm font-mono" />
          </label>
          <label className="block">
            <span className="text-xs font-bold text-slate-700">Your login password</span>
            <input type="password" value={password} onChange={e => setPassword(e.target.value)} disabled={busy} autoComplete="current-password"
              className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm" />
          </label>

          {error && <p className="text-sm text-rose-600">{error}</p>}
        </div>

        <div className="px-6 py-4 border-t border-slate-100 flex items-center justify-end gap-2">
          <button onClick={onClose} disabled={busy} className="px-4 py-2.5 rounded-xl text-sm font-semibold text-slate-600 hover:bg-slate-100">Cancel</button>
          <button onClick={run} disabled={!ready}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-sm disabled:opacity-40">
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />} {busy ? 'Restoring…' : 'Restore backup'}
          </button>
        </div>
      </div>
    </div>
  );
};
