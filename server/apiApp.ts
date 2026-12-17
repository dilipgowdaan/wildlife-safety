import crypto from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import multer from 'multer';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

function cleanEnv(raw: string | undefined): string {
  return (raw || '').trim().replace(/^["']|["']$/g, '').trim();
}

function detectSupabaseKeyType(
  key: string
): 'unset' | 'service_role' | 'anon' | 'sb_secret' | 'sb_publishable' | 'unknown' {
  if (!key) return 'unset';
  if (key.startsWith('sb_secret_')) return 'sb_secret';
  if (key.startsWith('sb_publishable_')) return 'sb_publishable';
  const parts = key.split('.');
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { role?: string };
      if (payload.role === 'service_role') return 'service_role';
      if (payload.role === 'anon') return 'anon';
    } catch {
      return 'unknown';
    }
  }
  return 'unknown';
}

interface BBoxPrediction {
  class: string;
  confidence: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

type StreamProfile = 'FAST' | 'BALANCED' | 'SHARP';
type RoadState = 'SAFE' | 'ALERT' | 'CAUTION';

interface NodeSyncState {
  flash_enabled: boolean;
  live_stream_enabled: boolean;
  stream_profile: StreamProfile;
  road_state: RoadState;
  active_species: string | null;
  state_command_seq: number;
  override_enabled: boolean;
  override_green: boolean;
  override_white: boolean;
  override_red: boolean;
  override_buzzer: boolean;
  override_lcd_enabled: boolean;
  override_lcd_line1: string;
  override_lcd_line2: string;
  lcd_scroll_speed_ms: number;
}

interface NodeSyncPayload {
  ok: true;
  flash_enabled: boolean;
  live_stream: boolean;
  stream_profile: StreamProfile;
  road_state: RoadState;
  active_species: string | null;
  state_command_seq: number;
  override_enabled: boolean;
  override_green: boolean;
  override_white: boolean;
  override_red: boolean;
  override_buzzer: boolean;
  override_lcd_enabled: boolean;
  override_lcd_line1: string;
  override_lcd_line2: string;
  lcd_scroll_speed_ms: number;
}

interface NodeRecord extends NodeSyncState {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  battery_voltage: number;
  status: 'ONLINE' | 'OFFLINE' | 'MAINTENANCE';
  last_seen: string;
  wifi_rssi: number;
  latest_frame_base64?: string | null;
  latest_frame_at?: string | null;
  is_virtual?: boolean;
}

interface AlertRecord {
  id: string;
  node_id: string;
  species: string;
  confidence: number;
  image_url: string;
  latitude: number;
  longitude: number;
  battery_voltage: number;
  status: 'ACTIVE' | 'CAUTION' | 'CLEARED' | 'RESOLVED';
  last_verified_at: string;
  caution_until: string | null;
  created_at: string;
}

const GEMINI_API_KEY =
  cleanEnv(process.env.USER_GEMINI_API_KEY) ||
  cleanEnv(process.env.GOOGLE_API_KEY) ||
  cleanEnv(process.env.GEMINI_API_KEY);
const GEMINI_MODEL = cleanEnv(process.env.GEMINI_MODEL) || 'gemini-3.5-flash-lite';
const GEMINI_FALLBACK_MODEL = 'gemini-4-hydrogen';
const SUPABASE_URL = cleanEnv(process.env.SUPABASE_URL).replace(/\/+$/, '');
const SUPABASE_SERVICE_ROLE_KEY = cleanEnv(process.env.SUPABASE_SERVICE_ROLE_KEY);
const STORAGE_BUCKET = cleanEnv(process.env.SUPABASE_STORAGE_BUCKET) || 'wildlife-images';
const ADMIN_USERNAME = cleanEnv(process.env.ADMIN_USERNAME) || 'Admin';
const ADMIN_PASSWORD =
  cleanEnv(process.env.ADMIN_PASSWORD) || cleanEnv(process.env.DASHBOARD_PASSCODE);
const ENV_SESSION_SECRET = cleanEnv(process.env.SESSION_SECRET);
const NODE_API_KEY = cleanEnv(process.env.NODE_API_KEY) || 'wg-node-secret-2026';
const NODE_OFFLINE_THRESHOLD_SECONDS = 130;
const NODE_OFFLINE_THRESHOLD_MS = NODE_OFFLINE_THRESHOLD_SECONDS * 1000;
const DEFAULT_CONFIDENCE_THRESHOLD = 0.75;
const MAX_STREAM_FRAME_BYTES = 2 * 1024 * 1024;
const VIRTUAL_NODE_IDS = new Set(['NODE-02']);

// Session signing key: explicit SESSION_SECRET -> derived from ADMIN_PASSWORD -> derived from SUPABASE_SERVICE_ROLE_KEY -> per-process random 32 bytes
// Using server-only secrets ensures all Vercel serverless instances verify each other's issued Bearer tokens.
const SESSION_SIGNING_KEY: Buffer = ENV_SESSION_SECRET
  ? Buffer.from(ENV_SESSION_SECRET, 'utf8')
  : ADMIN_PASSWORD
  ? crypto.createHmac('sha256', 'wildguard-session-signing-v2').update(ADMIN_PASSWORD).digest()
  : SUPABASE_SERVICE_ROLE_KEY
  ? crypto
      .createHmac('sha256', 'wildguard-session-signing-v2')
      .update(SUPABASE_SERVICE_ROLE_KEY)
      .digest()
  : crypto.randomBytes(32);

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const LOGIN_RATE_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 15;
const USERNAME_REGEX = /^[A-Za-z0-9_.-]{3,32}$/;

type UserRole = 'ADMIN' | 'CIVILIAN';

interface StoredUserRecord {
  id: string;
  username: string;
  full_name: string;
  role: UserRole;
  password_hash: string;
  password_salt: string;
  created_at: string;
}

interface SessionUser {
  id: string;
  username: string;
  name: string;
  role: UserRole;
}

const sessionUsersStore: StoredUserRecord[] = [];
const loginAttemptsByIp = new Map<string, { count: number; resetAt: number }>();

function hashPasscodeScrypt(password: string, saltHex: string): string {
  return crypto.scryptSync(password, saltHex, 64).toString('hex');
}

function timingSafeCompareStrings(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a).digest();
  const digestB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function isMissingUsersTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  const msg = String(error.message || '').toLowerCase();
  return (
    error.code === '42P01' ||
    error.code === 'PGRST205' ||
    msg.includes('app_users') ||
    msg.includes('schema cache') ||
    msg.includes('does not exist')
  );
}

function issueSessionToken(user: SessionUser): string {
  const payload = {
    id: user.id,
    username: user.username.slice(0, 40),
    name: user.name.slice(0, 80),
    role: user.role,
    iat: Date.now(),
    exp: Date.now() + SESSION_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

function verifySessionToken(token: string): SessionUser | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(payloadB64)
    .digest('base64url');

  if (!timingSafeCompareStrings(sigB64, expectedSig)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      id?: string;
      username?: string;
      name?: string;
      role?: string;
      exp?: number;
    };
    if (!decoded || typeof decoded.exp !== 'number' || decoded.exp <= Date.now()) {
      return null;
    }
    const role: UserRole = decoded.role === 'ADMIN' ? 'ADMIN' : 'CIVILIAN';
    return {
      id: String(decoded.id || 'user'),
      username: String(decoded.username || 'user'),
      name: String(decoded.name || 'WildGuard User'),
      role,
    };
  } catch {
    return null;
  }
}

function extractBearerToken(req: Request): string {
  const header = String(req.headers.authorization || '').trim();
  if (!header.toLowerCase().startsWith('bearer ')) return '';
  return header.slice(7).trim();
}

function requireAdminAuth(req: Request, res: Response, next: () => void): void {
  const token = extractBearerToken(req);
  const user = token ? verifySessionToken(token) : null;
  if (!user) {
    res.status(401).json({ error: 'Authentication required. Please sign in to WildGuard.' });
    return;
  }
  if (user.role !== 'ADMIN') {
    res.status(403).json({ error: 'Ranger / Admin access required for this action.' });
    return;
  }
  next();
}

function requireAuthenticatedSession(req: Request, res: Response, next: () => void): void {
  const token = extractBearerToken(req);
  const user = token ? verifySessionToken(token) : null;
  if (!user) {
    res.status(401).json({ error: 'Authentication required. Please sign in to WildGuard.' });
    return;
  }
  next();
}

function verifyNodeKey(req: Request): boolean {
  const provided = String(req.headers['x-node-key'] || '').trim();
  if (!provided) return false;
  return timingSafeCompareStrings(provided, NODE_API_KEY);
}

function requireNodeKey(req: Request, res: Response, next: () => void): void {
  if (!verifyNodeKey(req)) {
    res.status(401).json({
      error: 'Unauthorized hardware device. Missing or invalid X-Node-Key header.',
    });
    return;
  }
  next();
}

function checkLoginRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = loginAttemptsByIp.get(ip);
  if (!entry || now >= entry.resetAt) {
    loginAttemptsByIp.set(ip, { count: 1, resetAt: now + LOGIN_RATE_WINDOW_MS });
    return true;
  }
  if (entry.count >= LOGIN_MAX_ATTEMPTS) {
    return false;
  }
  entry.count += 1;
  return true;
}

const NODE_ID_REGEX = /^[A-Za-z0-9_-]{1,40}$/;
const CAPTURE_ID_REGEX = /^[a-f0-9-]{36}$/;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const CAUTION_DURATION_SECONDS = 60;

let geminiAi: GoogleGenAI | null = null;
if (GEMINI_API_KEY) {
  try {
    geminiAi = new GoogleGenAI({
      apiKey: GEMINI_API_KEY,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  } catch {
    geminiAi = null;
  }
}

const ANIMAL_DETECTION_SYSTEM_INSTRUCTION =
  'Detect all wild or domestic animals in this roadside image. ' +
  'Ignore humans, vehicles, roads, foliage, shadows, and empty scenes. ' +
  'Return JSON {"animals":[{"species":"Title Case","confidence":0.0-1.0,"box_2d":[ymin,xmin,ymax,xmax]}]} using 0-1000 scale, or {"animals":[]} if none.';

function normalizeSpecies(raw: unknown): string {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return 'Unknown';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/**
 * Extracts exact pixel dimensions (width, height) from PNG, JPEG, or WebP headers
 * so Gemini 0-1000 normalized boxes map accurately onto the original image pixel canvas.
 */
function getImageDimensions(buffer: Buffer): { width: number; height: number } {
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }

  if (
    buffer.length >= 30 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunkType = buffer.toString('ascii', 12, 16);
    if (chunkType === 'VP8 ' && buffer.length >= 30) {
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    } else if (chunkType === 'VP8L' && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height };
    } else if (chunkType === 'VP8X' && buffer.length >= 30) {
      const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
      const height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
      if (width > 0 && height > 0) return { width, height };
    }
  }

  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buffer.length && buffer[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buffer.length) break;
      const marker = buffer[offset];
      offset += 1;

      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > buffer.length) break;
      const segmentLength = buffer.readUInt16BE(offset);
      if (segmentLength < 2) break;

      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 < buffer.length) {
        const height = buffer.readUInt16BE(offset + 3);
        const width = buffer.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) return { width, height };
      }

      offset += segmentLength;
    }
  }

  return { width: 640, height: 480 };
}

function convertBox2dToPixelPrediction(
  species: unknown,
  confidence: unknown,
  box2d: unknown,
  imgWidth: number,
  imgHeight: number
): BBoxPrediction | null {
  if (!Array.isArray(box2d) || box2d.length < 4) return null;

  const rawYmin = Number(box2d[0]);
  const rawXmin = Number(box2d[1]);
  const rawYmax = Number(box2d[2]);
  const rawXmax = Number(box2d[3]);
  if (![rawYmin, rawXmin, rawYmax, rawXmax].every(Number.isFinite)) return null;

  const ymin = Math.max(0, Math.min(1000, Math.min(rawYmin, rawYmax)));
  const ymax = Math.max(0, Math.min(1000, Math.max(rawYmin, rawYmax)));
  const xmin = Math.max(0, Math.min(1000, Math.min(rawXmin, rawXmax)));
  const xmax = Math.max(0, Math.min(1000, Math.max(rawXmin, rawXmax)));

  const x1 = (xmin / 1000) * imgWidth;
  const y1 = (ymin / 1000) * imgHeight;
  const x2 = (xmax / 1000) * imgWidth;
  const y2 = (ymax / 1000) * imgHeight;

  const width = Math.round((x2 - x1) * 100) / 100;
  const height = Math.round((y2 - y1) * 100) / 100;
  if (width <= 1 || height <= 1) return null;

  const x = Math.round((x1 + width / 2) * 100) / 100;
  const y = Math.round((y1 + height / 2) * 100) / 100;

  let conf = Number(confidence ?? 0);
  if (!Number.isFinite(conf)) conf = 0;
  if (conf > 1 && conf <= 100) conf = conf / 100;
  conf = Math.round(Math.max(0, Math.min(1, conf)) * 10000) / 10000;

  const label = normalizeSpecies(species);
  if (label === 'Unknown' || label.toLowerCase() === 'human' || label.toLowerCase() === 'person') {
    return null;
  }

  return {
    class: label,
    confidence: conf,
    x,
    y,
    width,
    height,
  };
}

async function callGeminiVisionDetector(
  imageBuffer: Buffer,
  mimeType: string
): Promise<
  | { ok: true; predictions: BBoxPrediction[]; modelUsed: string; inferenceMs: number }
  | { ok: false; status: number; detail: string }
> {
  if (!geminiAi) {
    return {
      ok: false,
      status: 503,
      detail: 'GEMINI_API_KEY is not configured on the server.',
    };
  }

  const { width: imgWidth, height: imgHeight } = getImageDimensions(imageBuffer);
  const base64Image = imageBuffer.toString('base64');
  const normalizedMime = mimeType === 'image/jpg' ? 'image/jpeg' : mimeType;

  const modelsToTry =
    GEMINI_MODEL === GEMINI_FALLBACK_MODEL
      ? [GEMINI_MODEL]
      : [GEMINI_MODEL, GEMINI_FALLBACK_MODEL];

  let lastErrorMessage = 'Unknown Gemini Vision error';

  for (let i = 0; i < modelsToTry.length; i++) {
    const activeModel = modelsToTry[i];
    const isGemini4 = activeModel.startsWith('gemini-4-');
    const inferenceStartedAt = performance.now();

    try {
      const response = await geminiAi.models.generateContent({
        model: activeModel,
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: normalizedMime,
                data: base64Image,
              },
            },
            {
              text: 'Detect animals.',
            },
          ],
        },
        config: {
          systemInstruction: ANIMAL_DETECTION_SYSTEM_INSTRUCTION,
          ...(isGemini4 ? {} : { temperature: 0.1 }),
          maxOutputTokens: 256,
          thinkingConfig: {
            thinkingLevel: isGemini4 ? ThinkingLevel.LOW : ThinkingLevel.MINIMAL,
          },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              animals: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    species: { type: Type.STRING },
                    confidence: { type: Type.NUMBER },
                    box_2d: {
                      type: Type.ARRAY,
                      items: { type: Type.INTEGER },
                    },
                  },
                  required: ['species', 'confidence', 'box_2d'],
                },
              },
            },
            required: ['animals'],
          },
        },
      });

      const inferenceMs = Math.round(performance.now() - inferenceStartedAt);
      const rawText = (response.text ?? '').trim();
      if (!rawText) {
        return { ok: true, predictions: [], modelUsed: activeModel, inferenceMs };
      }

      const parsed = JSON.parse(rawText) as {
        animals?: Array<{
          species?: unknown;
          confidence?: unknown;
          box_2d?: unknown;
        }>;
      };
      const items = Array.isArray(parsed.animals) ? parsed.animals : [];

      const predictions: BBoxPrediction[] = [];
      for (const item of items) {
        const converted = convertBox2dToPixelPrediction(
          item.species,
          item.confidence,
          item.box_2d,
          imgWidth,
          imgHeight
        );
        if (converted) predictions.push(converted);
      }

      return { ok: true, predictions, modelUsed: activeModel, inferenceMs };
    } catch (err) {
      lastErrorMessage = err instanceof Error ? err.message : 'Unknown Gemini Vision error';
      const isFallbackable =
        lastErrorMessage.includes('NOT_FOUND') ||
        lastErrorMessage.includes('404') ||
        lastErrorMessage.includes('RESOURCE_EXHAUSTED') ||
        lastErrorMessage.includes('429') ||
        lastErrorMessage.includes('UNAVAILABLE') ||
        lastErrorMessage.includes('503');
      if (isFallbackable && i + 1 < modelsToTry.length) {
        continue;
      }
      const isQuotaError =
        lastErrorMessage.includes('RESOURCE_EXHAUSTED') || lastErrorMessage.includes('429');
      return {
        ok: false,
        status: isQuotaError ? 429 : 422,
        detail: `Gemini Vision API error: ${lastErrorMessage.slice(0, 320)}`,
      };
    }
  }

  return {
    ok: false,
    status: 422,
    detail: `Gemini Vision API error: ${lastErrorMessage.slice(0, 320)}`,
  };
}

let supabaseAdmin: SupabaseClient | null = null;
if (SUPABASE_URL && /^https?:\/\//i.test(SUPABASE_URL) && SUPABASE_SERVICE_ROLE_KEY) {
  try {
    supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  } catch {
    supabaseAdmin = null;
  }
}

function isMissingLifecycleColumnError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  const msg = String(error.message || '').toLowerCase();
  return (
    error.code === '42703' ||
    error.code === 'PGRST204' ||
    msg.includes('last_verified_at') ||
    msg.includes('caution_until')
  );
}

function isMissingNodeFeatureColumnError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  const msg = String(error.message || '').toLowerCase();
  return (
    error.code === '42703' ||
    error.code === 'PGRST204' ||
    msg.includes('wifi_rssi') ||
    msg.includes('flash_enabled') ||
    msg.includes('live_stream_enabled') ||
    msg.includes('latest_frame_base64') ||
    msg.includes('latest_frame_at') ||
    msg.includes('road_state') ||
    msg.includes('active_species') ||
    msg.includes('state_command_seq') ||
    msg.includes('override_enabled') ||
    msg.includes('override_green') ||
    msg.includes('override_white') ||
    msg.includes('override_red') ||
    msg.includes('override_buzzer') ||
    msg.includes('override_lcd_enabled') ||
    msg.includes('override_lcd_line1') ||
    msg.includes('override_lcd_line2') ||
    msg.includes('lcd_scroll_speed_ms') ||
    msg.includes('stream_profile')
  );
}

function normalizeStreamProfile(raw: unknown): StreamProfile {
  const val = String(raw || '').trim().toUpperCase();
  if (val === 'FAST' || val === 'BALANCED' || val === 'SHARP') return val;
  return 'BALANCED';
}

function normalizeRoadState(raw: unknown): RoadState {
  const val = String(raw || '').trim().toUpperCase();
  if (val === 'ALERT' || val === 'CAUTION' || val === 'SAFE') return val;
  return 'SAFE';
}

function normalizeLcdLine(raw: unknown): string {
  return String(raw ?? '').replace(/[\r\n\t]+/g, ' ').slice(0, 100);
}

function normalizeScrollSpeed(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 350;
  return Math.round(Math.min(Math.max(num, 150), 1000));
}

function defaultNodeSyncState(): NodeSyncState {
  return {
    flash_enabled: false,
    live_stream_enabled: false,
    stream_profile: 'BALANCED',
    road_state: 'SAFE',
    active_species: null,
    state_command_seq: 0,
    override_enabled: false,
    override_green: false,
    override_white: false,
    override_red: false,
    override_buzzer: false,
    override_lcd_enabled: false,
    override_lcd_line1: '',
    override_lcd_line2: '',
    lcd_scroll_speed_ms: 350,
  };
}

function toNodeSyncPayload(state: NodeSyncState): NodeSyncPayload {
  return {
    ok: true,
    flash_enabled: state.flash_enabled,
    live_stream: state.live_stream_enabled,
    stream_profile: state.stream_profile,
    road_state: state.road_state,
    active_species: state.active_species,
    state_command_seq: state.state_command_seq,
    override_enabled: state.override_enabled,
    override_green: state.override_green,
    override_white: state.override_white,
    override_red: state.override_red,
    override_buzzer: state.override_buzzer,
    override_lcd_enabled: state.override_lcd_enabled,
    override_lcd_line1: state.override_lcd_line1,
    override_lcd_line2: state.override_lcd_line2,
    lcd_scroll_speed_ms: state.lcd_scroll_speed_ms,
  };
}

const NODE_SELECT_FULL =
  'id, name, latitude, longitude, battery_voltage, status, last_seen, wifi_rssi, flash_enabled, live_stream_enabled, latest_frame_at, road_state, active_species, state_command_seq, override_enabled, override_green, override_white, override_red, override_buzzer, override_lcd_enabled, override_lcd_line1, override_lcd_line2, lcd_scroll_speed_ms, stream_profile';
const NODE_SELECT_SEC9 =
  'id, name, latitude, longitude, battery_voltage, status, last_seen, wifi_rssi, flash_enabled, live_stream_enabled, latest_frame_at';
const NODE_SELECT_BASE =
  'id, name, latitude, longitude, battery_voltage, status, last_seen';
const NODE_SYNC_SELECT_FULL =
  'flash_enabled, live_stream_enabled, stream_profile, road_state, active_species, state_command_seq, override_enabled, override_green, override_white, override_red, override_buzzer, override_lcd_enabled, override_lcd_line1, override_lcd_line2, lcd_scroll_speed_ms';

const sessionNodes: NodeRecord[] = [
  {
    id: 'NODE-01',
    name: 'Bannerghatta Main Corridor — North Gate',
    latitude: 12.8007,
    longitude: 77.577,
    battery_voltage: 12.84,
    status: 'ONLINE',
    last_seen: new Date().toISOString(),
    wifi_rssi: -58,
    ...defaultNodeSyncState(),
    latest_frame_base64: null,
    latest_frame_at: null,
  },
  {
    id: 'NODE-02',
    name: 'Ragihalli–Bannerghatta Forest Crossing',
    latitude: 12.7852,
    longitude: 77.5914,
    battery_voltage: 12.52,
    status: 'ONLINE',
    last_seen: new Date().toISOString(),
    wifi_rssi: -64,
    ...defaultNodeSyncState(),
    latest_frame_base64: null,
    latest_frame_at: null,
  },
];

// Lightweight in-memory mirror for live stream frames & node sync settings when DB migration hasn't run yet
const nodeSyncStateCache = new Map<string, NodeSyncState>();
const nodeStreamFrameCache = new Map<string, { image_base64: string; updated_at: string }>();

const sessionAlerts: AlertRecord[] = [];
const sessionCaptures = new Map<string, { buffer: Buffer; contentType: string }>();
const sseClients = new Set<Response>();

function broadcastSse(eventName: string, payload: unknown): void {
  const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(serialized);
    } catch {
      sseClients.delete(res);
    }
  }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const mime = (file.mimetype || '').toLowerCase();
    if (ALLOWED_MIME_TYPES.has(mime)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported image type '${mime}'. Use JPEG, PNG, or WebP.`));
    }
  },
});

const streamUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_STREAM_FRAME_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const mime = (file.mimetype || '').toLowerCase();
    if (ALLOWED_MIME_TYPES.has(mime)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported stream frame type '${mime}'. Use JPEG.`));
    }
  },
});

function extractSupabaseStoragePath(imageUrl: string): string | null {
  if (!SUPABASE_URL || !imageUrl) return null;
  const prefix = `${SUPABASE_URL}/storage/v1/object/public/${STORAGE_BUCKET}/`;
  if (!imageUrl.startsWith(prefix)) return null;
  const rawPath = decodeURIComponent(imageUrl.slice(prefix.length)).split('?')[0];
  if (!rawPath || rawPath.includes('..') || rawPath.startsWith('/')) return null;
  return rawPath;
}

export function createApiApp(): Express {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.use('/api', (req: Request, res: Response, next) => {
    // Keep wildcard CORS strictly off authentication, user-session stream viewing, & protected mutation endpoints
    const isAuthOrProtected =
      req.path.startsWith('/auth') ||
      (req.path.startsWith('/alerts') && req.method !== 'GET') ||
      (req.path.endsWith('/settings') && req.method === 'PATCH') ||
      (req.path.endsWith('/admin-clear') && req.method === 'POST') ||
      (req.path.endsWith('/stream-frame') && req.method === 'GET');

    if (!isAuthOrProtected) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Node-Key, X-Lab-Mode, Authorization');
    } else {
      res.setHeader('Vary', 'Origin');
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  async function findUserByUsername(username: string): Promise<StoredUserRecord | null> {
    const targetLower = username.trim().toLowerCase();
    if (!targetLower) return null;

    if (supabaseAdmin) {
      const { data, error } = await supabaseAdmin
        .from('app_users')
        .select('*')
        .ilike('username', targetLower)
        .limit(1);
      if (!error && data && data.length > 0) {
        return data[0] as StoredUserRecord;
      }
      if (!error) {
        return sessionUsersStore.find((u) => u.username.toLowerCase() === targetLower) || null;
      }
      if (!isMissingUsersTableError(error)) {
        throw new Error(error.message);
      }
    }

    return sessionUsersStore.find((u) => u.username.toLowerCase() === targetLower) || null;
  }

  async function checkUsersTableStatus(): Promise<{ hasAdmin: boolean; usersTableReady: boolean }> {
    let hasAdmin = Boolean(ADMIN_PASSWORD) || sessionUsersStore.some((u) => u.role === 'ADMIN');
    if (!supabaseAdmin) {
      return { hasAdmin, usersTableReady: false };
    }
    try {
      const { data, error } = await supabaseAdmin
        .from('app_users')
        .select('id')
        .eq('role', 'ADMIN')
        .limit(1);
      if (error) {
        if (isMissingUsersTableError(error)) {
          return { hasAdmin, usersTableReady: false };
        }
        return { hasAdmin, usersTableReady: true };
      }
      if (data && data.length > 0) {
        hasAdmin = true;
      }
      return { hasAdmin, usersTableReady: true };
    } catch {
      return { hasAdmin, usersTableReady: false };
    }
  }

  async function hasAnyAdminAccount(): Promise<boolean> {
    const status = await checkUsersTableStatus();
    return status.hasAdmin;
  }

  async function createStoredUser(input: {
    username: string;
    fullName: string;
    password: string;
    role: UserRole;
  }): Promise<{ ok: true; user: StoredUserRecord; persistedToDb: boolean } | { ok: false; status: number; error: string }> {
    const existing = await findUserByUsername(input.username);
    if (existing) {
      return { ok: false, status: 409, error: `Username "${input.username}" is already taken.` };
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const hashHex = hashPasscodeScrypt(input.password, salt);
    const nowIso = new Date().toISOString();

    if (supabaseAdmin) {
      const { data, error } = await supabaseAdmin
        .from('app_users')
        .insert({
          username: input.username,
          full_name: input.fullName,
          role: input.role,
          password_hash: hashHex,
          password_salt: salt,
        })
        .select('*')
        .single();

      if (!error && data) {
        return { ok: true, user: data as StoredUserRecord, persistedToDb: true };
      }
      if (error && !isMissingUsersTableError(error)) {
        if (error.code === '23505') {
          return { ok: false, status: 409, error: `Username "${input.username}" is already taken.` };
        }
        return { ok: false, status: 502, error: `Account storage error: ${error.message}` };
      }
    }

    const record: StoredUserRecord = {
      id: crypto.randomUUID(),
      username: input.username,
      full_name: input.fullName,
      role: input.role,
      password_hash: hashHex,
      password_salt: salt,
      created_at: nowIso,
    };
    sessionUsersStore.push(record);
    return { ok: true, user: record, persistedToDb: false };
  }

  // GET /api/auth/status
  app.get('/api/auth/status', async (_req: Request, res: Response) => {
    try {
      const { hasAdmin, usersTableReady } = await checkUsersTableStatus();
      res.json({
        needsAdminSetup: !hasAdmin,
        adminUsername: ADMIN_USERNAME,
        configuredViaEnv: Boolean(ADMIN_PASSWORD),
        supabaseConfigured: Boolean(supabaseAdmin),
        usersTableReady,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unable to check authentication status.',
      });
    }
  });

  // POST /api/auth/setup (One-time bootstrap for initial Admin account when ADMIN_PASSWORD env is unset)
  app.post('/api/auth/setup', async (req: Request, res: Response) => {
    try {
      if (await hasAnyAdminAccount()) {
        res.status(409).json({
          error: 'An Admin account is already configured. Please sign in instead.',
        });
        return;
      }

      const username = String(req.body?.username || ADMIN_USERNAME).trim();
      const fullName = String(req.body?.full_name || req.body?.name || 'Lead Ranger Admin').trim().slice(0, 80);
      const password = String(req.body?.password || req.body?.passcode || '');

      if (!USERNAME_REGEX.test(username)) {
        res.status(400).json({ error: 'Username must be 3–32 characters (letters, numbers, ., _, -).' });
        return;
      }
      if (password.length < 6 || password.length > 128) {
        res.status(400).json({ error: 'Choose an Admin password between 6 and 128 characters.' });
        return;
      }

      const created = await createStoredUser({
        username,
        fullName: fullName || 'Lead Ranger Admin',
        password,
        role: 'ADMIN',
      });

      if (!created.ok) {
        res.status(created.status).json({ error: created.error });
        return;
      }

      const sessionUser: SessionUser = {
        id: created.user.id,
        username: created.user.username,
        name: created.user.full_name,
        role: 'ADMIN',
      };
      const token = issueSessionToken(sessionUser);
      res.status(201).json({ token, user: sessionUser, persisted_to_db: created.persistedToDb });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unable to initialize Admin account.',
      });
    }
  });

  // POST /api/auth/register (Public account creation — creates CIVILIAN / Driver accounts)
  app.post('/api/auth/register', async (req: Request, res: Response) => {
    try {
      const clientIp = String(req.ip || req.socket.remoteAddress || 'unknown');
      if (!checkLoginRateLimit(clientIp)) {
        res.status(429).json({ error: 'Too many requests. Wait a few minutes and try again.' });
        return;
      }

      const username = String(req.body?.username || '').trim();
      const fullName = String(req.body?.full_name || req.body?.name || '').trim().slice(0, 80);
      const password = String(req.body?.password || '');

      if (!USERNAME_REGEX.test(username)) {
        res.status(400).json({
          error: 'Username must be 3–32 characters using letters, numbers, dots, hyphens, or underscores.',
        });
        return;
      }
      if (username.toLowerCase() === ADMIN_USERNAME.toLowerCase()) {
        res.status(409).json({ error: `Username "${ADMIN_USERNAME}" is reserved for the Ranger Administrator.` });
        return;
      }
      if (fullName.length < 2) {
        res.status(400).json({ error: 'Please enter your full name.' });
        return;
      }
      if (password.length < 6 || password.length > 128) {
        res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
        return;
      }

      const created = await createStoredUser({
        username,
        fullName,
        password,
        role: 'CIVILIAN',
      });

      if (!created.ok) {
        res.status(created.status).json({ error: created.error });
        return;
      }

      const sessionUser: SessionUser = {
        id: created.user.id,
        username: created.user.username,
        name: created.user.full_name,
        role: 'CIVILIAN',
      };
      const token = issueSessionToken(sessionUser);
      res.status(201).json({ token, user: sessionUser, persisted_to_db: created.persistedToDb });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unable to register account right now.',
      });
    }
  });

  // POST /api/auth/login (Works for both Admin/Ranger and Civilian accounts)
  app.post('/api/auth/login', async (req: Request, res: Response) => {
    const clientIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    if (!checkLoginRateLimit(clientIp)) {
      res.status(429).json({ error: 'Too many sign-in attempts. Wait a few minutes and try again.' });
      return;
    }

    const username = String(req.body?.username || req.body?.email || '').trim();
    const password = String(req.body?.password || req.body?.passcode || '');

    if (!username || !password || password.length > 128) {
      res.status(400).json({ error: 'Enter both your username and password.' });
      return;
    }

    // 1. Check server-configured env Admin credential first (always overrides fallback)
    if (
      ADMIN_PASSWORD &&
      username.toLowerCase() === ADMIN_USERNAME.toLowerCase() &&
      timingSafeCompareStrings(password, ADMIN_PASSWORD)
    ) {
      const sessionUser: SessionUser = {
        id: 'env-admin',
        username: ADMIN_USERNAME,
        name: 'Ranger Admin',
        role: 'ADMIN',
      };
      const token = issueSessionToken(sessionUser);
      res.json({ token, user: sessionUser });
      return;
    }

    // 2. Look up user in Supabase app_users / session memory
    try {
      const userRecord = await findUserByUsername(username);
      if (!userRecord) {
        const adminReady = await hasAnyAdminAccount();
        if (!adminReady && username.toLowerCase() === ADMIN_USERNAME.toLowerCase()) {
          res.status(409).json({
            error: 'Admin password has not been initialized yet. Set it once in the Admin Setup tab.',
            needsAdminSetup: true,
          });
          return;
        }
        res.status(401).json({ error: 'Invalid username or password.' });
        return;
      }

      const candidateHash = hashPasscodeScrypt(password, userRecord.password_salt);
      if (!timingSafeCompareStrings(candidateHash, userRecord.password_hash)) {
        res.status(401).json({ error: 'Invalid username or password.' });
        return;
      }

      const sessionUser: SessionUser = {
        id: userRecord.id,
        username: userRecord.username,
        name: userRecord.full_name,
        role: userRecord.role,
      };
      const token = issueSessionToken(sessionUser);
      res.json({ token, user: sessionUser });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to verify credentials right now.',
      });
    }
  });

  // GET /api/auth/verify
  app.get('/api/auth/verify', (req: Request, res: Response) => {
    const token = extractBearerToken(req);
    const user = token ? verifySessionToken(token) : null;
    if (!user) {
      res.status(401).json({ authenticated: false });
      return;
    }
    res.json({ authenticated: true, user });
  });

  // GET /api/auth/users (Admin-only account directory)
  app.get('/api/auth/users', requireAdminAuth, async (_req: Request, res: Response) => {
    try {
      const accounts: Array<{
        id: string;
        username: string;
        full_name: string;
        role: UserRole;
        created_at: string;
      }> = [];

      if (ADMIN_PASSWORD) {
        accounts.push({
          id: 'env-admin',
          username: ADMIN_USERNAME,
          full_name: 'Ranger Admin (Environment)',
          role: 'ADMIN',
          created_at: new Date().toISOString(),
        });
      }

      if (supabaseAdmin) {
        const { data, error } = await supabaseAdmin
          .from('app_users')
          .select('id, username, full_name, role, created_at')
          .order('created_at', { ascending: false })
          .limit(100);

        if (!error && data) {
          for (const row of data) {
            if (!accounts.some((a) => a.username.toLowerCase() === String(row.username).toLowerCase())) {
              accounts.push({
                id: String(row.id),
                username: String(row.username),
                full_name: String(row.full_name),
                role: row.role === 'ADMIN' ? 'ADMIN' : 'CIVILIAN',
                created_at: String(row.created_at),
              });
            }
          }
          res.json({ users: accounts });
          return;
        }
      }

      for (const row of sessionUsersStore) {
        if (!accounts.some((a) => a.username.toLowerCase() === row.username.toLowerCase())) {
          accounts.push({
            id: row.id,
            username: row.username,
            full_name: row.full_name,
            role: row.role,
            created_at: row.created_at,
          });
        }
      }
      res.json({ users: accounts });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unable to load user directory.',
      });
    }
  });

  // POST /api/auth/admin/create-user (Admin-only creation of Ranger/Admin or Civilian accounts)
  app.post('/api/auth/admin/create-user', requireAdminAuth, async (req: Request, res: Response) => {
    try {
      const username = String(req.body?.username || '').trim();
      const fullName = String(req.body?.full_name || '').trim().slice(0, 80);
      const password = String(req.body?.password || '');
      const role: UserRole = req.body?.role === 'ADMIN' ? 'ADMIN' : 'CIVILIAN';

      if (!USERNAME_REGEX.test(username)) {
        res.status(400).json({ error: 'Username must be 3–32 characters (letters, numbers, ., _, -).' });
        return;
      }
      if (fullName.length < 2) {
        res.status(400).json({ error: 'Enter the account holder full name.' });
        return;
      }
      if (password.length < 6 || password.length > 128) {
        res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
        return;
      }

      const created = await createStoredUser({ username, fullName, password, role });
      if (!created.ok) {
        res.status(created.status).json({ error: created.error });
        return;
      }

      res.status(201).json({
        user: {
          id: created.user.id,
          username: created.user.username,
          full_name: created.user.full_name,
          role: created.user.role,
          created_at: created.user.created_at,
        },
        persisted_to_db: created.persistedToDb,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unable to create user account.',
      });
    }
  });

  // GET /api/health
  app.get('/api/health', async (_req: Request, res: Response) => {
    let supabaseStatus = 'not_configured';
    let supabaseSchemaMissing = false;
    if (supabaseAdmin) {
      try {
        const { error } = await supabaseAdmin.from('nodes').select('id').limit(1);
        if (error) {
          supabaseStatus = `error: ${error.message}`;
          if (
            error.message.includes('schema cache') ||
            error.message.includes('does not exist') ||
            error.code === 'PGRST205' ||
            error.code === '42P01'
          ) {
            supabaseSchemaMissing = true;
          }
        } else {
          supabaseStatus = 'connected';
        }
      } catch {
        supabaseStatus = 'unreachable';
      }
    }

    res.json({
      status: 'ok',
      service: 'wildguard-api',
      gemini_model: GEMINI_MODEL,
      gemini_configured: Boolean(GEMINI_API_KEY),
      roboflow_model_id: GEMINI_MODEL,
      roboflow_configured: Boolean(GEMINI_API_KEY),
      vision_configured: Boolean(GEMINI_API_KEY),
      supabase_status: supabaseStatus,
      storage_mode: supabaseAdmin && !supabaseSchemaMissing ? 'supabase' : 'session',
      diagnostics: {
        gemini_configured: Boolean(GEMINI_API_KEY),
        supabase_url_valid: /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(SUPABASE_URL),
        supabase_service_key_type: detectSupabaseKeyType(SUPABASE_SERVICE_ROLE_KEY),
        supabase_schema_missing: supabaseSchemaMissing,
        vite_supabase_url_set: Boolean(cleanEnv(process.env.VITE_SUPABASE_URL)),
        vite_supabase_anon_key_set: Boolean(cleanEnv(process.env.VITE_SUPABASE_ANON_KEY)),
        vite_api_base_url_set: Boolean(cleanEnv(process.env.VITE_API_BASE_URL)),
      },
      timestamp: new Date().toISOString(),
    });
  });

  // GET /api/events (SSE fallback when Supabase Realtime is not configured)
  app.get('/api/events', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
  });

  function mergeSyncStateFromRow(
    nodeId: string,
    row?: Record<string, unknown> | null
  ): NodeSyncState {
    const cached = nodeSyncStateCache.get(nodeId);
    const localNode = sessionNodes.find((n) => n.id === nodeId);
    const base = cached ?? (localNode ? { ...localNode } : defaultNodeSyncState());
    if (!row) return { ...base };

    const merged: NodeSyncState = {
      flash_enabled:
        typeof row.flash_enabled === 'boolean' ? row.flash_enabled : base.flash_enabled,
      live_stream_enabled:
        typeof row.live_stream_enabled === 'boolean'
          ? row.live_stream_enabled
          : base.live_stream_enabled,
      stream_profile:
        row.stream_profile !== undefined
          ? normalizeStreamProfile(row.stream_profile)
          : base.stream_profile,
      road_state:
        row.road_state !== undefined ? normalizeRoadState(row.road_state) : base.road_state,
      active_species:
        row.active_species !== undefined
          ? row.active_species
            ? String(row.active_species)
            : null
          : base.active_species,
      state_command_seq:
        row.state_command_seq !== undefined && Number.isFinite(Number(row.state_command_seq))
          ? Math.max(0, Math.round(Number(row.state_command_seq)))
          : base.state_command_seq,
      override_enabled:
        typeof row.override_enabled === 'boolean'
          ? row.override_enabled
          : base.override_enabled,
      override_green:
        typeof row.override_green === 'boolean' ? row.override_green : base.override_green,
      override_white:
        typeof row.override_white === 'boolean' ? row.override_white : base.override_white,
      override_red:
        typeof row.override_red === 'boolean' ? row.override_red : base.override_red,
      override_buzzer:
        typeof row.override_buzzer === 'boolean' ? row.override_buzzer : base.override_buzzer,
      override_lcd_enabled:
        typeof row.override_lcd_enabled === 'boolean'
          ? row.override_lcd_enabled
          : base.override_lcd_enabled,
      override_lcd_line1:
        row.override_lcd_line1 !== undefined
          ? normalizeLcdLine(row.override_lcd_line1)
          : base.override_lcd_line1,
      override_lcd_line2:
        row.override_lcd_line2 !== undefined
          ? normalizeLcdLine(row.override_lcd_line2)
          : base.override_lcd_line2,
      lcd_scroll_speed_ms:
        row.lcd_scroll_speed_ms !== undefined
          ? normalizeScrollSpeed(row.lcd_scroll_speed_ms)
          : base.lcd_scroll_speed_ms,
    };

    nodeSyncStateCache.set(nodeId, merged);
    if (localNode) {
      Object.assign(localNode, merged);
    }
    return merged;
  }

  async function getNodeSyncState(nodeId: string): Promise<NodeSyncState> {
    if (supabaseAdmin) {
      let queryRes = await supabaseAdmin
        .from('nodes')
        .select(NODE_SYNC_SELECT_FULL)
        .eq('id', nodeId)
        .maybeSingle();

      if (queryRes.error && isMissingNodeFeatureColumnError(queryRes.error)) {
        queryRes = (await supabaseAdmin
          .from('nodes')
          .select('flash_enabled, live_stream_enabled')
          .eq('id', nodeId)
          .maybeSingle()) as unknown as typeof queryRes;
      }

      if (!queryRes.error && queryRes.data) {
        return mergeSyncStateFromRow(nodeId, queryRes.data as Record<string, unknown>);
      }
    }
    return mergeSyncStateFromRow(nodeId, null);
  }

  async function buildNodeSyncPayload(nodeId: string): Promise<NodeSyncPayload> {
    const state = await getNodeSyncState(nodeId);
    return toNodeSyncPayload(state);
  }

  async function syncNodeRoadState(
    nodeId: string,
    roadState: RoadState,
    activeSpecies: string | null
  ): Promise<NodeSyncPayload> {
    const current = await getNodeSyncState(nodeId);
    const nextState: NodeSyncState = {
      ...current,
      road_state: roadState,
      active_species: roadState === 'SAFE' ? null : activeSpecies,
      state_command_seq: current.state_command_seq + 1,
    };

    nodeSyncStateCache.set(nodeId, nextState);
    const localNode = sessionNodes.find((n) => n.id === nodeId);
    if (localNode) {
      Object.assign(localNode, nextState);
    }

    if (supabaseAdmin) {
      const { error } = await supabaseAdmin
        .from('nodes')
        .update({
          road_state: nextState.road_state,
          active_species: nextState.active_species,
          state_command_seq: nextState.state_command_seq,
        })
        .eq('id', nodeId);

      if (error && !isMissingNodeFeatureColumnError(error)) {
        // Non-fatal sync warning handled by cache
      }
    }

    const payload = toNodeSyncPayload(nextState);
    broadcastSse('node_settings_updated', { node_id: nodeId, ...payload });
    return payload;
  }

  async function reevaluateNodeRoadStateFromAlerts(nodeId: string): Promise<NodeSyncPayload> {
    if (!nodeId) return buildNodeSyncPayload('NODE-01');

    if (supabaseAdmin) {
      const { data: openAlerts } = await supabaseAdmin
        .from('alerts')
        .select('status, species')
        .eq('node_id', nodeId)
        .in('status', ['ACTIVE', 'CAUTION'])
        .order('created_at', { ascending: false })
        .limit(10);

      const rows = (openAlerts || []) as Array<{ status?: string; species?: string }>;
      const topActive = rows.find((r) => r.status === 'ACTIVE');
      if (topActive) {
        return syncNodeRoadState(nodeId, 'ALERT', topActive.species ? String(topActive.species) : 'Wildlife');
      }
      const topCaution = rows.find((r) => r.status === 'CAUTION');
      if (topCaution) {
        return syncNodeRoadState(
          nodeId,
          'CAUTION',
          topCaution.species ? String(topCaution.species) : 'Wildlife'
        );
      }
      return syncNodeRoadState(nodeId, 'SAFE', null);
    }

    const openLocal = sessionAlerts.filter(
      (a) => a.node_id === nodeId && (a.status === 'ACTIVE' || a.status === 'CAUTION')
    );
    const topActive = openLocal.find((a) => a.status === 'ACTIVE');
    if (topActive) {
      return syncNodeRoadState(nodeId, 'ALERT', topActive.species);
    }
    const topCaution = openLocal.find((a) => a.status === 'CAUTION');
    if (topCaution) {
      return syncNodeRoadState(nodeId, 'CAUTION', topCaution.species);
    }
    return syncNodeRoadState(nodeId, 'SAFE', null);
  }

  async function applyDeadNodeCheck(rawNodes: Array<Record<string, unknown>>, persistToDb: boolean): Promise<NodeRecord[]> {
    const nowMs = Date.now();
    const staleIds: string[] = [];
    const normalized: NodeRecord[] = rawNodes.map((row) => {
      const id = String(row.id || '');
      const isVirtual = VIRTUAL_NODE_IDS.has(id);
      const syncState = mergeSyncStateFromRow(id, row);

      if (isVirtual) {
        // Virtual simulator node stays continuously online with realistic rolling heartbeat & Wi-Fi RSSI
        const simAgeSec = (Math.floor(nowMs / 1000) % 45) + 5;
        const simLastSeen = new Date(nowMs - simAgeSec * 1000).toISOString();
        const simRssi = -63 + ((Math.floor(nowMs / 15000) % 5) - 2);
        return {
          id,
          name: String(row.name || `Roadside Edge Node ${id}`),
          latitude: Number(row.latitude ?? 12.7852),
          longitude: Number(row.longitude ?? 77.5914),
          battery_voltage: Number(row.battery_voltage ?? 12.52),
          status: 'ONLINE',
          last_seen: simLastSeen,
          wifi_rssi: simRssi,
          ...syncState,
          latest_frame_at: row.latest_frame_at ? String(row.latest_frame_at) : null,
          is_virtual: true,
        };
      }

      const lastSeen = String(row.last_seen || new Date(0).toISOString());
      const parsedLastSeen = Date.parse(lastSeen);
      const ageMs = Number.isFinite(parsedLastSeen) ? nowMs - parsedLastSeen : Number.POSITIVE_INFINITY;
      const rawStatus = String(row.status || 'ONLINE').toUpperCase();
      let status: 'ONLINE' | 'OFFLINE' | 'MAINTENANCE' =
        rawStatus === 'MAINTENANCE' ? 'MAINTENANCE' : rawStatus === 'OFFLINE' ? 'OFFLINE' : 'ONLINE';

      if (status !== 'MAINTENANCE' && ageMs > NODE_OFFLINE_THRESHOLD_MS) {
        if (status === 'ONLINE' && id) {
          staleIds.push(id);
        }
        status = 'OFFLINE';
      }

      return {
        id,
        name: String(row.name || `Roadside Edge Node ${id}`),
        latitude: Number(row.latitude ?? 12.8007),
        longitude: Number(row.longitude ?? 77.577),
        battery_voltage: Number(row.battery_voltage ?? 12.6),
        status,
        last_seen: lastSeen,
        wifi_rssi: Number.isFinite(Number(row.wifi_rssi)) ? Math.round(Number(row.wifi_rssi)) : -60,
        ...syncState,
        latest_frame_at: row.latest_frame_at ? String(row.latest_frame_at) : null,
        is_virtual: false,
      };
    });

    if (persistToDb && supabaseAdmin && staleIds.length > 0) {
      await supabaseAdmin
        .from('nodes')
        .update({ status: 'OFFLINE' })
        .in('id', staleIds);
    }

    return normalized;
  }

  // GET /api/nodes (evaluates 130s dead-node heartbeat threshold)
  app.get('/api/nodes', async (_req: Request, res: Response) => {
    if (supabaseAdmin) {
      let queryRes = await supabaseAdmin
        .from('nodes')
        .select(NODE_SELECT_FULL)
        .order('id', { ascending: true });

      if (queryRes.error && isMissingNodeFeatureColumnError(queryRes.error)) {
        queryRes = (await supabaseAdmin
          .from('nodes')
          .select(NODE_SELECT_SEC9)
          .order('id', { ascending: true })) as unknown as typeof queryRes;

        if (queryRes.error && isMissingNodeFeatureColumnError(queryRes.error)) {
          queryRes = (await supabaseAdmin
            .from('nodes')
            .select(NODE_SELECT_BASE)
            .order('id', { ascending: true })) as unknown as typeof queryRes;
        }
      }

      if (!queryRes.error) {
        const evaluated = await applyDeadNodeCheck(
          (queryRes.data ?? []) as Array<Record<string, unknown>>,
          true
        );
        res.json({
          nodes: evaluated,
          offline_threshold_seconds: NODE_OFFLINE_THRESHOLD_SECONDS,
          source: 'supabase',
        });
        return;
      }
      const fallbackEvaluated = await applyDeadNodeCheck(
        sessionNodes as unknown as Array<Record<string, unknown>>,
        false
      );
      res.json({
        nodes: fallbackEvaluated,
        offline_threshold_seconds: NODE_OFFLINE_THRESHOLD_SECONDS,
        source: 'session_fallback',
        warning: queryRes.error.message,
      });
      return;
    }

    const evaluated = await applyDeadNodeCheck(
      sessionNodes as unknown as Array<Record<string, unknown>>,
      false
    );
    res.json({
      nodes: evaluated,
      offline_threshold_seconds: NODE_OFFLINE_THRESHOLD_SECONDS,
      source: 'session',
    });
  });

  // POST /api/heartbeat (authenticated with X-Node-Key)
  app.post('/api/heartbeat', requireNodeKey, async (req: Request, res: Response) => {
    const nodeId = String(req.body?.node_id || 'NODE-01').trim();
    if (!NODE_ID_REGEX.test(nodeId)) {
      res.status(400).json({ error: 'Invalid node_id format.' });
      return;
    }

    const rawRssi = Number(req.body?.wifi_rssi ?? -60);
    const wifiRssi = Number.isFinite(rawRssi)
      ? Math.round(Math.min(Math.max(rawRssi, -120), 0))
      : -60;
    const nowIso = new Date().toISOString();

    if (supabaseAdmin) {
      let updateRes = await supabaseAdmin
        .from('nodes')
        .update({ last_seen: nowIso, wifi_rssi: wifiRssi, status: 'ONLINE' })
        .eq('id', nodeId)
        .select('id');

      if (updateRes.error && isMissingNodeFeatureColumnError(updateRes.error)) {
        updateRes = (await supabaseAdmin
          .from('nodes')
          .update({ last_seen: nowIso, status: 'ONLINE' })
          .eq('id', nodeId)
          .select('id')) as unknown as typeof updateRes;
      }

      if (!updateRes.error && (!updateRes.data || updateRes.data.length === 0)) {
        const insertPayload = {
          id: nodeId,
          name: `Roadside Edge Node ${nodeId}`,
          latitude: 12.8007,
          longitude: 77.577,
          battery_voltage: 12.6,
          status: 'ONLINE',
          last_seen: nowIso,
          wifi_rssi: wifiRssi,
          flash_enabled: false,
          live_stream_enabled: false,
        };
        const insRes = await supabaseAdmin.from('nodes').insert(insertPayload);
        if (insRes.error && isMissingNodeFeatureColumnError(insRes.error)) {
          await supabaseAdmin.from('nodes').insert({
            id: nodeId,
            name: `Roadside Edge Node ${nodeId}`,
            latitude: 12.8007,
            longitude: 77.577,
            battery_voltage: 12.6,
            status: 'ONLINE',
            last_seen: nowIso,
          });
        }
      }
    }

    const localNode = sessionNodes.find((n) => n.id === nodeId);
    if (localNode) {
      localNode.last_seen = nowIso;
      localNode.wifi_rssi = wifiRssi;
      localNode.status = 'ONLINE';
    } else {
      sessionNodes.push({
        id: nodeId,
        name: `Roadside Edge Node ${nodeId}`,
        latitude: 12.8007,
        longitude: 77.577,
        battery_voltage: 12.6,
        status: 'ONLINE',
        last_seen: nowIso,
        wifi_rssi: wifiRssi,
        ...defaultNodeSyncState(),
        latest_frame_base64: null,
        latest_frame_at: null,
      });
    }

    const syncPayload = await buildNodeSyncPayload(nodeId);
    res.json({
      ...syncPayload,
      node_id: nodeId,
      status: 'ONLINE',
      wifi_rssi: wifiRssi,
      last_seen: nowIso,
    });
  });

  // GET /api/nodes/:node_id/config (authenticated with X-Node-Key)
  app.get('/api/nodes/:node_id/config', requireNodeKey, async (req: Request, res: Response) => {
    const nodeId = String(req.params.node_id || '').trim();
    if (!NODE_ID_REGEX.test(nodeId)) {
      res.status(400).json({ error: 'Invalid node_id format.' });
      return;
    }

    const syncPayload = await buildNodeSyncPayload(nodeId);
    res.json({
      node_id: nodeId,
      ...syncPayload,
    });
  });

  // PATCH /api/nodes/:node_id/settings (Admin-only remote camera, LED/buzzer override, LCD & stream profile controls)
  app.patch('/api/nodes/:node_id/settings', requireAdminAuth, async (req: Request, res: Response) => {
    const nodeId = String(req.params.node_id || '').trim();
    if (!NODE_ID_REGEX.test(nodeId)) {
      res.status(400).json({ error: 'Invalid node_id format.' });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const hasFlash = typeof body.flash_enabled === 'boolean';
    const rawLive =
      typeof body.live_stream_enabled === 'boolean'
        ? body.live_stream_enabled
        : typeof body.live_stream === 'boolean'
        ? body.live_stream
        : undefined;
    const hasLive = typeof rawLive === 'boolean';
    const hasStreamProfile = typeof body.stream_profile === 'string';
    const hasOverrideEnabled = typeof body.override_enabled === 'boolean';
    const hasOverrideGreen = typeof body.override_green === 'boolean';
    const hasOverrideWhite = typeof body.override_white === 'boolean';
    const hasOverrideRed = typeof body.override_red === 'boolean';
    const hasOverrideBuzzer = typeof body.override_buzzer === 'boolean';
    const hasOverrideLcdEnabled = typeof body.override_lcd_enabled === 'boolean';
    const hasOverrideLcdLine1 = typeof body.override_lcd_line1 === 'string';
    const hasOverrideLcdLine2 = typeof body.override_lcd_line2 === 'string';
    const hasScrollSpeed = body.lcd_scroll_speed_ms !== undefined;
    const hasForceRoadState = typeof body.force_road_state === 'string';

    if (
      !hasFlash &&
      !hasLive &&
      !hasStreamProfile &&
      !hasOverrideEnabled &&
      !hasOverrideGreen &&
      !hasOverrideWhite &&
      !hasOverrideRed &&
      !hasOverrideBuzzer &&
      !hasOverrideLcdEnabled &&
      !hasOverrideLcdLine1 &&
      !hasOverrideLcdLine2 &&
      !hasScrollSpeed &&
      !hasForceRoadState
    ) {
      res.status(400).json({ error: 'Provide at least one valid node setting field to update.' });
      return;
    }

    const current = await getNodeSyncState(nodeId);
    const nextState: NodeSyncState = {
      flash_enabled: hasFlash ? Boolean(body.flash_enabled) : current.flash_enabled,
      live_stream_enabled: hasLive ? Boolean(rawLive) : current.live_stream_enabled,
      stream_profile: hasStreamProfile
        ? normalizeStreamProfile(body.stream_profile)
        : current.stream_profile,
      road_state: current.road_state,
      active_species: current.active_species,
      state_command_seq: current.state_command_seq,
      override_enabled: hasOverrideEnabled
        ? Boolean(body.override_enabled)
        : current.override_enabled,
      override_green: hasOverrideGreen ? Boolean(body.override_green) : current.override_green,
      override_white: hasOverrideWhite ? Boolean(body.override_white) : current.override_white,
      override_red: hasOverrideRed ? Boolean(body.override_red) : current.override_red,
      override_buzzer: hasOverrideBuzzer ? Boolean(body.override_buzzer) : current.override_buzzer,
      override_lcd_enabled: hasOverrideLcdEnabled
        ? Boolean(body.override_lcd_enabled)
        : current.override_lcd_enabled,
      override_lcd_line1: hasOverrideLcdLine1
        ? normalizeLcdLine(body.override_lcd_line1)
        : current.override_lcd_line1,
      override_lcd_line2: hasOverrideLcdLine2
        ? normalizeLcdLine(body.override_lcd_line2)
        : current.override_lcd_line2,
      lcd_scroll_speed_ms: hasScrollSpeed
        ? normalizeScrollSpeed(body.lcd_scroll_speed_ms)
        : current.lcd_scroll_speed_ms,
    };

    if (hasForceRoadState) {
      const forced = normalizeRoadState(body.force_road_state);
      nextState.road_state = forced;
      if (forced === 'SAFE') {
        nextState.active_species = null;
      }
      nextState.state_command_seq += 1;
    }

    nodeSyncStateCache.set(nodeId, nextState);
    const localNode = sessionNodes.find((n) => n.id === nodeId);
    if (localNode) {
      Object.assign(localNode, nextState);
    }

    if (hasForceRoadState && nextState.road_state === 'SAFE') {
      if (supabaseAdmin) {
        let clearAlertsRes = await supabaseAdmin
          .from('alerts')
          .update({ status: 'CLEARED', caution_until: null })
          .eq('node_id', nodeId)
          .in('status', ['ACTIVE', 'CAUTION'])
          .select('*');

        if (clearAlertsRes.error && isMissingLifecycleColumnError(clearAlertsRes.error)) {
          clearAlertsRes = await supabaseAdmin
            .from('alerts')
            .update({ status: 'CLEARED' })
            .eq('node_id', nodeId)
            .in('status', ['ACTIVE', 'CAUTION'])
            .select('*');
        }

        if (!clearAlertsRes.error && clearAlertsRes.data) {
          for (const row of clearAlertsRes.data) {
            broadcastSse('alert_updated', row);
          }
        }
      } else {
        for (const alert of sessionAlerts) {
          if (alert.node_id === nodeId && (alert.status === 'ACTIVE' || alert.status === 'CAUTION')) {
            alert.status = 'CLEARED';
            alert.caution_until = null;
            broadcastSse('alert_updated', alert);
          }
        }
      }
    }

    let warning: string | undefined;
    if (supabaseAdmin) {
      const updatePayload: Record<string, unknown> = {};
      if (hasFlash) updatePayload.flash_enabled = nextState.flash_enabled;
      if (hasLive) updatePayload.live_stream_enabled = nextState.live_stream_enabled;
      if (hasStreamProfile) updatePayload.stream_profile = nextState.stream_profile;
      if (hasOverrideEnabled) updatePayload.override_enabled = nextState.override_enabled;
      if (hasOverrideGreen) updatePayload.override_green = nextState.override_green;
      if (hasOverrideWhite) updatePayload.override_white = nextState.override_white;
      if (hasOverrideRed) updatePayload.override_red = nextState.override_red;
      if (hasOverrideBuzzer) updatePayload.override_buzzer = nextState.override_buzzer;
      if (hasOverrideLcdEnabled) updatePayload.override_lcd_enabled = nextState.override_lcd_enabled;
      if (hasOverrideLcdLine1) updatePayload.override_lcd_line1 = nextState.override_lcd_line1;
      if (hasOverrideLcdLine2) updatePayload.override_lcd_line2 = nextState.override_lcd_line2;
      if (hasScrollSpeed) updatePayload.lcd_scroll_speed_ms = nextState.lcd_scroll_speed_ms;
      if (hasForceRoadState) {
        updatePayload.road_state = nextState.road_state;
        updatePayload.active_species = nextState.active_species;
        updatePayload.state_command_seq = nextState.state_command_seq;
      }

      const { error } = await supabaseAdmin
        .from('nodes')
        .update(updatePayload)
        .eq('id', nodeId);

      if (error) {
        if (isMissingNodeFeatureColumnError(error)) {
          // Best-effort save Section 9 fields even if Section 10 hasn't been executed yet
          const fallbackPayload: Record<string, unknown> = {};
          if (hasFlash) fallbackPayload.flash_enabled = nextState.flash_enabled;
          if (hasLive) fallbackPayload.live_stream_enabled = nextState.live_stream_enabled;
          if (Object.keys(fallbackPayload).length > 0) {
            await supabaseAdmin.from('nodes').update(fallbackPayload).eq('id', nodeId);
          }
          warning =
            'Run Section 10 of supabase/schema.sql to persist overrides, marquee LCD, road_state, and stream profile in Supabase.';
        } else {
          res.status(502).json({ error: error.message });
          return;
        }
      }
    }

    const syncPayload = toNodeSyncPayload(nextState);
    broadcastSse('node_settings_updated', {
      node_id: nodeId,
      live_stream_enabled: nextState.live_stream_enabled,
      ...syncPayload,
    });

    res.json({
      ...syncPayload,
      node_id: nodeId,
      live_stream_enabled: nextState.live_stream_enabled,
      ...(warning ? { warning } : {}),
    });
  });

  // POST /api/nodes/:node_id/admin-clear (Admin-only force road SAFE + clear all open alerts)
  app.post('/api/nodes/:node_id/admin-clear', requireAdminAuth, async (req: Request, res: Response) => {
    const nodeId = String(req.params.node_id || '').trim();
    if (!NODE_ID_REGEX.test(nodeId)) {
      res.status(400).json({ error: 'Invalid node_id format.' });
      return;
    }

    let clearedRows: Array<Record<string, unknown>> = [];

    if (supabaseAdmin) {
      let clearRes = await supabaseAdmin
        .from('alerts')
        .update({ status: 'CLEARED', caution_until: null })
        .eq('node_id', nodeId)
        .in('status', ['ACTIVE', 'CAUTION'])
        .select('*');

      if (clearRes.error && isMissingLifecycleColumnError(clearRes.error)) {
        clearRes = await supabaseAdmin
          .from('alerts')
          .update({ status: 'CLEARED' })
          .eq('node_id', nodeId)
          .in('status', ['ACTIVE', 'CAUTION'])
          .select('*');
      }

      if (clearRes.error) {
        res.status(502).json({ error: clearRes.error.message });
        return;
      }

      clearedRows = (clearRes.data ?? []) as Array<Record<string, unknown>>;
      for (const row of clearedRows) {
        broadcastSse('alert_updated', row);
      }
    } else {
      for (const alert of sessionAlerts) {
        if (alert.node_id === nodeId && (alert.status === 'ACTIVE' || alert.status === 'CAUTION')) {
          alert.status = 'CLEARED';
          alert.caution_until = null;
          clearedRows.push(alert as unknown as Record<string, unknown>);
          broadcastSse('alert_updated', alert);
        }
      }
    }

    const syncPayload = await syncNodeRoadState(nodeId, 'SAFE', null);
    res.json({
      ...syncPayload,
      cleared: true,
      node_id: nodeId,
      cleared_count: clearedRows.length,
      state: 'SAFE',
      alerts: clearedRows,
    });
  });

  // POST /api/nodes/:node_id/stream-frame (authenticated with X-Node-Key)
  app.post('/api/nodes/:node_id/stream-frame', requireNodeKey, (req: Request, res: Response) => {
    const nodeId = String(req.params.node_id || '').trim();
    if (!NODE_ID_REGEX.test(nodeId)) {
      res.status(400).json({ error: 'Invalid node_id format.' });
      return;
    }

    streamUpload.single('file')(req, res, async (multerErr) => {
      if (multerErr) {
        res.status(400).json({ error: multerErr.message });
        return;
      }
      if (!req.file || req.file.buffer.length === 0) {
        res.status(400).json({ error: 'A JPEG image file field named "file" is required.' });
        return;
      }

      const nowIso = new Date().toISOString();
      const frameBase64 = req.file.buffer.toString('base64');
      nodeStreamFrameCache.set(nodeId, { image_base64: frameBase64, updated_at: nowIso });

      const localNode = sessionNodes.find((n) => n.id === nodeId);
      if (localNode) {
        localNode.last_seen = nowIso;
        localNode.status = 'ONLINE';
        localNode.latest_frame_base64 = frameBase64;
        localNode.latest_frame_at = nowIso;
      }

      let syncState: NodeSyncState | null = null;
      if (supabaseAdmin) {
        let upRes = await supabaseAdmin
          .from('nodes')
          .update({
            latest_frame_base64: frameBase64,
            latest_frame_at: nowIso,
            last_seen: nowIso,
            status: 'ONLINE',
          })
          .eq('id', nodeId)
          .select(NODE_SYNC_SELECT_FULL)
          .maybeSingle();

        if (upRes.error && isMissingNodeFeatureColumnError(upRes.error)) {
          const fallbackUp = await supabaseAdmin
            .from('nodes')
            .update({ last_seen: nowIso, status: 'ONLINE' })
            .eq('id', nodeId)
            .select('id')
            .maybeSingle();
          if (!fallbackUp.error) {
            syncState = mergeSyncStateFromRow(nodeId, null);
          }
        } else if (!upRes.error && upRes.data) {
          syncState = mergeSyncStateFromRow(nodeId, upRes.data as Record<string, unknown>);
        }
      }

      const finalSync = syncState ? toNodeSyncPayload(syncState) : await buildNodeSyncPayload(nodeId);
      res.json({
        ...finalSync,
        node_id: nodeId,
        updated_at: nowIso,
      });
    });
  });

  // GET /api/nodes/:node_id/stream-frame (authenticated dashboard viewer)
  app.get('/api/nodes/:node_id/stream-frame', requireAuthenticatedSession, async (req: Request, res: Response) => {
    const nodeId = String(req.params.node_id || '').trim();
    if (!NODE_ID_REGEX.test(nodeId)) {
      res.status(400).json({ error: 'Invalid node_id format.' });
      return;
    }

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const cachedFrame = nodeStreamFrameCache.get(nodeId);

    if (supabaseAdmin) {
      let queryRes = await supabaseAdmin
        .from('nodes')
        .select(
          'live_stream_enabled, flash_enabled, stream_profile, road_state, active_species, state_command_seq, latest_frame_base64, latest_frame_at, status, last_seen, wifi_rssi'
        )
        .eq('id', nodeId)
        .maybeSingle();

      if (queryRes.error && isMissingNodeFeatureColumnError(queryRes.error)) {
        queryRes = (await supabaseAdmin
          .from('nodes')
          .select('live_stream_enabled, flash_enabled, latest_frame_base64, latest_frame_at, status, last_seen, wifi_rssi')
          .eq('id', nodeId)
          .maybeSingle()) as unknown as typeof queryRes;
      }

      if (!queryRes.error && queryRes.data) {
        const row = queryRes.data as Record<string, unknown>;
        const sync = mergeSyncStateFromRow(nodeId, row);
        const dbBase64 =
          typeof row.latest_frame_base64 === 'string' && row.latest_frame_base64
            ? row.latest_frame_base64
            : null;
        const dbUpdatedAt = row.latest_frame_at ? String(row.latest_frame_at) : null;
        res.json({
          node_id: nodeId,
          live_stream: sync.live_stream_enabled,
          flash_enabled: sync.flash_enabled,
          stream_profile: sync.stream_profile,
          road_state: sync.road_state,
          active_species: sync.active_species,
          state_command_seq: sync.state_command_seq,
          image_base64: dbBase64 ?? cachedFrame?.image_base64 ?? null,
          updated_at: dbUpdatedAt ?? cachedFrame?.updated_at ?? null,
          status: String(row.status || 'ONLINE'),
          last_seen: row.last_seen ? String(row.last_seen) : null,
          wifi_rssi: Number.isFinite(Number(row.wifi_rssi)) ? Math.round(Number(row.wifi_rssi)) : -60,
        });
        return;
      }
    }

    const sync = await getNodeSyncState(nodeId);
    const localNode = sessionNodes.find((n) => n.id === nodeId);
    res.json({
      node_id: nodeId,
      live_stream: sync.live_stream_enabled,
      flash_enabled: sync.flash_enabled,
      stream_profile: sync.stream_profile,
      road_state: sync.road_state,
      active_species: sync.active_species,
      state_command_seq: sync.state_command_seq,
      image_base64: cachedFrame?.image_base64 ?? localNode?.latest_frame_base64 ?? null,
      updated_at: cachedFrame?.updated_at ?? localNode?.latest_frame_at ?? null,
      status: localNode?.status ?? 'OFFLINE',
      last_seen: localNode?.last_seen ?? null,
      wifi_rssi: localNode?.wifi_rssi ?? -60,
    });
  });

  // GET /api/alerts
  app.get('/api/alerts', async (_req: Request, res: Response) => {
    if (supabaseAdmin) {
      const { data, error } = await supabaseAdmin
        .from('alerts')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(200);
      if (!error) {
        res.json({ alerts: data ?? [], source: 'supabase' });
        return;
      }
      res.json({ alerts: sessionAlerts, source: 'session_fallback', warning: error.message });
      return;
    }

    res.json({ alerts: sessionAlerts, source: 'session' });
  });

  // PATCH /api/alerts/:id/acknowledge
  app.patch('/api/alerts/:id/acknowledge', requireAdminAuth, async (req: Request, res: Response) => {
    const alertId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{8,64}$/.test(alertId)) {
      res.status(400).json({ error: 'Invalid alert identifier.' });
      return;
    }

    const nextStatus = req.body?.status === 'RESOLVED' ? 'RESOLVED' : 'CLEARED';

    if (supabaseAdmin) {
      let updateRes = await supabaseAdmin
        .from('alerts')
        .update({ status: nextStatus, caution_until: null })
        .eq('id', alertId)
        .select('*')
        .single();

      if (updateRes.error && isMissingLifecycleColumnError(updateRes.error)) {
        updateRes = await supabaseAdmin
          .from('alerts')
          .update({ status: nextStatus })
          .eq('id', alertId)
          .select('*')
          .single();
      }

      if (updateRes.error) {
        res.status(502).json({ error: updateRes.error.message });
        return;
      }
      broadcastSse('alert_updated', updateRes.data);
      const affectedNodeId = String((updateRes.data as Record<string, unknown>)?.node_id || '');
      const sync = affectedNodeId ? await reevaluateNodeRoadStateFromAlerts(affectedNodeId) : null;
      res.json({
        alert: updateRes.data,
        ...(sync ? { road_state: sync.road_state, state_command_seq: sync.state_command_seq } : {}),
      });
      return;
    }

    const existing = sessionAlerts.find((a) => a.id === alertId);
    if (!existing) {
      res.status(404).json({ error: 'Alert not found.' });
      return;
    }
    existing.status = nextStatus;
    existing.caution_until = null;
    broadcastSse('alert_updated', existing);
    const sync = await reevaluateNodeRoadStateFromAlerts(existing.node_id);
    res.json({
      alert: existing,
      road_state: sync.road_state,
      state_command_seq: sync.state_command_seq,
    });
  });

  // POST /api/nodes/:node_id/clear (authenticated with X-Node-Key)
  app.post('/api/nodes/:node_id/clear', requireNodeKey, async (req: Request, res: Response) => {
    const nodeId = String(req.params.node_id || '').trim();
    if (!NODE_ID_REGEX.test(nodeId)) {
      res.status(400).json({ error: 'Invalid node_id format.' });
      return;
    }

    const nowIso = new Date().toISOString();

    if (supabaseAdmin) {
      await supabaseAdmin
        .from('nodes')
        .update({ last_seen: nowIso, status: 'ONLINE' })
        .eq('id', nodeId);

      let clearRes = await supabaseAdmin
        .from('alerts')
        .update({ status: 'CLEARED', caution_until: null })
        .eq('node_id', nodeId)
        .eq('status', 'CAUTION')
        .select('*');

      if (clearRes.error && isMissingLifecycleColumnError(clearRes.error)) {
        clearRes = await supabaseAdmin
          .from('alerts')
          .update({ status: 'CLEARED' })
          .eq('node_id', nodeId)
          .eq('status', 'CAUTION')
          .select('*');
      }

      if (clearRes.error) {
        res.status(502).json({ error: clearRes.error.message });
        return;
      }

      const clearedRows = clearRes.data ?? [];
      for (const row of clearedRows) {
        broadcastSse('alert_updated', row);
      }

      const syncPayload = await syncNodeRoadState(nodeId, 'SAFE', null);
      res.json({
        ...syncPayload,
        cleared: true,
        node_id: nodeId,
        cleared_count: clearedRows.length,
        state: 'SAFE',
        alerts: clearedRows,
      });
      return;
    }

    const existingNode = sessionNodes.find((n) => n.id === nodeId);
    if (existingNode) {
      existingNode.last_seen = nowIso;
      existingNode.status = 'ONLINE';
    }

    const clearedRows: AlertRecord[] = [];
    for (const alert of sessionAlerts) {
      if (alert.node_id === nodeId && alert.status === 'CAUTION') {
        alert.status = 'CLEARED';
        alert.caution_until = null;
        clearedRows.push(alert);
        broadcastSse('alert_updated', alert);
      }
    }

    const syncPayload = await syncNodeRoadState(nodeId, 'SAFE', null);
    res.json({
      ...syncPayload,
      cleared: true,
      node_id: nodeId,
      cleared_count: clearedRows.length,
      state: 'SAFE',
      alerts: clearedRows,
    });
  });

  // DELETE /api/alerts/:id
  app.delete('/api/alerts/:id', requireAdminAuth, async (req: Request, res: Response) => {
    const alertId = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9_-]{8,64}$/.test(alertId)) {
      res.status(400).json({ error: 'Invalid alert identifier.' });
      return;
    }

    if (supabaseAdmin) {
      const { data: existing, error: fetchErr } = await supabaseAdmin
        .from('alerts')
        .select('id, node_id, image_url')
        .eq('id', alertId)
        .maybeSingle();

      if (fetchErr) {
        res.status(502).json({ error: fetchErr.message });
        return;
      }
      if (!existing) {
        res.status(404).json({ error: 'Alert not found.' });
        return;
      }

      let storageDeleted = false;
      const objectPath = extractSupabaseStoragePath(String(existing.image_url || ''));
      if (objectPath) {
        const { error: storageErr } = await supabaseAdmin.storage
          .from(STORAGE_BUCKET)
          .remove([objectPath]);
        storageDeleted = !storageErr;
      }

      const { error: deleteErr } = await supabaseAdmin
        .from('alerts')
        .delete()
        .eq('id', alertId);

      if (deleteErr) {
        res.status(502).json({ error: deleteErr.message });
        return;
      }

      broadcastSse('alert_deleted', { id: alertId });
      const affectedNodeId = String(existing.node_id || '');
      if (affectedNodeId) {
        await reevaluateNodeRoadStateFromAlerts(affectedNodeId);
      }
      res.json({ deleted: true, id: alertId, storage_deleted: storageDeleted });
      return;
    }

    const idx = sessionAlerts.findIndex((a) => a.id === alertId);
    if (idx === -1) {
      res.status(404).json({ error: 'Alert not found.' });
      return;
    }
    const [removed] = sessionAlerts.splice(idx, 1);
    if (removed.image_url?.startsWith('/api/captures/')) {
      sessionCaptures.delete(removed.image_url.replace('/api/captures/', ''));
    }
    broadcastSse('alert_deleted', { id: alertId });
    await reevaluateNodeRoadStateFromAlerts(removed.node_id);
    res.json({ deleted: true, id: alertId, storage_deleted: true });
  });

  // POST /api/alerts/bulk-delete
  app.post('/api/alerts/bulk-delete', requireAdminAuth, async (req: Request, res: Response) => {
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const scope = typeof req.body?.scope === 'string' ? req.body.scope : '';
    const validIds = rawIds
      .map((id: unknown) => String(id || '').trim())
      .filter((id: string) => /^[a-zA-Z0-9_-]{8,64}$/.test(id));

    if (validIds.length === 0 && scope !== 'cleared' && scope !== 'all') {
      res.status(400).json({ error: 'Provide valid alert ids or scope ("cleared" | "all").' });
      return;
    }

    if (supabaseAdmin) {
      let query = supabaseAdmin.from('alerts').select('id, node_id, image_url, status');
      if (validIds.length > 0) {
        query = query.in('id', validIds);
      } else if (scope === 'cleared') {
        query = query.in('status', ['CLEARED', 'RESOLVED']);
      }

      const { data: targets, error: fetchErr } = await query;
      if (fetchErr) {
        res.status(502).json({ error: fetchErr.message });
        return;
      }

      const list = targets || [];
      if (list.length === 0) {
        res.json({ deleted_count: 0, storage_deleted_count: 0, ids: [] });
        return;
      }

      const storagePaths = list
        .map((row) => extractSupabaseStoragePath(String(row.image_url || '')))
        .filter((p): p is string => Boolean(p));

      let storageDeletedCount = 0;
      if (storagePaths.length > 0) {
        const { data: removedFiles, error: storageErr } = await supabaseAdmin.storage
          .from(STORAGE_BUCKET)
          .remove(storagePaths);
        if (!storageErr) {
          storageDeletedCount = removedFiles?.length ?? storagePaths.length;
        }
      }

      const idsToDelete = list.map((row) => String(row.id));
      const { error: deleteErr } = await supabaseAdmin
        .from('alerts')
        .delete()
        .in('id', idsToDelete);

      if (deleteErr) {
        res.status(502).json({ error: deleteErr.message });
        return;
      }

      broadcastSse('alerts_bulk_deleted', { ids: idsToDelete });
      const affectedNodes = new Set(list.map((row) => String(row.node_id || '')).filter(Boolean));
      for (const nId of affectedNodes) {
        await reevaluateNodeRoadStateFromAlerts(nId);
      }
      res.json({
        deleted_count: idsToDelete.length,
        storage_deleted_count: storageDeletedCount,
        ids: idsToDelete,
      });
      return;
    }

    const toDelete = new Set<string>();
    const affectedNodes = new Set<string>();
    for (const a of sessionAlerts) {
      if (validIds.length > 0) {
        if (validIds.includes(a.id)) {
          toDelete.add(a.id);
          affectedNodes.add(a.node_id);
        }
      } else if (
        scope === 'all' ||
        (scope === 'cleared' && (a.status === 'CLEARED' || a.status === 'RESOLVED'))
      ) {
        toDelete.add(a.id);
        affectedNodes.add(a.node_id);
      }
    }

    for (let i = sessionAlerts.length - 1; i >= 0; i--) {
      if (toDelete.has(sessionAlerts[i].id)) {
        const [removed] = sessionAlerts.splice(i, 1);
        if (removed.image_url?.startsWith('/api/captures/')) {
          sessionCaptures.delete(removed.image_url.replace('/api/captures/', ''));
        }
      }
    }

    const deletedIds = Array.from(toDelete);
    broadcastSse('alerts_bulk_deleted', { ids: deletedIds });
    for (const nId of affectedNodes) {
      await reevaluateNodeRoadStateFromAlerts(nId);
    }
    res.json({
      deleted_count: deletedIds.length,
      storage_deleted_count: deletedIds.length,
      ids: deletedIds,
    });
  });

  // GET /api/captures/:id
  app.get('/api/captures/:id', (req: Request, res: Response) => {
    const captureId = String(req.params.id || '');
    if (!CAPTURE_ID_REGEX.test(captureId)) {
      res.status(400).json({ error: 'Invalid capture ID.' });
      return;
    }
    const item = sessionCaptures.get(captureId);
    if (!item) {
      res.status(404).json({ error: 'Capture not found.' });
      return;
    }
    res.setHeader('Content-Type', item.contentType);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(item.buffer);
  });

  // POST /api/detect (requires X-Node-Key for hardware OR X-Lab-Mode: true + valid Bearer session)
  app.post('/api/detect', (req: Request, res: Response) => {
    const isLabMode = String(req.headers['x-lab-mode'] || '').trim().toLowerCase() === 'true';
    if (isLabMode) {
      const token = extractBearerToken(req);
      const user = token ? verifySessionToken(token) : null;
      if (!user) {
        res.status(401).json({
          detail: 'Unauthorized: X-Lab-Mode requires an authenticated WildGuard web session.',
        });
        return;
      }
    } else if (!verifyNodeKey(req)) {
      res.status(401).json({
        detail: 'Unauthorized hardware device. Missing or invalid X-Node-Key header.',
      });
      return;
    }

    upload.single('file')(req, res, async (multerErr) => {
      if (multerErr) {
        res.status(400).json({ detail: multerErr.message });
        return;
      }

      if (!req.file || req.file.buffer.length === 0) {
        res.status(400).json({ detail: 'An image file field named "file" is required.' });
        return;
      }

      if (!GEMINI_API_KEY) {
        res.status(503).json({
          detail: 'GEMINI_API_KEY is not configured on the server.',
        });
        return;
      }

      const nodeId = String(req.body.node_id || 'NODE-01').trim();
      const latitude = Number(req.body.latitude ?? 12.8007);
      const longitude = Number(req.body.longitude ?? 77.577);
      const batteryVoltage = Number(req.body.battery_voltage ?? 12.6);
      const requestedThreshold = Number(req.body.confidence_threshold ?? DEFAULT_CONFIDENCE_THRESHOLD);
      const dryRun = ['true', '1', 'yes'].includes(String(req.body.dry_run ?? 'false').toLowerCase());
      const isRecheck = ['true', '1', 'yes'].includes(String(req.body.is_recheck ?? 'false').toLowerCase());

      if (!NODE_ID_REGEX.test(nodeId)) {
        res.status(400).json({ detail: 'Invalid node_id format.' });
        return;
      }
      if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
        res.status(400).json({ detail: 'Invalid latitude.' });
        return;
      }
      if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
        res.status(400).json({ detail: 'Invalid longitude.' });
        return;
      }
      if (!Number.isFinite(requestedThreshold) || requestedThreshold < 0.05 || requestedThreshold > 0.99) {
        res.status(400).json({ detail: 'confidence_threshold must be between 0.05 and 0.99.' });
        return;
      }
      // Enforce strict >= 0.75 confidence on hardware roadside triggers
      const confidenceThreshold = isLabMode
        ? requestedThreshold
        : Math.max(requestedThreshold, DEFAULT_CONFIDENCE_THRESHOLD);

      const safeBattery = Number.isFinite(batteryVoltage)
        ? Math.round(Math.min(Math.max(batteryVoltage, 0), 24) * 100) / 100
        : 12.6;

      const requestStartedAt = performance.now();
      const mimeType = req.file.mimetype === 'image/jpg' ? 'image/jpeg' : req.file.mimetype;

      const visionRes = await callGeminiVisionDetector(req.file.buffer, mimeType);
      if (!visionRes.ok) {
        res.status(visionRes.status).json({ detail: visionRes.detail });
        return;
      }

      const predictions = visionRes.predictions
        .filter((pred) => pred.confidence >= confidenceThreshold)
        .sort((a, b) => b.confidence - a.confidence);

      const inferenceMs = visionRes.inferenceMs;
      const alertTriggered = predictions.length > 0;
      const topSpecies = alertTriggered ? predictions[0].class : null;
      const topConfidence = alertTriggered ? predictions[0].confidence : 0;

      let imageUrl: string | null = null;
      let savedToDb = false;
      let lifecycleState: 'SAFE' | 'ACTIVE' | 'CAUTION' = alertTriggered ? 'ACTIVE' : 'SAFE';
      let cautionSeconds = 0;
      let cautionUntil: string | null = null;
      let alertId: string | null = null;
      let saveReason = dryRun
        ? 'Dry Run mode is active (switch to Simulate Live Alert to save)'
        : 'No wildlife detected (Road Clear)';

      const nowIso = new Date().toISOString();

      if (alertTriggered && !dryRun) {
        const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';

        if (supabaseAdmin) {
          const stamp = nowIso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
          const safeSlug = (topSpecies || 'wildlife').toLowerCase().replace(/[^a-z0-9_-]/g, '');
          const objectPath = `${nodeId}/${stamp}_${safeSlug}_${crypto.randomBytes(4).toString('hex')}.${ext}`;

          const { error: uploadErr } = await supabaseAdmin.storage
            .from(STORAGE_BUCKET)
            .upload(objectPath, req.file.buffer, {
              contentType: mimeType,
              upsert: false,
            });

          if (uploadErr) {
            res.status(502).json({ detail: `Supabase Storage upload failed: ${uploadErr.message}` });
            return;
          }

          const { data: pubData } = supabaseAdmin.storage
            .from(STORAGE_BUCKET)
            .getPublicUrl(objectPath);
          imageUrl = pubData.publicUrl;

          const { data: updatedNodes } = await supabaseAdmin
            .from('nodes')
            .update({
              battery_voltage: safeBattery,
              last_seen: nowIso,
              status: 'ONLINE',
            })
            .eq('id', nodeId)
            .select('id');

          if (!updatedNodes || updatedNodes.length === 0) {
            await supabaseAdmin.from('nodes').insert({
              id: nodeId,
              name: `Roadside Edge Node ${nodeId}`,
              latitude,
              longitude,
              battery_voltage: safeBattery,
              status: 'ONLINE',
              last_seen: nowIso,
            });
          }

          const { data: existingOngoing } = await supabaseAdmin
            .from('alerts')
            .select('id, status')
            .eq('node_id', nodeId)
            .in('status', ['ACTIVE', 'CAUTION'])
            .order('created_at', { ascending: false })
            .limit(1);

          const ongoingRow = existingOngoing && existingOngoing.length > 0 ? existingOngoing[0] : null;

          if (ongoingRow) {
            let updateRes = await supabaseAdmin
              .from('alerts')
              .update({
                status: 'ACTIVE',
                species: topSpecies || 'Wildlife',
                confidence: topConfidence,
                image_url: imageUrl,
                last_verified_at: nowIso,
                caution_until: null,
              })
              .eq('id', ongoingRow.id)
              .select('*')
              .single();

            if (updateRes.error && isMissingLifecycleColumnError(updateRes.error)) {
              updateRes = await supabaseAdmin
                .from('alerts')
                .update({
                  status: 'ACTIVE',
                  species: topSpecies || 'Wildlife',
                  confidence: topConfidence,
                  image_url: imageUrl,
                })
                .eq('id', ongoingRow.id)
                .select('*')
                .single();
            }

            if (updateRes.error) {
              res.status(502).json({ detail: `Supabase alert update failed: ${updateRes.error.message}` });
              return;
            }

            savedToDb = true;
            alertId = String(updateRes.data.id);
            lifecycleState = 'ACTIVE';
            saveReason = isRecheck
              ? 'Re-verified ongoing crossing — updated existing ACTIVE alert'
              : 'Ongoing crossing refreshed — updated existing ACTIVE alert';
            await syncNodeRoadState(nodeId, 'ALERT', topSpecies || 'Wildlife');
            broadcastSse('alert_updated', updateRes.data);
          } else {
            let insertRes = await supabaseAdmin
              .from('alerts')
              .insert({
                node_id: nodeId,
                species: topSpecies || 'Wildlife',
                confidence: topConfidence,
                image_url: imageUrl,
                latitude,
                longitude,
                battery_voltage: safeBattery,
                status: 'ACTIVE',
                last_verified_at: nowIso,
                caution_until: null,
              })
              .select('*')
              .single();

            if (insertRes.error && isMissingLifecycleColumnError(insertRes.error)) {
              insertRes = await supabaseAdmin
                .from('alerts')
                .insert({
                  node_id: nodeId,
                  species: topSpecies || 'Wildlife',
                  confidence: topConfidence,
                  image_url: imageUrl,
                  latitude,
                  longitude,
                  battery_voltage: safeBattery,
                  status: 'ACTIVE',
                })
                .select('*')
                .single();
            }

            if (insertRes.error) {
              res.status(502).json({ detail: `Supabase alert insert failed: ${insertRes.error.message}` });
              return;
            }

            savedToDb = true;
            alertId = String(insertRes.data.id);
            lifecycleState = 'ACTIVE';
            saveReason = 'Uploaded to wildlife-images bucket & logged new ACTIVE alert';
            await syncNodeRoadState(nodeId, 'ALERT', topSpecies || 'Wildlife');
            broadcastSse('alert_inserted', insertRes.data);
          }
        } else {
          const captureId = crypto.randomUUID();
          if (sessionCaptures.size >= 40) {
            const oldestKey = sessionCaptures.keys().next().value;
            if (oldestKey) sessionCaptures.delete(oldestKey);
          }
          sessionCaptures.set(captureId, { buffer: req.file.buffer, contentType: mimeType });
          imageUrl = `/api/captures/${captureId}`;

          const existingNode = sessionNodes.find((n) => n.id === nodeId);
          if (existingNode) {
            existingNode.last_seen = nowIso;
            existingNode.battery_voltage = safeBattery;
            existingNode.status = 'ONLINE';
          } else {
            sessionNodes.push({
              id: nodeId,
              name: `Roadside Edge Node ${nodeId}`,
              latitude,
              longitude,
              battery_voltage: safeBattery,
              status: 'ONLINE',
              last_seen: nowIso,
              wifi_rssi: -60,
              ...defaultNodeSyncState(),
              latest_frame_base64: null,
              latest_frame_at: null,
            });
          }

          const ongoingSession = sessionAlerts.find(
            (a) => a.node_id === nodeId && (a.status === 'ACTIVE' || a.status === 'CAUTION')
          );

          if (ongoingSession) {
            ongoingSession.status = 'ACTIVE';
            ongoingSession.species = topSpecies || 'Wildlife';
            ongoingSession.confidence = topConfidence;
            ongoingSession.image_url = imageUrl;
            ongoingSession.last_verified_at = nowIso;
            ongoingSession.caution_until = null;
            alertId = ongoingSession.id;
            lifecycleState = 'ACTIVE';
            saveReason = 'Updated ongoing ACTIVE alert in session memory (Supabase secrets not set)';
            await syncNodeRoadState(nodeId, 'ALERT', topSpecies || 'Wildlife');
            broadcastSse('alert_updated', ongoingSession);
          } else {
            const newAlert: AlertRecord = {
              id: crypto.randomUUID(),
              node_id: nodeId,
              species: topSpecies || 'Wildlife',
              confidence: topConfidence,
              image_url: imageUrl,
              latitude,
              longitude,
              battery_voltage: safeBattery,
              status: 'ACTIVE',
              last_verified_at: nowIso,
              caution_until: null,
              created_at: nowIso,
            };
            sessionAlerts.unshift(newAlert);
            alertId = newAlert.id;
            lifecycleState = 'ACTIVE';
            saveReason = 'Stored in session memory only (Supabase server secrets not set)';
            await syncNodeRoadState(nodeId, 'ALERT', topSpecies || 'Wildlife');
            broadcastSse('alert_inserted', newAlert);
          }
        }
      } else if (!alertTriggered && !dryRun) {
        const nextCautionUntil = new Date(Date.now() + CAUTION_DURATION_SECONDS * 1000).toISOString();

        if (supabaseAdmin) {
          await supabaseAdmin
            .from('nodes')
            .update({ last_seen: nowIso, status: 'ONLINE' })
            .eq('id', nodeId);

          const { data: activeRows } = await supabaseAdmin
            .from('alerts')
            .select('id, species')
            .eq('node_id', nodeId)
            .eq('status', 'ACTIVE')
            .order('created_at', { ascending: false });

          if (activeRows && activeRows.length > 0) {
            const activeIds = activeRows.map((row) => String(row.id));
            const activeSpeciesLabel = activeRows[0]?.species ? String(activeRows[0].species) : null;
            let cautionRes = await supabaseAdmin
              .from('alerts')
              .update({
                status: 'CAUTION',
                caution_until: nextCautionUntil,
                last_verified_at: nowIso,
              })
              .in('id', activeIds)
              .select('*');

            if (cautionRes.error && isMissingLifecycleColumnError(cautionRes.error)) {
              cautionRes = await supabaseAdmin
                .from('alerts')
                .update({ status: 'CAUTION' })
                .in('id', activeIds)
                .select('*');
            }

            if (cautionRes.error) {
              res.status(502).json({
                detail: `Failed to transition alert to CAUTION (run the migration in supabase/schema.sql): ${cautionRes.error.message}`,
              });
              return;
            }

            const transitioned = cautionRes.data ?? [];
            for (const row of transitioned) {
              broadcastSse('alert_updated', row);
            }
            lifecycleState = 'CAUTION';
            cautionSeconds = CAUTION_DURATION_SECONDS;
            cautionUntil = nextCautionUntil;
            savedToDb = true;
            alertId = transitioned[0] ? String(transitioned[0].id) : activeIds[0];
            saveReason = 'Animal left frame — transitioned ACTIVE alert to 60s CAUTION (GO SLOW) cooldown';
            await syncNodeRoadState(nodeId, 'CAUTION', activeSpeciesLabel);
          }
        } else {
          const activeSessions = sessionAlerts.filter(
            (a) => a.node_id === nodeId && a.status === 'ACTIVE'
          );
          if (activeSessions.length > 0) {
            for (const item of activeSessions) {
              item.status = 'CAUTION';
              item.caution_until = nextCautionUntil;
              item.last_verified_at = nowIso;
              broadcastSse('alert_updated', item);
            }
            lifecycleState = 'CAUTION';
            cautionSeconds = CAUTION_DURATION_SECONDS;
            cautionUntil = nextCautionUntil;
            alertId = activeSessions[0].id;
            saveReason = 'Animal left frame — transitioned ACTIVE alert to 60s CAUTION (session memory)';
            await syncNodeRoadState(nodeId, 'CAUTION', activeSessions[0].species);
          }
        }
      }

      const totalMs = Math.round(performance.now() - requestStartedAt);

      res.json({
        alert: alertTriggered,
        state: lifecycleState,
        caution_seconds: cautionSeconds,
        caution_until: cautionUntil,
        is_recheck: isRecheck,
        alert_id: alertId,
        species: topSpecies,
        confidence: topConfidence,
        latency_ms: inferenceMs,
        inference_ms: inferenceMs,
        total_ms: totalMs,
        image_url: imageUrl,
        saved_to_db: savedToDb,
        save_reason: saveReason,
        engine_used: 'gemini-vision',
        model_used: visionRes.modelUsed,
        predictions,
      });
    });
  });

  // Express error middleware so unexpected failures return structured JSON instead of crashing the runtime
  app.use((err: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
    const message = err instanceof Error ? err.message : 'Unexpected server error.';
    if (!res.headersSent) {
      res.status(500).json({ error: message });
    }
  });

  return app;
}
