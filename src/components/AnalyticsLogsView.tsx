import { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  Area,
  AreaChart,
} from 'recharts';
import {
  CheckCircle2,
  Download,
  ImageOff,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import type { WildlifeAlert } from '../types/wildlife';
import { isSafeImageUrl } from '../lib/supabase';
import PhotoLightboxModal from './PhotoLightboxModal';

interface AnalyticsLogsViewProps {
  isAdmin: boolean;
  alerts: WildlifeAlert[];
  onAcknowledgeAlert: (alertId: string) => Promise<void>;
  onDeleteAlert: (alertId: string) => Promise<void>;
  onBulkDeleteAlerts: (payload: {
    ids?: string[];
    scope?: 'cleared' | 'all';
  }) => Promise<{ deleted_count: number; storage_deleted_count: number }>;
}

const KNOWN_SPECIES = [
  'Bear',
  'Buffalo',
  'Camel',
  'Cat',
  'Cow',
  'Deer',
  'Dog',
  'Donkey',
  'Elephant',
  'Leopard',
  'Lion',
  'Tiger',
];

function sanitizeCsvCell(value: unknown): string {
  const str = String(value ?? '');
  const formulaSafe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${formulaSafe.replace(/"/g, '""')}"`;
}

export default function AnalyticsLogsView({
  isAdmin,
  alerts,
  onAcknowledgeAlert,
  onDeleteAlert,
  onBulkDeleteAlerts,
}: AnalyticsLogsViewProps) {
  const [speciesFilter, setSpeciesFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [dateFilter, setDateFilter] = useState<string>('');
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [pendingBulkConfirm, setPendingBulkConfirm] = useState<'selected' | 'all_filtered' | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [lightboxAlert, setLightboxAlert] = useState<WildlifeAlert | null>(null);
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});

  const speciesOptions = useMemo(() => {
    const set = new Set<string>(KNOWN_SPECIES);
    alerts.forEach((a) => set.add(a.species));
    return Array.from(set).sort();
  }, [alerts]);

  const filteredAlerts = useMemo(() => {
    return alerts.filter((alert) => {
      if (speciesFilter !== 'ALL' && alert.species !== speciesFilter) return false;
      if (statusFilter !== 'ALL' && alert.status !== statusFilter) return false;
      if (dateFilter) {
        const alertDate = new Date(alert.created_at).toISOString().slice(0, 10);
        if (alertDate !== dateFilter) return false;
      }
      return true;
    });
  }, [alerts, speciesFilter, statusFilter, dateFilter]);

  const speciesChartData = useMemo(() => {
    const counts = new Map<string, number>();
    filteredAlerts.forEach((a) => {
      counts.set(a.species, (counts.get(a.species) || 0) + 1);
    });
    return Array.from(counts.entries())
      .map(([species, count]) => ({ species, count }))
      .sort((a, b) => b.count - a.count);
  }, [filteredAlerts]);

  const hourlyChartData = useMemo(() => {
    const buckets = Array.from({ length: 24 }, (_, hour) => ({
      hour: `${String(hour).padStart(2, '0')}:00`,
      crossings: 0,
    }));
    filteredAlerts.forEach((a) => {
      const h = new Date(a.created_at).getHours();
      if (h >= 0 && h < 24) {
        buckets[h].crossings += 1;
      }
    });
    return buckets;
  }, [filteredAlerts]);

  const filteredIdSet = useMemo(
    () => new Set(filteredAlerts.map((a) => a.id)),
    [filteredAlerts]
  );

  const activeSelectedIds = useMemo(
    () => Array.from(selectedIds).filter((id) => filteredIdSet.has(id)),
    [selectedIds, filteredIdSet]
  );

  const allFilteredSelected =
    filteredAlerts.length > 0 && activeSelectedIds.length === filteredAlerts.length;

  const toggleSelectAll = () => {
    if (allFilteredSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredAlerts.map((a) => a.id)));
    }
  };

  const toggleSelectRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleDeleteSingle = async (alert: WildlifeAlert) => {
    setDeletingId(alert.id);
    setNotice(null);
    try {
      await onDeleteAlert(alert.id);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(alert.id);
        return next;
      });
      setNotice(`Deleted ${alert.species} record and removed its photo from Supabase Storage.`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Failed to delete record.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleConfirmBulkDelete = async () => {
    const idsToDelete =
      pendingBulkConfirm === 'selected'
        ? activeSelectedIds
        : filteredAlerts.map((a) => a.id);

    if (idsToDelete.length === 0) {
      setPendingBulkConfirm(null);
      return;
    }

    setBulkDeleting(true);
    setNotice(null);
    try {
      const res = await onBulkDeleteAlerts({ ids: idsToDelete });
      setSelectedIds(new Set());
      setPendingBulkConfirm(null);
      setNotice(
        `Deleted ${res.deleted_count} history record${res.deleted_count === 1 ? '' : 's'} and freed ${res.storage_deleted_count} photo${res.storage_deleted_count === 1 ? '' : 's'} from Supabase Storage.`
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Bulk deletion failed.');
    } finally {
      setBulkDeleting(false);
    }
  };

  const handleExportCsv = () => {
    const headers = [
      'ID',
      'Timestamp',
      'Node ID',
      'Species',
      'Confidence (%)',
      'Latitude',
      'Longitude',
      'Status',
      'Image URL',
    ];

    const rows = filteredAlerts.map((a) => [
      a.id,
      a.created_at,
      a.node_id,
      a.species,
      (a.confidence * 100).toFixed(1),
      a.latitude.toFixed(6),
      a.longitude.toFixed(6),
      a.status,
      a.image_url,
    ]);

    const csvString = [
      headers.map(sanitizeCsvCell).join(','),
      ...rows.map((row) => row.map(sanitizeCsvCell).join(',')),
    ].join('\n');

    const blob = new Blob([csvString], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `wildguard-incidents-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const resetFilters = () => {
    setSpeciesFilter('ALL');
    setStatusFilter('ALL');
    setDateFilter('');
  };

  return (
    <div className="space-y-6">
      {/* Page Title */}
      <div>
        <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-50">
          Analytics &amp; Capture History
        </h1>
        <p className="text-sm text-slate-400 mt-1">
          {isAdmin
            ? 'Inspect captured ESP32-CAM photos, review crossing patterns, and delete old records to free Supabase storage'
            : 'Review corridor crossing frequency, peak wildlife activity hours, and recent sighting history'}
        </p>
      </div>

      {/* Charts Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Species Frequency Bar Chart */}
        <section className="glass-panel rounded-xl p-5 space-y-4">
          <div className="flex items-baseline justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-50">
                Species Frequency
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Confirmed roadside detections grouped by wildlife class
              </p>
            </div>
            <span className="font-mono text-xs tabular-nums text-slate-400">
              {filteredAlerts.length} events
            </span>
          </div>

          <div className="h-[250px] w-full">
            {speciesChartData.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-500 border border-dashed border-slate-800 rounded-lg">
                No species data for the selected filters yet.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={speciesChartData}
                  margin={{ top: 8, right: 12, left: -16, bottom: 4 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                  <XAxis
                    dataKey="species"
                    tick={{ fill: '#94A3B8', fontSize: 12 }}
                    axisLine={{ stroke: '#1E293B' }}
                    tickLine={false}
                  />
                  <YAxis
                    allowDecimals={false}
                    tick={{ fill: '#94A3B8', fontSize: 12 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: 'rgba(148, 163, 184, 0.08)' }}
                    contentStyle={{
                      backgroundColor: '#0C131C',
                      border: '1px solid #334155',
                      borderRadius: '10px',
                      fontSize: '12px',
                      color: '#F8FAFC',
                    }}
                  />
                  <Bar dataKey="count" name="Detections" fill="#10B981" radius={[6, 6, 0, 0]} maxBarSize={44} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </section>

        {/* Hourly Crossing Distribution */}
        <section className="glass-panel rounded-xl p-5 space-y-4">
          <div className="flex items-baseline justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-50">
                Hourly Crossing Distribution
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                24-hour corridor crossing profile (local time)
              </p>
            </div>
            <span className="font-mono text-xs tabular-nums text-slate-400">
              00:00 – 23:00
            </span>
          </div>

          <div className="h-[250px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart
                data={hourlyChartData}
                margin={{ top: 8, right: 12, left: -16, bottom: 4 }}
              >
                <defs>
                  <linearGradient id="crossingFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#10B981" stopOpacity={0.32} />
                    <stop offset="95%" stopColor="#10B981" stopOpacity={0.0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                <XAxis
                  dataKey="hour"
                  interval={3}
                  tick={{ fill: '#94A3B8', fontSize: 11 }}
                  axisLine={{ stroke: '#1E293B' }}
                  tickLine={false}
                />
                <YAxis
                  allowDecimals={false}
                  tick={{ fill: '#94A3B8', fontSize: 12 }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0C131C',
                    border: '1px solid #334155',
                    borderRadius: '10px',
                    fontSize: '12px',
                    color: '#F8FAFC',
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="crossings"
                  name="Crossings"
                  stroke="#10B981"
                  strokeWidth={2}
                  fill="url(#crossingFill)"
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </section>
      </div>

      {/* Filterable Incident History Table + Photo Thumbnails + Storage-Freeing Delete */}
      <section className="glass-panel rounded-xl overflow-hidden">
        <div className="p-5 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-50">
              Incident History &amp; Stored Photos
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              {isAdmin
                ? 'Deleting records permanently removes both the alert row and its image file from Supabase Storage'
                : 'Click any captured thumbnail to inspect full-size corridor sighting imagery'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <select
              aria-label="Filter by species"
              value={speciesFilter}
              onChange={(e) => setSpeciesFilter(e.target.value)}
              className="rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
            >
              <option value="ALL">All Species</option>
              {speciesOptions.map((sp) => (
                <option key={sp} value={sp}>
                  {sp}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
            >
              <option value="ALL">All Statuses</option>
              <option value="ACTIVE">Active</option>
              <option value="CAUTION">Caution (Go Slow)</option>
              <option value="CLEARED">Cleared</option>
              <option value="RESOLVED">Resolved</option>
            </select>

            <input
              aria-label="Filter by date"
              type="date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              className="rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
            />

            {(speciesFilter !== 'ALL' || statusFilter !== 'ALL' || dateFilter !== '') && (
              <button
                type="button"
                onClick={resetFilters}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-700/80 text-xs text-slate-300 hover:text-white cursor-pointer whitespace-nowrap shrink-0"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset
              </button>
            )}

            {isAdmin && activeSelectedIds.length > 0 && (
              <button
                type="button"
                onClick={() => setPendingBulkConfirm('selected')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-red-500/40 bg-red-500/15 hover:bg-red-500/25 text-xs font-semibold text-red-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete Selected ({activeSelectedIds.length})
              </button>
            )}

            {isAdmin && filteredAlerts.length > 0 && (
              <button
                type="button"
                onClick={() => setPendingBulkConfirm('all_filtered')}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-red-500/30 bg-red-500/10 hover:bg-red-500/20 text-xs font-medium text-red-300 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear History
              </button>
            )}

            <button
              type="button"
              onClick={handleExportCsv}
              disabled={filteredAlerts.length === 0}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-semibold text-white transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" />
              Export CSV
            </button>
          </div>
        </div>

        {/* Inline Bulk Delete Confirmation Bar */}
        {isAdmin && pendingBulkConfirm && (
          <div className="px-5 py-3.5 bg-red-500/10 border-b border-red-500/30 flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-red-200">
              Permanently delete{' '}
              <span className="font-semibold text-red-100">
                {pendingBulkConfirm === 'selected'
                  ? `${activeSelectedIds.length} selected record${activeSelectedIds.length === 1 ? '' : 's'}`
                  : `all ${filteredAlerts.length} matching history record${filteredAlerts.length === 1 ? '' : 's'}`}
              </span>{' '}
              and remove their photos from Supabase Storage?
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={bulkDeleting}
                onClick={handleConfirmBulkDelete}
                className="px-3.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-60 text-xs font-semibold text-white cursor-pointer whitespace-nowrap"
              >
                {bulkDeleting ? 'Deleting...' : 'Confirm Permanent Delete'}
              </button>
              <button
                type="button"
                disabled={bulkDeleting}
                onClick={() => setPendingBulkConfirm(null)}
                className="px-3 py-1.5 rounded-lg border border-slate-700 text-xs text-slate-200 hover:text-white cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {notice && (
          <div className="px-5 py-3 bg-emerald-500/10 border-b border-emerald-500/25 flex items-center justify-between gap-3 text-xs text-emerald-200">
            <span>{notice}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="text-emerald-300 hover:text-white cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/70 text-xs font-medium text-slate-400">
                {isAdmin && (
                  <th className="py-3 pl-5 pr-2 w-10">
                    <input
                      type="checkbox"
                      aria-label="Select all filtered records"
                      checked={allFilteredSelected}
                      onChange={toggleSelectAll}
                      className="h-3.5 w-3.5 rounded accent-emerald-500 cursor-pointer"
                    />
                  </th>
                )}
                <th className={`py-3 ${isAdmin ? 'px-3' : 'pl-5 pr-3'}`}>Photo</th>
                <th className="py-3 px-4">Timestamp</th>
                <th className="py-3 px-4">Node</th>
                <th className="py-3 px-4">Species</th>
                <th className="py-3 px-4 text-right">Confidence</th>
                <th className="py-3 px-4">Coordinates</th>
                <th className={`py-3 ${isAdmin ? 'px-4' : 'pl-4 pr-5'}`}>Status</th>
                {isAdmin && <th className="py-3 px-5 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-xs">
              {filteredAlerts.length === 0 ? (
                <tr>
                  <td colSpan={isAdmin ? 9 : 7} className="py-12 px-5 text-center text-slate-400">
                    No matching wildlife incident records found.
                  </td>
                </tr>
              ) : (
                filteredAlerts.map((alert) => {
                  const isActive = alert.status === 'ACTIVE';
                  const isChecked = isAdmin && selectedIds.has(alert.id);
                  const imgValid = isSafeImageUrl(alert.image_url) && !failedImages[alert.id];

                  return (
                    <tr
                      key={alert.id}
                      className={`transition-colors ${
                        isChecked ? 'bg-slate-800/45' : 'hover:bg-slate-800/30'
                      }`}
                    >
                      {isAdmin && (
                        <td className="py-3 pl-5 pr-2">
                          <input
                            type="checkbox"
                            aria-label={`Select ${alert.species} alert`}
                            checked={isChecked}
                            onChange={() => toggleSelectRow(alert.id)}
                            className="h-3.5 w-3.5 rounded accent-emerald-500 cursor-pointer"
                          />
                        </td>
                      )}
                      <td className={`py-2.5 ${isAdmin ? 'px-3' : 'pl-5 pr-3'}`}>
                        <button
                          type="button"
                          onClick={() => setLightboxAlert(alert)}
                          title="Click to inspect full photo"
                          className="block h-11 w-16 overflow-hidden rounded-md border border-slate-700/80 bg-slate-950 hover:border-emerald-400/70 transition-colors cursor-pointer"
                        >
                          {imgValid ? (
                            <img
                              src={alert.image_url}
                              alt={`${alert.species} capture`}
                              referrerPolicy="no-referrer"
                              onError={() =>
                                setFailedImages((prev) => ({ ...prev, [alert.id]: true }))
                              }
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <div className="h-full w-full flex items-center justify-center text-slate-600">
                              <ImageOff className="h-3.5 w-3.5" />
                            </div>
                          )}
                        </button>
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-slate-300 whitespace-nowrap">
                        {new Date(alert.created_at).toLocaleString()}
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-200 whitespace-nowrap">
                        {alert.node_id}
                      </td>
                      <td className="py-3 px-4 font-semibold text-slate-100 whitespace-nowrap">
                        {alert.species}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap">
                        {(alert.confidence * 100).toFixed(1)}%
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-slate-400 whitespace-nowrap">
                        {Number(alert.latitude).toFixed(4)}, {Number(alert.longitude).toFixed(4)}
                      </td>
                      <td className={`py-3 ${isAdmin ? 'px-4' : 'pl-4 pr-5'} font-semibold whitespace-nowrap`}>
                        <span
                          className={
                            isActive
                              ? 'text-red-400'
                              : alert.status === 'CAUTION'
                              ? 'text-amber-400'
                              : 'text-emerald-400'
                          }
                        >
                          {alert.status === 'CAUTION' ? 'GO SLOW' : alert.status}
                        </span>
                      </td>
                      {isAdmin && (
                        <td className="py-3 px-5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-3">
                            {(isActive || alert.status === 'CAUTION') && (
                              <button
                                type="button"
                                disabled={updatingId === alert.id}
                                onClick={async () => {
                                  setUpdatingId(alert.id);
                                  try {
                                    await onAcknowledgeAlert(alert.id);
                                  } finally {
                                    setUpdatingId(null);
                                  }
                                }}
                                className="inline-flex items-center gap-1 text-emerald-400 hover:text-emerald-300 font-medium cursor-pointer"
                              >
                                <CheckCircle2 className="h-3.5 w-3.5" />
                                {updatingId === alert.id ? 'Clearing...' : 'Clear'}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={deletingId === alert.id}
                              onClick={() => handleDeleteSingle(alert)}
                              className="inline-flex items-center gap-1 text-red-400 hover:text-red-300 disabled:opacity-50 font-medium cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              {deletingId === alert.id ? 'Deleting...' : 'Delete'}
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      <PhotoLightboxModal
        alert={lightboxAlert}
        onClose={() => setLightboxAlert(null)}
        onDeleteAlert={isAdmin ? onDeleteAlert : undefined}
      />
    </div>
  );
}
