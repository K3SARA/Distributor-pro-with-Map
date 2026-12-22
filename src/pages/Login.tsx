import React, { useState } from 'react';
import {
  Lock,
  User as UserIcon,
  AlertCircle,
  Eye,
  EyeOff,
  Server,
  Settings,
  CheckCircle2,
  RefreshCw,
  Wifi,
  WifiOff,
  Smartphone,
  ArrowLeft
} from 'lucide-react';
import {
  AuthService,
  getCalculatedApiBaseUrl,
  getCustomServerUrl,
  setCustomServerUrl,
  testServerUrl,
  DEFAULT_MOBILE_SERVER_URL,
  AUTH_STORAGE_KEY,
  OFFLINE_USER_STORAGE_KEY,
  saveAuthSession,
  toSessionUser,
  isTwoFactorChallenge
} from '../services/api';
import { User } from '../types';
import { BRAND } from '../config/brand';

interface LoginProps {
  onLoginSuccess: (user: User) => void;
}

export const Login: React.FC<LoginProps> = ({ onLoginSuccess }) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Two-step sign-in: set after a correct password, for accounts with an authenticator app.
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [useBackupCode, setUseBackupCode] = useState(false);

  // Server Settings Modal State
  const [showServerModal, setShowServerModal] = useState(false);
  const [serverInputUrl, setServerInputUrl] = useState(() => {
    return getCustomServerUrl() || DEFAULT_MOBILE_SERVER_URL;
  });
  const [testingConnection, setTestingConnection] = useState(false);
  const [connectionTestResult, setConnectionTestResult] = useState<{ success: boolean; message: string } | null>(null);

  // Last user who signed in online on this device (with their token), for offline entry
  const cachedUser: User | null = (() => {
    try {
      const raw = localStorage.getItem(OFFLINE_USER_STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  })();

  const handleTestConnection = async () => {
    setTestingConnection(true);
    setConnectionTestResult(null);
    try {
      const res = await testServerUrl(serverInputUrl);
      setConnectionTestResult(res);
    } catch (e: any) {
      setConnectionTestResult({ success: false, message: e.message || 'Connection failed' });
    } finally {
      setTestingConnection(false);
    }
  };

  const handleSaveServerUrl = () => {
    setCustomServerUrl(serverInputUrl);
    setShowServerModal(false);
    setErrorMessage(null);
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password.trim()) {
      setErrorMessage('Please enter both username and password.');
      return;
    }

    setLoading(true);
    setErrorMessage(null);

    try {
      const response = await AuthService.login({
        username: username.trim(),
        password: password.trim()
      });

      if (isTwoFactorChallenge(response)) {
        setChallenge(response.challenge);
        setCode('');
        setUseBackupCode(false);
        return;
      }
      const user = toSessionUser(response);
      saveAuthSession(user);
      onLoginSuccess(user);
    } catch (err: any) {
      console.error('Login failure:', err);
      const isNetError = !err.response || err.code === 'ERR_NETWORK' || err.message?.toLowerCase().includes('network');
      if (isNetError) {
        const cleanUser = username.trim().toLowerCase();

        // Offline: allow the last user who signed in online on this device
        if (cachedUser && cachedUser.username.toLowerCase() === cleanUser) {
          localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(cachedUser));
          onLoginSuccess(cachedUser);
          return;
        }

        setErrorMessage(
          cachedUser
            ? `Server offline. You can tap "Work in Offline Mode" below to bill without internet, or check Wi-Fi/Server Settings.`
            : 'Server offline. Sign in once while connected before using offline mode on this device. Check Wi-Fi/Server Settings.'
        );
      } else {
        setErrorMessage(
          err.response?.data?.error || 'Invalid credentials. Please verify username and password.'
        );
      }
    } finally {
      setLoading(false);
    }
  };

  const handleCodeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!challenge) return;
    const clean = useBackupCode ? code.trim() : code.replace(/\D/g, '');
    if (!useBackupCode && clean.length !== 6) return setErrorMessage('Type the 6-digit code from the app.');
    if (useBackupCode && clean.replace(/[^a-z0-9]/gi, '').length < 10) return setErrorMessage('Type the whole backup code, for example abcd-efgh-jk.');
    setLoading(true);
    setErrorMessage(null);
    try {
      const response = await AuthService.loginTwoFactor(challenge, clean);
      const user = toSessionUser(response);
      saveAuthSession(user);
      onLoginSuccess(user);
    } catch (err: any) {
      if (err.response?.data?.code === 'CHALLENGE_EXPIRED') {
        setChallenge(null);
        setPassword('');
      }
      setCode('');
      setErrorMessage(err.response?.data?.error || 'Could not check the code. Check your connection and try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="min-h-screen w-screen flex flex-col justify-center items-center relative overflow-hidden select-none bg-cover bg-center bg-no-repeat p-4"
      style={{
        backgroundImage: 'radial-gradient(ellipse at top, #136B3D 0%, #0A4225 45%, #031E10 100%)',
        backgroundColor: '#0A4225'
      }}
    >
      {/* Top Left Brand Badge */}
      <div className="absolute top-6 left-6 sm:top-8 sm:left-10 z-20 flex items-center gap-3 bg-white/10 backdrop-blur-md px-3.5 py-2 rounded-2xl border border-white/15">
        <img
          src={BRAND.emblem}
          alt={BRAND.name}
          className="h-8 sm:h-9 w-auto object-contain rounded-lg drop-shadow-xs select-none"
        />
        <div className="hidden sm:block">
          <span className="text-white font-bold text-xs tracking-tight block">{BRAND.name}</span>
          <span className="text-amber-300 text-xs font-medium block">Hambanthota, Sri Lanka</span>
        </div>
      </div>

      {/* Hyper-Minimal Container (Blue & Gold Accents) */}
      <div className="w-full max-w-[390px] sm:max-w-[420px] bg-white rounded-2xl shadow-2xl p-7 sm:p-10 relative z-10 border-t-4 border-[#C59B27]">
        {/* Wasthra Ceylon logo (lions, emblem, wordmark and tagline) */}
        <div className="mb-5 -mx-1 rounded-xl overflow-hidden shadow-md border border-[#C59B27]/50 bg-[#0A4225]">
          <img
            src={BRAND.logoFull}
            alt={`${BRAND.name}: ${BRAND.tagline}`}
            className="w-full h-auto block select-none"
          />
        </div>
        <h1 className="sr-only">{BRAND.name}</h1>


        {/* Error Alert */}
        {errorMessage && (
          <div className="mb-5 p-3 bg-rose-50 border border-rose-200 rounded text-rose-700 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-500" />
            <span>{errorMessage}</span>
          </div>
        )}

        {challenge ? (
          <form onSubmit={handleCodeSubmit} className="space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-center shrink-0">
                <Smartphone className="w-5 h-5 text-[#0E5530]" />
              </div>
              <div>
                <p className="text-sm font-bold text-slate-900">Two-step sign-in</p>
                <p className="text-sm text-slate-500">
                  {useBackupCode
                    ? 'Type one of the backup codes you saved. Each code works once.'
                    : `Open your authenticator app and type the 6-digit code for ${BRAND.name}.`}
                </p>
              </div>
            </div>
            <input
              key={useBackupCode ? 'backup' : 'app'}
              autoFocus
              inputMode={useBackupCode ? 'text' : 'numeric'}
              autoComplete="one-time-code"
              autoCapitalize="none"
              value={code}
              onChange={e => setCode(useBackupCode ? e.target.value.slice(0, 20) : e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder={useBackupCode ? 'abcd-efgh-jk' : '000000'}
              aria-label={useBackupCode ? 'Backup code' : '6-digit code'}
              className="w-full bg-white border border-[#cfd4dc] rounded-lg px-3 py-3 text-xl text-center font-mono tracking-[0.3em] text-slate-900 focus:outline-none focus:border-slate-800"
            />
            <button
              type="submit"
              disabled={loading}
              className="w-full bg-[#0E5530] hover:bg-[#0A4225] text-white font-bold text-sm py-2.5 rounded-xl transition disabled:opacity-50 shadow-md border border-[#C59B27]/40"
            >
              {loading ? 'Checking…' : 'Sign in'}
            </button>
            <div className="flex items-center justify-between text-sm">
              <button
                type="button"
                onClick={() => { setChallenge(null); setPassword(''); setErrorMessage(null); }}
                className="flex items-center gap-1 text-slate-500 hover:text-slate-800 font-semibold"
              >
                <ArrowLeft className="w-4 h-4" /> Back
              </button>
              <button
                type="button"
                onClick={() => { setUseBackupCode(b => !b); setCode(''); setErrorMessage(null); }}
                className="text-blue-700 hover:text-blue-900 font-semibold underline"
              >
                {useBackupCode ? 'Use the app code' : 'Lost your phone? Use a backup code'}
              </button>
            </div>
            <p className="text-xs text-slate-400">No phone and no backup codes? Ask your branch admin or head office to reset two-step sign-in for you.</p>
          </form>
        ) : (
        <form onSubmit={handleLoginSubmit} className="space-y-4">
          {/* Username */}
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-700">
              <UserIcon className="w-4 h-4 stroke-[2]" />
            </div>
            <input
              type="text"
              autoCapitalize="none"
              autoCorrect="off"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Username"
              required
              className="w-full bg-white border border-[#cfd4dc] rounded-xs pl-10 pr-4 py-2.5 text-xs sm:text-sm text-slate-900 placeholder:italic placeholder-[#94a3b8] focus:outline-none focus:border-slate-800 transition"
            />
          </div>

          {/* Password */}
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-700">
              <Lock className="w-4 h-4 stroke-[2]" />
            </div>
            <input
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Password"
              required
              className="w-full bg-white border border-[#cfd4dc] rounded-xs pl-10 pr-10 py-2.5 text-xs sm:text-sm text-slate-900 placeholder:italic placeholder-[#94a3b8] focus:outline-none focus:border-slate-800 transition"
            />
            <button
              type="button"
              onClick={() => setShowPassword(!showPassword)}
              className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400 hover:text-slate-600 transition"
              tabIndex={-1}
            >
              {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>

          {/* Remember Me & Help */}
          <div className="flex items-center justify-between text-xs sm:text-xs text-slate-400 pt-0.5">
            <label className="flex items-center gap-1.5 cursor-pointer hover:text-slate-600 select-none">
              <input
                type="checkbox"
                checked={rememberMe}
                onChange={(e) => setRememberMe(e.target.checked)}
                className="w-3.5 h-3.5 rounded-xs border-slate-300 text-black focus:ring-0 cursor-pointer"
              />
              <span>Remember Me</span>
            </label>
          </div>

          {/* Log in Button */}
          <div className="pt-3 text-center">
            <button
              type="submit"
              disabled={loading}
              className="w-full bg-[#0E5530] hover:bg-[#0A4225] text-white font-bold text-xs tracking-wide py-2.5 px-8 rounded-xl transition disabled:opacity-50 cursor-pointer shadow-md shadow-[#0E5530]/25 border border-[#C59B27]/40 hover:border-[#C59B27] active:scale-[0.98]"
            >
              {loading ? 'Authenticating...' : `Log in to ${BRAND.name}`}
            </button>
          </div>

          {/* Offline entry for the last user who signed in online on this device */}
          {cachedUser && (
          <div className="pt-2">
            <button
              type="button"
              onClick={() => {
                localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(cachedUser));
                onLoginSuccess(cachedUser);
              }}
              className="w-full py-2.5 px-3 bg-gradient-to-r from-amber-50 via-amber-100/70 to-amber-50 hover:from-amber-100 hover:to-amber-200 border border-amber-300 text-amber-900 rounded-xl text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer shadow-2xs active:scale-98"
              title="Work completely offline without any internet connection"
            >
              <WifiOff className="w-3.5 h-3.5 text-amber-700 shrink-0" />
              <span>
                {`Enter Offline Mode (${cachedUser.fullName || cachedUser.username})`}
              </span>
            </button>
          </div>
          )}

          {/* Server Connection Bar */}
          <div className="pt-2 flex items-center justify-between text-xs text-slate-500 border-t border-slate-100">
            <span className="flex items-center gap-1 truncate mr-1">
              <Server className="w-3.5 h-3.5 text-blue-600 shrink-0" />
              <span className="font-mono text-slate-700 font-bold truncate">
                {getCustomServerUrl() || DEFAULT_MOBILE_SERVER_URL}
              </span>
            </span>
            <button
              type="button"
              onClick={() => {
                setServerInputUrl(getCustomServerUrl() || DEFAULT_MOBILE_SERVER_URL);
                setConnectionTestResult(null);
                setShowServerModal(true);
              }}
              className="text-blue-600 hover:text-blue-800 font-bold underline shrink-0 cursor-pointer"
            >
              Change
            </button>
          </div>

          {/* Subtext */}
          <div className="text-center pt-1">
            <span className="text-xs text-slate-400 hover:text-slate-600 transition cursor-default">
              {BRAND.name} Distribution Console
            </span>
          </div>

        </form>
        )}
      </div>

      {/* Business Details in bottom bar */}
      <div className="absolute bottom-4 text-center text-xs text-slate-300 font-mono z-10 px-4">
        {BRAND.legalName} &bull; {BRAND.address} &bull; Tel: {BRAND.phone}
      </div>

      {/* Server Settings Modal */}
      {showServerModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-sm w-full p-5 shadow-2xl border border-slate-200 space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <Server className="w-5 h-5 text-blue-600" />
                <h3 className="font-bold text-sm text-slate-900">Backend Server Settings</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowServerModal(false)}
                className="text-slate-400 hover:text-slate-600 text-lg leading-none p-1 cursor-pointer"
              >
                &times;
              </button>
            </div>

            <p className="text-xs text-slate-600 leading-relaxed">
              Enter the backend server address (e.g. local Wi-Fi IP or Railway URL) that this mobile app connects to:
            </p>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">
                Server Base URL
              </label>
              <input
                type="text"
                value={serverInputUrl}
                onChange={(e) => setServerInputUrl(e.target.value)}
                placeholder={DEFAULT_MOBILE_SERVER_URL}
                className="w-full text-xs font-mono bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-blue-600 focus:bg-white"
              />
            </div>

            {/* Quick preset buttons */}
            <div className="space-y-1">
              <span className="text-xs text-slate-400 font-semibold">Presets:</span>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setServerInputUrl(DEFAULT_MOBILE_SERVER_URL)}
                  className="text-xs px-2 py-1 bg-slate-100 hover:bg-slate-200 rounded font-mono text-slate-700 cursor-pointer"
                >
                  Live server ({DEFAULT_MOBILE_SERVER_URL.replace(/^https:\/\//, '')})
                </button>
              </div>
            </div>

            {/* Test result message */}
            {connectionTestResult && (
              <div
                className={`p-2.5 rounded-lg text-xs flex items-center gap-2 ${
                  connectionTestResult.success
                    ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                    : 'bg-rose-50 text-rose-800 border border-rose-200'
                }`}
              >
                {connectionTestResult.success ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                )}
                <span className="leading-tight">{connectionTestResult.message}</span>
              </div>
            )}

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={handleTestConnection}
                disabled={testingConnection}
                className="flex-1 py-2 px-3 bg-slate-100 hover:bg-slate-200 active:bg-slate-300 text-slate-800 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${testingConnection ? 'animate-spin' : ''}`} />
                <span>{testingConnection ? 'Testing...' : 'Test Connection'}</span>
              </button>

              <button
                type="button"
                onClick={handleSaveServerUrl}
                className="flex-1 py-2 px-3 bg-blue-600 hover:bg-blue-700 active:bg-blue-800 text-white rounded-xl text-xs font-bold transition shadow-sm cursor-pointer"
              >
                Save &amp; Apply
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
