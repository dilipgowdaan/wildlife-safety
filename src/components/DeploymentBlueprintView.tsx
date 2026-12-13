import { useEffect, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import type { DeliverableFile } from '../types/wildlife';

const BENCH_TEST_WIRING = [
  {
    devkit: 'GPIO 17 (TX2)',
    direction: '--->',
    cam: 'GPIO 14 (RX1)',
    notes: 'Sends CAPTURE command from DevKit V1 to ESP32-CAM (keeps USB Serial Monitor free!)',
  },
  {
    devkit: 'GPIO 16 (RX2)',
    direction: '<---',
    cam: 'GPIO 15 (TX1)',
    notes: 'Sends live logs + Gemini Vision result + saved Photo URL back to DevKit V1 Serial Monitor',
  },
  {
    devkit: 'GND',
    direction: '----',
    cam: 'GND',
    notes: 'Mandatory Common Ground between both ESP32 boards',
  },
  {
    devkit: 'USB 5V (PC)',
    direction: 'Power',
    cam: '5V pin (1A–2A)',
    notes: 'Use a stable 5V supply on ESP32-CAM so Wi-Fi + camera capture never brown out',
  },
];

const DEVKIT_PINOUT = [
  { component: 'PIR Motion Sensor (HC-SR501)', signal: 'OUT', gpio: 'GPIO 13', notes: 'VCC -> 5V (VIN), GND -> GND' },
  { component: 'Ultrasonic Sensor (HC-SR04)', signal: 'TRIG', gpio: 'GPIO 14', notes: 'VCC -> 5V (VIN), GND -> GND' },
  {
    component: 'Ultrasonic Sensor (HC-SR04)',
    signal: 'ECHO',
    gpio: 'GPIO 27',
    notes: 'Requires 5V to 3.3V divider: ECHO -> 1kΩ -> GPIO 27 -> 2kΩ -> GND',
  },
  { component: 'Manual Demo Push Button', signal: 'SIG', gpio: 'GPIO 26', notes: 'Other leg -> GND (internal INPUT_PULLUP)' },
  { component: '16x2 I2C LCD Display (0x27)', signal: 'SDA / SCL', gpio: 'GPIO 21 / 22', notes: 'VCC -> 5V (VIN), GND -> GND' },
  { component: 'Green Status LED (Road Safe)', signal: 'Anode (+)', gpio: 'GPIO 25', notes: '220Ω series resistor; Cathode -> GND' },
  { component: 'White Status LED (Scanning)', signal: 'Anode (+)', gpio: 'GPIO 33', notes: '220Ω series resistor; Cathode -> GND' },
  { component: 'Red Status LED (Wildlife Alert)', signal: 'Anode (+)', gpio: 'GPIO 32', notes: '220Ω series resistor; Cathode -> GND' },
  { component: 'Active Buzzer (Animal-Safe Pulse)', signal: 'Positive (+)', gpio: 'GPIO 19', notes: 'Negative -> GND (or NPN transistor driver)' },
  { component: 'ESP32-CAM Serial2 UART Link', signal: 'RX2 / TX2', gpio: 'GPIO 16 / 17', notes: 'GPIO 16 -> CAM U0TXD, GPIO 17 -> CAM U0RXD + Common GND' },
];

export default function DeploymentBlueprintView() {
  const [files, setFiles] = useState<DeliverableFile[]>([]);
  const [selectedId, setSelectedId] = useState<string>('test-esp32-cam');
  const [loading, setLoading] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/deliverables')
      .then((res) => res.json())
      .then((data) => {
        if (!active) return;
        const list = Array.isArray(data.files) ? (data.files as DeliverableFile[]) : [];
        setFiles(list);
        if (list.length > 0) {
          const preferred = list.find((f) => f.id === 'test-esp32-cam') || list[0];
          setSelectedId(preferred.id);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const activeFile = files.find((f) => f.id === selectedId) || files[0] || null;

  const handleCopy = async (file: DeliverableFile) => {
    try {
      await navigator.clipboard.writeText(file.content);
      setCopiedId(file.id);
      window.setTimeout(() => setCopiedId(null), 1800);
    } catch {
      // Clipboard fallback ignored if blocked in iframe
    }
  };

  const handleDownload = (file: DeliverableFile) => {
    const blob = new Blob([file.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = file.filename.split('/').pop() || 'artifact.txt';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-50">
          ESP32 Bench Test &amp; Firmware Stack
        </h1>
        <p className="text-sm text-slate-400 mt-1">
          Copy ready-to-flash Arduino test sketches for ESP32-CAM + DevKit V1, view Serial Monitor output, and push live photos to this dashboard
        </p>
      </div>

      {/* Quick 3-Wire Bench Test Wiring Card */}
      <section className="glass-panel rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800/80">
          <h2 className="text-base font-semibold text-slate-50">
            Quick Bench Test Wiring (ESP32 DevKit V1 &harr; ESP32-CAM)
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Wire just 3 jumper wires below, flash <code className="font-mono text-slate-200">test_esp32_devkit_v1.ino</code> and{' '}
            <code className="font-mono text-slate-200">test_esp32_cam.ino</code>, open Serial Monitor at 115200 baud, and type{' '}
            <code className="font-mono text-emerald-300">c</code> (or press the DevKit BOOT button) to capture a photo, run Gemini Vision AI, and push it live to this webpage.
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/70 text-xs font-medium text-slate-400">
                <th className="py-3 px-5">ESP32 DevKit V1</th>
                <th className="py-3 px-4">Link</th>
                <th className="py-3 px-4">AI-Thinker ESP32-CAM</th>
                <th className="py-3 px-5">Purpose</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-xs">
              {BENCH_TEST_WIRING.map((row) => (
                <tr key={row.devkit} className="hover:bg-slate-800/30">
                  <td className="py-2.5 px-5 font-mono text-emerald-400 whitespace-nowrap">
                    {row.devkit}
                  </td>
                  <td className="py-2.5 px-4 font-mono text-slate-500 whitespace-nowrap">
                    {row.direction}
                  </td>
                  <td className="py-2.5 px-4 font-mono text-amber-300 whitespace-nowrap">
                    {row.cam}
                  </td>
                  <td className="py-2.5 px-5 text-slate-300">{row.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Full Stack Source Code Explorer */}
      <section className="glass-panel rounded-xl overflow-hidden">
        <div className="grid grid-cols-1 lg:grid-cols-12 min-h-[560px]">
          {/* File Selector List */}
          <aside className="lg:col-span-4 border-b lg:border-b-0 lg:border-r border-slate-800/80 bg-slate-950/40">
            <div className="px-5 py-4 border-b border-slate-800/80">
              <h2 className="text-sm font-semibold text-slate-50">
                Firmware &amp; Deployment Files
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Copy or download bench test sketches, production firmware, SQL, and FastAPI backend
              </p>
            </div>

            <div className="divide-y divide-slate-800/60 max-h-[600px] overflow-y-auto">
              {loading ? (
                <div className="p-5 text-xs text-slate-400">Loading workspace artifacts...</div>
              ) : (
                files.map((file) => {
                  const isSelected = activeFile?.id === file.id;
                  return (
                    <button
                      key={file.id}
                      type="button"
                      onClick={() => setSelectedId(file.id)}
                      className={`w-full text-left px-5 py-3.5 transition-colors cursor-pointer ${
                        isSelected
                          ? 'bg-emerald-500/10 text-slate-50'
                          : 'text-slate-300 hover:bg-slate-900/70'
                      }`}
                    >
                      <div className={`text-[11px] font-medium ${isSelected ? 'text-emerald-400' : 'text-slate-400'}`}>
                        {file.section}
                      </div>
                      <div className="mt-0.5 font-mono text-xs font-semibold text-slate-100 truncate">
                        {file.filename}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          {/* Code Viewer */}
          <div className="lg:col-span-8 flex flex-col">
            {activeFile ? (
              <>
                <div className="px-5 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="font-mono text-sm font-semibold text-slate-50 truncate">
                      {activeFile.filename}
                    </h3>
                    <p className="text-xs text-slate-400 mt-0.5">{activeFile.summary}</p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleCopy(activeFile)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-700 bg-slate-800/70 hover:bg-slate-800 text-xs font-medium text-slate-200 cursor-pointer whitespace-nowrap"
                    >
                      {copiedId === activeFile.id ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          Copy
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownload(activeFile)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white cursor-pointer whitespace-nowrap"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Download
                    </button>
                  </div>
                </div>
                <pre className="flex-1 p-5 bg-[#05090E] text-xs font-mono text-slate-300 overflow-auto max-h-[600px] leading-relaxed">
                  <code>{activeFile.content}</code>
                </pre>
              </>
            ) : (
              <div className="p-8 text-xs text-slate-400">
                Select a deployment artifact from the list to inspect its source code.
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Full Roadside Hardware Pinout Reference */}
      <section className="glass-panel rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800/80">
          <h2 className="text-base font-semibold text-slate-50">
            Full Field Deployment Pinout (ESP32 DevKit V1 + Sensors &amp; LCD)
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Reference wiring when moving from bench test to full roadside assembly with PIR, HC-SR04, 16x2 I2C LCD, LEDs, and buzzer
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/70 text-xs font-medium text-slate-400">
                <th className="py-3 px-5">Component</th>
                <th className="py-3 px-4">Signal</th>
                <th className="py-3 px-4">ESP32 GPIO</th>
                <th className="py-3 px-5">Wiring &amp; Protection Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-xs">
              {DEVKIT_PINOUT.map((row) => (
                <tr key={`${row.component}-${row.signal}`} className="hover:bg-slate-800/30">
                  <td className="py-2.5 px-5 font-medium text-slate-100 whitespace-nowrap">
                    {row.component}
                  </td>
                  <td className="py-2.5 px-4 font-mono text-slate-300 whitespace-nowrap">
                    {row.signal}
                  </td>
                  <td className="py-2.5 px-4 font-mono text-emerald-400 whitespace-nowrap">
                    {row.gpio}
                  </td>
                  <td className="py-2.5 px-5 text-slate-400">{row.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
