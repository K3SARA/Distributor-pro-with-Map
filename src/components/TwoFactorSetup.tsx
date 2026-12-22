import React, { useState } from 'react';
import { Smartphone, AlertCircle, Copy, Check, Download, KeyRound } from 'lucide-react';
import { AccountService, AuthSessionResponse, TwoFactorStart, saveAuthSession, toSessionUser } from '../services/api';
import { User } from '../types';
import { BRAND } from '../config/brand';

interface TwoFactorSetupProps {
  username: string;
  /** Called after the backup codes are saved, with the new session (the old token stops working). */
  onDone: (user: User) => void;
  onCancel?: () => void;
}

const btnPrimary =
  'w-full bg-[#0E5530] hover:bg-[#0A4225] text-white font-bold text-sm py-2.5 rounded-xl transition disabled:opacity-50 shadow-md border border-[#C59B27]/40';
const btnPlain = 'w-full text-sm font-semibold text-slate-500 hover:text-slate-800 py-1.5';

/** Explains, shows the QR code, checks the first code, then shows the backup codes once. */
export const TwoFactorSetup: React.FC<TwoFactorSetupProps> = ({ username, onDone, onCancel }) => {
  const [step, setStep] = useState<'intro' | 'scan' | 'codes'>('intro');
  const [start, setStart] = useState<TwoFactorStart | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState<AuthSessionResponse | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);

  const begin = async () => {
    setBusy(true);
    setError(null);
    try {
      setStart(await AccountService.startTwoFactor());
      setStep('scan');
    } catch (err: any) {
      setError(err.response?.data?.error || 'Could not start. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^\d{6}$/.test(code)) return setError('Type the 6-digit code shown in the app.');
    setBusy(true);
    setError(null);
    try {
      const res = await AccountService.confirmTwoFactor(code);
      // Save the new sign-in now: the old one stopped working when two-step sign-in turned on.
      saveAuthSession(toSessionUser(res));
      setSession(res);
      setBackupCodes(res.backupCodes);
      setStep('codes');
    } catch (err: any) {
      setError(err.response?.data?.error || 'Could not check the code. Try again.');
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  const codesText = () =>
    `${BRAND.name}: backup codes for ${username}\nEach code works once, if you cannot use your phone.\n\n${backupCodes.join('\n')}\n`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(codesText());
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Could not copy. Write the codes down instead.');
    }
  };

  const download = () => {
    const url = URL.createObjectURL(new Blob([codesText()], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `backup-codes-${username}.txt`;
    a.click();
    URL.revokeObjectURL(url);
    setSaved(true);
  };

  const errorBox = error && (
    <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
      <span>{error}</span>
    </div>
  );

  if (step === 'intro') {
    return (
      <div className="space-y-4">
        <div className="flex items-start gap-3 bg-emerald-50 border border-emerald-200 rounded-xl p-3.5">
          <Smartphone className="w-6 h-6 text-[#0E5530] shrink-0 mt-0.5" />
          <div className="text-sm text-slate-700 space-y-1.5">
            <p className="font-bold text-slate-900">Two-step sign-in</p>
            <p>After your password, you will type a 6-digit code from an app on your phone. Someone who learns your password still cannot sign in.</p>
          </div>
        </div>
        <ol className="text-sm text-slate-700 space-y-1.5 list-decimal pl-5">
          <li>On your phone, install <b>Google Authenticator</b> or <b>Microsoft Authenticator</b> (free, from the Play Store or App Store).</li>
          <li>Tap the button below to get your QR code.</li>
        </ol>
        {errorBox}
        <button type="button" onClick={begin} disabled={busy} className={btnPrimary}>
          {busy ? 'Please wait…' : 'I have the app: show my QR code'}
        </button>
        {onCancel && <button type="button" onClick={onCancel} className={btnPlain}>Not now</button>}
      </div>
    );
  }

  if (step === 'scan' && start) {
    return (
      <form onSubmit={confirm} className="space-y-4">
        <ol className="text-sm text-slate-700 space-y-1.5 list-decimal pl-5" start={3}>
          <li>In the app, tap <b>+</b> then <b>Scan a QR code</b>, and point the phone at this code.</li>
          <li>Type the 6-digit code the app shows for <b>{BRAND.name}</b>.</li>
        </ol>
        <div className="flex justify-center">
          <img src={start.qr} alt="QR code for the authenticator app" className="w-48 h-48 rounded-lg border border-slate-200 bg-white p-1" />
        </div>
        <details className="text-xs text-slate-500">
          <summary className="cursor-pointer font-semibold">Cannot scan? Type this key in the app instead</summary>
          <p className="mt-1.5 font-mono text-sm text-slate-800 bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-2 break-all select-all">{start.secret}</p>
          <p className="mt-1">Account: {username}. Type: time-based.</p>
        </details>
        <div>
          <label htmlFor="tfa-code" className="text-xs font-bold text-slate-600 block mb-1">6-digit code from the app</label>
          <input
            id="tfa-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            value={code}
            onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            className="w-full bg-white border border-[#cfd4dc] rounded-lg px-3 py-2.5 text-xl text-center font-mono tracking-[0.4em] text-slate-900 focus:outline-none focus:border-slate-800"
            placeholder="000000"
          />
        </div>
        {errorBox}
        <button type="submit" disabled={busy || code.length !== 6} className={btnPrimary}>
          {busy ? 'Checking…' : 'Turn on two-step sign-in'}
        </button>
        {onCancel && <button type="button" onClick={onCancel} className={btnPlain}>Cancel</button>}
      </form>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 bg-amber-50 border border-amber-200 rounded-xl p-3.5">
        <KeyRound className="w-6 h-6 text-amber-700 shrink-0 mt-0.5" />
        <div className="text-sm text-slate-700 space-y-1">
          <p className="font-bold text-slate-900">Two-step sign-in is on. Save your backup codes.</p>
          <p>If you lose your phone, each code lets you sign in once instead of the app code. They are shown only now.</p>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-1.5 bg-slate-50 border border-slate-200 rounded-xl p-3">
        {backupCodes.map(c => (
          <span key={c} className="font-mono text-sm text-slate-900 text-center py-1">{c}</span>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={download} className="flex items-center justify-center gap-1.5 py-2 rounded-xl border border-slate-300 text-sm font-semibold text-slate-700 hover:bg-slate-50">
          <Download className="w-4 h-4" /> Download
        </button>
        <button type="button" onClick={() => { void copy(); setSaved(true); }} className="flex items-center justify-center gap-1.5 py-2 rounded-xl border border-slate-300 text-sm font-semibold text-slate-700 hover:bg-slate-50">
          {copied ? <Check className="w-4 h-4 text-emerald-600" /> : <Copy className="w-4 h-4" />} {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
        <input type="checkbox" checked={saved} onChange={e => setSaved(e.target.checked)} className="w-4 h-4" />
        I have saved or written down these codes
      </label>
      {errorBox}
      <button type="button" disabled={!saved || !session} onClick={() => session && onDone(toSessionUser(session))} className={btnPrimary}>
        Continue
      </button>
    </div>
  );
};
