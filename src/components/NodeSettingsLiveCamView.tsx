import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Camera,
  CheckCircle2,
  Flashlight,
  Gauge,
  Lightbulb,
  Monitor,
  Power,
  Radio,
  RotateCcw,
  ScanSearch,
  Send,
  ShieldCheck,
  Sliders,
  Video,
  VideoOff,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { DetectResponse, SensorNode, StreamProfile } from '../types/wildlife';
import { apiUrl, formatRelativeTime, NODE_OFFLINE_THRESHOLD_MS } from '../lib/supabase';

interface NodeSettingsLiveCamViewProps {
  authToken: string;
  nodes: SensorNode[];
  onNodesChanged: () => Promise<void>;
  onAdminClearNode: (nodeId: string) => Promise<void>;
  onSessionExpired: () => void;
}

interface StreamFrameResponse {
  node_id: string;
  live_stream: boolean;
  flash_enabled?: boolean;
  stream_profile?: StreamProfile;
  road_state?: string;
  active_species?: string | null;
  state_command_seq?: number;
  image_base64: string | null;
  updated_at: string | null;
  status?: string;
  last_seen?: string | null;
  wifi_rssi?: number;
}

const STREAM_PROFILES: Array<{
  id: StreamProfile;
  label: string;
  spec: string;
  hint: string;
}> = [
  { id: 'FAST', label: 'Fast', spec: '320×240 QVGA · Q50', hint: '~4–5 FPS' },
  { id: 'BALANCED', label: 'Balanced', spec: '400×296 CIF · Q65', hint: '~3 FPS' },
  { id: 'SHARP', label: 'Sharp', spec: '640×480 VGA · Q78', hint: '~1.8 FPS' },
];

const SCROLL_SPEEDS: Array<{ value: number; label: string }> = [
  { value: 250, label: 'Fast (250 ms)' },
  { value: 350, label: 'Normal (350 ms)' },
  { value: 500, label: 'Slow (500 ms)' },
];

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

function sliceLcdWindow(text: string, offset: number): string {
  const cleaned = text.replace(/[\r\n\t]+/g, ' ').slice(0, 100);
  if (cleaned.length <= 16) {
    return cleaned.padEnd(16, ' ');
  }
  const track = `${cleaned}   ***   `;
  const start = ((offset % track.length) + track.length) % track.length;
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    out += track[(start + i) % track.length];
  }
  return out;
}

export default function NodeSettingsLiveCamView({
  authToken,
  nodes,
  onNodesChanged,
  onAdminClearNode,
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
  const [streamProfile, setStreamProfile] = useState<StreamProfile>(
    () => activeNode?.stream_profile || 'BALANCED'
  );
  const [savingFlash, setSavingFlash] = useState<boolean>(false);
  const [savingStream, setSavingStream] = useState<boolean>(false);
  const [savingProfile, setSavingProfile] = useState<boolean>(false);
  const [clearingRoad, setClearingRoad] = useState<boolean>(false);

  // Manual LED & Buzzer Override State
  const [overrideEnabled, setOverrideEnabled] = useState<boolean>(() =>
    Boolean(activeNode?.override_enabled)
  );
  const [overrideGreen, setOverrideGreen] = useState<boolean>(() =>
    Boolean(activeNode?.override_green)
  );
  const [overrideWhite, setOverrideWhite] = useState<boolean>(() =>
    Boolean(activeNode?.override_white)
  );
  const [overrideRed, setOverrideRed] = useState<boolean>(() => Boolean(activeNode?.override_red));
  const [overrideBuzzer, setOverrideBuzzer] = useState<boolean>(() =>
    Boolean(activeNode?.override_buzzer)
  );
  const [savingOverride, setSavingOverride] = useState<boolean>(false);

  // Custom 16x2 LCD Override + Marquee Scroll State
  const [overrideLcdEnabled, setOverrideLcdEnabled] = useState<boolean>(() =>
    Boolean(activeNode?.override_lcd_enabled)
  );
  const [lcdLine1, setLcdLine1] = useState<string>(
    () => activeNode?.override_lcd_line1 || ''
  );
  const [lcdLine2, setLcdLine2] = useState<string>(
    () => activeNode?.override_lcd_line2 || ''
  );
  const [lcdScrollSpeedMs, setLcdScrollSpeedMs] = useState<number>(
    () => activeNode?.lcd_scroll_speed_ms || 350
  );
  const [lcdDirty, setLcdDirty] = useState<boolean>(false);
  const [savingLcd, setSavingLcd] = useState<boolean>(false);
  const [lcdTickOffset, setLcdTickOffset] = useState<number>(0);

  const [controlMessage, setControlMessage] = useState<string | null>(null);
  const [controlWarning, setControlWarning] = useState<string | null>(null);
  const [controlError, setControlError] = useState<string | null>(null);

  // Live stream frame state & rolling FPS telemetry
  const [frameBase64, setFrameBase64] = useState<string | null>(null);
  const [frameUpdatedAt, setFrameUpdatedAt] = useState<string | null>(null);
  const [framesReceived, setFramesReceived] = useState<number>(0);
  const [liveFps, setLiveFps] = useState<number>(0);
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
  const lastFrameStampRef = useRef<string | null>(null);
  const frameArrivalMsRef = useRef<number[]>([]);

  liveStreamActiveRef.current = liveStreamEnabled;
  activeNodeIdRef.current = selectedNodeId;
  authTokenRef.current = authToken;

  // Sync local hardware/override form state with latest node metadata
  useEffect(() => {
    if (!activeNode) return;
    setFlashEnabled(Boolean(activeNode.flash_enabled));
    if (activeNode.stream_profile) {
      setStreamProfile(activeNode.stream_profile);
    }
    setOverrideEnabled(Boolean(activeNode.override_enabled));
    setOverrideGreen(Boolean(activeNode.override_green));
    setOverrideWhite(Boolean(activeNode.override_white));
    setOverrideRed(Boolean(activeNode.override_red));
    setOverrideBuzzer(Boolean(activeNode.override_buzzer));
    setOverrideLcdEnabled(Boolean(activeNode.override_lcd_enabled));
    if (!lcdDirty) {
      setLcdLine1(activeNode.override_lcd_line1 || '');
      setLcdLine2(activeNode.override_lcd_line2 || '');
      if (typeof activeNode.lcd_scroll_speed_ms === 'number') {
        setLcdScrollSpeedMs(activeNode.lcd_scroll_speed_ms);
      }
    }
  }, [
    activeNode,
    lcdDirty,
  ]);

  // Keep relative timestamps fresh
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 2000);
    return () => window.clearInterval(id);
  }, []);

  // Animate 16x2 LCD marquee preview at selected scroll speed
  useEffect(() => {
    setLcdTickOffset(0);
    const clamped = Math.min(Math.max(lcdScrollSpeedMs || 350, 150), 1000);
    const timer = window.setInterval(() => {
      setLcdTickOffset((prev) => prev + 1);
    }, clamped);
    return () => window.clearInterval(timer);
  }, [lcdScrollSpeedMs, lcdLine1, lcdLine2, overrideLcdEnabled]);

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
    setLiveFps(0);
    lastFrameStampRef.current = null;
    frameArrivalMsRef.current = [];
    setStreamError(null);
    setControlError(null);
    setControlMessage(null);
    setLcdDirty(false);
    setSelectedNodeId(nextNodeId);
  };

  const updateNodeSetting = async (
    patch: Record<string, unknown>
  ): Promise<boolean> => {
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
      if (typeof data.stream_profile === 'string') {
        setStreamProfile(data.stream_profile as StreamProfile);
      }
      if (typeof data.override_enabled === 'boolean') {
        setOverrideEnabled(data.override_enabled);
      }
      if (typeof data.override_green === 'boolean') {
        setOverrideGreen(data.override_green);
      }
      if (typeof data.override_white === 'boolean') {
        setOverrideWhite(data.override_white);
      }
      if (typeof data.override_red === 'boolean') {
        setOverrideRed(data.override_red);
      }
      if (typeof data.override_buzzer === 'boolean') {
        setOverrideBuzzer(data.override_buzzer);
      }
      if (typeof data.override_lcd_enabled === 'boolean') {
        setOverrideLcdEnabled(data.override_lcd_enabled);
      }
      if (typeof data.override_lcd_line1 === 'string') {
        setLcdLine1(data.override_lcd_line1);
      }
      if (typeof data.override_lcd_line2 === 'string') {
        setLcdLine2(data.override_lcd_line2);
      }
      if (typeof data.lcd_scroll_speed_ms === 'number') {
        setLcdScrollSpeedMs(data.lcd_scroll_speed_ms);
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
            ? `Flash LED enabled for ${selectedNodeId} (80 ms pulse on Frame 2 capture).`
            : `Flash LED disabled for ${selectedNodeId} (stealth mode).`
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
          setLiveFps(0);
          lastFrameStampRef.current = null;
          frameArrivalMsRef.current = [];
          setControlMessage(
            `Live camera feed started on ${selectedNodeId} (${streamProfile} profile). Syncing within ~2s...`
          );
        } else {
          setLiveFps(0);
          setControlMessage(`Live camera feed stopped for ${selectedNodeId}.`);
        }
      }
    } finally {
      setSavingStream(false);
    }
  };

  const handleChangeStreamProfile = async (nextProfile: StreamProfile) => {
    setStreamProfile(nextProfile);
    setSavingProfile(true);
    try {
      const ok = await updateNodeSetting({ stream_profile: nextProfile });
      if (ok) {
        setControlMessage(
          `Stream quality switched to ${nextProfile} on ${selectedNodeId}. Sensor updates without rebooting.`
        );
      }
    } finally {
      setSavingProfile(false);
    }
  };

  // Manual LED & Buzzer Override actions
  const applyOverrideState = async (
    patch: {
      override_enabled: boolean;
      override_green: boolean;
      override_white: boolean;
      override_red: boolean;
      override_buzzer: boolean;
    },
    successMsg: string
  ) => {
    setSavingOverride(true);
    try {
      const ok = await updateNodeSetting(patch);
      if (ok) {
        setControlMessage(successMsg);
      }
    } finally {
      setSavingOverride(false);
    }
  };

  const handleForceRoadSafeAndClear = async () => {
    setClearingRoad(true);
    setControlError(null);
    setControlMessage(null);
    try {
      await onAdminClearNode(selectedNodeId);
      // Also release manual LED override so physical Green Safe LED illuminates cleanly
      if (overrideEnabled) {
        await updateNodeSetting({
          override_enabled: false,
          override_green: false,
          override_white: false,
          override_red: false,
          override_buzzer: false,
        });
      }
      setControlMessage(
        `${selectedNodeId} forced to ROAD SAFE, open alerts cleared, and physical Red LED + Buzzer queued OFF (~2s sync).`
      );
    } catch (err) {
      setControlError(err instanceof Error ? err.message : `Failed to force clear ${selectedNodeId}.`);
    } finally {
      setClearingRoad(false);
    }
  };

  // Custom 16x2 LCD actions
  const handleSendLcdOverride = async () => {
    setSavingLcd(true);
    try {
      const ok = await updateNodeSetting({
        override_lcd_enabled: true,
        override_lcd_line1: lcdLine1,
        override_lcd_line2: lcdLine2,
        lcd_scroll_speed_ms: lcdScrollSpeedMs,
      });
      if (ok) {
        setLcdDirty(false);
        setControlMessage(`Custom 16×2 LCD message pushed to ${selectedNodeId} (~2s sync).`);
      }
    } finally {
      setSavingLcd(false);
    }
  };

  const handleResetLcdAuto = async () => {
    setSavingLcd(true);
    try {
      const ok = await updateNodeSetting({ override_lcd_enabled: false });
      if (ok) {
        setLcdDirty(false);
        setControlMessage(`LCD on ${selectedNodeId} returned to automatic road safety messages.`);
      }
    } finally {
      setSavingLcd(false);
    }
  };

  // Sequential non-overlapping frame polling (prevents TLS/request pileups)
  useEffect(() => {
    if (!liveStreamEnabled) return;

    let cancelled = false;
    let timerId: number | null = null;
    let currentController: AbortController | null = null;

    const scheduleNext = () => {
      if (!cancelled) {
        timerId = window.setTimeout(pollNext, 160);
      }
    };

    const pollNext = async () => {
      if (cancelled) return;
      currentController = new AbortController();
      try {
        const res = await fetch(
          apiUrl(`/api/nodes/${encodeURIComponent(selectedNodeId)}/stream-frame`),
          {
            cache: 'no-store',
            signal: currentController.signal,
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
          const stamp = payload.updated_at || new Date().toISOString();
          if (stamp !== lastFrameStampRef.current) {
            lastFrameStampRef.current = stamp;
            setFrameUpdatedAt(stamp);
            setFramesReceived((count) => count + 1);

            const now = performance.now();
            const recent = frameArrivalMsRef.current.filter((t) => now - t < 4000);
            recent.push(now);
            frameArrivalMsRef.current = recent;
            if (recent.length >= 2) {
              const elapsedSec = (recent[recent.length - 1] - recent[0]) / 1000;
              if (elapsedSec > 0.1) {
                setLiveFps(Number(((recent.length - 1) / elapsedSec).toFixed(1)));
              }
            }
          }
        }
      } catch (err) {
        if (!cancelled && !(err instanceof DOMException && err.name === 'AbortError')) {
          setStreamError(err instanceof Error ? err.message : 'Unable to fetch live frame.');
        }
      } finally {
        scheduleNext();
      }
    };

    pollNext();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      if (currentController) currentController.abort();
    };
  }, [liveStreamEnabled, selectedNodeId, authToken, onSessionExpired]);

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
  const currentRoadState = activeNode?.road_state || 'SAFE';
  const frameAgeLabel = useMemo(() => {
    if (!frameUpdatedAt) return 'Frame ready';
    const ageMs = Math.max(0, nowMs - Date.parse(frameUpdatedAt));
    if (ageMs < 1000) return `${ageMs} ms ago`;
    if (ageMs < 60000) return `${Math.round(ageMs / 1000)}s ago`;
    return formatRelativeTime(frameUpdatedAt);
  }, [frameUpdatedAt, nowMs]);

  const previewAutoLine1 =
    currentRoadState === 'ALERT'
      ? 'ANIMAL AHEAD!'
      : currentRoadState === 'CAUTION'
      ? 'ANIMAL WAS SEEN'
      : offline
      ? 'CAMERA OFFLINE'
      : 'ROAD IS CLEAR';
  const previewAutoLine2 =
    currentRoadState === 'ALERT'
      ? `${activeNode?.active_species || 'WILDLIFE'} - STOP!`
      : currentRoadState === 'CAUTION'
      ? 'GO SLOW (60s)'
      : offline
      ? 'DRIVE WITH CARE'
      : 'SAFE TO GO';

  const renderedPreviewLine1 = sliceLcdWindow(
    overrideLcdEnabled ? lcdLine1 || ' ' : previewAutoLine1,
    lcdTickOffset
  );
  const renderedPreviewLine2 = sliceLcdWindow(
    overrideLcdEnabled ? lcdLine2 || ' ' : previewAutoLine2,
    lcdTickOffset
  );

  return (
    <div className="space-y-6">
      {/* Page Header & Node Picker */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-50">
            Node Settings &amp; Live Cam
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Remote ESP32-CAM live video, bidirectional roadside alert sync, manual LED/buzzer override &amp; 16×2 marquee LCD controls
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

      {/* Node Health & Bidirectional State Strip */}
      <section
        aria-label="Selected node connectivity health"
        className={`rounded-xl border px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 ${
          offline
            ? 'border-amber-500/45 bg-amber-500/10'
            : 'border-emerald-500/30 bg-emerald-500/[0.06]'
        }`}
      >
        <div className="flex flex-wrap items-center gap-3">
          {offline ? (
            <WifiOff className="h-4 w-4 text-amber-400 shrink-0" />
          ) : (
            <Wifi className="h-4 w-4 text-emerald-400 shrink-0" />
          )}
          <div className="text-xs flex flex-wrap items-center gap-2">
            <span className="font-mono font-semibold text-slate-100">
              {selectedNodeId}
              {isVirtualNode(activeNode) ? ' (Virtual Simulator)' : ''}
            </span>
            {offline ? (
              <span className="text-amber-200 font-medium">
                OFFLINE / CAUTION · Last heartbeat{' '}
                {activeNode?.last_seen ? formatRelativeTime(activeNode.last_seen) : 'never'}
              </span>
            ) : isVirtualNode(activeNode) ? (
              <span className="text-emerald-200 font-medium">
                SIMULATED ONLINE · Wi-Fi {wifiRssi} dBm
              </span>
            ) : (
              <span className="text-emerald-200 font-medium">
                ONLINE · Wi-Fi {wifiRssi} dBm · Last heartbeat{' '}
                {activeNode?.last_seen ? formatRelativeTime(activeNode.last_seen) : 'just now'}
              </span>
            )}
            <span
              className={`px-2 py-0.5 rounded border font-mono text-[10px] font-semibold ${
                currentRoadState === 'ALERT'
                  ? 'border-red-500/50 bg-red-500/15 text-red-300'
                  : currentRoadState === 'CAUTION'
                  ? 'border-amber-400/50 bg-amber-500/15 text-amber-300'
                  : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
              }`}
            >
              ROAD: {currentRoadState}
              {activeNode?.active_species ? ` (${activeNode.active_species})` : ''}
            </span>
            {overrideEnabled && (
              <span className="px-2 py-0.5 rounded border border-amber-400/50 bg-amber-500/15 font-mono text-[10px] font-semibold text-amber-300">
                MANUAL OVERRIDE ACTIVE
              </span>
            )}
            {overrideLcdEnabled && (
              <span className="px-2 py-0.5 rounded border border-sky-400/50 bg-sky-500/15 font-mono text-[10px] font-semibold text-sky-300">
                CUSTOM LCD MESSAGE
              </span>
            )}
          </div>
        </div>
        <span className="font-mono text-[11px] text-slate-400">
          2s fast state sync · 60s heartbeat · seq #{activeNode?.state_command_seq ?? 0}
        </span>
      </section>

      {controlMessage && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-200 font-medium">
          {controlMessage}
        </div>
      )}
      {controlWarning && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
          {controlWarning}
        </div>
      )}
      {controlError && (
        <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-200">
          {controlError}
        </div>
      )}

      {/* 1. Camera Feed & Resolution Controls Card */}
      <section className="glass-panel rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-50">Camera &amp; Stream Controls</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              RHYX M21-45 / GC2145 adaptive RGB565 streaming · PIR motion AI capture still runs automatically during live viewing
            </p>
          </div>
          <button
            type="button"
            disabled={clearingRoad}
            onClick={handleForceRoadSafeAndClear}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-xs font-semibold text-white transition-colors cursor-pointer"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            {clearingRoad ? 'Resetting Node...' : 'Force Road Safe & Clear Alert'}
          </button>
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
                  Non-overlapping adaptive stream (up to ~5 FPS). Defaults OFF and stops when leaving this view.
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

        {/* Stream Quality Profile Switcher */}
        <div className="rounded-xl border border-slate-800 bg-slate-950/55 p-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <Gauge className="h-4 w-4 text-emerald-400 shrink-0" />
            <div>
              <p className="text-xs font-semibold text-slate-100">Stream Resolution &amp; FPS Profile</p>
              <p className="text-[11px] text-slate-400">
                AI detection captures automatically step up to 640×480 VGA (Q85) for maximum accuracy
              </p>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 w-full sm:w-auto">
            {STREAM_PROFILES.map((profile) => {
              const selected = streamProfile === profile.id;
              return (
                <button
                  key={profile.id}
                  type="button"
                  disabled={savingProfile}
                  onClick={() => handleChangeStreamProfile(profile.id)}
                  className={`px-3 py-2 rounded-lg border text-left transition-colors cursor-pointer disabled:opacity-60 ${
                    selected
                      ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200'
                      : 'border-slate-800 bg-slate-900/70 text-slate-300 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-xs font-semibold">
                    <span>{profile.label}</span>
                    <span className="font-mono text-[10px] text-slate-400">{profile.hint}</span>
                  </div>
                  <p className="font-mono text-[10px] text-slate-400 mt-0.5">{profile.spec}</p>
                </button>
              );
            })}
          </div>
        </div>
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
                  ? `Sequential non-overlapping poll on ${selectedNodeId} · ${streamProfile} profile`
                  : 'Stream standby — toggle Live Camera Feed ON to begin viewing'}
              </p>
            </div>

            <div className="flex items-center gap-2">
              {liveStreamEnabled && (
                <span className="px-2.5 py-1 rounded-md border border-slate-700 bg-slate-900 font-mono text-[11px] tabular-nums text-emerald-300">
                  {liveFps > 0 ? `${liveFps} FPS` : 'Syncing FPS...'}
                </span>
              )}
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
          </div>

          <div className="relative aspect-[4/3] w-full overflow-hidden rounded-xl border border-slate-800 bg-slate-950 flex items-center justify-center">
            {frameBase64 ? (
              <>
                <img
                  src={`data:image/jpeg;base64,${frameBase64}`}
                  alt={`Live camera feed from ${selectedNodeId}`}
                  className="h-full w-full object-contain bg-black"
                />
                <div className="absolute bottom-3 left-3 right-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-950/85 border border-slate-800/80 px-3 py-1.5 text-[11px] font-mono text-slate-200">
                  <span>
                    {selectedNodeId} · {streamProfile} JPEG
                  </span>
                  <span className="tabular-nums text-slate-300">
                    {frameAgeLabel}
                    {liveFps > 0 ? ` · ${liveFps} FPS` : ''}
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
                    ? 'ESP32-CAM checks remote settings every 2 seconds and starts pushing frames via 2048-byte HTTP chunks.'
                    : 'Turn ON "Start / Stop Live Camera Feed" above to stream roadside frames on demand.'}
                </p>
              </div>
            )}
          </div>

          {streamError && <p className="text-xs text-amber-300">{streamError}</p>}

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

      {/* 3. Manual LED & Buzzer Override + 16x2 Marquee LCD Override */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Manual LED & Buzzer Override Card */}
        <section className="lg:col-span-6 glass-panel rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <div className="p-2 rounded-lg bg-slate-900 border border-slate-800 text-amber-300">
                <Sliders className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-slate-50">
                  Manual Roadside Signal Override
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Directly test or force physical LEDs &amp; buzzer on {selectedNodeId}. PIR detection stays active.
                </p>
              </div>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={overrideEnabled}
              aria-label="Enable Manual LED and Buzzer Override"
              disabled={savingOverride}
              onClick={() =>
                applyOverrideState(
                  {
                    override_enabled: !overrideEnabled,
                    override_green: !overrideEnabled ? overrideGreen : false,
                    override_white: !overrideEnabled ? overrideWhite : false,
                    override_red: !overrideEnabled ? overrideRed : false,
                    override_buzzer: !overrideEnabled ? overrideBuzzer : false,
                  },
                  !overrideEnabled
                    ? `Manual signal override ENABLED on ${selectedNodeId}.`
                    : `${selectedNodeId} returned to Automatic road-safety LEDs.`
                )
              }
              className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer disabled:opacity-60 ${
                overrideEnabled
                  ? 'border-amber-400/60 bg-amber-500/20 text-amber-200'
                  : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
              }`}
            >
              <Power className="h-3.5 w-3.5" />
              {overrideEnabled ? 'Override: ON' : 'Auto Mode'}
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              {
                key: 'override_green',
                label: 'Green LED',
                pin: 'GPIO 25 · Safe',
                active: overrideGreen,
                activeCls: 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200',
                iconCls: 'text-emerald-400',
                toggle: () =>
                  applyOverrideState(
                    {
                      override_enabled: true,
                      override_green: !overrideGreen,
                      override_white: overrideWhite,
                      override_red: overrideRed,
                      override_buzzer: overrideBuzzer,
                    },
                    `Green LED turned ${!overrideGreen ? 'ON' : 'OFF'} (Manual Override).`
                  ),
              },
              {
                key: 'override_white',
                label: 'White LED',
                pin: 'GPIO 33 · Caution',
                active: overrideWhite,
                activeCls: 'border-slate-300/60 bg-slate-200/15 text-slate-100',
                iconCls: 'text-slate-100',
                toggle: () =>
                  applyOverrideState(
                    {
                      override_enabled: true,
                      override_green: overrideGreen,
                      override_white: !overrideWhite,
                      override_red: overrideRed,
                      override_buzzer: overrideBuzzer,
                    },
                    `White LED turned ${!overrideWhite ? 'ON' : 'OFF'} (Manual Override).`
                  ),
              },
              {
                key: 'override_red',
                label: 'Red LED',
                pin: 'GPIO 32 · Alert',
                active: overrideRed,
                activeCls: 'border-red-500/60 bg-red-500/20 text-red-200',
                iconCls: 'text-red-400',
                toggle: () =>
                  applyOverrideState(
                    {
                      override_enabled: true,
                      override_green: overrideGreen,
                      override_white: overrideWhite,
                      override_red: !overrideRed,
                      override_buzzer: overrideBuzzer,
                    },
                    `Red LED turned ${!overrideRed ? 'ON' : 'OFF'} (Manual Override).`
                  ),
              },
              {
                key: 'override_buzzer',
                label: 'Buzzer',
                pin: 'GPIO 19 · Siren',
                active: overrideBuzzer,
                activeCls: 'border-amber-500/60 bg-amber-500/20 text-amber-200',
                iconCls: 'text-amber-400',
                toggle: () =>
                  applyOverrideState(
                    {
                      override_enabled: true,
                      override_green: overrideGreen,
                      override_white: overrideWhite,
                      override_red: overrideRed,
                      override_buzzer: !overrideBuzzer,
                    },
                    `Buzzer turned ${!overrideBuzzer ? 'ON' : 'OFF'} (Manual Override).`
                  ),
              },
            ].map((item) => (
              <button
                key={item.key}
                type="button"
                disabled={savingOverride}
                onClick={item.toggle}
                className={`rounded-xl border p-3 text-left transition-colors cursor-pointer disabled:opacity-60 ${
                  overrideEnabled && item.active
                    ? item.activeCls
                    : 'border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  {item.key === 'override_buzzer' ? (
                    <Bell className={`h-4 w-4 ${overrideEnabled && item.active ? item.iconCls : 'text-slate-500'}`} />
                  ) : (
                    <Lightbulb className={`h-4 w-4 ${overrideEnabled && item.active ? item.iconCls : 'text-slate-500'}`} />
                  )}
                  <span className="font-mono text-[10px] font-semibold">
                    {overrideEnabled && item.active ? 'ON' : 'OFF'}
                  </span>
                </div>
                <p className="mt-2 text-xs font-semibold">{item.label}</p>
                <p className="font-mono text-[10px] text-slate-400">{item.pin}</p>
              </button>
            ))}
          </div>

          {/* Quick Hardware Presets */}
          <div className="pt-2 border-t border-slate-800/80 space-y-2">
            <p className="text-[11px] font-medium text-slate-400">Quick Roadside Presets</p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={savingOverride}
                onClick={() =>
                  applyOverrideState(
                    {
                      override_enabled: true,
                      override_green: false,
                      override_white: false,
                      override_red: true,
                      override_buzzer: true,
                    },
                    `Test Alert preset active on ${selectedNodeId} (Red LED + Buzzer ON).`
                  )
                }
                className="px-3 py-1.5 rounded-lg border border-red-500/40 bg-red-500/10 hover:bg-red-500/20 text-xs font-medium text-red-200 transition-colors cursor-pointer disabled:opacity-60"
              >
                Test Alert (Red + Buzzer)
              </button>
              <button
                type="button"
                disabled={savingOverride}
                onClick={() =>
                  applyOverrideState(
                    {
                      override_enabled: true,
                      override_green: false,
                      override_white: true,
                      override_red: false,
                      override_buzzer: false,
                    },
                    `Test Caution preset active on ${selectedNodeId} (White LED ON).`
                  )
                }
                className="px-3 py-1.5 rounded-lg border border-slate-600 bg-slate-800/60 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors cursor-pointer disabled:opacity-60"
              >
                Test Caution (White ON)
              </button>
              <button
                type="button"
                disabled={savingOverride}
                onClick={() =>
                  applyOverrideState(
                    {
                      override_enabled: true,
                      override_green: false,
                      override_white: false,
                      override_red: false,
                      override_buzzer: false,
                    },
                    `All manual outputs turned OFF on ${selectedNodeId}.`
                  )
                }
                className="px-3 py-1.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 text-xs font-medium text-slate-300 transition-colors cursor-pointer disabled:opacity-60"
              >
                All Signals OFF
              </button>
              <button
                type="button"
                disabled={savingOverride}
                onClick={() =>
                  applyOverrideState(
                    {
                      override_enabled: false,
                      override_green: false,
                      override_white: false,
                      override_red: false,
                      override_buzzer: false,
                    },
                    `${selectedNodeId} returned to Automatic road-safety mode.`
                  )
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-xs font-medium text-emerald-200 transition-colors cursor-pointer disabled:opacity-60"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Return to Auto Mode
              </button>
            </div>
          </div>
        </section>

        {/* 16x2 Custom LCD Message Override + Live Scrolling Marquee Preview */}
        <section className="lg:col-span-6 glass-panel rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <div className="p-2 rounded-lg bg-slate-900 border border-slate-800 text-sky-300">
                <Monitor className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-slate-50">
                  16×2 LCD Custom Message Override
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Lines &gt; 16 chars scroll smoothly left across the roadside display with a{' '}
                  <code className="font-mono text-slate-300">***</code> separator
                </p>
              </div>
            </div>

            <span
              className={`px-2.5 py-1 rounded-md border font-mono text-[11px] font-semibold ${
                overrideLcdEnabled
                  ? 'border-sky-400/50 bg-sky-500/15 text-sky-200'
                  : 'border-slate-800 bg-slate-900 text-slate-400'
              }`}
            >
              {overrideLcdEnabled ? 'CUSTOM MESSAGE ACTIVE' : 'AUTO ROAD STATUS'}
            </span>
          </div>

          {/* Live Backlit 16x2 LCD Simulator Screen */}
          <div className="rounded-xl border-2 border-slate-700 bg-[#0B1E12] p-4 shadow-inner">
            <div className="flex items-center justify-between text-[10px] font-mono text-emerald-500/70 mb-2">
              <span>HD44780 16×2 LIVE TICKER PREVIEW</span>
              <span>
                {overrideLcdEnabled ? 'CUSTOM OVERRIDE' : `AUTO (${currentRoadState})`} ·{' '}
                {lcdScrollSpeedMs} ms
              </span>
            </div>
            <div className="rounded-lg bg-[#11351C] border border-emerald-500/30 px-4 py-3 font-mono text-lg sm:text-xl tracking-[0.14em] text-[#98FF98] overflow-hidden select-none">
              <div className="whitespace-pre leading-7">{renderedPreviewLine1}</div>
              <div className="whitespace-pre leading-7">{renderedPreviewLine2}</div>
            </div>
          </div>

          {/* Line 1 & Line 2 Inputs */}
          <div className="space-y-3">
            <div>
              <div className="flex items-center justify-between text-xs mb-1">
                <label htmlFor="lcd-line-1" className="font-medium text-slate-300">
                  LCD Row 1
                </label>
                <span
                  className={`font-mono text-[11px] ${
                    lcdLine1.length > 16 ? 'text-sky-300' : 'text-slate-400'
                  }`}
                >
                  {lcdLine1.length} / 100 · {lcdLine1.length > 16 ? 'Will scroll' : 'Static'}
                </span>
              </div>
              <input
                id="lcd-line-1"
                type="text"
                maxLength={100}
                value={lcdLine1}
                onChange={(e) => {
                  setLcdDirty(true);
                  setLcdLine1(e.target.value);
                }}
                placeholder="e.g. ELEPHANT HERD CROSSING NEAR NORTH GATE — DRIVE AT 20 KM/H"
                className="w-full rounded-lg border border-slate-700/80 bg-slate-950/80 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>

            <div>
              <div className="flex items-center justify-between text-xs mb-1">
                <label htmlFor="lcd-line-2" className="font-medium text-slate-300">
                  LCD Row 2
                </label>
                <span
                  className={`font-mono text-[11px] ${
                    lcdLine2.length > 16 ? 'text-sky-300' : 'text-slate-400'
                  }`}
                >
                  {lcdLine2.length} / 100 · {lcdLine2.length > 16 ? 'Will scroll' : 'Static'}
                </span>
              </div>
              <input
                id="lcd-line-2"
                type="text"
                maxLength={100}
                value={lcdLine2}
                onChange={(e) => {
                  setLcdDirty(true);
                  setLcdLine2(e.target.value);
                }}
                placeholder="e.g. LOW BEAM HEADLIGHTS · DO NOT HONK"
                className="w-full rounded-lg border border-slate-700/80 bg-slate-950/80 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex items-center gap-2">
                <span className="text-xs text-slate-400">Scroll Speed:</span>
                <div className="flex items-center gap-1">
                  {SCROLL_SPEEDS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => {
                        setLcdDirty(true);
                        setLcdScrollSpeedMs(opt.value);
                      }}
                      className={`px-2.5 py-1 rounded-md border font-mono text-[11px] transition-colors cursor-pointer ${
                        lcdScrollSpeedMs === opt.value
                          ? 'border-sky-400/60 bg-sky-500/15 text-sky-200'
                          : 'border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={savingLcd}
                  onClick={handleSendLcdOverride}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-60 text-xs font-semibold text-white transition-colors cursor-pointer"
                >
                  <Send className="h-3.5 w-3.5" />
                  {savingLcd ? 'Sending...' : 'Send to LCD'}
                </button>
                <button
                  type="button"
                  disabled={savingLcd}
                  onClick={handleResetLcdAuto}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-xs font-medium text-slate-200 transition-colors cursor-pointer"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Reset to Auto Road Status
                </button>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
