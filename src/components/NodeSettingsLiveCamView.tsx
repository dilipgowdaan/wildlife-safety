import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Flashlight,
  Radio,
  ScanSearch,
  Video,
  VideoOff,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { DetectResponse, SensorNode } from '../types/wildlife';
import { apiUrl, formatRelativeTime, NODE_OFFLINE_THRESHOLD_MS } from '../lib/supabase';

interface NodeSettingsLiveCamViewProps {
  authToken: string;
  nodes: SensorNode[];
  onNodesChanged: () => Promise<void>;
  onSessionExpired: () => void;
}

interface StreamFrameResponse {
  node_id: string;
  live_stream: boolean;
  flash_enabled?: boolean;
  image_base64: string | null;
  updated_at: string | null;
  status?: string;
  last_seen?: string | null;
  wifi_rssi?: number;
}

function isVirtualNode(node: SensorNode | undefined): boolean {
  if (!node) return false;
  return Boolean(node.is_virtual) || node.id === 'NODE-02';
}

function isNodeOffline(node: SensorNode | undefined, nowMs: number): boolean {
  if (!node) return true;
  if (isVirtualNode(node)) return false;
  if (node.status === 'OFFLINE') return true;
  if (node.status === 'MAINTENANCE') return false;
  const lastMs = Date.parse(node.last_seen);
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs > NODE_OFFLINE_THRESHOLD_MS;
}

function base64JpegToFile(base64: string, filename: string): File {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new File([bytes], filename, { type: 'image/jpeg', lastModified: Date.now() });
}

export default function NodeSettingsLiveCamView({
  authToken,
  nodes,
  onNodesChanged,
  onSessionExpired,
}: NodeSettingsLiveCamViewProps) {
  const [selectedNodeId, setSelectedNodeId] = useState<string>(() => nodes[0]?.id || 'NODE-01');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const activeNode = useMemo(
    () => nodes.find((n) => n.id === selectedNodeId) || nodes[0],
    [nodes, selectedNodeId]
  );

  // Sync selectedNodeId if nodes list populates after initial render
  useEffect(() => {
    if (nodes.length > 0 && !nodes.some((n) => n.id === selectedNodeId)) {
      setSelectedNodeId(nodes[0].id);
    }
  }, [nodes, selectedNodeId]);

  const [flashEnabled, setFlashEnabled] = useState<boolean>(() => Boolean(activeNode?.flash_enabled));
  // Live stream always starts OFF by default so bandwidth is only used when initiated
  const [liveStreamEnabled, setLiveStreamEnabled] = useState<boolean>(false);
  const [savingFlash, setSavingFlash] = useState<boolean>(false);
  const [savingStream, setSavingStream] = useState<boolean>(false);
  const [controlMessage, setControlMessage] = useState<string | null>(null);
  const [controlWarning, setControlWarning] = useState<string | null>(null);
  const [controlError, setControlError] = useState<string | null>(null);

  // Live stream frame state
  const [frameBase64, setFrameBase64] = useState<string | null>(null);
  const [frameUpdatedAt, setFrameUpdatedAt] = useState<string | null>(null);
  const [framesReceived, setFramesReceived] = useState<number>(0);
  const [streamError, setStreamError] = useState<string | null>(null);

  // Frame Analyzer (Capture & Detect Frame) state
  const [analyzing, setAnalyzing] = useState<boolean>(false);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [analyzedBase64, setAnalyzedBase64] = useState<string | null>(null);
  const [analysisResult, setAnalysisResult] = useState<DetectResponse | null>(null);
  const [logLiveAlert, setLogLiveAlert] = useState<boolean>(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveStreamActiveRef = useRef<boolean>(false);
  const activeNodeIdRef = useRef<string>(selectedNodeId);
  const authTokenRef = useRef<string>(authToken);
  const pollingInFlightRef = useRef<boolean>(false);

  liveStreamActiveRef.current = liveStreamEnabled;
  activeNodeIdRef.current = selectedNodeId;
  authTokenRef.current = authToken;

  // Keep flash toggle synced with latest node metadata when switching nodes
  useEffect(() => {
    if (activeNode) {
      setFlashEnabled(Boolean(activeNode.flash_enabled));
    }
  }, [activeNode?.id, activeNode?.flash_enabled]);

  // Keep relative timestamps fresh
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, []);

  const sendStopStreamBestEffort = useCallback((nodeId: string) => {
    const token = authTokenRef.current;
    if (!token || !nodeId) return;
    fetch(apiUrl(`/api/nodes/${encodeURIComponent(nodeId)}/settings`), {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ live_stream_enabled: false }),
      keepalive: true,
    }).catch(() => {});
  }, []);

  // Automatically reset live_stream_enabled to OFF when navigating away or closing tab
  useEffect(() => {
    const handleBeforeUnload = () => {
      if (liveStreamActiveRef.current) {
        sendStopStreamBestEffort(activeNodeIdRef.current);
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      if (liveStreamActiveRef.current) {
        sendStopStreamBestEffort(activeNodeIdRef.current);
      }
    };
  }, [sendStopStreamBestEffort]);

  const handleSelectNode = (nextNodeId: string) => {
    if (nextNodeId === selectedNodeId) return;
    if (liveStreamActiveRef.current) {
      sendStopStreamBestEffort(selectedNodeId);
      setLiveStreamEnabled(false);
    }
    setFrameBase64(null);
    setFrameUpdatedAt(null);
    setFramesReceived(0);
    setStreamError(null);
    setControlError(null);
    setControlMessage(null);
    setSelectedNodeId(nextNodeId);
  };

  const updateNodeSetting = async (patch: {
    flash_enabled?: boolean;
    live_stream_enabled?: boolean;
  }): Promise<boolean> => {
    setControlError(null);
    setControlWarning(null);
    setControlMessage(null);

    try {
      const res = await fetch(apiUrl(`/api/nodes/${encodeURIComponent(selectedNodeId)}/settings`), {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify(patch),
      });

      if (res.status === 401) {
        onSessionExpired();
        return false;
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Failed to update ${selectedNodeId} settings.`);
      }

      if (typeof data.flash_enabled === 'boolean') {
        setFlashEnabled(data.flash_enabled);
      }
      if (typeof data.live_stream_enabled === 'boolean') {
        setLiveStreamEnabled(data.live_stream_enabled);
      }
      if (typeof data.warning === 'string' && data.warning) {
        setControlWarning(data.warning);
      }
      await onNodesChanged();
      return true;
    } catch (err) {
      setControlError(err instanceof Error ? err.message : 'Unable to save hardware setting.');
      return false;
    }
  };

  const handleToggleFlash = async () => {
    const nextValue = !flashEnabled;
    setSavingFlash(true);
    try {
      const ok = await updateNodeSetting({ flash_enabled: nextValue });
      if (ok) {
        setControlMessage(
          nextValue
            ? `Flash LED enabled for ${selectedNodeId} (80 ms pulse on capture).`
            : `Flash LED disabled for ${selectedNodeId} (stealth daylight / IR mode).`
        );
      }
    } finally {
      setSavingFlash(false);
    }
  };

  const handleToggleLiveStream = async () => {
    const nextValue = !liveStreamEnabled;
    setSavingStream(true);
    setStreamError(null);
    try {
      const ok = await updateNodeSetting({ live_stream_enabled: nextValue });
      if (ok) {
        if (nextValue) {
          setFramesReceived(0);
          setControlMessage(
            `Live camera feed requested on ${selectedNodeId}. Waiting for ESP32-CAM (~5s sync window)...`
          );
        } else {
          setControlMessage(`Live camera feed stopped for ${selectedNodeId}.`);
        }
      }
    } finally {
      setSavingStream(false);
    }
  };

  // Poll GET /api/nodes/{node_id}/stream-frame every 750 ms while Live Feed is active
  useEffect(() => {
    if (!liveStreamEnabled) return;

    let cancelled = false;
    const pollOnce = async () => {
      if (cancelled || pollingInFlightRef.current) return;
      pollingInFlightRef.current = true;
      try {
        const res = await fetch(
          apiUrl(`/api/nodes/${encodeURIComponent(selectedNodeId)}/stream-frame`),
          {
            headers: { Authorization: `Bearer ${authToken}` },
          }
        );
        if (res.status === 401) {
          onSessionExpired();
          return;
        }
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || `Stream poll failed (HTTP ${res.status}).`);
        }
        const payload = (await res.json()) as StreamFrameResponse;
        if (cancelled) return;
        setStreamError(null);
        if (payload.image_base64) {
          setFrameBase64(payload.image_base64);
          if (payload.updated_at && payload.updated_at !== frameUpdatedAt) {
            setFrameUpdatedAt(payload.updated_at);
            setFramesReceived((count) => count + 1);
          } else if (!frameUpdatedAt) {
            setFrameUpdatedAt(payload.updated_at || new Date().toISOString());
            setFramesReceived((count) => Math.max(count, 1));
          }
        }
      } catch (err) {
        if (!cancelled) {
          setStreamError(err instanceof Error ? err.message : 'Unable to fetch live frame.');
        }
      } finally {
        pollingInFlightRef.current = false;
      }
    };

    pollOnce();
    const intervalId = window.setInterval(pollOnce, 750);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [liveStreamEnabled, selectedNodeId, authToken, onSessionExpired, frameUpdatedAt]);

  // Draw analyzed snapshot + Gemini Vision bounding boxes on canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !analyzedBase64) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const img = new Image();
    img.onload = () => {
      canvas.width = img.naturalWidth || 640;
      canvas.height = img.naturalHeight || 480;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      const preds = analysisResult?.predictions || [];
      for (const pred of preds) {
        const left = pred.x - pred.width / 2;
        const top = pred.y - pred.height / 2;
        ctx.strokeStyle = '#EF4444';
        ctx.lineWidth = Math.max(2, Math.round(canvas.width / 220));
        ctx.strokeRect(left, top, pred.width, pred.height);

        const label = `${pred.class} ${Math.round(pred.confidence * 100)}%`;
        const fontSize = Math.max(13, Math.round(canvas.width / 38));
        ctx.font = `600 ${fontSize}px "JetBrains Mono", monospace`;
        const textWidth = ctx.measureText(label).width;
        const padX = 6;
        const boxH = fontSize + 8;
        const labelTop = Math.max(0, top - boxH);

        ctx.fillStyle = 'rgba(239, 68, 68, 0.92)';
        ctx.fillRect(left, labelTop, textWidth + padX * 2, boxH);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(label, left + padX, labelTop + fontSize + 1);
      }
    };
    img.src = `data:image/jpeg;base64,${analyzedBase64}`;
  }, [analyzedBase64, analysisResult]);

  // Capture current displayed frame and send to POST /api/detect with X-Lab-Mode: true
  const handleCaptureAndDetect = async () => {
    if (!frameBase64) return;
    setAnalyzing(true);
    setAnalyzeError(null);

    const snapshotBase64 = frameBase64;
    setAnalyzedBase64(snapshotBase64);

    try {
      const jpegFile = base64JpegToFile(snapshotBase64, `${selectedNodeId}_live_${Date.now()}.jpg`);
      const formData = new FormData();
      formData.append('file', jpegFile);
      formData.append('node_id', selectedNodeId);
      formData.append('latitude', String(activeNode?.latitude ?? 12.8007));
      formData.append('longitude', String(activeNode?.longitude ?? 77.577));
      formData.append('battery_voltage', String(activeNode?.battery_voltage ?? 12.6));
      formData.append('confidence_threshold', '0.75');
      formData.append('dry_run', logLiveAlert ? 'false' : 'true');

      const res = await fetch(apiUrl('/api/detect'), {
        method: 'POST',
        headers: {
          'X-Lab-Mode': 'true',
          Authorization: `Bearer ${authToken}`,
        },
        body: formData,
      });

      if (res.status === 401) {
        onSessionExpired();
        return;
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || data.error || `Detection failed (HTTP ${res.status}).`);
      }

      setAnalysisResult(data as DetectResponse);
      if (logLiveAlert && data.alert) {
        await onNodesChanged();
      }
    } catch (err) {
      setAnalyzeError(err instanceof Error ? err.message : 'Unable to analyze live camera frame.');
      setAnalysisResult(null);
    } finally {
      setAnalyzing(false);
    }
  };

  const offline = isNodeOffline(activeNode, nowMs);
  const wifiRssi = typeof activeNode?.wifi_rssi === 'number' ? activeNode.wifi_rssi : -60;

  return (
    <div className="space-y-6">
      {/* Page Header & Node Picker */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-50">
            Node Settings &amp; Live Cam
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Remote ESP32-CAM hardware controls, on-demand VGA stream viewer, and instant Gemini Vision frame inspection
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <label htmlFor="node-cam-selector" className="text-xs font-medium text-slate-400">
            Target Node
          </label>
          <select
            id="node-cam-selector"
            value={selectedNodeId}
            onChange={(e) => handleSelectNode(e.target.value)}
            className="rounded-lg border border-slate-700/80 bg-slate-900/90 px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500"
          >
            {nodes.length > 0 ? (
              nodes.map((node) => (
                <option key={node.id} value={node.id}>
                  {node.id}
                  {isVirtualNode(node) ? ' (Virtual)' : ' (ESP32-CAM)'} — {node.name}
                </option>
              ))
            ) : (
              <option value="NODE-01">NODE-01 (ESP32-CAM)</option>
            )}
          </select>
        </div>
      </div>

      {/* Node Health Status Strip */}
      <section
        aria-label="Selected node connectivity health"
        className={`rounded-xl border px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 ${
          offline
            ? 'border-amber-500/45 bg-amber-500/10'
            : 'border-emerald-500/30 bg-emerald-500/[0.06]'
        }`}
      >
        <div className="flex items-center gap-3">
          {offline ? (
            <WifiOff className="h-4 w-4 text-amber-400 shrink-0" />
          ) : (
            <Wifi className="h-4 w-4 text-emerald-400 shrink-0" />
          )}
          <div className="text-xs">
            <span className="font-mono font-semibold text-slate-100 mr-2">
              {selectedNodeId}
              {isVirtualNode(activeNode) ? ' (Virtual Simulator)' : ''}
            </span>
            {offline ? (
              <span className="text-amber-200 font-medium">
                OFFLINE / CAUTION — Last heartbeat{' '}
                {activeNode?.last_seen ? formatRelativeTime(activeNode.last_seen) : 'never'}
              </span>
            ) : isVirtualNode(activeNode) ? (
              <span className="text-emerald-200 font-medium">
                SIMULATED ONLINE · Wi-Fi {wifiRssi} dBm · Virtual node (use NODE-01 for physical ESP32-CAM live feed)
              </span>
            ) : (
              <span className="text-emerald-200 font-medium">
                ONLINE · Wi-Fi {wifiRssi} dBm · Last heartbeat{' '}
                {activeNode?.last_seen ? formatRelativeTime(activeNode.last_seen) : 'just now'}
              </span>
            )}
          </div>
        </div>
        <span className="font-mono text-[11px] text-slate-400">
          Config sync every 5s when idle · 60s heartbeat
        </span>
      </section>

      {/* 1. Hardware Controls Card */}
      <section className="glass-panel rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-50">Hardware Controls</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Changes sync to Supabase and are fetched automatically by {selectedNodeId} via{' '}
              <code className="font-mono text-slate-300">GET /api/nodes/{selectedNodeId}/config</code>
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Control 1: Camera Flash LED on Capture */}
          <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 flex items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <div
                className={`mt-0.5 p-2 rounded-lg border ${
                  flashEnabled
                    ? 'bg-amber-500/15 border-amber-400/40 text-amber-300'
                    : 'bg-slate-900 border-slate-800 text-slate-400'
                }`}
              >
                <Flashlight className="h-4 w-4" />
              </div>
              <div>
                <p className="text-sm font-semibold text-slate-100">
                  Camera Flash LED on Capture
                </p>
                <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
                  Pulses ESP32-CAM GPIO 4 flash LED for 80 ms on Frame 2 during night wildlife captures.
                </p>
              </div>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={flashEnabled}
              aria-label="Toggle Camera Flash LED on Capture"
              disabled={savingFlash}
              onClick={handleToggleFlash}
              className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-60 ${
                flashEnabled
                  ? 'bg-amber-500 border-amber-400'
                  : 'bg-slate-800 border-slate-700'
              }`}
            >
              <span
                className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                  flashEnabled ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {/* Control 2: Start / Stop Live Camera Feed */}
          <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 flex items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <div
                className={`mt-0.5 p-2 rounded-lg border ${
                  liveStreamEnabled
                    ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-300'
                    : 'bg-slate-900 border-slate-800 text-slate-400'
                }`}
              >
                {liveStreamEnabled ? <Video className="h-4 w-4" /> : <VideoOff className="h-4 w-4" />}
              </div>
              <div>
                <p className="text-sm font-semibold text-slate-100">
                  Start / Stop Live Camera Feed
                </p>
                <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
                  On-demand VGA stream (~750 ms refresh). Defaults to OFF and stops automatically when you leave this page.
                </p>
              </div>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={liveStreamEnabled}
              aria-label="Toggle Live Camera Feed"
              disabled={savingStream}
              onClick={handleToggleLiveStream}
              className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-60 ${
                liveStreamEnabled
                  ? 'bg-emerald-500 border-emerald-400'
                  : 'bg-slate-800 border-slate-700'
              }`}
            >
              <span
                className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                  liveStreamEnabled ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>
        </div>

        {controlMessage && (
          <p className="text-xs text-emerald-300 font-medium">{controlMessage}</p>
        )}
        {controlWarning && (
          <p className="text-xs text-amber-300">{controlWarning}</p>
        )}
        {controlError && (
          <p className="text-xs text-red-300">{controlError}</p>
        )}
      </section>

      {/* 2. On-Demand Live Video Viewer & Frame Analyzer */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left 7 Cols: Live Camera Stream */}
        <section className="lg:col-span-7 glass-panel rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-50">
                On-Demand Live Camera Feed
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                {liveStreamEnabled
                  ? `Polling ${selectedNodeId} every 750 ms`
                  : 'Stream standby — toggle Live Camera Feed ON to begin viewing'}
              </p>
            </div>

            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md font-mono text-[11px] font-semibold ${
                liveStreamEnabled
                  ? 'bg-emerald-500/15 border border-emerald-500/35 text-emerald-300'
                  : 'bg-slate-900 border border-slate-800 text-slate-400'
              }`}
            >
              <Radio className="h-3 w-3" />
              {liveStreamEnabled ? 'STREAM ACTIVE' : 'STANDBY (OFF)'}
            </span>
          </div>

          <div className="relative aspect-[4/3] w-full overflow-hidden rounded-xl border border-slate-800 bg-slate-950 flex items-center justify-center">
            {frameBase64 ? (
              <>
                <img
                  src={`data:image/jpeg;base64,${frameBase64}`}
                  alt={`Live camera feed from ${selectedNodeId}`}
                  className="h-full w-full object-contain bg-black"
                />
                <div className="absolute bottom-3 left-3 right-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-950/80 border border-slate-800/80 px-3 py-1.5 text-[11px] font-mono text-slate-200">
                  <span>{selectedNodeId} · VGA JPEG</span>
                  <span className="tabular-nums text-slate-300">
                    {frameUpdatedAt ? `Updated ${formatRelativeTime(frameUpdatedAt)}` : 'Frame ready'}
                    {framesReceived > 0 ? ` · #${framesReceived}` : ''}
                  </span>
                </div>
              </>
            ) : (
              <div className="px-6 text-center space-y-3 max-w-sm">
                <div className="mx-auto h-12 w-12 rounded-xl bg-slate-900 border border-slate-800 flex items-center justify-center text-slate-400">
                  <Camera className="h-5 w-5" />
                </div>
                <p className="text-sm font-semibold text-slate-200">
                  {liveStreamEnabled
                    ? `Waiting for first frame from ${selectedNodeId}...`
                    : 'Live Camera Feed is OFF'}
                </p>
                <p className="text-xs text-slate-400 leading-relaxed">
                  {liveStreamEnabled
                    ? 'ESP32-CAM checks remote settings every 5 seconds when idle and begins pushing VGA frames immediately.'
                    : 'Turn ON "Start / Stop Live Camera Feed" above to stream roadside frames on demand without wasting bandwidth.'}
                </p>
              </div>
            )}
          </div>

          {streamError && (
            <p className="text-xs text-amber-300">{streamError}</p>
          )}

          {/* Action Bar below Live Video Feed */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <button
              type="button"
              disabled={!frameBase64 || analyzing}
              onClick={handleCaptureAndDetect}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-xs font-semibold text-white transition-colors cursor-pointer"
            >
              <ScanSearch className="h-4 w-4" />
              {analyzing ? 'Analyzing Frame with Gemini Vision...' : 'Capture & Detect Frame'}
            </button>

            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={logLiveAlert}
                onChange={(e) => setLogLiveAlert(e.target.checked)}
                className="rounded border-slate-700 bg-slate-900 text-emerald-500 focus:ring-emerald-500"
              />
              <span>Log alert to Supabase if wildlife &ge; 75%</span>
            </label>
          </div>
        </section>

        {/* Right 5 Cols: Gemini Vision Frame Analysis Output */}
        <section className="lg:col-span-5 glass-panel rounded-xl p-5 space-y-4">
          <div>
            <h2 className="text-base font-semibold text-slate-50">
              Gemini Vision Frame Analysis
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Strict 75% confidence threshold — displays species, bounding box, and roadside alert verdict
            </p>
          </div>

          {analyzeError && (
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-200">
              {analyzeError}
            </div>
          )}

          {analyzedBase64 ? (
            <div className="space-y-4">
              <div className="relative overflow-hidden rounded-lg border border-slate-800 bg-black">
                <canvas ref={canvasRef} className="w-full h-auto block" />
              </div>

              {analysisResult ? (
                <div className="space-y-3">
                  <div
                    className={`rounded-xl border p-4 flex items-start justify-between gap-3 ${
                      analysisResult.alert
                        ? 'border-red-500/45 bg-red-500/10'
                        : 'border-emerald-500/35 bg-emerald-500/10'
                    }`}
                  >
                    <div className="flex items-start gap-2.5">
                      {analysisResult.alert ? (
                        <AlertTriangle className="h-4 w-4 text-red-400 shrink-0 mt-0.5" />
                      ) : (
                        <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                      )}
                      <div>
                        <p
                          className={`text-sm font-semibold ${
                            analysisResult.alert ? 'text-red-200' : 'text-emerald-200'
                          }`}
                        >
                          {analysisResult.alert
                            ? `ALERT: ${analysisResult.species || 'Wildlife'}`
                            : 'CLEAR — No Wildlife Detected (>= 75%)'}
                        </p>
                        <p className="text-xs text-slate-300 mt-0.5">
                          {analysisResult.alert
                            ? `${Math.round(analysisResult.confidence * 100)}% confidence · Status: ${analysisResult.state || 'ACTIVE'}`
                            : 'Frame passed strict 0.75 confidence gate with no roadside threat.'}
                        </p>
                      </div>
                    </div>
                    <span className="font-mono text-xs tabular-nums text-slate-300 whitespace-nowrap">
                      {analysisResult.latency_ms} ms
                    </span>
                  </div>

                  {analysisResult.predictions.length > 0 && (
                    <div className="rounded-lg border border-slate-800 bg-slate-950/60 divide-y divide-slate-800/70">
                      {analysisResult.predictions.map((pred, idx) => (
                        <div
                          key={`${pred.class}-${idx}`}
                          className="px-3.5 py-2.5 flex items-center justify-between text-xs"
                        >
                          <span className="font-medium text-slate-100">{pred.class}</span>
                          <span className="font-mono tabular-nums text-emerald-400">
                            {Math.round(pred.confidence * 100)}% · {Math.round(pred.width)}×{Math.round(pred.height)}px
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {analysisResult.save_reason && (
                    <p className="text-[11px] font-mono text-slate-400">
                      {analysisResult.save_reason}
                    </p>
                  )}
                </div>
              ) : analyzing ? (
                <p className="text-xs font-mono text-slate-400">
                  Running Gemini Vision inference on captured live frame...
                </p>
              ) : null}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-slate-800 bg-slate-950/45 px-5 py-12 text-center space-y-2">
              <p className="text-sm font-medium text-slate-300">No frame analyzed yet</p>
              <p className="text-xs text-slate-400 leading-relaxed">
                Start the live camera feed and click <span className="text-slate-200 font-medium">Capture &amp; Detect Frame</span> to inspect species, confidence, and bounding boxes here.
              </p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
