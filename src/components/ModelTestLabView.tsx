import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import {
  Camera,
  ChevronDown,
  ChevronRight,
  Play,
  Upload,
  X,
  AlertCircle,
  CheckCircle2,
} from 'lucide-react';
import type { DetectResponse, HealthResponse, SensorNode } from '../types/wildlife';
import { API_BASE_URL, apiUrl } from '../lib/supabase';

interface ModelTestLabViewProps {
  authToken: string;
  nodes: SensorNode[];
  health: HealthResponse | null;
  onAlertCreated: () => Promise<void>;
}

const SAMPLE_CAMERA_FRAMES = [
  {
    id: 'deer',
    label: 'Chital Deer Crossing',
    path: '/src/assets/images/sample_deer_crossing_1797143193151.jpg',
    filename: 'sample_deer_crossing.jpg',
  },
  {
    id: 'elephant',
    label: 'Asian Elephant Shoulder',
    path: '/src/assets/images/sample_elephant_corridor_1797143194315.jpg',
    filename: 'sample_elephant_corridor.jpg',
  },
  {
    id: 'clear',
    label: 'Empty Forest Road',
    path: '/src/assets/images/sample_empty_road_1797143194338.jpg',
    filename: 'sample_empty_road.jpg',
  },
] as const;

const MAX_UPLOAD_WIDTH = 640;
const UPLOAD_JPEG_QUALITY = 0.75;

interface UploadImageDimensions {
  width: number;
  height: number;
  sizeBytes: number;
}

async function downscaleImageToJpeg(
  file: File,
  maxWidth = MAX_UPLOAD_WIDTH,
  quality = UPLOAD_JPEG_QUALITY
): Promise<{ file: File; dims: UploadImageDimensions }> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Could not decode image for compression.'));
      image.src = objectUrl;
    });

    const origW = img.naturalWidth || MAX_UPLOAD_WIDTH;
    const origH = img.naturalHeight || 480;
    const scale = origW > maxWidth ? maxWidth / origW : 1;
    const targetW = Math.max(1, Math.round(origW * scale));
    const targetH = Math.max(1, Math.round(origH * scale));

    const offscreen = document.createElement('canvas');
    offscreen.width = targetW;
    offscreen.height = targetH;
    const ctx = offscreen.getContext('2d');
    if (!ctx) {
      return {
        file,
        dims: { width: origW, height: origH, sizeBytes: file.size },
      };
    }

    ctx.drawImage(img, 0, 0, targetW, targetH);

    const blob = await new Promise<Blob | null>((resolve) =>
      offscreen.toBlob((b) => resolve(b), 'image/jpeg', quality)
    );
    if (!blob) {
      return {
        file,
        dims: { width: origW, height: origH, sizeBytes: file.size },
      };
    }

    const baseName = file.name.replace(/\.[^/.]+$/, '') || 'frame';
    const resizedFile = new File([blob], `${baseName}.jpg`, {
      type: 'image/jpeg',
      lastModified: Date.now(),
    });

    return {
      file: resizedFile,
      dims: { width: targetW, height: targetH, sizeBytes: resizedFile.size },
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export default function ModelTestLabView({
  authToken,
  nodes,
  health,
  onAlertCreated,
}: ModelTestLabViewProps) {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [uploadDims, setUploadDims] = useState<UploadImageDimensions | null>(null);
  const [confidencePct, setConfidencePct] = useState<number>(75);
  const [selectedNodeId, setSelectedNodeId] = useState<string>(nodes[0]?.id || 'NODE-01');
  const [mode, setMode] = useState<'dry_run' | 'live'>('dry_run');

  const [isDragging, setIsDragging] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [result, setResult] = useState<DetectResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [jsonExpanded, setJsonExpanded] = useState(false);

  // Webcam state
  const [webcamActive, setWebcamActive] = useState(false);
  const [webcamError, setWebcamError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (nodes.length > 0 && !nodes.some((n) => n.id === selectedNodeId)) {
      setSelectedNodeId(nodes[0].id);
    }
  }, [nodes, selectedNodeId]);

  const stopWebcam = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    setWebcamActive(false);
  }, []);

  useEffect(() => {
    return () => {
      stopWebcam();
    };
  }, [stopWebcam]);

  useEffect(() => {
    return () => {
      if (previewUrl && previewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, [previewUrl]);

  // Draw uploaded image + scaled Gemini Vision bounding boxes onto HTML5 <canvas>
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !previewUrl) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      canvas.width = img.naturalWidth || 640;
      canvas.height = img.naturalHeight || 480;

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      const predictions = result?.predictions ?? [];
      if (predictions.length === 0) return;

      // Predictions arrive in resized upload pixel space (<=640px wide); scale onto preview canvas
      const refW = uploadDims?.width || canvas.width;
      const refH = uploadDims?.height || canvas.height;
      const scaleX = canvas.width / refW;
      const scaleY = canvas.height / refH;

      const scaleFactor = Math.max(1, canvas.width / 640);
      const lineWidth = Math.round(3 * scaleFactor);
      const fontSize = Math.round(14 * scaleFactor);
      const padX = Math.round(8 * scaleFactor);
      const padY = Math.round(5 * scaleFactor);

      ctx.lineWidth = lineWidth;
      ctx.font = `600 ${fontSize}px "JetBrains Mono", monospace`;
      ctx.textBaseline = 'top';

      predictions.forEach((pred) => {
        const boxW = pred.width * scaleX;
        const boxH = pred.height * scaleY;
        const left = pred.x * scaleX - boxW / 2;
        const top = pred.y * scaleY - boxH / 2;

        // Crisp emerald/amber detection frame
        const boxColor = pred.confidence >= 0.75 ? '#10B981' : '#F59E0B';
        ctx.strokeStyle = boxColor;
        ctx.strokeRect(left, top, boxW, boxH);

        // Subtle fill tint inside box
        ctx.fillStyle = pred.confidence >= 0.75
          ? 'rgba(16, 185, 129, 0.12)'
          : 'rgba(245, 158, 11, 0.14)';
        ctx.fillRect(left, top, boxW, boxH);

        // High-contrast label tag above box (clamped inside top edge)
        const label = `${pred.class} ${Math.round(pred.confidence * 100)}%`;
        const metrics = ctx.measureText(label);
        const labelW = metrics.width + padX * 2;
        const labelH = fontSize + padY * 2;
        const labelX = Math.max(0, Math.min(left, canvas.width - labelW));
        const labelY = top - labelH >= 0 ? top - labelH : Math.max(0, top);

        ctx.fillStyle = '#090E16';
        ctx.fillRect(labelX, labelY, labelW, labelH);

        ctx.strokeStyle = boxColor;
        ctx.lineWidth = Math.max(1, Math.round(1.5 * scaleFactor));
        ctx.strokeRect(labelX, labelY, labelW, labelH);

        ctx.fillStyle = '#F8FAFC';
        ctx.fillText(label, labelX + padX, labelY + padY);
        ctx.lineWidth = lineWidth;
      });
    };
    img.src = previewUrl;
  }, [previewUrl, result, uploadDims]);

  const selectFileForTesting = (file: File) => {
    stopWebcam();
    setSelectedFile(file);
    setUploadDims(null);
    setResult(null);
    setErrorMsg(null);
    const objectUrl = URL.createObjectURL(file);
    setPreviewUrl(objectUrl);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const dropped = e.dataTransfer.files?.[0];
    if (dropped && dropped.type.startsWith('image/')) {
      selectFileForTesting(dropped);
    } else {
      setErrorMsg('Please drop a valid JPEG, PNG, or WebP image file.');
    }
  };

  const handleLoadSample = async (samplePath: string, filename: string) => {
    try {
      setErrorMsg(null);
      const response = await fetch(samplePath);
      if (!response.ok) {
        throw new Error('Could not load sample camera frame.');
      }
      const blob = await response.blob();
      const file = new File([blob], filename, { type: blob.type || 'image/jpeg' });
      selectFileForTesting(file);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load sample image.');
    }
  };

  const startWebcam = async () => {
    setWebcamError(null);
    setErrorMsg(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      streamRef.current = stream;
      setWebcamActive(true);
      requestAnimationFrame(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => {});
        }
      });
    } catch (err) {
      setWebcamError(
        err instanceof Error
          ? `Camera unavailable: ${err.message}`
          : 'Unable to access webcam.'
      );
    }
  };

  const captureFromWebcam = () => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0) return;

    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = video.videoWidth;
    tempCanvas.height = video.videoHeight;
    const ctx = tempCanvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0);

    tempCanvas.toBlob(
      (blob) => {
        if (!blob) return;
        const captured = new File([blob], `webcam_${Date.now()}.jpg`, {
          type: 'image/jpeg',
        });
        selectFileForTesting(captured);
      },
      'image/jpeg',
      0.9
    );
  };

  const runDetection = async (overrideMode?: 'dry_run' | 'live') => {
    if (!selectedFile) {
      setErrorMsg('Upload, capture, or pick a sample roadside frame first.');
      return;
    }

    const effectiveMode = overrideMode || mode;
    if (overrideMode && overrideMode !== mode) {
      setMode(overrideMode);
    }

    const activeNode = nodes.find((n) => n.id === selectedNodeId) || {
      id: selectedNodeId,
      latitude: 12.8007,
      longitude: 77.577,
      battery_voltage: 12.6,
    };

    setIsRunning(true);
    setErrorMsg(null);
    setResult(null);

    try {
      // Downscale to <=640px JPEG (0.75 quality) to match ESP32-CAM VGA and cut upload/vision latency
      const { file: optimizedFile, dims } = await downscaleImageToJpeg(
        selectedFile,
        MAX_UPLOAD_WIDTH,
        UPLOAD_JPEG_QUALITY
      );
      setUploadDims(dims);

      const formData = new FormData();
      formData.append('file', optimizedFile);
      formData.append('node_id', activeNode.id);
      formData.append('latitude', String(activeNode.latitude));
      formData.append('longitude', String(activeNode.longitude));
      formData.append('battery_voltage', String(activeNode.battery_voltage));
      formData.append('confidence_threshold', String(confidencePct / 100));
      formData.append('dry_run', effectiveMode === 'dry_run' ? 'true' : 'false');

      const requestHeaders: Record<string, string> = {
        'X-Lab-Mode': 'true',
        Authorization: `Bearer ${authToken}`,
      };

      const targetUrl = apiUrl('/api/detect');
      let response: Response;
      try {
        response = await fetch(targetUrl, {
          method: 'POST',
          headers: requestHeaders,
          body: formData,
        });
        if (API_BASE_URL && response.status === 404) {
          response = await fetch('/api/detect', {
            method: 'POST',
            headers: requestHeaders,
            body: formData,
          });
        }
      } catch (networkErr) {
        if (API_BASE_URL) {
          response = await fetch('/api/detect', {
            method: 'POST',
            headers: requestHeaders,
            body: formData,
          });
        } else {
          throw networkErr;
        }
      }

      const rawText = await response.text();
      let payload: Record<string, unknown> | null = null;
      if (rawText.trim()) {
        try {
          payload = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          payload = null;
        }
      }

      if (!response.ok) {
        const message =
          (payload && (typeof payload.detail === 'string' ? payload.detail : typeof payload.error === 'string' ? payload.error : null)) ||
          (rawText.trim()
            ? `Server returned HTTP ${response.status}: ${rawText.slice(0, 180)}`
            : `Server returned HTTP ${response.status} with an empty response body.`);
        throw new Error(message);
      }

      if (!payload) {
        throw new Error(
          `Received an empty or non-JSON response (HTTP ${response.status}). Check that VITE_API_BASE_URL is blank (or points to a live WildGuard backend).`
        );
      }

      const typed = payload as unknown as DetectResponse;
      setResult(typed);

      if (effectiveMode === 'live' && (typed.alert || typed.state === 'CAUTION')) {
        await onAlertCreated();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Detection request failed.');
    } finally {
      setIsRunning(false);
    }
  };

  const diag = health?.diagnostics;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-50">
          AI Model Test Lab
        </h1>
        <p className="text-sm text-slate-400 mt-1">
          Test wildlife detection models with uploaded photos, webcam frames, or trail-cam samples and optionally save live alerts to Supabase
        </p>
      </div>

      {diag && (diag.supabase_service_key_type === 'anon' || diag.supabase_service_key_type === 'sb_publishable') && (
        <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-5 py-3.5 flex items-start gap-3">
          <AlertCircle className="h-4 w-4 text-red-400 shrink-0 mt-0.5" />
          <p className="text-xs text-red-200 leading-relaxed">
            <span className="font-semibold text-red-100">Wrong Supabase server key:</span>{' '}
            <code className="font-mono text-red-100">SUPABASE_SERVICE_ROLE_KEY</code> is currently set to a public{' '}
            <code className="font-mono text-red-100">{diag.supabase_service_key_type}</code> key. Use the{' '}
            <span className="font-semibold text-red-100">service_role</span> (or <code className="font-mono text-red-100">sb_secret_...</code>) key from Supabase Project Settings &rarr; API Keys.
          </p>
        </div>
      )}

      {diag?.supabase_schema_missing && (
        <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-5 py-3.5 flex items-start gap-3">
          <AlertCircle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
          <p className="text-xs text-amber-200 leading-relaxed">
            <span className="font-semibold text-amber-100">Supabase tables not initialized yet.</span>{' '}
            Run <code className="font-mono text-amber-100">supabase/schema.sql</code> inside your Supabase SQL Editor before using Simulate Live Alert mode.
          </p>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left 5 Cols: Input Controls & Upload Zone */}
        <section className="lg:col-span-5 glass-panel rounded-xl p-5 space-y-5">
          <div>
            <h2 className="text-base font-semibold text-slate-50">
              Vision Input &amp; Controls
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Powered by <span className="font-mono text-emerald-400">{health?.gemini_model || 'gemini-3.5-flash-lite'}</span> — auto-resizes frames to 640px JPEG for low-latency detection.
            </p>
          </div>

          {/* Drag & Drop / File Picker / Webcam */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            className={`rounded-xl border border-dashed p-5 text-center transition-colors ${
              isDragging
                ? 'border-emerald-400 bg-emerald-500/10'
                : 'border-slate-700 bg-slate-950/55 hover:border-slate-600'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) selectFileForTesting(file);
              }}
            />

            <Upload className="h-6 w-6 text-slate-400 mx-auto" />
            <p className="mt-2.5 text-sm font-medium text-slate-200">
              Drop roadside camera photo here
            </p>
            <p className="mt-1 text-xs text-slate-400">
              JPEG, PNG, or WebP up to 10 MB
            </p>

            <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Choose File
              </button>
              <button
                type="button"
                onClick={webcamActive ? stopWebcam : startWebcam}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 text-xs font-medium text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Camera className="h-3.5 w-3.5 text-slate-300" />
                {webcamActive ? 'Close Webcam' : 'Capture from Webcam'}
              </button>
            </div>
          </div>

          {webcamError && (
            <p className="text-xs text-red-400">{webcamError}</p>
          )}

          {webcamActive && (
            <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-950 p-3">
              <video
                ref={videoRef}
                playsInline
                muted
                className="w-full rounded-lg bg-black aspect-[4/3] object-cover"
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={stopWebcam}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-700 text-xs font-medium text-slate-300 hover:text-white cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={captureFromWebcam}
                  className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer"
                >
                  Snap Frame
                </button>
              </div>
            </div>
          )}

          {/* Sample Trail-Cam Frames */}
          <div className="space-y-2">
            <p className="text-xs font-medium text-slate-400">
              Or load a Bannerghatta trail-cam sample frame
            </p>
            <div className="grid grid-cols-3 gap-2">
              {SAMPLE_CAMERA_FRAMES.map((sample) => (
                <button
                  key={sample.id}
                  type="button"
                  onClick={() => handleLoadSample(sample.path, sample.filename)}
                  className="group text-left rounded-lg overflow-hidden border border-slate-800 hover:border-slate-600 bg-slate-950/70 transition-colors cursor-pointer"
                >
                  <img
                    src={sample.path}
                    alt={sample.label}
                    referrerPolicy="no-referrer"
                    className="h-16 w-full object-cover group-hover:opacity-90 transition-opacity"
                  />
                  <div className="px-2 py-1.5 text-[11px] font-medium text-slate-300 truncate">
                    {sample.label}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Inference Parameters */}
          <div className="space-y-4 pt-3 border-t border-slate-800/80">
            {/* Confidence Slider */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="confidence-slider" className="font-medium text-slate-300">
                  Confidence Threshold
                </label>
                <span className="font-mono tabular-nums font-semibold text-emerald-400">
                  {confidencePct}%
                </span>
              </div>
              <input
                id="confidence-slider"
                type="range"
                min={20}
                max={95}
                step={1}
                value={confidencePct}
                onChange={(e) => setConfidencePct(Number(e.target.value))}
                className="w-full accent-emerald-500 cursor-pointer"
              />
              <div className="flex justify-between text-[11px] font-mono tabular-nums text-slate-500">
                <span>20%</span>
                <span>Default 75%</span>
                <span>95%</span>
              </div>
            </div>

            {/* Node Selector */}
            <div className="space-y-1.5">
              <label htmlFor="node-selector" className="block text-xs font-medium text-slate-300">
                Emulated Roadside Sensor Node
              </label>
              <select
                id="node-selector"
                value={selectedNodeId}
                onChange={(e) => setSelectedNodeId(e.target.value)}
                className="w-full rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
              >
                {nodes.map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.id} — {node.name} ({node.latitude.toFixed(4)}, {node.longitude.toFixed(4)})
                  </option>
                ))}
              </select>
            </div>

            {/* Dry Run vs Simulate Live Alert */}
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-slate-300">
                Execution Mode
              </span>
              <div className="grid grid-cols-1 gap-2">
                <button
                  type="button"
                  onClick={() => setMode('dry_run')}
                  className={`text-left px-3.5 py-2.5 rounded-lg border text-xs transition-colors cursor-pointer ${
                    mode === 'dry_run'
                      ? 'border-emerald-500/70 bg-emerald-500/10 text-slate-50'
                      : 'border-slate-800 bg-slate-950/60 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <div className="font-semibold">Dry Run (Test Only)</div>
                  <div className="text-[11px] text-slate-400 mt-0.5">
                    Runs Gemini Vision inference and renders bounding boxes without writing to database.
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setMode('live')}
                  className={`text-left px-3.5 py-2.5 rounded-lg border text-xs transition-colors cursor-pointer ${
                    mode === 'live'
                      ? 'border-amber-500/70 bg-amber-500/10 text-slate-50'
                      : 'border-slate-800 bg-slate-950/60 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <div className="font-semibold">
                    Simulate Live Alert (Save to Supabase &amp; Trigger Dashboard/App)
                  </div>
                  <div className="text-[11px] text-slate-400 mt-0.5">
                    Uploads frame, inserts ACTIVE alert, pulses map marker, and fires audio alarm.
                  </div>
                </button>
              </div>
            </div>

            <button
              type="button"
              disabled={!selectedFile || isRunning}
              onClick={() => runDetection()}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-semibold text-white transition-colors cursor-pointer"
            >
              <Play className="h-4 w-4" />
              {isRunning
                ? 'Running Gemini Vision Inference...'
                : mode === 'live'
                ? 'Run & Trigger Live Alert'
                : 'Run Animal Detection'}
            </button>

            {errorMsg && (
              <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-300">
                {errorMsg}
              </div>
            )}
          </div>
        </section>

        {/* Right 7 Cols: HTML5 Bounding Box Canvas & Diagnostics Panel */}
        <section className="lg:col-span-7 space-y-6">
          {/* Canvas Card */}
          <div className="glass-panel rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-slate-50">
                  Visual Inference Canvas
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Bounding boxes converted from Gemini Vision 0–1000 coordinates into exact pixel (x, y, width, height) frames
                </p>
              </div>
              {selectedFile && (
                <div className="text-right">
                  <span className="block font-mono text-xs text-slate-300 truncate max-w-[240px]">
                    {selectedFile.name}
                  </span>
                  {uploadDims && (
                    <span className="block font-mono text-[11px] tabular-nums text-slate-500">
                      Sent {uploadDims.width}&times;{uploadDims.height} JPEG &middot;{' '}
                      {Math.max(1, Math.round(uploadDims.sizeBytes / 1024))} KB
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="relative min-h-[340px] w-full rounded-xl border border-slate-800/80 bg-[#070B12] flex items-center justify-center overflow-hidden">
              {previewUrl ? (
                <canvas
                  ref={canvasRef}
                  className="max-h-[460px] max-w-full h-auto w-auto object-contain"
                />
              ) : (
                <div className="px-6 py-16 text-center space-y-2">
                  <p className="text-sm font-medium text-slate-300">
                    No test image loaded
                  </p>
                  <p className="text-xs text-slate-500">
                    Select a file, capture via webcam, or choose one of the Bannerghatta trail-cam frames on the left.
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* Diagnostics Panel */}
          <div className="glass-panel rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
              <h3 className="text-base font-semibold text-slate-50">
                Inference Diagnostics
              </h3>
              {result && (
                <span
                  className={`inline-flex items-center gap-1.5 text-xs font-semibold ${
                    result.alert ? 'text-red-400' : 'text-emerald-400'
                  }`}
                >
                  {result.alert ? (
                    <>
                      <AlertCircle className="h-3.5 w-3.5" />
                      Wildlife Detected ({result.species})
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      Road Clear
                    </>
                  )}
                </span>
              )}
            </div>

            {!result ? (
              <div className="px-5 py-8 text-xs text-slate-400">
                Run inference to inspect species predictions, Gemini Vision latency, persistence status, and the raw JSON payload.
              </div>
            ) : (
              <div className="divide-y divide-slate-800/70">
                {/* Summary Stats Row */}
                <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-800/70">
                  <div className="p-4">
                    <p className="text-xs text-slate-400">AI Inference</p>
                    <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-slate-50">
                      {result.inference_ms ?? result.latency_ms} ms
                    </p>
                    {result.model_used && (
                      <p className="mt-1 font-mono text-[11px] text-emerald-400/90 truncate" title={result.model_used}>
                        {result.model_used}
                      </p>
                    )}
                  </div>
                  <div className="p-4">
                    <p className="text-xs text-slate-400">Total Pipeline</p>
                    <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-slate-50">
                      {result.total_ms ?? result.latency_ms} ms
                    </p>
                    <p className="mt-1 text-[11px] text-slate-400">
                      {result.saved_to_db ? 'Incl. storage & DB' : 'API end-to-end'}
                    </p>
                  </div>
                  <div className="p-4">
                    <p className="text-xs text-slate-400">Detections &ge; {confidencePct}%</p>
                    <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-slate-50">
                      {result.predictions.length}
                    </p>
                  </div>
                  <div className="p-4">
                    <p className="text-xs text-slate-400">Saved to Supabase</p>
                    <p
                      className={`mt-1 font-mono text-xl font-semibold ${
                        result.saved_to_db ? 'text-emerald-400' : 'text-slate-300'
                      }`}
                    >
                      {result.saved_to_db ? 'Yes' : 'No'}
                    </p>
                    {result.save_reason && (
                      <p className="mt-1 text-[11px] text-slate-400 leading-snug">
                        {result.save_reason}
                      </p>
                    )}
                    {!result.saved_to_db && result.alert && mode === 'dry_run' && (
                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={() => runDetection('live')}
                        className="mt-2 inline-block text-[11px] font-semibold text-amber-400 hover:text-amber-300 underline cursor-pointer"
                      >
                        Save this alert to Supabase now
                      </button>
                    )}
                    {result.saved_to_db && result.image_url && (
                      <a
                        href={result.image_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="mt-1.5 inline-block text-[11px] font-medium text-emerald-400 hover:text-emerald-300 underline"
                      >
                        View stored photo
                      </a>
                    )}
                  </div>
                </div>

                {/* Detected Species List */}
                <div className="p-5 space-y-2.5">
                  <p className="text-xs font-medium text-slate-400">Detected Species</p>
                  {result.predictions.length === 0 ? (
                    <p className="text-xs text-slate-300">
                      No wildlife classes met the {confidencePct}% confidence threshold.
                    </p>
                  ) : (
                    <div className="divide-y divide-slate-800/60 border border-slate-800/70 rounded-lg overflow-hidden">
                      {result.predictions.map((pred, idx) => (
                        <div
                          key={`${pred.class}-${idx}`}
                          className="px-4 py-2.5 flex items-center justify-between gap-4 text-xs bg-slate-950/40"
                        >
                          <div className="font-semibold text-slate-100">{pred.class}</div>
                          <div className="font-mono tabular-nums text-slate-400">
                            box({Math.round(pred.x)}, {Math.round(pred.y)}, {Math.round(pred.width)}&times;
                            {Math.round(pred.height)})
                          </div>
                          <div className="font-mono tabular-nums font-semibold text-emerald-400">
                            {(pred.confidence * 100).toFixed(1)}%
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Collapsible Raw JSON Viewer */}
                <div className="p-5">
                  <button
                    type="button"
                    onClick={() => setJsonExpanded((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-300 hover:text-slate-50 cursor-pointer"
                  >
                    {jsonExpanded ? (
                      <ChevronDown className="h-4 w-4" />
                    ) : (
                      <ChevronRight className="h-4 w-4" />
                    )}
                    Raw JSON Response
                  </button>

                  {jsonExpanded && (
                    <pre className="mt-3 p-4 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-300 overflow-x-auto max-h-72">
                      {JSON.stringify(result, null, 2)}
                    </pre>
                  )}
                </div>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
