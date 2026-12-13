import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Expand,
  FlaskConical,
  ImageOff,
  MapPin,
  Radio,
  Trash2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { SensorNode, WildlifeAlert } from '../types/wildlife';
import { formatRelativeTime, isSafeImageUrl } from '../lib/supabase';
import CorridorMap from './CorridorMap';
import PhotoLightboxModal from './PhotoLightboxModal';

function formatVerifiedAgo(isoString: string | undefined, nowMs: number): string {
  if (!isoString) return 'just now';
  const diffSec = Math.max(0, Math.floor((nowMs - new Date(isoString).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  const remSec = diffSec % 60;
  if (mins < 60) return `${mins}m ${remSec}s ago`;
  return formatRelativeTime(isoString);
}

function getCautionRemainingSeconds(alert: WildlifeAlert, nowMs: number): number {
  const expiryMs = alert.caution_until
    ? new Date(alert.caution_until).getTime()
    : new Date(alert.last_verified_at || alert.created_at).getTime() + 60_000;
  if (!Number.isFinite(expiryMs)) return 0;
  return Math.max(0, Math.ceil((expiryMs - nowMs) / 1000));
}

interface LiveOperationsViewProps {
  isAdmin: boolean;
  nodes: SensorNode[];
  alerts: WildlifeAlert[];
  loading: boolean;
  soundEnabled: boolean;
  onToggleSound: () => void;
  onAcknowledgeAlert: (alertId: string) => Promise<void>;
  onDeleteAlert: (alertId: string) => Promise<void>;
  onNavigateTestLab: () => void;
}

export default function LiveOperationsView({
  isAdmin,
  nodes,
  alerts,
  loading,
  soundEnabled,
  onToggleSound,
  onAcknowledgeAlert,
  onDeleteAlert,
  onNavigateTestLab,
}: LiveOperationsViewProps) {
  const [feedFilter, setFeedFilter] = useState<'ALL' | 'ACTIVE'>('ALL');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [acknowledgingId, setAcknowledgingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [lightboxAlert, setLightboxAlert] = useState<WildlifeAlert | null>(null);
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const hasLiveTickerAlerts = useMemo(
    () => alerts.some((a) => a.status === 'ACTIVE' || a.status === 'CAUTION'),
    [alerts]
  );

  // Tick once per second while any ACTIVE or CAUTION alert is live
  useEffect(() => {
    if (!hasLiveTickerAlerts) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasLiveTickerAlerts]);

  const metrics = useMemo(() => {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const alertsToday = alerts.filter(
      (a) => new Date(a.created_at).getTime() >= startOfToday.getTime()
    ).length;

    const activeAlerts = alerts.filter((a) => a.status === 'ACTIVE').length;
    const cautionAlerts = alerts.filter((a) => a.status === 'CAUTION').length;
    const onlineNodes = nodes.filter((n) => n.status === 'ONLINE').length;
    const storedPhotos = alerts.filter((a) => isSafeImageUrl(a.image_url)).length;

    return {
      alertsToday,
      activeAlerts,
      cautionAlerts,
      onlineNodes,
      totalNodes: nodes.length,
      storedPhotos,
    };
  }, [alerts, nodes]);

  const nodeLiveAlertMap = useMemo(() => {
    const map = new Map<string, WildlifeAlert>();
    for (const a of alerts) {
      if (a.status === 'ACTIVE') {
        if (!map.has(a.node_id) || map.get(a.node_id)?.status !== 'ACTIVE') {
          map.set(a.node_id, a);
        }
      } else if (a.status === 'CAUTION') {
        if (!map.has(a.node_id)) {
          map.set(a.node_id, a);
        }
      }
    }
    return map;
  }, [alerts]);

  const filteredAlerts = useMemo(() => {
    if (feedFilter === 'ACTIVE') {
      return alerts.filter((a) => a.status === 'ACTIVE' || a.status === 'CAUTION');
    }
    return alerts;
  }, [alerts, feedFilter]);

  const handleAcknowledge = async (id: string) => {
    setAcknowledgingId(id);
    try {
      await onAcknowledgeAlert(id);
    } finally {
      setAcknowledgingId(null);
    }
  };

  const handleDelete = async (id: string) => {
    setDeletingId(id);
    try {
      await onDeleteAlert(id);
      setConfirmDeleteId(null);
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Page Title & Context Row */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-50">
            {isAdmin ? 'Corridor Operations' : 'Live Highway Wildlife Alerts'}
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Bannerghatta–Bengaluru Forest Highway ·{' '}
            {isAdmin
              ? 'Live ESP32-CAM wildlife detection & roadside alerts'
              : 'Real-time motorist warnings & active crossing zones'}
          </p>
        </div>
        {isAdmin && (
          <button
            type="button"
            onClick={onNavigateTestLab}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-slate-700/80 bg-slate-900/70 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FlaskConical className="h-3.5 w-3.5 text-emerald-400" />
            Test Detection Model
          </button>
        )}
      </div>

      {/* Civilian / Driver Live Road-Safety Advisory Banner */}
      {!isAdmin && (
        <section
          aria-label="Driver highway safety advisory"
          className={`rounded-xl border px-5 py-4 flex flex-wrap items-center justify-between gap-4 ${
            metrics.activeAlerts > 0
              ? 'border-red-500/45 bg-red-500/10'
              : metrics.cautionAlerts > 0
              ? 'border-amber-400/45 bg-amber-500/10'
              : 'border-emerald-500/35 bg-emerald-500/10'
          }`}
        >
          <div className="flex items-start gap-3">
            <AlertTriangle
              className={`h-5 w-5 shrink-0 mt-0.5 ${
                metrics.activeAlerts > 0
                  ? 'text-red-400'
                  : metrics.cautionAlerts > 0
                  ? 'text-amber-400'
                  : 'text-emerald-400'
              }`}
            />
            <div>
              <p
                className={`text-sm font-semibold ${
                  metrics.activeAlerts > 0
                    ? 'text-red-200'
                    : metrics.cautionAlerts > 0
                    ? 'text-amber-200'
                    : 'text-emerald-200'
                }`}
              >
                {metrics.activeAlerts > 0
                  ? `STOP & YIELD — ${metrics.activeAlerts} Active Wildlife Crossing${metrics.activeAlerts === 1 ? '' : 's'} on Corridor`
                  : metrics.cautionAlerts > 0
                  ? `GO SLOW — Wildlife Recently Seen in ${metrics.cautionAlerts} Zone${metrics.cautionAlerts === 1 ? '' : 's'}`
                  : 'Highway Clear — No Active Wildlife Crossings Reported'}
              </p>
              <p className="text-xs text-slate-300 mt-0.5">
                {metrics.activeAlerts > 0 || metrics.cautionAlerts > 0
                  ? 'Reduce speed below 30 km/h, switch to low-beam headlights, keep windows up, and do not honk.'
                  : 'Drive attentively through forest zones, especially between dusk and dawn.'}
              </p>
            </div>
          </div>
          <span className="font-mono text-xs text-slate-300 whitespace-nowrap">
            Civilian Driver View
          </span>
        </section>
      )}

      {/* KPI Strip — 4 Key Corridor Metrics (No Solar/Battery) */}
      <section aria-label="Corridor key metrics" className="glass-panel rounded-xl overflow-hidden">
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-800/80">
          <div className="p-5">
            <p className="text-xs font-medium text-slate-400">Alerts Today</p>
            <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-slate-50">
              {loading ? '—' : metrics.alertsToday}
            </p>
            <p className="mt-1.5 text-xs text-slate-400">
              {alerts.length} total logged in history
            </p>
          </div>

          <div className="p-5">
            <p className="text-xs font-medium text-slate-400">Active Road Alerts</p>
            <p
              className={`mt-2 font-mono text-3xl font-semibold tabular-nums ${
                metrics.activeAlerts > 0
                  ? 'text-red-400'
                  : metrics.cautionAlerts > 0
                  ? 'text-amber-400'
                  : 'text-emerald-400'
              }`}
            >
              {loading ? '—' : metrics.activeAlerts}
            </p>
            <p className="mt-1.5 text-xs text-slate-400">
              {metrics.activeAlerts > 0 && metrics.cautionAlerts > 0
                ? `${metrics.activeAlerts} active · ${metrics.cautionAlerts} GO SLOW caution`
                : metrics.activeAlerts > 0
                ? 'Roadside warning active (20s re-check)'
                : metrics.cautionAlerts > 0
                ? `${metrics.cautionAlerts} zone${metrics.cautionAlerts === 1 ? '' : 's'} in GO SLOW cooldown`
                : 'All monitored corridors clear'}
            </p>
          </div>

          <div className="p-5">
            <p className="text-xs font-medium text-slate-400">Online Edge Nodes</p>
            <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-slate-50">
              {loading ? '—' : `${metrics.onlineNodes} / ${metrics.totalNodes}`}
            </p>
            <p className="mt-1.5 text-xs text-slate-400">
              ESP32-CAM &amp; DevKit V1 units
            </p>
          </div>

          <div className="p-5">
            <p className="text-xs font-medium text-slate-400">Stored Capture Photos</p>
            <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-slate-50">
              {loading ? '—' : metrics.storedPhotos}
            </p>
            <p className="mt-1.5 text-xs text-slate-400">
              Saved in Supabase wildlife-images
            </p>
          </div>
        </div>
      </section>

      {/* Main Split: Corridor Map + Node Table (7 cols) | Real-Time Alert Feed (5 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Column: Corridor Map + Node Table */}
        <div className="lg:col-span-7 space-y-6">
          <section className="glass-panel rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-50">
                  Interactive Corridor Map
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Click any roadside node marker to inspect its latest captured frame
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-4 text-xs text-slate-400">
                <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                  <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-500" />
                  Road Safe
                </span>
                <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                  <span className="inline-block h-2.5 w-2.5 rounded-full bg-amber-400" />
                  Go Slow (60s)
                </span>
                <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                  <span className="inline-block h-2.5 w-2.5 rounded-full bg-red-500" />
                  Active Alert
                </span>
              </div>
            </div>

            <CorridorMap
              nodes={nodes}
              alerts={alerts}
              selectedNodeId={selectedNodeId}
              onSelectNode={(id) => setSelectedNodeId(id)}
            />
          </section>

          {/* Roadside Edge Node Roster (No Solar/Battery Column) */}
          <section className="glass-panel rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800/80 flex items-center justify-between gap-4">
              <h2 className="text-base font-semibold text-slate-50">
                Roadside Edge Nodes
              </h2>
              <span className="text-xs text-slate-400 font-mono tabular-nums">
                {nodes.length} registered
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-800/70 text-xs font-medium text-slate-400">
                    <th className="py-3 px-5">Node</th>
                    <th className="py-3 px-4">Corridor Location</th>
                    <th className="py-3 px-4">State</th>
                    <th className="py-3 px-5 text-right">Last Seen</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 text-sm">
                  {nodes.map((node) => {
                    const liveAlert = nodeLiveAlertMap.get(node.id);
                    const isAlerting = liveAlert?.status === 'ACTIVE';
                    const isCaution = liveAlert?.status === 'CAUTION';
                    const cautionRemSec = isCaution && liveAlert ? getCautionRemainingSeconds(liveAlert, nowMs) : 0;
                    const isSelected = selectedNodeId === node.id;
                    return (
                      <tr
                        key={node.id}
                        onClick={() => setSelectedNodeId(node.id)}
                        className={`cursor-pointer transition-colors ${
                          isSelected
                            ? 'bg-slate-800/60'
                            : 'hover:bg-slate-800/35'
                        }`}
                      >
                        <td className="py-3 px-5 font-mono text-xs font-medium text-slate-100 whitespace-nowrap">
                          {node.id}
                        </td>
                        <td className="py-3 px-4 text-slate-300">
                          <div className="truncate max-w-[260px]">{node.name}</div>
                        </td>
                        <td className="py-3 px-4 text-xs font-medium whitespace-nowrap">
                          {isAlerting ? (
                            <span className="text-red-400">Wildlife Alert</span>
                          ) : isCaution ? (
                            <span className="font-mono tabular-nums text-amber-400">
                              GO SLOW ({cautionRemSec}s)
                            </span>
                          ) : (
                            <span className="text-emerald-400">Road Safe</span>
                          )}
                        </td>
                        <td className="py-3 px-5 text-right font-mono text-xs tabular-nums text-slate-400 whitespace-nowrap">
                          {formatRelativeTime(node.last_seen)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </div>

        {/* Right Column: Real-Time Alert Feed & Captured Photos */}
        <section className="lg:col-span-5 glass-panel rounded-xl overflow-hidden flex flex-col">
          <div className="p-5 border-b border-slate-800/80 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-50">
                  Real-Time Alert Feed
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Click any captured photo to inspect full size or download
                </p>
              </div>
              <button
                type="button"
                onClick={onToggleSound}
                aria-label={soundEnabled ? 'Mute alarm chime' : 'Unmute alarm chime'}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-700/80 bg-slate-800/60 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {soundEnabled ? (
                  <>
                    <Volume2 className="h-3.5 w-3.5 text-emerald-400" />
                    Alarm On
                  </>
                ) : (
                  <>
                    <VolumeX className="h-3.5 w-3.5 text-slate-400" />
                    Muted
                  </>
                )}
              </button>
            </div>

            <div className="flex items-center gap-1 p-1 bg-slate-950/70 rounded-lg border border-slate-800/80 w-fit">
              <button
                type="button"
                onClick={() => setFeedFilter('ALL')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  feedFilter === 'ALL'
                    ? 'bg-slate-800 text-slate-50'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                All Alerts ({alerts.length})
              </button>
              <button
                type="button"
                onClick={() => setFeedFilter('ACTIVE')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  feedFilter === 'ACTIVE'
                    ? 'bg-slate-800 text-slate-50'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Live &amp; Caution ({metrics.activeAlerts + metrics.cautionAlerts})
              </button>
            </div>
          </div>

          <div className="divide-y divide-slate-800/70 max-h-[680px] overflow-y-auto">
            {loading ? (
              <div className="p-5 space-y-4">
                {[1, 2].map((idx) => (
                  <div key={idx} className="space-y-3 animate-pulse">
                    <div className="h-44 rounded-lg bg-slate-800/60" />
                    <div className="h-4 w-1/3 rounded bg-slate-800/60" />
                    <div className="h-3 w-2/3 rounded bg-slate-800/50" />
                  </div>
                ))}
              </div>
            ) : filteredAlerts.length === 0 ? (
              <div className="px-6 py-14 text-center space-y-3">
                <p className="text-sm font-semibold text-slate-200">
                  {feedFilter === 'ACTIVE'
                    ? 'No active wildlife alerts'
                    : 'No wildlife crossings recorded yet'}
                </p>
                <p className="text-xs text-slate-400 max-w-xs mx-auto leading-relaxed">
                  {feedFilter === 'ACTIVE'
                    ? 'All monitored roadside zones are currently safe.'
                    : isAdmin
                    ? 'Trigger an ESP32-CAM capture or run a live detection in AI Test Lab to see photos appear here.'
                    : 'Live roadside sightings will appear here automatically when detected along the corridor.'}
                </p>
                {isAdmin && (
                  <div className="pt-2">
                    <button
                      type="button"
                      onClick={onNavigateTestLab}
                      className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <FlaskConical className="h-3.5 w-3.5" />
                      Open AI Test Lab
                    </button>
                  </div>
                )}
              </div>
            ) : (
              filteredAlerts.map((alert) => {
                const isActive = alert.status === 'ACTIVE';
                const isCaution = alert.status === 'CAUTION';
                const confidencePct = Math.round(alert.confidence * 100);
                const imgValid = isSafeImageUrl(alert.image_url) && !failedImages[alert.id];
                const cautionRemainingSec = isCaution ? getCautionRemainingSeconds(alert, nowMs) : 0;
                const cautionProgressPct = Math.min(100, Math.max(0, Math.round((cautionRemainingSec / 60) * 100)));

                return (
                  <article
                    key={alert.id}
                    className={`p-5 space-y-3.5 ${
                      isCaution ? 'bg-amber-500/[0.04]' : isActive ? 'bg-red-500/[0.03]' : ''
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setLightboxAlert(alert)}
                      className={`group relative block h-48 w-full overflow-hidden rounded-lg bg-slate-950 border text-left cursor-pointer ${
                        isActive
                          ? 'border-red-500/40'
                          : isCaution
                          ? 'border-amber-400/45'
                          : 'border-slate-800/80'
                      }`}
                    >
                      {imgValid ? (
                        <img
                          src={alert.image_url}
                          alt={`${alert.species} captured by ${alert.node_id}`}
                          referrerPolicy="no-referrer"
                          onError={() =>
                            setFailedImages((prev) => ({ ...prev, [alert.id]: true }))
                          }
                          className="h-full w-full object-cover group-hover:scale-[1.02] transition-transform duration-200"
                        />
                      ) : (
                        <div className="h-full w-full flex flex-col items-center justify-center gap-2 text-slate-500 bg-gradient-to-br from-slate-900 to-slate-950">
                          <ImageOff className="h-5 w-5" />
                          <span className="text-xs">Capture frame unavailable</span>
                        </div>
                      )}
                      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-slate-950/90 via-slate-950/40 to-transparent" />
                      <span className="absolute top-2.5 right-2.5 p-1.5 rounded-md bg-slate-950/70 text-slate-200 opacity-0 group-hover:opacity-100 transition-opacity">
                        <Expand className="h-3.5 w-3.5" />
                      </span>
                      <div className="absolute bottom-2.5 left-3 right-3 flex items-center justify-between text-xs">
                        <span className="font-mono font-medium text-slate-100">
                          {alert.node_id}
                        </span>
                        <span className="font-mono tabular-nums text-slate-200">
                          {confidencePct}% match
                        </span>
                      </div>
                    </button>

                    <div className="space-y-2">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <h3 className="text-base font-semibold text-slate-50">
                          {alert.species}
                        </h3>
                        {isActive ? (
                          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-400">
                            <span className="h-2 w-2 rounded-full bg-red-500 animate-pulse" />
                            Active Alert
                          </span>
                        ) : isCaution ? (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-amber-500/15 border border-amber-400/40 text-xs font-semibold text-amber-300">
                            <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                            GO SLOW — Wildlife Recently Seen
                          </span>
                        ) : (
                          <span className="text-xs font-semibold text-emerald-400">
                            {alert.status === 'RESOLVED' ? 'Resolved' : 'Cleared'}
                          </span>
                        )}
                      </div>

                      {isActive && (
                        <div className="flex items-center gap-1.5 text-xs font-mono tabular-nums text-red-300/90">
                          <Radio className="h-3.5 w-3.5 text-red-400 shrink-0" />
                          <span>
                            Last verified {formatVerifiedAgo(alert.last_verified_at || alert.created_at, nowMs)}
                          </span>
                          <span className="text-slate-500">· 20s re-check active</span>
                        </div>
                      )}

                      {isCaution && (
                        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="inline-flex items-center gap-1.5 font-medium text-amber-200">
                              <Clock className="h-3.5 w-3.5 text-amber-400" />
                              Caution buffer active
                            </span>
                            <span className="font-mono tabular-nums font-semibold text-amber-300">
                              {cautionRemainingSec > 0
                                ? `Clear in ${String(cautionRemainingSec).padStart(2, '0')}s`
                                : 'Clearing...'}
                            </span>
                          </div>
                          <div className="h-1.5 w-full rounded-full bg-slate-900 overflow-hidden">
                            <div
                              className="h-full bg-amber-400 transition-all duration-1000 ease-linear"
                              style={{ width: `${cautionProgressPct}%` }}
                            />
                          </div>
                        </div>
                      )}

                      <p className="text-xs text-slate-400 font-mono tabular-nums">
                        {formatRelativeTime(alert.created_at)} · {Number(alert.latitude).toFixed(4)},{' '}
                        {Number(alert.longitude).toFixed(4)}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setSelectedNodeId(alert.node_id)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-700/80 bg-slate-800/50 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <MapPin className="h-3.5 w-3.5 text-slate-400" />
                          Focus Map
                        </button>

                        {isAdmin && (isActive || isCaution) && (
                          <button
                            type="button"
                            disabled={acknowledgingId === alert.id}
                            onClick={() => handleAcknowledge(alert.id)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {acknowledgingId === alert.id ? 'Clearing...' : 'Mark Cleared'}
                          </button>
                        )}
                      </div>

                      {isAdmin &&
                        (confirmDeleteId === alert.id ? (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={deletingId === alert.id}
                              onClick={() => handleDelete(alert.id)}
                              className="px-2.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-60 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
                            >
                              {deletingId === alert.id ? 'Deleting...' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="px-2.5 py-1.5 rounded-lg border border-slate-700 text-xs text-slate-300 hover:text-white cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(alert.id)}
                            aria-label={`Delete ${alert.species} alert and stored photo`}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs text-slate-400 hover:text-red-400 hover:bg-red-500/10 transition-colors cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            Delete
                          </button>
                        ))}
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </section>
      </div>

      <PhotoLightboxModal
        alert={lightboxAlert}
        onClose={() => setLightboxAlert(null)}
        onDeleteAlert={isAdmin ? onDeleteAlert : undefined}
      />
    </div>
  );
}
