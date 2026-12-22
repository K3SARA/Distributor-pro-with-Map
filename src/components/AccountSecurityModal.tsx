import React, { useEffect, useState } from 'react';
import { X, ShieldCheck, ShieldAlert, KeyRound, MonitorSmartphone, AlertCircle, CheckCircle2, History } from 'lucide-react';
import { AccountService, applySession, announceSession } from '../services/api';
import { AccountSecurityInfo } from '../types';
import { TwoFactorSetup } from './TwoFactorSetup';

interface Props {
  onClose: () => void;
}

const SIGN_IN_TEXT: Record<string, string> = {
  LOGIN: 'Signed in',
  LOGIN_FAILED: 'Wrong password typed',
  LOGIN_LOCKED: 'Locked out (too many wrong passwords)',
  LOGIN_2FA_FAILED: 'Wrong two-step code typed',
  RECOVERY_CODE_USED: 'Signed in with a backup code'
};

const inputClass = 'w-full bg-white border border-[#cfd4dc] rounded-lg px-3 py-2 text-sm text-slate-900 focus:outline-none focus:border-slate-800';
const btn = 'px-3 py-2 rounded-xl text-sm font-semibold transition disabled:opacity-50';
const errText = (err: any, fallback: string) => err?.response?.data?.error || fallback;

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Never';

/** "My sign-in & security": two-step sign-in, password, devices and recent sign-ins. */
export const AccountSecurityModal: React.FC<Props> = ({ onClose }) => {
  const [info, setInfo] = useState<AccountSecurityInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [panel, setPanel] = useState<null | 'setup' | 'disable' | 'codes' | 'password'>(null);

  const load = () =>
    AccountService.getSecurity()
      .then(setInfo)
      .catch(err => setLoadError(errText(err, 'Could not load your security settings.')));

  useEffect(() => { void load(); }, []);

  const done = (message: string) => {
    setPanel(null);
    setNotice(message);
    void load();
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="bg-white rounded-2xl max-w-lg w-full max-h-[90vh] overflow-y-auto shadow-2xl border border-slate-200"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-security-title"
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100 sticky top-0 bg-white z-10">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-[#0E5530]" />
            <h2 id="account-security-title" className="font-bold text-slate-900">My sign-in &amp; security</h2>
          </div>
          <button type="button" onClick={onClose} className="p-1 text-slate-400 hover:text-slate-700" aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-5">
          {loadError && <Alert tone="error">{loadError}</Alert>}
          {notice && <Alert tone="ok">{notice}</Alert>}
          {!info && !loadError && <p className="text-sm text-slate-500">Loading…</p>}

          {info && (
            <>
              {/* Two-step sign-in */}
              <section className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-slate-800">Two-step sign-in</h3>
                  <span className={`px-2 py-0.5 rounded-md text-xs font-bold ${info.twoFactorEnabled ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'}`}>
                    {info.twoFactorEnabled ? 'On' : 'Off'}
                  </span>
                </div>
                {info.twoFactorEnabled ? (
                  <>
                    <p className="text-sm text-slate-600">
                      Turned on {when(info.twoFactorEnabledAt)}. Backup codes left: <b>{info.backupCodesLeft}</b>
                      {info.backupCodesLeft <= 3 && ' (make new ones soon)'}.
                    </p>
                    {panel === 'codes' ? (
                      <RenewCodes onDone={() => done('New backup codes made. The old ones no longer work.')} onCancel={() => setPanel(null)} />
                    ) : panel === 'disable' ? (
                      <DisableTwoFactor onDone={() => done('Two-step sign-in is off.')} onCancel={() => setPanel(null)} />
                    ) : (
                      <div className="flex flex-wrap gap-2">
                        <button type="button" className={`${btn} border border-slate-300 text-slate-700 hover:bg-slate-50`} onClick={() => { setNotice(null); setPanel('codes'); }}>
                          New backup codes
                        </button>
                        {!info.twoFactorRequired && (
                          <button type="button" className={`${btn} border border-rose-200 text-rose-700 hover:bg-rose-50`} onClick={() => { setNotice(null); setPanel('disable'); }}>
                            Turn off
                          </button>
                        )}
                      </div>
                    )}
                    {info.twoFactorRequired && <p className="text-xs text-slate-400">Required for your login, so it cannot be turned off. New phone? Ask head office to reset it.</p>}
                  </>
                ) : panel === 'setup' ? (
                  <TwoFactorSetup
                    username={info.username}
                    onDone={user => { announceSession(user); done('Two-step sign-in is on. Other devices were signed out.'); }}
                    onCancel={() => setPanel(null)}
                  />
                ) : (
                  <div className="flex items-start gap-3 bg-amber-50 border border-amber-200 rounded-xl p-3">
                    <ShieldAlert className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
                    <div className="space-y-2">
                      <p className="text-sm text-slate-700">With two-step sign-in, a stolen password alone cannot open your account.</p>
                      <button type="button" className={`${btn} bg-[#0E5530] text-white hover:bg-[#0A4225]`} onClick={() => { setNotice(null); setPanel('setup'); }}>
                        Turn on
                      </button>
                    </div>
                  </div>
                )}
              </section>

              {/* Password */}
              <section className="space-y-3 border-t border-slate-100 pt-4">
                <h3 className="text-sm font-bold text-slate-800 flex items-center gap-1.5"><KeyRound className="w-4 h-4 text-slate-500" /> Password</h3>
                {panel === 'password' ? (
                  <ChangePassword onDone={() => done('Password changed. Other devices were signed out.')} onCancel={() => setPanel(null)} />
                ) : (
                  <button type="button" className={`${btn} border border-slate-300 text-slate-700 hover:bg-slate-50`} onClick={() => { setNotice(null); setPanel('password'); }}>
                    Change my password
                  </button>
                )}
              </section>

              {/* Devices */}
              <section className="space-y-2 border-t border-slate-100 pt-4">
                <h3 className="text-sm font-bold text-slate-800 flex items-center gap-1.5"><MonitorSmartphone className="w-4 h-4 text-slate-500" /> Devices</h3>
                <p className="text-sm text-slate-600">
                  You stay signed in for {info.sessionDays} days on each device. Lost a phone, or left a shared computer signed in?
                </p>
                <SignOutEverywhere onDone={() => done('Signed out on every other device. This one stays signed in.')} />
              </section>

              {/* Recent sign-ins */}
              <section className="space-y-2 border-t border-slate-100 pt-4">
                <h3 className="text-sm font-bold text-slate-800 flex items-center gap-1.5"><History className="w-4 h-4 text-slate-500" /> Recent sign-ins</h3>
                {info.recentSignIns.length === 0 ? (
                  <p className="text-sm text-slate-500">None yet.</p>
                ) : (
                  <ul className="divide-y divide-slate-100 text-sm">
                    {info.recentSignIns.map(s => (
                      <li key={s.id} className="py-1.5 flex items-center justify-between gap-3">
                        <span className={s.action === 'LOGIN' ? 'text-slate-700' : 'text-amber-700 font-semibold'}>{SIGN_IN_TEXT[s.action] || s.action}</span>
                        <span className="text-xs text-slate-400 text-right">{when(s.createdAt)}{s.ip ? ` · ${s.ip}` : ''}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <p className="text-xs text-slate-400">Something you do not recognise? Change your password and sign out everywhere.</p>
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

const Alert: React.FC<{ tone: 'ok' | 'error'; children: React.ReactNode }> = ({ tone, children }) => (
  <div className={`flex items-start gap-2 text-sm rounded-lg px-3 py-2 border ${tone === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-700'}`}>
    {tone === 'ok' ? <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" /> : <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />}
    <span>{children}</span>
  </div>
);

const CodeInput: React.FC<{ value: string; onChange: (v: string) => void; id: string }> = ({ value, onChange, id }) => (
  <input
    id={id}
    inputMode="numeric"
    autoComplete="one-time-code"
    value={value}
    onChange={e => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
    placeholder="6-digit code from the app"
    className={`${inputClass} font-mono tracking-widest`}
  />
);

const Buttons: React.FC<{ busy: boolean; label: string; onCancel: () => void; danger?: boolean }> = ({ busy, label, onCancel, danger }) => (
  <div className="flex gap-2">
    <button type="submit" disabled={busy} className={`${btn} text-white ${danger ? 'bg-rose-600 hover:bg-rose-700' : 'bg-[#0E5530] hover:bg-[#0A4225]'}`}>
      {busy ? 'Please wait…' : label}
    </button>
    <button type="button" onClick={onCancel} className={`${btn} text-slate-500 hover:text-slate-800`}>Cancel</button>
  </div>
);

const RenewCodes: React.FC<{ onDone: () => void; onCancel: () => void }> = ({ onDone, onCancel }) => {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);

  if (codes) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-slate-700 font-semibold">Your new backup codes (shown only now):</p>
        <div className="grid grid-cols-2 gap-1.5 bg-slate-50 border border-slate-200 rounded-xl p-3">
          {codes.map(c => <span key={c} className="font-mono text-sm text-center">{c}</span>)}
        </div>
        <button type="button" onClick={onDone} className={`${btn} bg-[#0E5530] text-white hover:bg-[#0A4225]`}>I have saved them</button>
      </div>
    );
  }
  return (
    <form
      className="space-y-2"
      onSubmit={async e => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          setCodes((await AccountService.renewBackupCodes(code)).backupCodes);
        } catch (err) {
          setError(errText(err, 'Could not make new codes.'));
          setCode('');
        } finally {
          setBusy(false);
        }
      }}
    >
      <label htmlFor="renew-code" className="text-xs font-bold text-slate-600 block">Type the code from your app to make new backup codes</label>
      <CodeInput id="renew-code" value={code} onChange={setCode} />
      {error && <Alert tone="error">{error}</Alert>}
      <Buttons busy={busy} label="Make new codes" onCancel={onCancel} />
    </form>
  );
};

const DisableTwoFactor: React.FC<{ onDone: () => void; onCancel: () => void }> = ({ onDone, onCancel }) => {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="space-y-2"
      onSubmit={async e => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          applySession(await AccountService.disableTwoFactor(password, code));
          onDone();
        } catch (err) {
          setError(errText(err, 'Could not turn it off.'));
        } finally {
          setBusy(false);
        }
      }}
    >
      <input type="password" autoComplete="current-password" placeholder="Your password" value={password} onChange={e => setPassword(e.target.value)} className={inputClass} aria-label="Your password" />
      <CodeInput id="disable-code" value={code} onChange={setCode} />
      {error && <Alert tone="error">{error}</Alert>}
      <Buttons busy={busy} label="Turn off two-step sign-in" onCancel={onCancel} danger />
    </form>
  );
};

const ChangePassword: React.FC<{ onDone: () => void; onCancel: () => void }> = ({ onDone, onCancel }) => {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="space-y-2"
      onSubmit={async e => {
        e.preventDefault();
        if (next.trim().length < 8) return setError('New password must be at least 8 characters.');
        if (next !== confirm) return setError('The new passwords do not match.');
        setBusy(true);
        setError(null);
        try {
          applySession(await AccountService.changePassword(current, next));
          onDone();
        } catch (err) {
          setError(errText(err, 'Could not change the password.'));
        } finally {
          setBusy(false);
        }
      }}
    >
      <input type="password" autoComplete="current-password" placeholder="Current password" value={current} onChange={e => setCurrent(e.target.value)} className={inputClass} aria-label="Current password" />
      <input type="password" autoComplete="new-password" placeholder="New password (8+ characters)" value={next} onChange={e => setNext(e.target.value)} className={inputClass} aria-label="New password" />
      <input type="password" autoComplete="new-password" placeholder="Confirm new password" value={confirm} onChange={e => setConfirm(e.target.value)} className={inputClass} aria-label="Confirm new password" />
      {error && <Alert tone="error">{error}</Alert>}
      <Buttons busy={busy} label="Change password" onCancel={onCancel} />
    </form>
  );
};

const SignOutEverywhere: React.FC<{ onDone: () => void }> = ({ onDone }) => {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!confirming) {
    return (
      <button type="button" onClick={() => setConfirming(true)} className={`${btn} border border-slate-300 text-slate-700 hover:bg-slate-50`}>
        Sign out on all other devices
      </button>
    );
  }
  return (
    <div className="space-y-2">
      <p className="text-sm text-slate-700">Every other phone and computer signed in as you will need to sign in again.</p>
      {error && <Alert tone="error">{error}</Alert>}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy}
          className={`${btn} bg-rose-600 text-white hover:bg-rose-700`}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              applySession(await AccountService.signOutEverywhere());
              setConfirming(false);
              onDone();
            } catch (err) {
              setError(errText(err, 'Could not sign out other devices.'));
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? 'Please wait…' : 'Yes, sign them out'}
        </button>
        <button type="button" onClick={() => setConfirming(false)} className={`${btn} text-slate-500 hover:text-slate-800`}>Cancel</button>
      </div>
    </div>
  );
};
