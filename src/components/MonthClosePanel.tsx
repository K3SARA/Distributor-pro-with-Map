import React, { useEffect, useState } from 'react';
import { Lock, LockOpen, CalendarCheck, AlertCircle, AlertTriangle, CheckCircle2, X } from 'lucide-react';
import { BooksService, BooksStatus, BooksScope, MonthSummary } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';

// ---------- months ("2026-11")

const shift = (m: string, by: number) => {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(y, mo - 1 + by, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};
const label = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return new Date(y, mo - 1, 1).toLocaleString('en-GB', { month: 'long', year: 'numeric' });
};
/** Months from `from` to `to`, newest first, at most `max`. */
const monthsBetween = (from: string, to: string, max = 12) => {
  const out: string[] = [];
  for (let m = to; m >= from && out.length < max; m = shift(m, -1)) out.push(m);
  return out;
};

const errText = (err: any, fallback: string) => err?.response?.data?.error || fallback;
const btn = 'inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-semibold transition disabled:opacity-50';

/**
 * Closing a month: its bills, payments, expenses and payslips are locked so checked figures
 * cannot change. Branch admins see their branch; head office sees every branch and its own books
 * and can reopen a month.
 */
export const MonthClosePanel: React.FC = () => {
  const [status, setStatus] = useState<BooksStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [closing, setClosing] = useState<{ scope: BooksScope; month: string } | null>(null);
  const [reopening, setReopening] = useState<BooksScope | null>(null);

  const load = () =>
    BooksService.getStatus()
      .then(s => { setStatus(s); setError(null); })
      .catch(err => setError(errText(err, 'Could not load the closed months.')));

  useEffect(() => { void load(); }, []);

  return (
    <div className="space-y-4 max-w-4xl">
      <div>
        <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2"><CalendarCheck className="w-5 h-5 text-[#0E5530]" /> Close a month</h2>
        <p className="text-sm text-slate-600 mt-1">
          When a month's figures are checked, close it. Its bills, returns, payments, expenses, bank entries and payslips then
          can't be added, changed or deleted, so the month's totals stay the same.
        </p>
        <p className="text-sm text-slate-500 mt-1">
          Still allowed after closing: collecting money for old bills, and depositing, clearing or bouncing old cheques. These are recorded in the month they happen.
          {status && !status.canReopen && ' Only head office can reopen a closed month.'}
        </p>
      </div>

      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="ok">{notice}</Alert>}
      {!status && !error && <p className="text-sm text-slate-500">Loading…</p>}

      {status && (
        <div className="grid gap-3">
          {status.scopes.map(scope => {
            const first = scope.closedThrough ? shift(scope.closedThrough, 1) : shift(status.latestClosable, -11);
            const options = first <= status.latestClosable ? monthsBetween(first, status.latestClosable) : [];
            return (
              <ScopeCard
                key={scope.id}
                scope={scope}
                options={options}
                canReopen={status.canReopen}
                showName={status.scopes.length > 1}
                onClose={month => { setNotice(null); setClosing({ scope, month }); }}
                onReopen={() => { setNotice(null); setReopening(scope); }}
              />
            );
          })}
        </div>
      )}

      {closing && (
        <CloseDialog
          scope={closing.scope}
          month={closing.month}
          onCancel={() => setClosing(null)}
          onDone={msg => { setClosing(null); setNotice(msg); void load(); }}
        />
      )}
      {reopening && (
        <ReopenDialog
          scope={reopening}
          onCancel={() => setReopening(null)}
          onDone={msg => { setReopening(null); setNotice(msg); void load(); }}
        />
      )}
    </div>
  );
};

const ScopeCard: React.FC<{
  scope: BooksScope;
  options: string[];
  canReopen: boolean;
  showName: boolean;
  onClose: (month: string) => void;
  onReopen: () => void;
}> = ({ scope, options, canReopen, showName, onClose, onReopen }) => {
  // One month at a time once closing has started; the first time, up to last month.
  const preferred = (scope.closedThrough ? options[options.length - 1] : options[0]) || '';
  const [month, setMonth] = useState(preferred);
  useEffect(() => { setMonth(preferred); }, [preferred]);
  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-start gap-3 min-w-0">
        <span className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${scope.closedThrough ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
          {scope.closedThrough ? <Lock className="w-5 h-5" /> : <LockOpen className="w-5 h-5" />}
        </span>
        <div className="min-w-0">
          {showName && <p className="font-bold text-slate-900">{scope.name}</p>}
          <p className="text-sm text-slate-700">
            {scope.closedThrough ? <>Closed up to the end of <b>{label(scope.closedThrough)}</b></> : 'No months closed yet'}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {options.length > 0 ? (
          <>
            <select
              value={month}
              onChange={e => setMonth(e.target.value)}
              className="border border-slate-300 rounded-xl px-2.5 py-2 text-sm bg-white"
              aria-label={`Month to close${showName ? ` for ${scope.name}` : ''}`}
            >
              {options.map(m => <option key={m} value={m}>Up to {label(m)}</option>)}
            </select>
            <button type="button" disabled={!month} onClick={() => onClose(month)} className={`${btn} bg-[#0E5530] text-white hover:bg-[#0A4225]`}>
              <Lock className="w-4 h-4" /> Close…
            </button>
          </>
        ) : (
          <span className="text-sm text-slate-500">Last month is closed. This month can be closed once it ends.</span>
        )}
        {canReopen && scope.closedThrough && (
          <button type="button" onClick={onReopen} className={`${btn} border border-slate-300 text-slate-700 hover:bg-slate-50`}>
            <LockOpen className="w-4 h-4" /> Reopen…
          </button>
        )}
      </div>
    </div>
  );
};

const Modal: React.FC<{ title: string; onCancel: () => void; children: React.ReactNode }> = ({ title, onCancel, children }) => (
  <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4" onClick={onCancel}>
    <div className="bg-white rounded-2xl max-w-md w-full max-h-[90vh] overflow-y-auto p-5 shadow-2xl space-y-4" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={title}>
      <div className="flex items-center justify-between">
        <h3 className="font-bold text-slate-900">{title}</h3>
        <button type="button" onClick={onCancel} className="p-1 text-slate-400 hover:text-slate-700" aria-label="Close"><X className="w-5 h-5" /></button>
      </div>
      {children}
    </div>
  </div>
);

const CloseDialog: React.FC<{ scope: BooksScope; month: string; onCancel: () => void; onDone: (msg: string) => void }> = ({ scope, month, onCancel, onDone }) => {
  const { formatMoney } = useCurrency();
  const [summary, setSummary] = useState<MonthSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const earlierOpen = scope.closedThrough ? shift(scope.closedThrough, 1) < month : true;

  useEffect(() => {
    BooksService.getSummary(scope.id, month).then(setSummary).catch(err => setError(errText(err, 'Could not load the month.')));
  }, [scope.id, month]);

  const close = async () => {
    setBusy(true);
    setError(null);
    try {
      await BooksService.close(scope.id, month);
      onDone(`${scope.name}: closed up to the end of ${label(month)}.`);
    } catch (err) {
      setError(errText(err, 'Could not close the month.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Close ${label(month)}`} onCancel={onCancel}>
      {earlierOpen && (
        <p className="text-sm text-slate-600">
          {scope.closedThrough ? `The months after ${label(scope.closedThrough)} up to ${label(month)}` : `${label(month)} and every month before it`} will be closed.
        </p>
      )}
      {!summary && !error && <p className="text-sm text-slate-500">Loading…</p>}
      {summary && (
        <>
          <div className="grid grid-cols-3 gap-2 text-center">
            {[
              ['Bills', summary.bills],
              ['Payments', summary.payments],
              ['Expenses', summary.expenses]
            ].map(([name, v]: any) => (
              <div key={name} className="bg-slate-50 border border-slate-200 rounded-xl p-2.5">
                <p className="text-xs text-slate-500">{name} ({v.count})</p>
                <p className="text-sm font-bold text-slate-900">{formatMoney(v.total)}</p>
              </div>
            ))}
          </div>
          <p className="text-xs text-slate-400">Totals for {label(month)} only.</p>
          {summary.warnings.map(w => (
            <div key={w} className="flex items-start gap-2 text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /> <span>{w}</span>
            </div>
          ))}
          {!summary.blocking && (
            <label className="flex items-start gap-2 text-sm text-slate-700 cursor-pointer">
              <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} className="w-4 h-4 mt-0.5" />
              I have checked these figures. Nothing in {label(month)} can be changed after closing{scope.id !== 'HQ' ? ' unless head office reopens it' : ''}.
            </label>
          )}
        </>
      )}
      {error && <Alert tone="error">{error}</Alert>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className={`${btn} text-slate-500 hover:text-slate-800`}>Cancel</button>
        <button type="button" disabled={busy || !summary || summary.blocking || !confirmed} onClick={() => void close()} className={`${btn} bg-[#0E5530] text-white hover:bg-[#0A4225]`}>
          <Lock className="w-4 h-4" /> {busy ? 'Closing…' : `Close ${label(month)}`}
        </button>
      </div>
    </Modal>
  );
};

const ReopenDialog: React.FC<{ scope: BooksScope; onCancel: () => void; onDone: (msg: string) => void }> = ({ scope, onCancel, onDone }) => {
  const options = monthsBetween(shift(scope.closedThrough!, -11), scope.closedThrough!);
  const [month, setMonth] = useState(options[0]);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reopen = async () => {
    setBusy(true);
    setError(null);
    try {
      await BooksService.reopen(scope.id, month, reason);
      onDone(`${scope.name}: ${label(month)}${month !== scope.closedThrough ? ` to ${label(scope.closedThrough!)}` : ''} reopened.`);
    } catch (err) {
      setError(errText(err, 'Could not reopen.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Reopen a month: ${scope.name}`} onCancel={onCancel}>
      <p className="text-sm text-slate-600">The month you choose, and every closed month after it, can be changed again. Close them again once the correction is made.</p>
      <select value={month} onChange={e => setMonth(e.target.value)} className="w-full border border-slate-300 rounded-xl px-2.5 py-2 text-sm bg-white" aria-label="Month to reopen">
        {options.map(m => <option key={m} value={m}>{m === scope.closedThrough ? label(m) : `${label(m)} to ${label(scope.closedThrough!)}`}</option>)}
      </select>
      <div>
        <label htmlFor="reopen-reason" className="text-xs font-bold text-slate-600 block mb-1">Why? (kept in the activity history)</label>
        <textarea id="reopen-reason" value={reason} onChange={e => setReason(e.target.value)} rows={2} className="w-full border border-slate-300 rounded-xl px-3 py-2 text-sm" placeholder="e.g. Bill 0412 was entered twice" />
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className={`${btn} text-slate-500 hover:text-slate-800`}>Cancel</button>
        <button type="button" disabled={busy || reason.trim().length < 5} onClick={() => void reopen()} className={`${btn} bg-rose-600 text-white hover:bg-rose-700`}>
          <LockOpen className="w-4 h-4" /> {busy ? 'Reopening…' : 'Reopen'}
        </button>
      </div>
    </Modal>
  );
};

const Alert: React.FC<{ tone: 'ok' | 'error'; children: React.ReactNode }> = ({ tone, children }) => (
  <div className={`flex items-start gap-2 text-sm rounded-lg px-3 py-2 border ${tone === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-700'}`}>
    {tone === 'ok' ? <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" /> : <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />}
    <span>{children}</span>
  </div>
);
