import React, { useEffect, useMemo, useState } from 'react';
import { ShieldCheck, ShieldAlert, KeyRound, LogOut, Smartphone, AlertCircle, CheckCircle2, Copy, Search, RefreshCw } from 'lucide-react';
import { SecurityService } from '../services/api';
import { ManagedLogin, SecurityPolicy } from '../types';

interface Props {
  /** Head office can change who must use two-step sign-in. */
  canEditPolicy: boolean;
}

const ROLE: Record<string, string> = { SUPPLIER: 'Head office', ADMIN: 'Branch admin', DISTRIBUTOR: 'Branch office', REP: 'Rep' };
const btn = 'inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition disabled:opacity-50';

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Never';

type Pending = { login: ManagedLogin; action: 'reset-password' | 'reset-2fa' | 'sign-out' };

const ACTION_TEXT: Record<Pending['action'], { title: string; body: (l: ManagedLogin) => string; button: string }> = {
  'reset-password': {
    title: 'Reset password',
    body: l => `${l.fullName} (${l.username}) gets a temporary password, shown to you once. They choose their own when they next sign in. They are signed out everywhere now.`,
    button: 'Reset password'
  },
  'reset-2fa': {
    title: 'Reset two-step sign-in',
    body: l => `For a lost or new phone. ${l.fullName} (${l.username}) signs in with their password and sets up the authenticator app again. They are signed out everywhere now.`,
    button: 'Reset two-step sign-in'
  },
  'sign-out': {
    title: 'Sign out everywhere',
    body: l => `${l.fullName} (${l.username}) is signed out on every phone and computer, and must sign in again.`,
    button: 'Sign out'
  }
};

/** Everyone's sign-in status, with password reset, two-step reset and sign-out. */
export const LoginsSecurityPanel: React.FC<Props> = ({ canEditPolicy }) => {
  const [logins, setLogins] = useState<ManagedLogin[]>([]);
  const [policy, setPolicy] = useState<SecurityPolicy | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [tempPassword, setTempPassword] = useState<{ username: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await SecurityService.getLogins();
      setLogins(res.logins);
      setPolicy(res.policy);
      setError(null);
    } catch (err: any) {
      setError(err.response?.data?.error || 'Could not load the logins.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return logins.filter(l => !q || [l.username, l.fullName, l.distributor?.name || ''].some(v => v.toLowerCase().includes(q)));
  }, [logins, search]);

  const missing = logins.filter(l => l.status === 'ACTIVE' && l.twoFactorRequired && !l.twoFactorEnabled).length;

  const run = async () => {
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      const { login, action } = pending;
      if (action === 'reset-password') {
        const res = await SecurityService.resetPassword(login.id);
        setTempPassword({ username: res.username, password: res.temporaryPassword });
      } else if (action === 'reset-2fa') {
        await SecurityService.resetTwoFactor(login.id);
        setNotice(`Two-step sign-in reset for ${login.username}. They set it up again at their next sign-in.`);
      } else {
        await SecurityService.signOut(login.id);
        setNotice(`${login.username} was signed out everywhere.`);
      }
      setPending(null);
      void load();
    } catch (err: any) {
      setError(err.response?.data?.error || 'That did not work. Try again.');
      setPending(null);
    } finally {
      setBusy(false);
    }
  };

  const togglePolicy = async () => {
    if (!policy) return;
    try {
      setPolicy(await SecurityService.savePolicy({ requireTwoFactorForOffices: !policy.requireTwoFactorForOffices }));
      setNotice('Saved.');
      void load();
    } catch (err: any) {
      setError(err.response?.data?.error || 'Could not save.');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2"><ShieldCheck className="w-5 h-5 text-[#0E5530]" /> Logins &amp; security</h2>
          <p className="text-sm text-slate-500">Who has two-step sign-in, when each login last signed in, and help for a forgotten password or lost phone.</p>
        </div>
        <button type="button" onClick={() => void load()} className={`${btn} border-slate-300 text-slate-700 hover:bg-slate-50`}>
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>

      {error && (
        <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" /> <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="flex items-start gap-2 text-sm text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" /> <span>{notice}</span>
        </div>
      )}

      {policy && (
        <div className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm text-slate-700 space-y-0.5">
            <p className="font-bold text-slate-900">Two-step sign-in</p>
            <p>
              Head office: always required. Branch offices:{' '}
              <b>{policy.requireTwoFactorForOffices ? 'required' : 'optional'}</b>. Reps' phones: not used.
            </p>
            {missing > 0 && <p className="text-amber-700">{missing} login{missing === 1 ? '' : 's'} will be asked to set it up at next sign-in.</p>}
          </div>
          {canEditPolicy && (
            <label className="flex items-center gap-2 text-sm font-semibold text-slate-700 cursor-pointer">
              <input type="checkbox" checked={policy.requireTwoFactorForOffices} onChange={() => void togglePolicy()} className="w-4 h-4" />
              Require for branch offices
            </label>
          )}
        </div>
      )}

      <div className="relative max-w-xs">
        <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
        <input
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Search name, username or branch"
          className="w-full pl-9 pr-3 py-2 text-sm border border-slate-300 rounded-xl focus:outline-none focus:border-slate-700"
        />
      </div>

      <div className="bg-white border border-slate-200 rounded-2xl overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-xs text-slate-500 text-left">
            <tr>
              <th className="px-4 py-2.5 font-semibold">Login</th>
              <th className="px-4 py-2.5 font-semibold">Branch</th>
              <th className="px-4 py-2.5 font-semibold">Two-step</th>
              <th className="px-4 py-2.5 font-semibold">Last sign-in</th>
              <th className="px-4 py-2.5 font-semibold text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {shown.map(l => (
              <tr key={l.id} className={l.status !== 'ACTIVE' ? 'opacity-50' : ''}>
                <td className="px-4 py-2.5">
                  <p className="font-semibold text-slate-900">{l.fullName}{l.isMe && <span className="text-xs text-slate-400 font-normal"> (you)</span>}</p>
                  <p className="text-xs text-slate-500">{l.username} · {ROLE[l.role] || l.role}{l.status !== 'ACTIVE' ? ' · inactive' : ''}</p>
                  {l.mustChangePassword && <p className="text-xs text-amber-700">Has a temporary password</p>}
                </td>
                <td className="px-4 py-2.5 text-slate-600">{l.distributor?.name || (l.role === 'SUPPLIER' ? 'Head office' : '-')}</td>
                <td className="px-4 py-2.5">
                  {l.role === 'REP' ? (
                    <span className="text-xs text-slate-400">Not used</span>
                  ) : l.twoFactorEnabled ? (
                    <span className="inline-flex items-center gap-1 text-xs font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md"><Smartphone className="w-3 h-3" /> On</span>
                  ) : (
                    <span className={`inline-flex items-center gap-1 text-xs font-bold px-2 py-0.5 rounded-md ${l.twoFactorRequired ? 'text-amber-700 bg-amber-50' : 'text-slate-500 bg-slate-100'}`}>
                      <ShieldAlert className="w-3 h-3" /> {l.twoFactorRequired ? 'Not set up yet' : 'Off'}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2.5 text-slate-600 whitespace-nowrap">{when(l.lastLoginAt)}</td>
                <td className="px-4 py-2.5">
                  {l.isMe ? (
                    <p className="text-xs text-slate-400 text-right">Use "My sign-in &amp; security"</p>
                  ) : (
                    <div className="flex justify-end flex-wrap gap-1.5">
                      <button type="button" onClick={() => { setNotice(null); setPending({ login: l, action: 'reset-password' }); }} className={`${btn} border-slate-300 text-slate-700 hover:bg-slate-50`}>
                        <KeyRound className="w-3.5 h-3.5" /> Reset password
                      </button>
                      {l.twoFactorEnabled && (
                        <button type="button" onClick={() => { setNotice(null); setPending({ login: l, action: 'reset-2fa' }); }} className={`${btn} border-slate-300 text-slate-700 hover:bg-slate-50`}>
                          <Smartphone className="w-3.5 h-3.5" /> Reset two-step
                        </button>
                      )}
                      <button type="button" onClick={() => { setNotice(null); setPending({ login: l, action: 'sign-out' }); }} className={`${btn} border-slate-300 text-slate-700 hover:bg-slate-50`}>
                        <LogOut className="w-3.5 h-3.5" /> Sign out
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
            {!loading && shown.length === 0 && (
              <tr><td colSpan={5} className="px-4 py-6 text-center text-slate-500">No logins found.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {pending && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4" onClick={() => !busy && setPending(null)}>
          <div className="bg-white rounded-2xl max-w-sm w-full p-5 shadow-2xl space-y-3" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true">
            <h3 className="font-bold text-slate-900">{ACTION_TEXT[pending.action].title}</h3>
            <p className="text-sm text-slate-600">{ACTION_TEXT[pending.action].body(pending.login)}</p>
            <div className="flex gap-2 justify-end pt-1">
              <button type="button" disabled={busy} onClick={() => setPending(null)} className="px-3 py-2 rounded-xl text-sm font-semibold text-slate-500 hover:text-slate-800">Cancel</button>
              <button type="button" disabled={busy} onClick={() => void run()} className="px-3 py-2 rounded-xl text-sm font-semibold text-white bg-rose-600 hover:bg-rose-700 disabled:opacity-50">
                {busy ? 'Please wait…' : ACTION_TEXT[pending.action].button}
              </button>
            </div>
          </div>
        </div>
      )}

      {tempPassword && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-sm w-full p-5 shadow-2xl space-y-3" role="dialog" aria-modal="true">
            <h3 className="font-bold text-slate-900">Temporary password for {tempPassword.username}</h3>
            <p className="font-mono text-xl text-center bg-slate-50 border border-slate-200 rounded-xl py-3 select-all">{tempPassword.password}</p>
            <p className="text-sm text-slate-600">Give it to them in person or by phone call. It is shown only now. They choose their own password when they sign in.</p>
            <div className="flex gap-2 justify-end">
              <button
                type="button"
                onClick={async () => {
                  try { await navigator.clipboard.writeText(tempPassword.password); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* copy not allowed: they can select it */ }
                }}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-semibold border border-slate-300 text-slate-700 hover:bg-slate-50"
              >
                <Copy className="w-4 h-4" /> {copied ? 'Copied' : 'Copy'}
              </button>
              <button type="button" onClick={() => setTempPassword(null)} className="px-3 py-2 rounded-xl text-sm font-semibold text-white bg-[#0E5530] hover:bg-[#0A4225]">Done</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
