import { useEffect, useState } from 'react';
import { Download, ExternalLink, ImageOff, Trash2, X } from 'lucide-react';
import type { WildlifeAlert } from '../types/wildlife';
import { formatRelativeTime, isSafeImageUrl } from '../lib/supabase';

interface PhotoLightboxModalProps {
  alert: WildlifeAlert | null;
  onClose: () => void;
  onDeleteAlert?: (alertId: string) => Promise<void>;
}

export default function PhotoLightboxModal({
  alert,
  onClose,
  onDeleteAlert,
}: PhotoLightboxModalProps) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setConfirmDelete(false);
    setDeleting(false);
    setImgFailed(false);
  }, [alert?.id]);

  useEffect(() => {
    if (!alert) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [alert, onClose]);

  if (!alert) return null;

  const hasValidImg = isSafeImageUrl(alert.image_url) && !imgFailed;
  const confPct = (alert.confidence * 100).toFixed(1);

  const handleDownloadPhoto = async () => {
    if (!hasValidImg) return;
    try {
      const resp = await fetch(alert.image_url);
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = `${alert.node_id}_${alert.species.toLowerCase()}_${alert.id.slice(0, 8)}.jpg`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(objUrl);
    } catch {
      // Fallback anchor click if CORS blocks blob download
      const a = document.createElement('a');
      a.href = alert.image_url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.click();
    }
  };

  const handleDelete = async () => {
    if (!onDeleteAlert) return;
    setDeleting(true);
    try {
      await onDeleteAlert(alert.id);
      onClose();
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`${alert.species} captured photo`}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 bg-black/80 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl rounded-2xl border border-slate-700/70 bg-[#0B121B] overflow-hidden shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="px-5 py-4 border-b border-slate-800/80 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h3 className="font-display text-base font-semibold text-slate-50 truncate">
              {alert.species} — {alert.node_id}
            </h3>
            <p className="text-xs font-mono tabular-nums text-slate-400 mt-0.5">
              {confPct}% confidence · {new Date(alert.created_at).toLocaleString()} ({formatRelativeTime(alert.created_at)})
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close photo viewer"
            className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800/70 transition-colors cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Full Photo Viewport */}
        <div className="bg-[#05090E] flex items-center justify-center min-h-[280px] max-h-[68vh] overflow-hidden">
          {hasValidImg ? (
            <img
              src={alert.image_url}
              alt={`${alert.species} captured at ${alert.node_id}`}
              referrerPolicy="no-referrer"
              onError={() => setImgFailed(true)}
              className="max-h-[68vh] w-auto max-w-full object-contain"
            />
          ) : (
            <div className="py-20 flex flex-col items-center gap-2 text-slate-500">
              <ImageOff className="h-7 w-7" />
              <span className="text-xs">Captured photo could not be loaded</span>
            </div>
          )}
        </div>

        {/* Modal Footer Actions */}
        <div className="px-5 py-4 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs font-mono tabular-nums text-slate-400">
            GPS: {Number(alert.latitude).toFixed(5)}, {Number(alert.longitude).toFixed(5)} · Status:{' '}
            <span
              className={
                alert.status === 'ACTIVE'
                  ? 'text-red-400 font-semibold'
                  : alert.status === 'CAUTION'
                  ? 'text-amber-400 font-semibold'
                  : 'text-emerald-400 font-semibold'
              }
            >
              {alert.status === 'CAUTION' ? 'GO SLOW' : alert.status}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {hasValidImg && (
              <>
                <a
                  href={alert.image_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-700/80 bg-slate-800/60 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors whitespace-nowrap"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open Original
                </a>
                <button
                  type="button"
                  onClick={handleDownloadPhoto}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white transition-colors whitespace-nowrap cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" />
                  Download Photo
                </button>
              </>
            )}

            {onDeleteAlert && !confirmDelete && (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-red-500/35 bg-red-500/10 hover:bg-red-500/20 text-xs font-medium text-red-300 transition-colors whitespace-nowrap cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete Photo
              </button>
            )}

            {onDeleteAlert && confirmDelete && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={deleting}
                  onClick={handleDelete}
                  className="px-3 py-2 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-60 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
                >
                  {deleting ? 'Deleting...' : 'Confirm Delete'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="px-2.5 py-2 rounded-lg border border-slate-700 text-xs text-slate-300 hover:text-white cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
