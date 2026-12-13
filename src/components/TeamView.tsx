import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  Check,
  Pencil,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import type { ManagedAccount, TeamMember, UserRole } from '../types/wildlife';
import { DEFAULT_TEAM_MEMBERS } from '../data/teamMembers';

const STORAGE_KEY = 'wildguard_team_members_v1';

const SYSTEM_PILLARS = [
  {
    index: '01',
    title: 'Edge Sensing',
    detail: 'ESP32 DevKit V1 & AI-Thinker ESP32-CAM with PIR + HC-SR04 fusion, I2C LCD, LEDs, and buzzer.',
  },
  {
    index: '02',
    title: 'AI Vision',
    detail: 'Low-latency Gemini Vision species detection with 0–1000 normalized bounding-box projection.',
  },
  {
    index: '03',
    title: 'Realtime Cloud',
    detail: 'Supabase PostgreSQL, wildlife-images storage, 20s re-verification, and 60s GO SLOW lifecycle.',
  },
  {
    index: '04',
    title: 'Dual Dispatch',
    detail: 'Role-aware command dashboard and Expo companion app serving both forest rangers and motorists.',
  },
] as const;

function getInitials(name: string, fallbackIndex: number): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return `0${fallbackIndex + 1}`;
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function loadSavedMembers(): TeamMember[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_TEAM_MEMBERS;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 4) return DEFAULT_TEAM_MEMBERS;
    return parsed.map((item, idx) => {
      const rec = item as Partial<TeamMember>;
      const fallback = DEFAULT_TEAM_MEMBERS[idx];
      return {
        id: fallback.id,
        name: typeof rec.name === 'string' && rec.name.trim() ? rec.name : fallback.name,
        role: typeof rec.role === 'string' ? rec.role : fallback.role,
        identifier: typeof rec.identifier === 'string' ? rec.identifier : fallback.identifier,
        focus: typeof rec.focus === 'string' ? rec.focus : fallback.focus,
      };
    });
  } catch {
    return DEFAULT_TEAM_MEMBERS;
  }
}

interface TeamViewProps {
  isAdmin: boolean;
  authToken: string;
  onSessionExpired: () => void;
}

export default function TeamView({ isAdmin, authToken, onSessionExpired }: TeamViewProps) {
  const [members, setMembers] = useState<TeamMember[]>(() => loadSavedMembers());
  const [drafts, setDrafts] = useState<TeamMember[]>(() => loadSavedMembers());
  const [isEditing, setIsEditing] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  // Admin Account Provisioning State
  const [accounts, setAccounts] = useState<ManagedAccount[]>([]);
  const [loadingAccounts, setLoadingAccounts] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [accountNotice, setAccountNotice] = useState<string | null>(null);

  const [newFullName, setNewFullName] = useState('');
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<UserRole>('CIVILIAN');
  const [creatingAccount, setCreatingAccount] = useState(false);

  useEffect(() => {
    if (!savedNotice) return;
    const timer = window.setTimeout(() => setSavedNotice(false), 2600);
    return () => window.clearTimeout(timer);
  }, [savedNotice]);

  const fetchAccounts = useCallback(async () => {
    if (!isAdmin || !authToken) return;
    setLoadingAccounts(true);
    setAccountError(null);
    try {
      const res = await fetch('/api/auth/users', {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (res.status === 401) {
        onSessionExpired();
        return;
      }
      const data = (await res.json().catch(() => ({}))) as {
        users?: ManagedAccount[];
        error?: string;
      };
      if (!res.ok) {
        setAccountError(data.error || 'Could not load registered accounts.');
        return;
      }
      setAccounts(Array.isArray(data.users) ? data.users : []);
    } catch {
      setAccountError('Unable to reach the user management endpoint.');
    } finally {
      setLoadingAccounts(false);
    }
  }, [isAdmin, authToken, onSessionExpired]);

  useEffect(() => {
    fetchAccounts();
  }, [fetchAccounts]);

  const handleCreateAccount = async (e: FormEvent) => {
    e.preventDefault();
    setAccountError(null);
    setAccountNotice(null);

    const trimmedName = newFullName.trim();
    const trimmedUser = newUsername.trim();
    if (trimmedName.length < 2) {
      setAccountError('Enter the account holder full name.');
      return;
    }
    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(trimmedUser)) {
      setAccountError('Username must be 3–32 characters (letters, numbers, ., _, -).');
      return;
    }
    if (newPassword.length < 6) {
      setAccountError('Password must be at least 6 characters.');
      return;
    }

    setCreatingAccount(true);
    try {
      const res = await fetch('/api/auth/admin/create-user', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          full_name: trimmedName,
          username: trimmedUser,
          password: newPassword,
          role: newRole,
        }),
      });
      if (res.status === 401) {
        onSessionExpired();
        return;
      }
      const data = (await res.json().catch(() => ({}))) as {
        user?: ManagedAccount;
        error?: string;
      };
      if (!res.ok) {
        setAccountError(data.error || 'Failed to create account.');
        return;
      }

      if (data.user) {
        setAccounts((prev) => [data.user!, ...prev]);
        setAccountNotice(
          `Created ${data.user.role === 'ADMIN' ? 'Ranger Admin' : 'Civilian Driver'} account "${data.user.username}".`
        );
      }
      setNewFullName('');
      setNewUsername('');
      setNewPassword('');
      setNewRole('CIVILIAN');
    } catch {
      setAccountError('Network error while creating account.');
    } finally {
      setCreatingAccount(false);
    }
  };

  const startEditing = () => {
    setDrafts(members.map((m) => ({ ...m })));
    setIsEditing(true);
    setSavedNotice(false);
  };

  const handleFieldChange = (
    idx: number,
    field: keyof Omit<TeamMember, 'id'>,
    value: string
  ) => {
    setDrafts((prev) =>
      prev.map((member, i) => (i === idx ? { ...member, [field]: value } : member))
    );
  };

  const handleSave = () => {
    const cleaned = drafts.map((member, idx) => ({
      ...member,
      name: member.name.trim() || DEFAULT_TEAM_MEMBERS[idx].name,
      role: member.role.trim() || DEFAULT_TEAM_MEMBERS[idx].role,
      identifier: member.identifier.trim(),
      focus: member.focus.trim(),
    }));
    setMembers(cleaned);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cleaned));
    } catch {
      // Ignore storage quota issues
    }
    setIsEditing(false);
    setSavedNotice(true);
  };

  const handleReset = () => {
    setMembers(DEFAULT_TEAM_MEMBERS);
    setDrafts(DEFAULT_TEAM_MEMBERS.map((m) => ({ ...m })));
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
    setIsEditing(false);
  };

  const displayedMembers = isEditing ? drafts : members;

  return (
    <div className="space-y-6">
      {/* Page Title & Actions */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-50">
            Project Team
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            WildGuard — IoT-Based Smart Wildlife Road Safety System · Core Engineering Team
          </p>
        </div>

        {isAdmin && (
          <div className="flex items-center gap-2.5 shrink-0">
            {isEditing ? (
              <>
                <button
                  type="button"
                  onClick={handleReset}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-700/80 bg-slate-900/70 hover:bg-slate-800 text-xs font-medium text-slate-300 transition-colors whitespace-nowrap cursor-pointer"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Reset
                </button>
                <button
                  type="button"
                  onClick={() => setIsEditing(false)}
                  className="px-3.5 py-2 rounded-lg border border-slate-700/80 text-xs font-medium text-slate-300 hover:text-white transition-colors whitespace-nowrap cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSave}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white transition-colors whitespace-nowrap cursor-pointer"
                >
                  <Check className="h-3.5 w-3.5" />
                  Save Team
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={startEditing}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-slate-700/80 bg-slate-900/70 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Pencil className="h-3.5 w-3.5 text-emerald-400" />
                Edit Team Names
              </button>
            )}
          </div>
        )}
      </div>

      {savedNotice && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-200">
          Team roster updated. To bake your 4 names permanently into your Vercel deployment, you can also update{' '}
          <code className="font-mono text-emerald-100">src/data/teamMembers.ts</code> before pushing to GitHub.
        </div>
      )}

      {/* 4 Team Member Cards */}
      <section aria-label="Team members" className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {displayedMembers.map((member, idx) => (
          <article key={member.id} className="glass-panel rounded-xl p-6 space-y-4">
            {isEditing ? (
              <div className="space-y-3.5">
                <div className="flex items-center justify-between text-xs font-mono text-slate-400">
                  <span>Member 0{idx + 1}</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="block text-[11px] font-medium text-slate-400">
                      Full Name
                    </label>
                    <input
                      type="text"
                      value={member.name}
                      onChange={(e) => handleFieldChange(idx, 'name', e.target.value)}
                      placeholder={`Member ${idx + 1} Name`}
                      className="w-full rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="block text-[11px] font-medium text-slate-400">
                      USN / Roll ID
                    </label>
                    <input
                      type="text"
                      value={member.identifier}
                      onChange={(e) => handleFieldChange(idx, 'identifier', e.target.value)}
                      placeholder="e.g. 1BG22CS001"
                      className="w-full rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-2 text-sm font-mono text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-slate-400">
                    Role / Specialization
                  </label>
                  <input
                    type="text"
                    value={member.role}
                    onChange={(e) => handleFieldChange(idx, 'role', e.target.value)}
                    placeholder="e.g. Embedded Systems & ESP32 Firmware"
                    className="w-full rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-slate-400">
                    Key Contributions
                  </label>
                  <textarea
                    rows={2}
                    value={member.focus}
                    onChange={(e) => handleFieldChange(idx, 'focus', e.target.value)}
                    className="w-full rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500 resize-none"
                  />
                </div>
              </div>
            ) : (
              <>
                <div className="flex items-start justify-between gap-4">
                  <div className="flex items-center gap-4 min-w-0">
                    <div className="h-12 w-12 rounded-xl bg-emerald-500/12 border border-emerald-500/25 flex items-center justify-center font-display text-base font-bold text-emerald-300 shrink-0">
                      {getInitials(member.name, idx)}
                    </div>
                    <div className="min-w-0">
                      <h2 className="font-display text-lg font-semibold text-slate-50 truncate">
                        {member.name}
                      </h2>
                      <p className="text-xs text-slate-400 mt-0.5 truncate">
                        <span>{member.role}</span>
                        {member.identifier && (
                          <>
                            <span className="mx-1.5 text-slate-600" aria-hidden="true">
                              ·
                            </span>
                            <span className="font-mono text-slate-300">{member.identifier}</span>
                          </>
                        )}
                      </p>
                    </div>
                  </div>
                  <span className="font-mono text-xs tabular-nums text-slate-500 shrink-0">
                    0{idx + 1}
                  </span>
                </div>

                {member.focus && (
                  <p className="text-sm text-slate-300 leading-relaxed pt-3 border-t border-slate-800/70">
                    {member.focus}
                  </p>
                )}
              </>
            )}
          </article>
        ))}
      </section>

      {/* Admin-Only User Accounts & Provisioning */}
      {isAdmin && (
        <section className="glass-panel rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <span className="h-9 w-9 rounded-lg bg-emerald-500/12 border border-emerald-500/25 flex items-center justify-center shrink-0">
                <Users className="h-4 w-4 text-emerald-400" />
              </span>
              <div>
                <h2 className="text-base font-semibold text-slate-50">
                  User Accounts &amp; Role Provisioning
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Manage Web &amp; Mobile App accounts for Ranger Admins and Civilian Drivers
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={fetchAccounts}
              disabled={loadingAccounts}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-700/80 bg-slate-900/70 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors cursor-pointer whitespace-nowrap"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingAccounts ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>

          <div className="p-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Create Account Form (5 cols) */}
            <form
              onSubmit={handleCreateAccount}
              className="lg:col-span-5 rounded-xl border border-slate-800/80 bg-slate-950/60 p-5 space-y-4"
            >
              <div className="flex items-center gap-2">
                <UserPlus className="h-4 w-4 text-emerald-400" />
                <h3 className="text-sm font-semibold text-slate-100">Create New Account</h3>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-300">Full Name</label>
                <input
                  type="text"
                  required
                  value={newFullName}
                  onChange={(e) => setNewFullName(e.target.value)}
                  placeholder="e.g. Forest Ranger Priya"
                  className="w-full rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-300">Username</label>
                  <input
                    type="text"
                    required
                    value={newUsername}
                    onChange={(e) => setNewUsername(e.target.value)}
                    placeholder="ranger_priya"
                    className="w-full rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-2 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-300">Account Role</label>
                  <select
                    value={newRole}
                    onChange={(e) => setNewRole(e.target.value as UserRole)}
                    className="w-full rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-emerald-500"
                  >
                    <option value="CIVILIAN">Civilian / Driver</option>
                    <option value="ADMIN">Admin / Ranger</option>
                  </select>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-300">Password</label>
                <input
                  type="password"
                  required
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Minimum 6 characters"
                  className="w-full rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
                />
              </div>

              {accountError && (
                <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 flex items-start gap-2 text-xs text-red-200">
                  <AlertCircle className="h-4 w-4 text-red-400 shrink-0 mt-0.5" />
                  <span>{accountError}</span>
                </div>
              )}

              {accountNotice && (
                <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
                  {accountNotice}
                </div>
              )}

              <button
                type="submit"
                disabled={creatingAccount}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-xs font-semibold text-white transition-colors cursor-pointer"
              >
                <UserPlus className="h-3.5 w-3.5" />
                {creatingAccount ? 'Creating Account...' : 'Create User Account'}
              </button>
            </form>

            {/* Registered Accounts Directory Table (7 cols) */}
            <div className="lg:col-span-7 rounded-xl border border-slate-800/80 bg-slate-950/40 overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-800/70 flex items-center justify-between text-xs text-slate-400">
                <span className="font-medium text-slate-200">Registered Directory</span>
                <span className="font-mono tabular-nums">{accounts.length} accounts</span>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-800/70 text-[11px] font-medium text-slate-400">
                      <th className="py-2.5 px-4">Username</th>
                      <th className="py-2.5 px-4">Full Name</th>
                      <th className="py-2.5 px-4">Role</th>
                      <th className="py-2.5 px-4 text-right">Created</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 text-xs">
                    {loadingAccounts && accounts.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="py-8 px-4 text-center text-slate-500">
                          Loading accounts...
                        </td>
                      </tr>
                    ) : accounts.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="py-8 px-4 text-center text-slate-500">
                          No stored user accounts found yet.
                        </td>
                      </tr>
                    ) : (
                      accounts.map((acc) => (
                        <tr key={acc.id} className="hover:bg-slate-800/30 transition-colors">
                          <td className="py-2.5 px-4 font-mono text-slate-100 whitespace-nowrap">
                            {acc.username}
                          </td>
                          <td className="py-2.5 px-4 text-slate-300 whitespace-nowrap">
                            {acc.full_name}
                          </td>
                          <td className="py-2.5 px-4 whitespace-nowrap">
                            {acc.role === 'ADMIN' ? (
                              <span className="inline-flex items-center gap-1 font-medium text-emerald-400">
                                <ShieldCheck className="h-3.5 w-3.5" />
                                Admin / Ranger
                              </span>
                            ) : (
                              <span className="text-slate-300">Civilian / Driver</span>
                            )}
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-400 whitespace-nowrap">
                            {new Date(acc.created_at).toLocaleDateString()}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Project Architecture Overview Strip */}
      <section className="glass-panel rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-800/80">
          <h2 className="text-base font-semibold text-slate-50">
            System Scope &amp; Engineering Pillars
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            End-to-end wildlife crossing prevention built for forest highway deployment
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-800/80">
          {SYSTEM_PILLARS.map((pillar) => (
            <div key={pillar.index} className="p-5 space-y-2">
              <p className="font-mono text-xs text-emerald-400">{pillar.index}</p>
              <h3 className="text-sm font-semibold text-slate-100">{pillar.title}</h3>
              <p className="text-xs text-slate-400 leading-relaxed">{pillar.detail}</p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
