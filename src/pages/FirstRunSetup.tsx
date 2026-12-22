import React, { useState } from 'react';
import { KeyRound, ShieldCheck, AlertCircle, Eye, EyeOff, LogOut } from 'lucide-react';
import { AuthService, saveAuthSession, toSessionUser } from '../services/api';
import { User } from '../types';
import { TwoFactorSetup } from '../components/TwoFactorSetup';

interface FirstRunSetupProps {
  user: User;
  onComplete: (user: User) => void;
  onLogout: () => void;
}

/**
 * Shown after login while the account still has first-run steps: replacing a default or
 * temporary password, (for admins) choosing the credit-override PIN, then (where required)
 * turning on two-step sign-in. The server refuses every other request until this is done.
 */
export const FirstRunSetup: React.FC<FirstRunSetupProps> = ({ user, onComplete, onLogout }) => {
  const needsPassword = Boolean(user.setup?.changePassword);
  const needsPin = Boolean(user.setup?.setPin);
  const needsTwoFactor = Boolean(user.setup?.twoFactor);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (needsPassword) {
      if (newPassword.trim().length < 8) return setError('New password must be at least 8 characters.');
      if (newPassword !== confirmPassword) return setError('The new passwords do not match.');
    }
    if (needsPin) {
      if (!/^\d{4,8}$/.test(newPin.trim())) return setError('PIN must be 4 to 8 digits.');
      if (newPin !== confirmPin) return setError('The PINs do not match.');
    }

    setSaving(true);
    try {
      const response = await AuthService.completeFirstRun({
        ...(needsPassword ? { currentPassword, newPassword } : {}),
        ...(needsPin ? { newPin: newPin.trim() } : {})
      });
      const updated = toSessionUser(response);
      saveAuthSession(updated);
      onComplete(updated);
    } catch (err: any) {
      setError(err.response?.data?.error || 'Could not save. Check your connection and try again.');
    } finally {
      setSaving(false);
    }
  };

  const page = (children: React.ReactNode) => (
    <div
      className="min-h-screen w-screen flex flex-col justify-center items-center p-4"
      style={{ backgroundImage: 'linear-gradient(rgba(6, 44, 24, 0.9), rgba(3, 30, 16, 0.95))', backgroundColor: '#0E5530' }}
    >
      {children}
    </div>
  );

  // Last step: two-step sign-in (after the password and PIN, which come first).
  if (needsTwoFactor && !needsPassword && !needsPin) {
    return page(
      <div className="w-full max-w-[440px] bg-white rounded-2xl shadow-2xl p-7 sm:p-9 border-t-4 border-[#C59B27] space-y-5">
        <div className="text-center space-y-1.5">
          <div className="mx-auto w-12 h-12 rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center">
            <ShieldCheck className="w-6 h-6 text-[#0E5530]" />
          </div>
          <h1 className="text-xl font-black tracking-tight text-slate-900">Protect your login</h1>
          <p className="text-sm text-slate-500">
            Signed in as <span className="font-bold text-slate-700">{user.username}</span>. Office logins need two-step sign-in. It takes about two minutes.
          </p>
        </div>
        <TwoFactorSetup
          username={user.username}
          onDone={updated => {
            saveAuthSession(updated);
            onComplete(updated);
          }}
        />
        <button
          type="button"
          onClick={onLogout}
          className="w-full flex items-center justify-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800 py-1.5"
        >
          <LogOut className="w-3.5 h-3.5" /> Log out
        </button>
      </div>
    );
  }

  const inputClass =
    'w-full bg-white border border-[#cfd4dc] rounded-lg px-3 py-2.5 text-sm text-slate-900 focus:outline-none focus:border-slate-800 transition';
  const labelClass = 'text-xs font-bold text-slate-600 block mb-1';

  return (
    <div
      className="min-h-screen w-screen flex flex-col justify-center items-center p-4"
      style={{
        backgroundImage: 'linear-gradient(rgba(6, 44, 24, 0.9), rgba(3, 30, 16, 0.95))',
        backgroundColor: '#0E5530'
      }}
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-[420px] bg-white rounded-2xl shadow-2xl p-7 sm:p-9 border-t-4 border-[#C59B27] space-y-5"
      >
        <div className="text-center space-y-1.5">
          <div className="mx-auto w-12 h-12 rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center">
            <ShieldCheck className="w-6 h-6 text-[#0E5530]" />
          </div>
          <h1 className="text-xl font-black tracking-tight text-slate-900">Secure your account</h1>
          <p className="text-xs text-slate-500">
            Signed in as <span className="font-bold text-slate-700">{user.username}</span>.{' '}
            {needsPassword && needsPin
              ? 'Replace your password and set the credit-override PIN to continue.'
              : needsPassword
                ? 'Your password is a default or temporary one. Choose your own to continue.'
                : 'Set the admin credit-override PIN to continue.'}
          </p>
        </div>

        {needsPassword && (
          <fieldset className="space-y-3">
            <legend className="flex items-center gap-1.5 text-xs font-bold text-slate-800 mb-2">
              <KeyRound className="w-3.5 h-3.5 text-[#0E5530]" /> New password
            </legend>
            <div>
              <label className={labelClass} htmlFor="currentPassword">Current password</label>
              <input
                id="currentPassword"
                type={showPasswords ? 'text' : 'password'}
                autoComplete="current-password"
                value={currentPassword}
                onChange={e => setCurrentPassword(e.target.value)}
                required
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass} htmlFor="newPassword">New password (8+ characters)</label>
              <div className="relative">
                <input
                  id="newPassword"
                  type={showPasswords ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={e => setNewPassword(e.target.value)}
                  required
                  minLength={8}
                  className={`${inputClass} pr-10`}
                />
                <button
                  type="button"
                  onClick={() => setShowPasswords(s => !s)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                  title={showPasswords ? 'Hide passwords' : 'Show passwords'}
                >
                  {showPasswords ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>
            <div>
              <label className={labelClass} htmlFor="confirmPassword">Confirm new password</label>
              <input
                id="confirmPassword"
                type={showPasswords ? 'text' : 'password'}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={e => setConfirmPassword(e.target.value)}
                required
                className={inputClass}
              />
            </div>
          </fieldset>
        )}

        {needsPin && (
          <fieldset className="space-y-3">
            <legend className="flex items-center gap-1.5 text-xs font-bold text-slate-800 mb-1">
              <ShieldCheck className="w-3.5 h-3.5 text-[#0E5530]" /> Credit-override PIN
            </legend>
            <p className="text-xs text-slate-500 -mt-1">
              Authorises credit bills for shops past their credit limit. The old default PIN no longer works.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelClass} htmlFor="newPin">New PIN (4–8 digits)</label>
                <input
                  id="newPin"
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  value={newPin}
                  onChange={e => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                  required
                  className={`${inputClass} font-mono tracking-widest`}
                />
              </div>
              <div>
                <label className={labelClass} htmlFor="confirmPin">Confirm PIN</label>
                <input
                  id="confirmPin"
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  value={confirmPin}
                  onChange={e => setConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                  required
                  className={`${inputClass} font-mono tracking-widest`}
                />
              </div>
            </div>
          </fieldset>
        )}

        {error && (
          <div className="flex items-start gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
            <span>{error}</span>
          </div>
        )}

        <div className="space-y-2 pt-1">
          <button
            type="submit"
            disabled={saving}
            className="w-full bg-[#0E5530] hover:bg-[#0A4225] text-white font-bold text-xs tracking-wide py-2.5 rounded-xl transition disabled:opacity-50 shadow-md border border-[#C59B27]/40"
          >
            {saving ? 'Saving…' : 'Save and continue'}
          </button>
          <button
            type="button"
            onClick={onLogout}
            className="w-full flex items-center justify-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800 py-1.5"
          >
            <LogOut className="w-3.5 h-3.5" /> Log out
          </button>
        </div>
      </form>
    </div>
  );
};
