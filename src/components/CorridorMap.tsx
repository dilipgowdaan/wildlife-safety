import { useEffect, useRef } from 'react';
import L from 'leaflet';
import type { SensorNode, WildlifeAlert } from '../types/wildlife';
import { formatRelativeTime, isSafeImageUrl, NODE_OFFLINE_THRESHOLD_MS } from '../lib/supabase';

function isNodeOfflineNow(node: SensorNode): boolean {
  if (node.is_virtual || node.id === 'NODE-02') return false;
  if (node.status === 'OFFLINE') return true;
  if (node.status === 'MAINTENANCE') return false;
  const lastMs = Date.parse(node.last_seen);
  if (!Number.isFinite(lastMs)) return true;
  return Date.now() - lastMs > NODE_OFFLINE_THRESHOLD_MS;
}

interface CorridorMapProps {
  nodes: SensorNode[];
  alerts: WildlifeAlert[];
  selectedNodeId?: string | null;
  onSelectNode?: (nodeId: string) => void;
}

/**
 * Builds a DOM-safe Leaflet popup element without raw HTML interpolation.
 */
function buildPopupElement(node: SensorNode, liveAlert: WildlifeAlert | undefined): HTMLElement {
  const container = document.createElement('div');
  container.style.width = '260px';
  container.style.overflow = 'hidden';
  container.style.borderRadius = '12px';

  if (liveAlert && isSafeImageUrl(liveAlert.image_url)) {
    const img = document.createElement('img');
    img.src = liveAlert.image_url;
    img.alt = `${liveAlert.species} detected at ${node.id}`;
    img.referrerPolicy = 'no-referrer';
    img.style.width = '100%';
    img.style.height = '132px';
    img.style.objectFit = 'cover';
    img.style.display = 'block';
    img.style.backgroundColor = '#0F172A';
    container.appendChild(img);
  }

  const body = document.createElement('div');
  body.style.padding = '12px 14px';

  const headerRow = document.createElement('div');
  headerRow.style.display = 'flex';
  headerRow.style.justifyContent = 'space-between';
  headerRow.style.alignItems = 'baseline';
  headerRow.style.gap = '8px';

  const titleEl = document.createElement('div');
  titleEl.textContent = node.is_virtual || node.id === 'NODE-02' ? `${node.id} (Virtual)` : node.id;
  titleEl.style.fontWeight = '700';
  titleEl.style.fontSize = '14px';
  titleEl.style.color = '#F8FAFC';

  const isActive = liveAlert?.status === 'ACTIVE';
  const isCaution = liveAlert?.status === 'CAUTION';
  const isOffline = isNodeOfflineNow(node);

  const statusEl = document.createElement('div');
  if (isActive && liveAlert) {
    statusEl.textContent = `Alert: ${liveAlert.species}`;
    statusEl.style.color = '#F87171';
  } else if (isCaution && liveAlert) {
    statusEl.textContent = `GO SLOW: ${liveAlert.species}`;
    statusEl.style.color = '#FBBF24';
  } else if (isOffline) {
    statusEl.textContent = 'OFFLINE / CAUTION';
    statusEl.style.color = '#FBBF24';
  } else {
    statusEl.textContent = 'Road Safe';
    statusEl.style.color = '#34D399';
  }
  statusEl.style.fontSize = '12px';
  statusEl.style.fontWeight = '600';

  headerRow.appendChild(titleEl);
  headerRow.appendChild(statusEl);
  body.appendChild(headerRow);

  const nameEl = document.createElement('div');
  nameEl.textContent = node.name;
  nameEl.style.fontSize = '12px';
  nameEl.style.color = '#CBD5E1';
  nameEl.style.marginTop = '4px';
  body.appendChild(nameEl);

  const metaEl = document.createElement('div');
  metaEl.style.fontSize = '11px';
  metaEl.style.color = '#94A3B8';
  metaEl.style.marginTop = '8px';
  metaEl.style.fontFamily = "'JetBrains Mono', monospace";

  if (isActive && liveAlert) {
    const confPct = Math.round(liveAlert.confidence * 100);
    const verifiedAt = liveAlert.last_verified_at || liveAlert.created_at;
    metaEl.textContent = `${confPct}% match · Verified ${formatRelativeTime(verifiedAt)}`;
  } else if (isCaution && liveAlert) {
    const expiryMs = liveAlert.caution_until
      ? new Date(liveAlert.caution_until).getTime()
      : new Date(liveAlert.last_verified_at || liveAlert.created_at).getTime() + 60_000;
    const remSec = Math.max(0, Math.ceil((expiryMs - Date.now()) / 1000));
    metaEl.style.color = '#FCD34D';
    metaEl.textContent = `Wildlife recently seen · Clear in ~${remSec}s`;
  } else if (isOffline) {
    metaEl.style.color = '#FCD34D';
    metaEl.textContent = `Heartbeat lost · Last seen ${formatRelativeTime(node.last_seen)}`;
  } else {
    const rssiText = typeof node.wifi_rssi === 'number' ? ` · ${node.wifi_rssi} dBm` : '';
    metaEl.textContent = `${node.latitude.toFixed(4)}, ${node.longitude.toFixed(4)}${rssiText}`;
  }
  body.appendChild(metaEl);

  container.appendChild(body);
  return container;
}

export default function CorridorMap({
  nodes,
  alerts,
  selectedNodeId,
  onSelectNode,
}: CorridorMapProps) {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapInstanceRef = useRef<L.Map | null>(null);
  const markersLayerRef = useRef<L.LayerGroup | null>(null);

  // Initialize Leaflet map once
  useEffect(() => {
    if (!mapContainerRef.current || mapInstanceRef.current) return;

    const map = L.map(mapContainerRef.current, {
      center: [12.793, 77.584],
      zoom: 13,
      zoomControl: true,
      attributionControl: true,
    });

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);

    markersLayerRef.current = L.layerGroup().addTo(map);
    mapInstanceRef.current = map;

    const resizeTimer = window.setTimeout(() => {
      map.invalidateSize();
    }, 150);

    return () => {
      window.clearTimeout(resizeTimer);
      map.remove();
      mapInstanceRef.current = null;
      markersLayerRef.current = null;
    };
  }, []);

  // Re-render markers whenever nodes, alerts, or selection change
  useEffect(() => {
    const map = mapInstanceRef.current;
    const layerGroup = markersLayerRef.current;
    if (!map || !layerGroup) return;

    layerGroup.clearLayers();

    // Priority per node: ACTIVE takes precedence over CAUTION
    const liveAlertByNode = new Map<string, WildlifeAlert>();
    for (const alert of alerts) {
      if (alert.status === 'ACTIVE') {
        if (!liveAlertByNode.has(alert.node_id) || liveAlertByNode.get(alert.node_id)?.status !== 'ACTIVE') {
          liveAlertByNode.set(alert.node_id, alert);
        }
      } else if (alert.status === 'CAUTION') {
        if (!liveAlertByNode.has(alert.node_id)) {
          liveAlertByNode.set(alert.node_id, alert);
        }
      }
    }

    const bounds: L.LatLngExpression[] = [];

    nodes.forEach((node) => {
      const liveAlert = liveAlertByNode.get(node.id);
      const isAlerting = liveAlert?.status === 'ACTIVE';
      const isCaution = liveAlert?.status === 'CAUTION';
      const isOffline = isNodeOfflineNow(node);

      const iconHtml = isAlerting
        ? '<div class="wildguard-marker-wrapper"><div class="wildguard-marker-pulse"></div><div class="wildguard-marker-core wildguard-marker-core--alert"></div></div>'
        : isCaution || isOffline
        ? '<div class="wildguard-marker-wrapper"><div class="wildguard-marker-pulse wildguard-marker-pulse--caution"></div><div class="wildguard-marker-core wildguard-marker-core--caution"></div></div>'
        : '<div class="wildguard-marker-wrapper"><div class="wildguard-marker-core wildguard-marker-core--safe"></div></div>';

      const icon = L.divIcon({
        className: 'wildguard-div-icon',
        html: iconHtml,
        iconSize: [24, 24],
        iconAnchor: [12, 12],
        popupAnchor: [0, -14],
      });

      const marker = L.marker([node.latitude, node.longitude], { icon });
      const popupDom = buildPopupElement(node, liveAlert);
      marker.bindPopup(popupDom, { maxWidth: 270 });

      marker.on('click', () => {
        onSelectNode?.(node.id);
      });

      marker.addTo(layerGroup);
      bounds.push([node.latitude, node.longitude]);

      if (isAlerting || isCaution || selectedNodeId === node.id) {
        marker.openPopup();
      }
    });

    if (bounds.length >= 2 && !selectedNodeId) {
      map.fitBounds(L.latLngBounds(bounds), { padding: [48, 48], maxZoom: 14 });
    } else if (selectedNodeId) {
      const target = nodes.find((n) => n.id === selectedNodeId);
      if (target) {
        map.panTo([target.latitude, target.longitude], { animate: true });
      }
    }
  }, [nodes, alerts, selectedNodeId, onSelectNode]);

  return (
    <div className="relative h-[400px] w-full overflow-hidden rounded-xl border border-slate-800/80 bg-[#0B1220]">
      <div ref={mapContainerRef} className="h-full w-full z-0" />
    </div>
  );
}
