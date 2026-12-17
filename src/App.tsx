import { useCallback, useEffect, useRef, useState } from 'react';
import { LogOut, Menu, RefreshCw, Shield, X } from 'lucide-react';
import type {
  ActiveView,
  AuthUser,
  HealthResponse,
  SensorNode,
  WildlifeAlert,
} from './types/wildlife';
import { apiUrl, isSupabaseBrowserConfigured, supabase } from './lib/supabase';
import { playWildlifeAlarmChime } from './lib/audio';
import LoginView from './components/LoginView';
import LiveOperationsView from './components/LiveOperationsView';
import ModelTestLabView from './components/ModelTestLabView';
import AnalyticsLogsView from './components/AnalyticsLogsView';
import NodeSettingsLiveCamView from './components/NodeSettingsLiveCamView';
import TeamView from './components/TeamView';

const AUTH_STORAGE_KEY = 'wildguard_auth_session_v1';

interface PersistedAuthSession {
  token: string;
  user: AuthUser;
}

function loadPersistedSession(): PersistedAuthSession | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedAuthSession>;
    if (
      parsed &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 10 &&
      parsed.user &&
      typeof parsed.user.username === 'string'
    ) {
      return {
        token: parsed.token,
        user: {
          id: String(parsed.user.id || 'user'),
          username: String(parsed.user.username),
          name: String(parsed.user.name || parsed.user.username),
          role: parsed.user.role === 'ADMIN' ? 'ADMIN' : 'CIVILIAN',
        },
      };
    }
  } catch {
    // Ignore storage read errors (e.g. private browsing restrictions)
  }
  return null;
}

function savePersistedSession(session: PersistedAuthSession | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!session) {
      window.localStorage.removeItem(AUTH_STORAGE_KEY);
    } else {
      window.localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session));
    }
  } catch {
    // Ignore storage write errors
  }
}

const NAV_ITEMS: Array<{
  id: ActiveView;
  label: string;
}> = [
  { id: 'operations', label: 'Live Operations' },
  { id: 'test-lab', label: 'AI Test Lab' },
  { id: 'analytics', label: 'Analytics & Logs' },
  { id: 'node-cam', label: 'Node Settings & Live Cam' },
  { id: 'team', label: 'Team' },
];

export default function App() {
  // Hydrate persisted session synchronously from localStorage so mobile "Desktop Site" reloads never drop login
  const [initialSession] = useState<PersistedAuthSession | null>(() => loadPersistedSession());
  const [authToken, setAuthToken] = useState<string | null>(() => initialSession?.token ?? null);
  const [authUser, setAuthUser] = useState<AuthUser | null>(() => initialSession?.user ?? null);

  const [activeView, setActiveView] = useState<ActiveView>('operations');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [nodes, setNodes] = useState<SensorNode[]>([]);
  const [alerts, setAlerts] = useState<WildlifeAlert[]>([]);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);

  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;

  const authTokenRef = useRef(authToken);
  authTokenRef.current = authToken;

  const handleSignOut = useCallback(() => {
    savePersistedSession(null);
    setAuthToken(null);
    setAuthUser(null);
    setActiveView('operations');
    setMobileMenuOpen(false);
  }, []);

  // Verify hydrated session token in background so expired tokens cleanly sign out
  useEffect(() => {
    if (!authToken) return;
    let cancelled = false;
    fetch(apiUrl('/api/auth/verify'), {
      headers: { Authorization: `Bearer ${authToken}` },
    })
      .then((res) => {
        if (cancelled) return;
        if (res.status === 401) {
          handleSignOut();
          return null;
        }
        return res.ok ? res.json() : null;
      })
      .then((data) => {
        if (cancelled || !data?.user) return;
        const verifiedUser = data.user as AuthUser;
        setAuthUser(verifiedUser);
        savePersistedSession({ token: authToken, user: verifiedUser });
      })
      .catch(() => {
        // Keep cached session on transient offline reload
      });
    return () => {
      cancelled = true;
    };
  }, [authToken, handleSignOut]);

  const authHeaders = useCallback((): Record<string, string> => {
    const token = authTokenRef.current;
    return token ? { Authorization: `Bearer ${token}` } : {};
  }, []);

  const fetchAllData = useCallback(async (isManualRefresh = false) => {
    if (!authTokenRef.current) return;
    if (isManualRefresh) setRefreshing(true);
    try {
      fetch(apiUrl('/api/health'))
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data) setHealth(data as HealthResponse);
        })
        .catch(() => {});

      // Always fetch nodes via /api/nodes so server-side 130s fail-safe dead-node detection executes
      const nodesPromise = fetch(apiUrl('/api/nodes'))
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null);

      if (isSupabaseBrowserConfigured && supabase) {
        const [nodesApiData, alertsRes] = await Promise.all([
          nodesPromise,
          supabase
            .from('alerts')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(200),
        ]);

        if (nodesApiData && Array.isArray(nodesApiData.nodes)) {
          setNodes(nodesApiData.nodes as SensorNode[]);
        } else {
          const fallbackNodes = await supabase
            .from('nodes')
            .select(
              'id, name, latitude, longitude, battery_voltage, status, last_seen, wifi_rssi, flash_enabled, live_stream_enabled, latest_frame_at, road_state, active_species, state_command_seq, override_enabled, override_green, override_white, override_red, override_buzzer, override_lcd_enabled, override_lcd_line1, override_lcd_line2, lcd_scroll_speed_ms, stream_profile'
            )
            .order('id', { ascending: true });
          if (!fallbackNodes.error && fallbackNodes.data) {
            setNodes(fallbackNodes.data as SensorNode[]);
          }
        }

        if (!alertsRes.error && alertsRes.data) {
          setAlerts(alertsRes.data as WildlifeAlert[]);
        }
      } else {
        const [nodesApiData, alertsResp] = await Promise.all([
          nodesPromise,
          fetch(apiUrl('/api/alerts')),
        ]);
        if (nodesApiData && Array.isArray(nodesApiData.nodes)) {
          setNodes(nodesApiData.nodes as SensorNode[]);
        }
        if (alertsResp.ok) {
          const data = await alertsResp.json();
          setAlerts((data.alerts || []) as WildlifeAlert[]);
        }
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  // Fetch + subscribe to Realtime/SSE only after sign-in
  useEffect(() => {
    if (!authToken) return;
    setLoading(true);
    fetchAllData();

    const nodePollTimer = window.setInterval(() => {
      fetch(apiUrl('/api/nodes'))
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data && Array.isArray(data.nodes)) {
            setNodes(data.nodes as SensorNode[]);
          }
        })
        .catch(() => {});
    }, 30_000);

    if (isSupabaseBrowserConfigured && supabase) {
      const client = supabase;
      const channel = client
        .channel('wildguard-dashboard-realtime')
        .on(
          'postgres_changes',
          { event: 'INSERT', schema: 'public', table: 'alerts' },
          (payload) => {
            const incoming = payload.new as WildlifeAlert;
            setAlerts((prev) => {
              if (prev.some((a) => a.id === incoming.id)) return prev;
              return [incoming, ...prev];
            });
            if (incoming.status === 'ACTIVE' && soundEnabledRef.current) {
              playWildlifeAlarmChime();
            }
          }
        )
        .on(
          'postgres_changes',
          { event: 'UPDATE', schema: 'public', table: 'alerts' },
          (payload) => {
            const updated = payload.new as WildlifeAlert;
            setAlerts((prev) =>
              prev.map((a) => (a.id === updated.id ? updated : a))
            );
          }
        )
        .on(
          'postgres_changes',
          { event: 'DELETE', schema: 'public', table: 'alerts' },
          (payload) => {
            const deletedId = String((payload.old as { id?: string })?.id || '');
            if (deletedId) {
              setAlerts((prev) => prev.filter((a) => a.id !== deletedId));
            }
          }
        )
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'nodes' },
          () => {
            fetchAllData();
          }
        )
        .subscribe();

      return () => {
        window.clearInterval(nodePollTimer);
        client.removeChannel(channel);
      };
    }

    const eventSource = new EventSource(apiUrl('/api/events'));
    const onInserted = (event: MessageEvent) => {
      try {
        const incoming = JSON.parse(event.data) as WildlifeAlert;
        setAlerts((prev) => {
          if (prev.some((a) => a.id === incoming.id)) return prev;
          return [incoming, ...prev];
        });
        if (incoming.status === 'ACTIVE' && soundEnabledRef.current) {
          playWildlifeAlarmChime();
        }
        fetchAllData();
      } catch {
        // Ignore malformed event payloads
      }
    };

    const onUpdated = (event: MessageEvent) => {
      try {
        const updated = JSON.parse(event.data) as WildlifeAlert;
        setAlerts((prev) =>
          prev.map((a) => (a.id === updated.id ? updated : a))
        );
      } catch {
        // Ignore malformed event payloads
      }
    };

    const onDeleted = (event: MessageEvent) => {
      try {
        const payload = JSON.parse(event.data) as { id?: string };
        if (payload.id) {
          setAlerts((prev) => prev.filter((a) => a.id !== payload.id));
        }
      } catch {
        // Ignore malformed event payloads
      }
    };

    const onBulkDeleted = (event: MessageEvent) => {
      try {
        const payload = JSON.parse(event.data) as { ids?: string[] };
        if (Array.isArray(payload.ids) && payload.ids.length > 0) {
          const removedSet = new Set(payload.ids);
          setAlerts((prev) => prev.filter((a) => !removedSet.has(a.id)));
        }
      } catch {
        // Ignore malformed event payloads
      }
    };

    const onNodeSettingsUpdated = () => {
      fetchAllData();
    };

    eventSource.addEventListener('alert_inserted', onInserted);
    eventSource.addEventListener('alert_updated', onUpdated);
    eventSource.addEventListener('alert_deleted', onDeleted);
    eventSource.addEventListener('alerts_bulk_deleted', onBulkDeleted);
    eventSource.addEventListener('node_settings_updated', onNodeSettingsUpdated);

    return () => {
      window.clearInterval(nodePollTimer);
      eventSource.removeEventListener('alert_inserted', onInserted);
      eventSource.removeEventListener('alert_updated', onUpdated);
      eventSource.removeEventListener('alert_deleted', onDeleted);
      eventSource.removeEventListener('alerts_bulk_deleted', onBulkDeleted);
      eventSource.removeEventListener('node_settings_updated', onNodeSettingsUpdated);
      eventSource.close();
    };
  }, [authToken, fetchAllData]);

  // Always route alert acknowledgement through backend so nodes.road_state & state_command_seq sync to ESP32 hardware
  const handleAcknowledgeAlert = useCallback(
    async (alertId: string) => {
      const res = await fetch(
        apiUrl(`/api/alerts/${encodeURIComponent(alertId)}/acknowledge`),
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ status: 'CLEARED' }),
        }
      );
      if (res.status === 401) {
        handleSignOut();
        return;
      }
      if (res.ok) {
        setAlerts((prev) =>
          prev.map((a) =>
            a.id === alertId ? { ...a, status: 'CLEARED', caution_until: null } : a
          )
        );
        await fetchAllData();
      }
    },
    [authHeaders, fetchAllData, handleSignOut]
  );

  // Admin-only: force clear all open alerts for a node & push road_state = SAFE immediately
  const handleAdminClearNode = useCallback(
    async (nodeId: string) => {
      const res = await fetch(
        apiUrl(`/api/nodes/${encodeURIComponent(nodeId)}/admin-clear`),
        {
          method: 'POST',
          headers: authHeaders(),
        }
      );
      if (res.status === 401) {
        handleSignOut();
        return;
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Failed to force clear ${nodeId}.`);
      }
      setAlerts((prev) =>
        prev.map((a) =>
          a.node_id === nodeId && (a.status === 'ACTIVE' || a.status === 'CAUTION')
            ? { ...a, status: 'CLEARED', caution_until: null }
            : a
        )
      );
      await fetchAllData();
    },
    [authHeaders, fetchAllData, handleSignOut]
  );

  // Safety net: auto-clear any CAUTION alert whose 60s countdown has elapsed (Admin sessions only)
  const isAdmin = authUser?.role === 'ADMIN';
  const autoClearingIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!authToken || !isAdmin) return;
    const cautionAlerts = alerts.filter((a) => a.status === 'CAUTION');
    if (cautionAlerts.length === 0) return;

    const checkExpiredCaution = () => {
      const now = Date.now();
      for (const item of cautionAlerts) {
        if (autoClearingIdsRef.current.has(item.id)) continue;
        const expiryMs = item.caution_until
          ? new Date(item.caution_until).getTime()
          : new Date(item.last_verified_at || item.created_at).getTime() + 60_000;
        if (Number.isFinite(expiryMs) && now >= expiryMs) {
          autoClearingIdsRef.current.add(item.id);
          handleAcknowledgeAlert(item.id).finally(() => {
            autoClearingIdsRef.current.delete(item.id);
          });
        }
      }
    };

    checkExpiredCaution();
    const timer = window.setInterval(checkExpiredCaution, 1000);
    return () => window.clearInterval(timer);
  }, [authToken, isAdmin, alerts, handleAcknowledgeAlert]);

  // Always routes through backend so BOTH the Supabase DB row, Storage photo, and node road_state update
  const handleDeleteAlert = useCallback(
    async (alertId: string) => {
      const res = await fetch(apiUrl(`/api/alerts/${encodeURIComponent(alertId)}`), {
        method: 'DELETE',
        headers: authHeaders(),
      });
      if (res.status === 401) {
        handleSignOut();
        throw new Error('Session expired. Please sign in again.');
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Failed to delete alert.');
      }
      setAlerts((prev) => prev.filter((a) => a.id !== alertId));
      await fetchAllData();
    },
    [authHeaders, fetchAllData, handleSignOut]
  );

  const handleBulkDeleteAlerts = useCallback(
    async (payload: { ids?: string[]; scope?: 'cleared' | 'all' }) => {
      const res = await fetch(apiUrl('/api/alerts/bulk-delete'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        handleSignOut();
        throw new Error('Session expired. Please sign in again.');
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Failed to delete selected history.');
      }
      const data = (await res.json()) as {
        deleted_count: number;
        storage_deleted_count: number;
        ids: string[];
      };
      const removed = new Set(data.ids || []);
      setAlerts((prev) => prev.filter((a) => !removed.has(a.id)));
      await fetchAllData();
      return data;
    },
    [authHeaders, fetchAllData, handleSignOut]
  );

  // Render full-screen aesthetic login page before accessing the dashboard
  if (!authToken || !authUser) {
    return (
      <LoginView
        onAuthenticated={(token, user) => {
          savePersistedSession({ token, user });
          setAuthToken(token);
          setAuthUser(user);
          setActiveView('operations');
        }}
      />
    );
  }

  const visibleNavItems = isAdmin
    ? NAV_ITEMS
    : NAV_ITEMS.filter(
        (item) => item.id === 'operations' || item.id === 'analytics' || item.id === 'team'
      );

  const activeAlertCount = alerts.filter((a) => a.status === 'ACTIVE').length;
  const cautionAlertCount = alerts.filter((a) => a.status === 'CAUTION').length;
  const liveAttentionCount = activeAlertCount + cautionAlertCount;

  return (
    <div className="min-h-screen text-slate-100 flex flex-col">
      {/* Clean 3-Zone Top Header Bar — Desktop Top Nav + Mobile Hamburger Menu */}
      <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-[#060B10]/95 backdrop-blur-md">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-3 md:gap-6">
          {/* Zone 1: Single-line Brand Wordmark */}
          <button
            type="button"
            onClick={() => {
              setActiveView('operations');
              setMobileMenuOpen(false);
            }}
            className="inline-flex items-center gap-2.5 text-left whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded-md"
          >
            <span className="h-8 w-8 rounded-lg bg-emerald-500/15 border border-emerald-500/35 flex items-center justify-center">
              <Shield className="h-4 w-4 text-emerald-400" />
            </span>
            <span className="font-display text-lg font-bold tracking-tight text-slate-50">
              WildGuard
            </span>
          </button>

          {/* Zone 2: Primary Navigation Links (Desktop md+) */}
          <nav
            aria-label="Primary navigation"
            className="hidden md:flex items-center gap-5 lg:gap-6 overflow-x-auto no-scrollbar min-w-0"
          >
            {visibleNavItems.map((item) => {
              const isActive = activeView === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveView(item.id)}
                  className={`relative py-5 px-1 text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none ${
                    isActive
                      ? 'text-slate-50'
                      : 'text-slate-400 hover:text-slate-100'
                  }`}
                >
                  <span className="inline-flex items-center gap-2">
                    {item.label}
                    {item.id === 'operations' && liveAttentionCount > 0 && (
                      <span
                        className={`font-mono text-xs tabular-nums font-semibold ${
                          activeAlertCount > 0 ? 'text-red-400' : 'text-amber-400'
                        }`}
                      >
                        {liveAttentionCount}
                      </span>
                    )}
                  </span>
                  {isActive && (
                    <span className="absolute inset-x-0 bottom-0 h-[2px] bg-emerald-400 rounded-full" />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Sync Action + Sign Out + Mobile Hamburger Toggle */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => fetchAllData(true)}
              disabled={refreshing}
              aria-label="Sync corridor data"
              className="inline-flex items-center gap-2 px-3 sm:px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-xs font-semibold text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Sync Corridor</span>
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              title={`Sign out (${authUser.name} · ${isAdmin ? 'Admin' : 'Civilian'})`}
              aria-label="Sign out"
              className="hidden md:inline-flex p-2 rounded-lg border border-slate-800 bg-slate-900/70 hover:bg-slate-800 text-slate-400 hover:text-slate-100 transition-colors cursor-pointer shrink-0"
            >
              <LogOut className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => setMobileMenuOpen((prev) => !prev)}
              aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
              aria-expanded={mobileMenuOpen}
              className="relative md:hidden inline-flex items-center justify-center p-2 rounded-lg border border-slate-700/80 bg-slate-900/80 hover:bg-slate-800 text-slate-200 transition-colors cursor-pointer shrink-0"
            >
              {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
              {!mobileMenuOpen && liveAttentionCount > 0 && (
                <span
                  className={`absolute -top-1 -right-1 h-2.5 w-2.5 rounded-full ${
                    activeAlertCount > 0 ? 'bg-red-500' : 'bg-amber-400'
                  }`}
                />
              )}
            </button>
          </div>
        </div>

        {/* Mobile Slide-Down Navigation Menu (< md) */}
        {mobileMenuOpen && (
          <div className="md:hidden border-t border-slate-800/80 bg-[#060B10] px-4 py-3 space-y-3">
            <nav aria-label="Mobile navigation" className="flex flex-col gap-1">
              {visibleNavItems.map((item) => {
                const isActive = activeView === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveView(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center justify-between px-3.5 py-3 rounded-lg text-sm font-medium text-left transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                        : 'text-slate-300 hover:bg-slate-900 hover:text-slate-50 border border-transparent'
                    }`}
                  >
                    <span>{item.label}</span>
                    {item.id === 'operations' && liveAttentionCount > 0 && (
                      <span
                        className={`font-mono text-xs tabular-nums font-semibold ${
                          activeAlertCount > 0 ? 'text-red-400' : 'text-amber-400'
                        }`}
                      >
                        {liveAttentionCount} active
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>

            <div className="pt-2.5 border-t border-slate-800/80 flex items-center justify-between gap-3 px-1">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-slate-200 truncate">{authUser.name}</p>
                <p className="text-[11px] font-mono text-slate-400">
                  {isAdmin ? 'Admin / Ranger' : 'Civilian / Driver'}
                </p>
              </div>
              <button
                type="button"
                onClick={handleSignOut}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-700/80 bg-slate-900 text-xs font-medium text-slate-200 hover:text-white cursor-pointer shrink-0"
              >
                <LogOut className="h-3.5 w-3.5" />
                Sign Out
              </button>
            </div>
          </div>
        )}
      </header>

      <main className="flex-1 px-4 sm:px-6 lg:px-8 py-6 sm:py-8 max-w-[1440px] w-full mx-auto">
        {activeView === 'operations' && (
          <LiveOperationsView
            isAdmin={isAdmin}
            nodes={nodes}
            alerts={alerts}
            loading={loading}
            soundEnabled={soundEnabled}
            onToggleSound={() => setSoundEnabled((prev) => !prev)}
            onAcknowledgeAlert={handleAcknowledgeAlert}
            onAdminClearNode={isAdmin ? handleAdminClearNode : undefined}
            onDeleteAlert={handleDeleteAlert}
            onNavigateTestLab={() => setActiveView('test-lab')}
            onNavigateNodeCam={isAdmin ? () => setActiveView('node-cam') : undefined}
          />
        )}

        {activeView === 'test-lab' && isAdmin && (
          <ModelTestLabView
            authToken={authToken}
            nodes={nodes}
            health={health}
            onAlertCreated={() => fetchAllData()}
          />
        )}

        {activeView === 'analytics' && (
          <AnalyticsLogsView
            isAdmin={isAdmin}
            alerts={alerts}
            onAcknowledgeAlert={handleAcknowledgeAlert}
            onDeleteAlert={handleDeleteAlert}
            onBulkDeleteAlerts={handleBulkDeleteAlerts}
          />
        )}

        {activeView === 'node-cam' && isAdmin && (
          <NodeSettingsLiveCamView
            authToken={authToken}
            nodes={nodes}
            onNodesChanged={() => fetchAllData()}
            onAdminClearNode={handleAdminClearNode}
            onSessionExpired={handleSignOut}
          />
        )}

        {activeView === 'team' && (
          <TeamView
            isAdmin={isAdmin}
            authToken={authToken}
            onSessionExpired={handleSignOut}
          />
        )}
      </main>
    </div>
  );
}
