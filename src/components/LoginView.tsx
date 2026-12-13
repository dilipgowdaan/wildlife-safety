import { useEffect, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Eye,
  EyeOff,
  Lock,
  Shield,
  User,
  UserPlus,
} from 'lucide-react';
import type { AuthUser } from '../types/wildlife';

const LOGIN_HERO_IMAGE = '/src/assets/images/login_forest_corridor_1797181201989.jpg';

type AuthMode = 'login' | 'register' | 'setup';

interface LoginViewProps {
  onAuthenticated: (token: string, user: AuthUser) => void;
}

export default function LoginView({ onAuthenticated }: LoginViewProps) {
  const [checkingStatus, setCheckingStatus] = useState(true);
  const [needsAdminSetup, setNeedsAdminSetup] = useState(false);
  const [adminUsername, setAdminUsername] = useState('Admin');
  const [configuredViaEnv, setConfiguredViaEnv] = useState(false);
  const [missingUsersTable, setMissingUsersTable] = useState(false);
  const [mode, setMode] = useState<AuthMode>('login');

  const [username, setUsername] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [heroImgFailed, setHeroImgFailed] = useState(false);

  useEffect(() => {
    let active = true;
    fetch('/api/auth/status')
      .then((res) =>
        res.ok
          ? res.json()
          : {
              needsAdminSetup: false,
              adminUsername: 'Admin',
              configuredViaEnv: false,
              supabaseConfigured: false,
              usersTableReady: true,
            }
      )
      .then(
        (data: {
          needsAdminSetup?: boolean;
          adminUsername?: string;
          configuredViaEnv?: boolean;
          supabaseConfigured?: boolean;
          usersTableReady?: boolean;
        }) => {
          if (!active) return;
          const needsSetup = Boolean(data.needsAdminSetup);
          const defaultAdmin = data.adminUsername?.trim() || 'Admin';
          setNeedsAdminSetup(needsSetup);
          setAdminUsername(defaultAdmin);
          setConfiguredViaEnv(Boolean(data.configuredViaEnv));
          setMissingUsersTable(Boolean(data.supabaseConfigured) && data.usersTableReady === false);
          if (needsSetup) {
            setMode('setup');
            setUsername(defaultAdmin);
            setFullName('Lead Ranger Admin');
          }
        }
      )
      .catch(() => {
        if (active) setNeedsAdminSetup(false);
      })
      .finally(() => {
        if (active) setCheckingStatus(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const switchMode = (nextMode: AuthMode) => {
    setMode(nextMode);
    setErrorMsg(null);
    setPassword('');
    setConfirmPassword('');
    if (nextMode === 'setup') {
      setUsername(adminUsername);
      setFullName('Lead Ranger Admin');
    } else if (nextMode === 'register') {
      if (username.toLowerCase() === adminUsername.toLowerCase()) {
        setUsername('');
      }
      if (fullName === 'Lead Ranger Admin') {
        setFullName('');
      }
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const trimmedUsername = username.trim();
    const trimmedFullName = fullName.trim();

    if (!trimmedUsername) {
      setErrorMsg('Please enter your username.');
      return;
    }

    if (mode === 'register' || mode === 'setup') {
      if (!/^[A-Za-z0-9_.-]{3,32}$/.test(trimmedUsername)) {
        setErrorMsg('Username must be 3–32 characters (letters, numbers, dots, hyphens, or underscores).');
        return;
      }
      if (mode === 'register' && trimmedFullName.length < 2) {
        setErrorMsg('Please enter your full name.');
        return;
      }
      if (password.length < 6) {
        setErrorMsg('Choose a password with at least 6 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setErrorMsg('Passwords do not match. Please re-enter to confirm.');
        return;
      }
    } else if (!password) {
      setErrorMsg('Enter your password to sign in.');
      return;
    }

    setSubmitting(true);
    try {
      const endpoint =
        mode === 'setup'
          ? '/api/auth/setup'
          : mode === 'register'
          ? '/api/auth/register'
          : '/api/auth/login';

      const payload =
        mode === 'login'
          ? { username: trimmedUsername, password }
          : {
              username: trimmedUsername,
              full_name: trimmedFullName || (mode === 'setup' ? 'Lead Ranger Admin' : trimmedUsername),
              password,
            };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = (await res.json().catch(() => ({}))) as {
        token?: string;
        user?: AuthUser;
        error?: string;
        needsAdminSetup?: boolean;
      };

      if (!res.ok) {
        if (data.needsAdminSetup) {
          setNeedsAdminSetup(true);
          setMode('setup');
          setUsername(adminUsername);
          setFullName('Lead Ranger Admin');
        }
        setErrorMsg(data.error || 'Authentication failed. Check your details and try again.');
        return;
      }

      if (data.token && data.user) {
        onAuthenticated(data.token, data.user);
      } else {
        setErrorMsg('Server returned an incomplete session response.');
      }
    } catch {
      setErrorMsg('Could not reach the WildGuard authentication server.');
    } finally {
      setSubmitting(false);
    }
  };

  const headingMeta =
    mode === 'setup'
      ? {
          eyebrow: 'First-Time Portal Setup',
          title: 'Initialize Admin Account',
          subtitle:
            'Set your Ranger Administrator password once to unlock full corridor dispatch, AI model testing, and account management.',
          cta: 'Initialize Admin & Enter',
          busy: 'Initializing Admin...',
        }
      : mode === 'register'
      ? {
          eyebrow: 'Civilian & Motorist Registration',
          title: 'Create WildGuard Account',
          subtitle:
            'Register a commuter account to monitor live highway wildlife warnings and GO SLOW zones in real time.',
          cta: 'Create Account',
          busy: 'Creating Account...',
        }
      : {
          eyebrow: 'Corridor Control & Driver Access',
          title: 'Sign in to WildGuard',
          subtitle:
            'Sign in with your Ranger Admin or Civilian account to access live wildlife road safety alerts.',
          cta: 'Sign In',
          busy: 'Signing In...',
        };

  return (
    <div className="min-h-screen bg-[#060B10] text-slate-100 grid grid-cols-1 lg:grid-cols-12">
      {/* Left Visual Showcase Panel (Desktop) */}
      <div className="relative hidden lg:flex lg:col-span-7 flex-col justify-between overflow-hidden border-r border-slate-800/80 bg-[#070E14]">
        {!heroImgFailed ? (
          <img
            src={LOGIN_HERO_IMAGE}
            alt="Misty forest highway corridor at dusk with warm roadside reflector posts"
            referrerPolicy="no-referrer"
            onError={() => setHeroImgFailed(true)}
            className="absolute inset-0 h-full w-full object-cover object-center"
          />
        ) : (
          <div className="absolute inset-0 bg-gradient-to-br from-[#0A1815] via-[#071018] to-[#05090E]" />
        )}

        {/* Measured Contrast Scrim for Crisp Typography */}
        <div className="absolute inset-0 bg-gradient-to-t from-[#060B10] via-[#060B10]/45 to-[#060B10]/55" />
        <div className="absolute inset-0 bg-gradient-to-r from-[#060B10]/40 via-transparent to-[#060B10]/70" />

        {/* Top Brand Mark */}
        <div className="relative z-10 p-10">
          <div className="inline-flex items-center gap-3">
            <span className="h-9 w-9 rounded-lg bg-emerald-500/20 border border-emerald-400/40 backdrop-blur-md flex items-center justify-center">
              <Shield className="h-4.5 w-4.5 text-emerald-300" />
            </span>
            <span className="font-display text-xl font-bold tracking-tight text-slate-50">
              WildGuard
            </span>
          </div>
        </div>

        {/* Bottom Editorial Statement */}
        <div className="relative z-10 p-10 xl:p-12 space-y-5 max-w-2xl">
          <h1 className="font-display text-3xl xl:text-4xl font-bold tracking-tight text-slate-50 leading-tight text-balance">
            Protecting wildlife and motorists across forest highway corridors.
          </h1>
          <p className="text-sm sm:text-base text-slate-300 leading-relaxed max-w-xl">
            Real-time ESP32-CAM visual detection, automated 20-second crossing verification,
            and live roadside warning dispatch for both forest rangers and highway commuters.
          </p>
          <div className="pt-2 flex flex-wrap items-center gap-3 text-xs font-mono text-slate-400">
            <span>Ranger Admin Dispatch</span>
            <span aria-hidden="true">·</span>
            <span>Civilian Road Alerts</span>
            <span aria-hidden="true">·</span>
            <span>Supabase Realtime</span>
          </div>
        </div>
      </div>

      {/* Right Authentication Panel */}
      <div className="lg:col-span-5 flex flex-col justify-between p-6 sm:p-10 xl:p-14">
        {/* Mobile Brand Header */}
        <div className="flex items-center gap-2.5 lg:hidden">
          <span className="h-8 w-8 rounded-lg bg-emerald-500/15 border border-emerald-500/35 flex items-center justify-center">
            <Shield className="h-4 w-4 text-emerald-400" />
          </span>
          <span className="font-display text-lg font-bold tracking-tight text-slate-50">
            WildGuard
          </span>
        </div>

        <div className="my-auto py-8 w-full max-w-md mx-auto space-y-6">
          <div className="space-y-2">
            <p className="text-xs font-mono text-emerald-400">{headingMeta.eyebrow}</p>
            <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-50">
              {headingMeta.title}
            </h2>
            <p className="text-sm text-slate-400 leading-relaxed">{headingMeta.subtitle}</p>
          </div>

          {checkingStatus ? (
            <div className="glass-panel rounded-xl p-6 space-y-4 animate-pulse">
              <div className="h-9 rounded-lg bg-slate-800/60" />
              <div className="h-10 rounded-lg bg-slate-800/60" />
              <div className="h-10 rounded-lg bg-slate-800/60" />
              <div className="h-11 rounded-lg bg-slate-800/70" />
            </div>
          ) : (
            <div className="glass-panel rounded-xl p-6 sm:p-7 space-y-5">
              {/* Segmented Auth Mode Switcher */}
              <div
                role="tablist"
                aria-label="Account access mode"
                className="flex items-center gap-1 p-1 rounded-lg bg-slate-950/90 border border-slate-800/80"
              >
                {needsAdminSetup && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={mode === 'setup'}
                    onClick={() => switchMode('setup')}
                    className={`flex-1 py-2 px-2.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      mode === 'setup'
                        ? 'bg-emerald-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Admin Setup
                  </button>
                )}
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'login'}
                  onClick={() => switchMode('login')}
                  className={`flex-1 py-2 px-2.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                    mode === 'login'
                      ? 'bg-slate-800 text-slate-50'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'register'}
                  onClick={() => switchMode('register')}
                  className={`flex-1 py-2 px-2.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                    mode === 'register'
                      ? 'bg-slate-800 text-slate-50'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Create Account
                </button>
              </div>

              <form onSubmit={handleSubmit} className="space-y-4">
                {/* Full Name (Registration & Admin Setup) */}
                {(mode === 'register' || mode === 'setup') && (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="wildguard-fullname"
                      className="block text-xs font-medium text-slate-300"
                    >
                      Full Name
                    </label>
                    <div className="relative">
                      <UserPlus className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-500" />
                      <input
                        id="wildguard-fullname"
                        type="text"
                        autoComplete="name"
                        required
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                        placeholder={mode === 'setup' ? 'Lead Ranger Admin' : 'e.g. Aarav Kumar'}
                        className="w-full rounded-lg border border-slate-700/80 bg-slate-950/90 pl-10 pr-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                      />
                    </div>
                  </div>
                )}

                {/* Username */}
                <div className="space-y-1.5">
                  <label
                    htmlFor="wildguard-username"
                    className="block text-xs font-medium text-slate-300"
                  >
                    Username
                  </label>
                  <div className="relative">
                    <User className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-500" />
                    <input
                      id="wildguard-username"
                      type="text"
                      autoComplete="username"
                      required
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder={
                        mode === 'register'
                          ? 'Choose a username (e.g. driver_01)'
                          : `Enter username (e.g. ${adminUsername})`
                      }
                      className="w-full rounded-lg border border-slate-700/80 bg-slate-950/90 pl-10 pr-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                  </div>
                </div>

                {/* Password */}
                <div className="space-y-1.5">
                  <label
                    htmlFor="wildguard-password"
                    className="block text-xs font-medium text-slate-300"
                  >
                    {mode === 'setup'
                      ? 'Admin Password'
                      : mode === 'register'
                      ? 'Password'
                      : 'Password'}
                  </label>
                  <div className="relative">
                    <Lock className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-500" />
                    <input
                      id="wildguard-password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={mode === 'login' ? 'Enter password' : 'Minimum 6 characters'}
                      className="w-full rounded-lg border border-slate-700/80 bg-slate-950/90 pl-10 pr-10 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-200 cursor-pointer"
                    >
                      {showPassword ? (
                        <EyeOff className="h-4 w-4" />
                      ) : (
                        <Eye className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Confirm Password (Registration & Admin Setup) */}
                {(mode === 'register' || mode === 'setup') && (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="wildguard-confirm-password"
                      className="block text-xs font-medium text-slate-300"
                    >
                      Confirm Password
                    </label>
                    <div className="relative">
                      <Lock className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-500" />
                      <input
                        id="wildguard-confirm-password"
                        type={showPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        required
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        placeholder="Re-enter password"
                        className="w-full rounded-lg border border-slate-700/80 bg-slate-950/90 pl-10 pr-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                      />
                    </div>
                  </div>
                )}

                {errorMsg && (
                  <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-red-200">
                    <AlertCircle className="h-4 w-4 text-red-400 shrink-0 mt-0.5" />
                    <span>{errorMsg}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-sm font-semibold text-white transition-colors cursor-pointer"
                >
                  <span>{submitting ? headingMeta.busy : headingMeta.cta}</span>
                  <ArrowRight className="h-4 w-4" />
                </button>
              </form>

              {missingUsersTable && (
                <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-[11px] text-amber-200 leading-relaxed">
                  Database table <code className="font-mono text-amber-100">public.app_users</code>{' '}
                  was not found in Supabase yet. Run Section 8 of{' '}
                  <code className="font-mono text-amber-100">supabase/schema.sql</code> in your
                  Supabase SQL Editor so created usernames and accounts persist permanently.
                </div>
              )}

              {mode === 'setup' && !configuredViaEnv && (
                <p className="text-[11px] text-slate-400 leading-relaxed pt-1 border-t border-slate-800/70">
                  Your password is hashed with scrypt before saving. You can also configure{' '}
                  <code className="font-mono text-slate-300">ADMIN_USERNAME</code> and{' '}
                  <code className="font-mono text-slate-300">ADMIN_PASSWORD</code> in Vercel
                  Environment Variables.
                </p>
              )}

              {mode === 'register' && (
                <p className="text-[11px] text-slate-400 leading-relaxed pt-1 border-t border-slate-800/70">
                  Public accounts receive live Civilian / Driver access. Forest Rangers can
                  provision additional Admin accounts from the Team dashboard.
                </p>
              )}
            </div>
          )}
        </div>

        {/* Quiet Footer */}
        <div className="flex items-center justify-between text-xs text-slate-500 pt-4 border-t border-slate-800/70">
          <span>WildGuard Wildlife Road Safety</span>
          <span className="font-mono">Bannerghatta Corridor</span>
        </div>
      </div>
    </div>
  );
}
