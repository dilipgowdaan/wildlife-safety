"""
WildGuard — IoT-Based Smart Wildlife Road Safety System
FastAPI Backend (Vercel Serverless Ready)

Endpoints:
  GET    /api/health                        -> API status, Gemini model, Supabase status
  GET    /api/nodes                         -> Node roster with 130s dead-node OFFLINE detection
  POST   /api/heartbeat                     -> X-Node-Key heartbeat updating last_seen & wifi_rssi
  GET    /api/nodes/{node_id}/config        -> X-Node-Key remote config sync (flash_enabled, live_stream)
  PATCH  /api/nodes/{node_id}/settings      -> Update flash_enabled / live_stream_enabled
  POST   /api/nodes/{node_id}/stream-frame  -> X-Node-Key JPEG frame ingestion for live viewer
  GET    /api/nodes/{node_id}/stream-frame  -> Poll latest base64 JPEG frame for dashboard
  POST   /api/nodes/{node_id}/clear         -> X-Node-Key transition CAUTION -> CLEARED
  POST   /api/detect                        -> X-Node-Key (or authenticated X-Lab-Mode) Gemini Vision detection (>= 0.75 default)
  DELETE /api/alerts/{id}                   -> Delete alert row and remove JPEG from Supabase Storage
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import struct
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

import httpx
from fastapi import Body, FastAPI, File, Form, Header, HTTPException, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
def _clean_env(name: str, default: str = "") -> str:
    return os.getenv(name, default).strip().strip('"').strip("'").strip()


GEMINI_API_KEY: str = (
    _clean_env("USER_GEMINI_API_KEY")
    or _clean_env("GOOGLE_API_KEY")
    or _clean_env("GEMINI_API_KEY")
)
GEMINI_MODEL: str = _clean_env("GEMINI_MODEL", "gemini-3.5-flash-lite")
GEMINI_FALLBACK_MODEL: str = "gemini-4-hydrogen"
SUPABASE_URL: str = _clean_env("SUPABASE_URL").rstrip("/")
SUPABASE_SERVICE_ROLE_KEY: str = _clean_env("SUPABASE_SERVICE_ROLE_KEY")
STORAGE_BUCKET: str = _clean_env("SUPABASE_STORAGE_BUCKET", "wildlife-images")
ALLOWED_ORIGINS_RAW: str = _clean_env("ALLOWED_ORIGINS", "*")
NODE_API_KEY: str = _clean_env("NODE_API_KEY", "wg-node-secret-2026")
ADMIN_PASSWORD: str = _clean_env("ADMIN_PASSWORD") or _clean_env("DASHBOARD_PASSCODE")
ENV_SESSION_SECRET: str = _clean_env("SESSION_SECRET")

if ENV_SESSION_SECRET:
    _SESSION_SIGNING_KEY: bytes = ENV_SESSION_SECRET.encode("utf-8")
elif ADMIN_PASSWORD:
    _SESSION_SIGNING_KEY = hmac.new(
        b"wildguard-session-signing-v2",
        ADMIN_PASSWORD.encode("utf-8"),
        hashlib.sha256,
    ).digest()
elif SUPABASE_SERVICE_ROLE_KEY:
    _SESSION_SIGNING_KEY = hmac.new(
        b"wildguard-session-signing-v2",
        SUPABASE_SERVICE_ROLE_KEY.encode("utf-8"),
        hashlib.sha256,
    ).digest()
else:
    _SESSION_SIGNING_KEY = os.urandom(32)

MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MB
MAX_STREAM_FRAME_BYTES = 2 * 1024 * 1024  # 2 MB
ALLOWED_MIME_TYPES = {"image/jpeg", "image/jpg", "image/png", "image/webp"}
NODE_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
CAUTION_DURATION_SECONDS = 60
NODE_OFFLINE_THRESHOLD_SECONDS = 130  # 2 missed 60s heartbeats + 10s grace buffer
DEFAULT_CONFIDENCE_THRESHOLD = 0.75

NODE_SELECT_FULL = (
    "id,name,latitude,longitude,battery_voltage,status,last_seen,wifi_rssi,"
    "flash_enabled,live_stream_enabled,latest_frame_at,road_state,active_species,"
    "state_command_seq,override_enabled,override_green,override_white,override_red,"
    "override_buzzer,override_lcd_enabled,override_lcd_line1,override_lcd_line2,"
    "lcd_scroll_speed_ms,stream_profile"
)
NODE_SELECT_SEC9 = (
    "id,name,latitude,longitude,battery_voltage,status,last_seen,wifi_rssi,"
    "flash_enabled,live_stream_enabled,latest_frame_at"
)
NODE_SYNC_SELECT_FULL = (
    "flash_enabled,live_stream_enabled,stream_profile,road_state,active_species,"
    "state_command_seq,override_enabled,override_green,override_white,override_red,"
    "override_buzzer,override_lcd_enabled,override_lcd_line1,override_lcd_line2,"
    "lcd_scroll_speed_ms"
)

_node_sync_cache: Dict[str, Dict[str, Any]] = {}

ANIMAL_DETECTION_SYSTEM_INSTRUCTION = (
    "Detect all wild or domestic animals in this roadside image. "
    "Ignore humans, vehicles, roads, foliage, shadows, and empty scenes. "
    'Return JSON {"animals":[{"species":"Title Case","confidence":0.0-1.0,"box_2d":[ymin,xmin,ymax,xmax]}]} '
    'using 0-1000 scale, or {"animals":[]} if none.'
)

GEMINI_RESPONSE_SCHEMA: Dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "animals": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "species": {"type": "STRING"},
                    "confidence": {"type": "NUMBER"},
                    "box_2d": {
                        "type": "ARRAY",
                        "items": {"type": "INTEGER"},
                    },
                },
                "required": ["species", "confidence", "box_2d"],
            },
        }
    },
    "required": ["animals"],
}

app = FastAPI(
    title="WildGuard Wildlife Detection API",
    version="3.1.0",
    docs_url="/api/docs",
    openapi_url="/api/openapi.json",
)

allowed_origins = (
    ["*"]
    if ALLOWED_ORIGINS_RAW == "*"
    else [origin.strip() for origin in ALLOWED_ORIGINS_RAW.split(",") if origin.strip()]
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=False if allowed_origins == ["*"] else True,
    allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------------
# Auth & Helpers
# ---------------------------------------------------------------------------
def _verify_node_key(x_node_key: Optional[str]) -> bool:
    if not x_node_key or not NODE_API_KEY:
        return False
    return hmac.compare_digest(x_node_key.strip(), NODE_API_KEY)


def _require_node_key(x_node_key: Optional[str]) -> None:
    if not _verify_node_key(x_node_key):
        raise HTTPException(
            status_code=401,
            detail="Unauthorized: missing or invalid X-Node-Key header.",
        )


def _verify_bearer_token(authorization: Optional[str]) -> Dict[str, Any]:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Authentication required.")
    token = authorization[7:].strip()
    parts = token.split(".")
    if len(parts) != 2 or not parts[0] or not parts[1]:
        raise HTTPException(status_code=401, detail="Invalid session token.")
    payload_b64, sig_b64 = parts
    expected_digest = hmac.new(
        _SESSION_SIGNING_KEY,
        payload_b64.encode("utf-8"),
        hashlib.sha256,
    ).digest()
    expected_b64 = base64.urlsafe_b64encode(expected_digest).rstrip(b"=").decode("ascii")
    if not hmac.compare_digest(sig_b64, expected_b64):
        raise HTTPException(status_code=401, detail="Invalid or expired session token.")
    try:
        padded = payload_b64 + "=" * (-len(payload_b64) % 4)
        decoded = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
        exp = decoded.get("exp")
        if not isinstance(exp, (int, float)) or exp <= time.time() * 1000:
            raise HTTPException(status_code=401, detail="Session expired.")
        return decoded
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=401, detail="Malformed session token.") from exc


def _require_admin_auth(authorization: Optional[str]) -> Dict[str, Any]:
    user = _verify_bearer_token(authorization)
    if user.get("role") != "ADMIN":
        raise HTTPException(status_code=403, detail="Ranger / Admin access required for this action.")
    return user


def _normalize_stream_profile(raw: Any) -> str:
    val = str(raw or "").strip().upper()
    return val if val in ("FAST", "BALANCED", "SHARP") else "BALANCED"


def _normalize_road_state(raw: Any) -> str:
    val = str(raw or "").strip().upper()
    return val if val in ("SAFE", "ALERT", "CAUTION") else "SAFE"


def _normalize_lcd_line(raw: Any) -> str:
    cleaned = re.sub(r"[\r\n\t]+", " ", str(raw or ""))
    return cleaned[:100]


def _normalize_scroll_speed(raw: Any) -> int:
    try:
        val = int(round(float(raw)))
        return max(150, min(1000, val))
    except (TypeError, ValueError):
        return 350


def _default_sync_state() -> Dict[str, Any]:
    return {
        "flash_enabled": False,
        "live_stream_enabled": False,
        "stream_profile": "BALANCED",
        "road_state": "SAFE",
        "active_species": None,
        "state_command_seq": 0,
        "override_enabled": False,
        "override_green": False,
        "override_white": False,
        "override_red": False,
        "override_buzzer": False,
        "override_lcd_enabled": False,
        "override_lcd_line1": "",
        "override_lcd_line2": "",
        "lcd_scroll_speed_ms": 350,
    }


def _merge_sync_state(node_id: str, row: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    base = dict(_node_sync_cache.get(node_id) or _default_sync_state())
    if row:
        if isinstance(row.get("flash_enabled"), bool):
            base["flash_enabled"] = row["flash_enabled"]
        if isinstance(row.get("live_stream_enabled"), bool):
            base["live_stream_enabled"] = row["live_stream_enabled"]
        if "stream_profile" in row and row["stream_profile"] is not None:
            base["stream_profile"] = _normalize_stream_profile(row["stream_profile"])
        if "road_state" in row and row["road_state"] is not None:
            base["road_state"] = _normalize_road_state(row["road_state"])
        if "active_species" in row:
            base["active_species"] = str(row["active_species"]) if row["active_species"] else None
        if "state_command_seq" in row and row["state_command_seq"] is not None:
            try:
                base["state_command_seq"] = max(0, int(row["state_command_seq"]))
            except (TypeError, ValueError):
                pass
        for bool_key in (
            "override_enabled",
            "override_green",
            "override_white",
            "override_red",
            "override_buzzer",
            "override_lcd_enabled",
        ):
            if isinstance(row.get(bool_key), bool):
                base[bool_key] = row[bool_key]
        if "override_lcd_line1" in row and row["override_lcd_line1"] is not None:
            base["override_lcd_line1"] = _normalize_lcd_line(row["override_lcd_line1"])
        if "override_lcd_line2" in row and row["override_lcd_line2"] is not None:
            base["override_lcd_line2"] = _normalize_lcd_line(row["override_lcd_line2"])
        if "lcd_scroll_speed_ms" in row and row["lcd_scroll_speed_ms"] is not None:
            base["lcd_scroll_speed_ms"] = _normalize_scroll_speed(row["lcd_scroll_speed_ms"])

    _node_sync_cache[node_id] = base
    return base


def _to_sync_payload(state: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "ok": True,
        "flash_enabled": bool(state["flash_enabled"]),
        "live_stream": bool(state["live_stream_enabled"]),
        "stream_profile": state["stream_profile"],
        "road_state": state["road_state"],
        "active_species": state["active_species"],
        "state_command_seq": int(state["state_command_seq"]),
        "override_enabled": bool(state["override_enabled"]),
        "override_green": bool(state["override_green"]),
        "override_white": bool(state["override_white"]),
        "override_red": bool(state["override_red"]),
        "override_buzzer": bool(state["override_buzzer"]),
        "override_lcd_enabled": bool(state["override_lcd_enabled"]),
        "override_lcd_line1": str(state["override_lcd_line1"]),
        "override_lcd_line2": str(state["override_lcd_line2"]),
        "lcd_scroll_speed_ms": int(state["lcd_scroll_speed_ms"]),
    }


def _is_missing_node_col(resp: httpx.Response) -> bool:
    txt = resp.text.lower()
    return resp.status_code in (400, 404) and any(
        col in txt
        for col in (
            "wifi_rssi",
            "flash_enabled",
            "live_stream_enabled",
            "latest_frame_base64",
            "latest_frame_at",
            "road_state",
            "active_species",
            "state_command_seq",
            "override_enabled",
            "override_green",
            "override_white",
            "override_red",
            "override_buzzer",
            "override_lcd_enabled",
            "override_lcd_line1",
            "override_lcd_line2",
            "lcd_scroll_speed_ms",
            "stream_profile",
            "pgrst204",
        )
    )


def _supabase_headers(content_type: str = "application/json") -> Dict[str, str]:
    return {
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
        "Content-Type": content_type,
    }


def _supabase_configured() -> bool:
    return bool(SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY)


def _normalize_species(raw_class: str) -> str:
    cleaned = raw_class.strip()
    if not cleaned:
        return "Unknown"
    return cleaned[:1].upper() + cleaned[1:]


def _parse_iso_datetime(raw: Any) -> Optional[datetime]:
    if not raw or not isinstance(raw, str):
        return None
    try:
        cleaned = raw.replace("Z", "+00:00")
        dt = datetime.fromisoformat(cleaned)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except ValueError:
        return None


def _is_node_stale(last_seen: Any, now: datetime) -> bool:
    dt = _parse_iso_datetime(last_seen)
    if dt is None:
        return True
    return (now - dt).total_seconds() > NODE_OFFLINE_THRESHOLD_SECONDS


def _get_image_dimensions(data: bytes) -> Tuple[int, int]:
    """Extract exact pixel dimensions from PNG, WebP, or JPEG headers without external deps."""
    n = len(data)
    if n >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n":
        w, h = struct.unpack(">II", data[16:24])
        if w > 0 and h > 0:
            return w, h

    if n >= 30 and data[0:4] == b"RIFF" and data[8:12] == b"WEBP":
        chunk = data[12:16]
        if chunk == b"VP8 " and n >= 30:
            w = struct.unpack("<H", data[26:28])[0] & 0x3FFF
            h = struct.unpack("<H", data[28:30])[0] & 0x3FFF
            if w > 0 and h > 0:
                return w, h
        elif chunk == b"VP8L" and n >= 25:
            bits = struct.unpack("<I", data[21:25])[0]
            w = (bits & 0x3FFF) + 1
            h = ((bits >> 14) & 0x3FFF) + 1
            if w > 0 and h > 0:
                return w, h
        elif chunk == b"VP8X" and n >= 30:
            w = 1 + (data[24] | (data[25] << 8) | (data[26] << 16))
            h = 1 + (data[27] | (data[28] << 8) | (data[29] << 16))
            if w > 0 and h > 0:
                return w, h

    if n >= 4 and data[0] == 0xFF and data[1] == 0xD8:
        offset = 2
        sof_markers = {
            0xC0, 0xC1, 0xC2, 0xC3,
            0xC5, 0xC6, 0xC7,
            0xC9, 0xCA, 0xCB,
            0xCD, 0xCE, 0xCF,
        }
        while offset + 4 < n:
            if data[offset] != 0xFF:
                offset += 1
                continue
            while offset < n and data[offset] == 0xFF:
                offset += 1
            if offset >= n:
                break
            marker = data[offset]
            offset += 1
            if marker in (0xD8, 0xD9, 0x01) or (0xD0 <= marker <= 0xD7):
                continue
            if offset + 2 > n:
                break
            seg_len = struct.unpack(">H", data[offset : offset + 2])[0]
            if seg_len < 2:
                break
            if marker in sof_markers and offset + 7 < n:
                h, w = struct.unpack(">HH", data[offset + 3 : offset + 7])
                if w > 0 and h > 0:
                    return w, h
            offset += seg_len

    return 640, 480


def _box2d_to_pixel_prediction(
    species: Any,
    confidence: Any,
    box_2d: Any,
    img_width: int,
    img_height: int,
) -> Optional[Dict[str, Any]]:
    if not isinstance(box_2d, list) or len(box_2d) < 4:
        return None
    try:
        raw_ymin, raw_xmin, raw_ymax, raw_xmax = (
            float(box_2d[0]),
            float(box_2d[1]),
            float(box_2d[2]),
            float(box_2d[3]),
        )
    except (TypeError, ValueError):
        return None

    ymin = max(0.0, min(1000.0, min(raw_ymin, raw_ymax)))
    ymax = max(0.0, min(1000.0, max(raw_ymin, raw_ymax)))
    xmin = max(0.0, min(1000.0, min(raw_xmin, raw_xmax)))
    xmax = max(0.0, min(1000.0, max(raw_xmin, raw_xmax)))

    x1 = (xmin / 1000.0) * img_width
    y1 = (ymin / 1000.0) * img_height
    x2 = (xmax / 1000.0) * img_width
    y2 = (ymax / 1000.0) * img_height

    width = round(x2 - x1, 2)
    height = round(y2 - y1, 2)
    if width <= 1.0 or height <= 1.0:
        return None

    cx = round(x1 + width / 2.0, 2)
    cy = round(y1 + height / 2.0, 2)

    try:
        conf = float(confidence or 0.0)
    except (TypeError, ValueError):
        conf = 0.0
    if 1.0 < conf <= 100.0:
        conf = conf / 100.0
    conf = round(max(0.0, min(1.0, conf)), 4)

    label = _normalize_species(str(species or ""))
    if label == "Unknown" or label.lower() in ("human", "person"):
        return None

    return {
        "class": label,
        "confidence": conf,
        "x": cx,
        "y": cy,
        "width": width,
        "height": height,
    }


async def _call_gemini_vision(
    client: httpx.AsyncClient,
    image_bytes: bytes,
    mime_type: str,
) -> Tuple[List[Dict[str, Any]], str, int]:
    img_width, img_height = _get_image_dimensions(image_bytes)
    encoded_image = base64.b64encode(image_bytes).decode("ascii")
    normalized_mime = "image/jpeg" if mime_type == "image/jpg" else mime_type

    models_to_try = (
        [GEMINI_MODEL]
        if GEMINI_MODEL == GEMINI_FALLBACK_MODEL
        else [GEMINI_MODEL, GEMINI_FALLBACK_MODEL]
    )

    resp: Optional[httpx.Response] = None
    active_model = GEMINI_MODEL
    inference_ms = 0

    for idx, candidate_model in enumerate(models_to_try):
        active_model = candidate_model
        is_gemini4 = candidate_model.startswith("gemini-4-")

        gen_config: Dict[str, Any] = {
            "maxOutputTokens": 256,
            "responseMimeType": "application/json",
            "responseSchema": GEMINI_RESPONSE_SCHEMA,
            "thinkingConfig": {
                "thinkingLevel": "LOW" if is_gemini4 else "MINIMAL",
            },
        }
        if not is_gemini4:
            gen_config["temperature"] = 0.1

        payload = {
            "systemInstruction": {
                "parts": [{"text": ANIMAL_DETECTION_SYSTEM_INSTRUCTION}]
            },
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {
                            "inlineData": {
                                "mimeType": normalized_mime,
                                "data": encoded_image,
                            }
                        },
                        {"text": "Detect animals."},
                    ],
                }
            ],
            "generationConfig": gen_config,
        }

        endpoint = f"https://generativelanguage.googleapis.com/v1beta/models/{candidate_model}:generateContent"
        inf_start = time.perf_counter()
        resp = await client.post(
            endpoint,
            headers={
                "Content-Type": "application/json",
                "x-goog-api-key": GEMINI_API_KEY,
            },
            json=payload,
        )
        inference_ms = int(round((time.perf_counter() - inf_start) * 1000))

        if resp.status_code in (404, 429, 503) and idx + 1 < len(models_to_try):
            continue
        break

    assert resp is not None
    if resp.status_code == 429:
        raise HTTPException(
            status_code=429,
            detail="Gemini API quota exceeded (HTTP 429). Please retry shortly or check your API quota.",
        )
    if resp.status_code != 200:
        raise HTTPException(
            status_code=422,
            detail=f"Gemini Vision API error (HTTP {resp.status_code}): {resp.text[:280]}",
        )

    body = resp.json()
    candidates = body.get("candidates") or []
    if not candidates:
        return [], active_model, inference_ms

    parts = candidates[0].get("content", {}).get("parts") or []
    raw_text = "".join(str(p.get("text", "")) for p in parts).strip()
    if not raw_text:
        return [], active_model, inference_ms

    parsed = json.loads(raw_text)
    animals = parsed.get("animals") if isinstance(parsed, dict) else []
    if not isinstance(animals, list):
        return [], active_model, inference_ms

    predictions: List[Dict[str, Any]] = []
    for item in animals:
        if not isinstance(item, dict):
            continue
        converted = _box2d_to_pixel_prediction(
            item.get("species"),
            item.get("confidence"),
            item.get("box_2d"),
            img_width,
            img_height,
        )
        if converted is not None:
            predictions.append(converted)

    return predictions, active_model, inference_ms


async def _check_supabase_connection() -> str:
    if not _supabase_configured():
        return "not_configured"
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(
                f"{SUPABASE_URL}/rest/v1/nodes?select=id&limit=1",
                headers=_supabase_headers(),
            )
            if resp.status_code == 200:
                return "connected"
            return f"error_{resp.status_code}"
    except Exception:
        return "unreachable"


async def _upload_to_supabase_storage(
    image_bytes: bytes,
    content_type: str,
    node_id: str,
    species: str,
) -> str:
    ext = "png" if content_type == "image/png" else "webp" if content_type == "image/webp" else "jpg"
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    safe_species = re.sub(r"[^a-zA-Z0-9_-]", "", species.lower()) or "wildlife"
    filename = f"{node_id}/{ts}_{safe_species}_{uuid.uuid4().hex[:8]}.{ext}"
    upload_url = f"{SUPABASE_URL}/storage/v1/object/{STORAGE_BUCKET}/{filename}"

    headers = {
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
        "Content-Type": content_type,
        "x-upsert": "false",
    }

    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.post(upload_url, headers=headers, content=image_bytes)
        if resp.status_code not in (200, 201):
            raise HTTPException(
                status_code=502,
                detail=f"Supabase Storage upload failed ({resp.status_code}): {resp.text[:200]}",
            )

    return f"{SUPABASE_URL}/storage/v1/object/public/{STORAGE_BUCKET}/{filename}"


async def _fetch_node_sync_state(client: httpx.AsyncClient, node_id: str) -> Dict[str, Any]:
    if not _supabase_configured():
        return _merge_sync_state(node_id, None)
    resp = await client.get(
        f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}&select={NODE_SYNC_SELECT_FULL}&limit=1",
        headers=_supabase_headers(),
    )
    if _is_missing_node_col(resp):
        resp = await client.get(
            f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}&select=flash_enabled,live_stream_enabled&limit=1",
            headers=_supabase_headers(),
        )
    if resp.status_code == 200:
        rows = resp.json() if resp.text else []
        if isinstance(rows, list) and rows:
            return _merge_sync_state(node_id, rows[0])
    return _merge_sync_state(node_id, None)


async def _sync_node_road_state(
    client: httpx.AsyncClient,
    node_id: str,
    road_state: str,
    active_species: Optional[str],
) -> Dict[str, Any]:
    current = await _fetch_node_sync_state(client, node_id)
    next_state = dict(current)
    next_state["road_state"] = _normalize_road_state(road_state)
    next_state["active_species"] = None if next_state["road_state"] == "SAFE" else active_species
    next_state["state_command_seq"] = int(current["state_command_seq"]) + 1
    _node_sync_cache[node_id] = next_state

    if _supabase_configured():
        await client.patch(
            f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}",
            headers={**_supabase_headers(), "Prefer": "return=minimal"},
            json={
                "road_state": next_state["road_state"],
                "active_species": next_state["active_species"],
                "state_command_seq": next_state["state_command_seq"],
            },
        )
    return _to_sync_payload(next_state)


async def _reevaluate_node_road_state(
    client: httpx.AsyncClient, node_id: str
) -> Dict[str, Any]:
    if not node_id:
        return _to_sync_payload(_default_sync_state())
    resp = await client.get(
        f"{SUPABASE_URL}/rest/v1/alerts?node_id=eq.{node_id}&status=in.(ACTIVE,CAUTION)&select=status,species&order=created_at.desc&limit=10",
        headers=_supabase_headers(),
    )
    rows = resp.json() if resp.status_code == 200 and resp.text else []
    if isinstance(rows, list):
        top_active = next((r for r in rows if r.get("status") == "ACTIVE"), None)
        if top_active:
            return await _sync_node_road_state(
                client, node_id, "ALERT", str(top_active.get("species") or "Wildlife")
            )
        top_caution = next((r for r in rows if r.get("status") == "CAUTION"), None)
        if top_caution:
            return await _sync_node_road_state(
                client, node_id, "CAUTION", str(top_caution.get("species") or "Wildlife")
            )
    return await _sync_node_road_state(client, node_id, "SAFE", None)


async def _upsert_node_heartbeat(
    client: httpx.AsyncClient,
    node_id: str,
    latitude: float,
    longitude: float,
    battery_voltage: float,
    now_iso: str,
    wifi_rssi: Optional[int] = None,
) -> Dict[str, Any]:
    patch_body: Dict[str, Any] = {
        "battery_voltage": round(battery_voltage, 2),
        "last_seen": now_iso,
        "status": "ONLINE",
    }
    if wifi_rssi is not None:
        patch_body["wifi_rssi"] = max(-120, min(0, int(wifi_rssi)))

    node_patch = await client.patch(
        f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}",
        headers={**_supabase_headers(), "Prefer": "return=representation"},
        json=patch_body,
    )
    if node_patch.status_code in (400, 404) and "wifi_rssi" in node_patch.text.lower():
        patch_body.pop("wifi_rssi", None)
        node_patch = await client.patch(
            f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}",
            headers={**_supabase_headers(), "Prefer": "return=representation"},
            json=patch_body,
        )

    rows = node_patch.json() if node_patch.status_code == 200 and node_patch.text else []
    if isinstance(rows, list) and rows:
        return _merge_sync_state(node_id, rows[0])

    await client.post(
        f"{SUPABASE_URL}/rest/v1/nodes",
        headers=_supabase_headers(),
        json={
            "id": node_id,
            "name": f"Roadside Edge Node {node_id}",
            "latitude": latitude,
            "longitude": longitude,
            "battery_voltage": round(battery_voltage, 2),
            "status": "ONLINE",
            "last_seen": now_iso,
        },
    )
    return _merge_sync_state(node_id, None)


def _is_missing_lifecycle_col(resp: httpx.Response) -> bool:
    txt = resp.text.lower()
    return resp.status_code in (400, 404) and (
        "last_verified_at" in txt or "caution_until" in txt or "pgrst204" in txt
    )


async def _upsert_active_alert(
    node_id: str,
    species: str,
    confidence: float,
    image_url: str,
    latitude: float,
    longitude: float,
    battery_voltage: float,
) -> Tuple[str, bool]:
    now_iso = datetime.now(timezone.utc).isoformat()
    async with httpx.AsyncClient(timeout=12.0) as client:
        await _upsert_node_heartbeat(client, node_id, latitude, longitude, battery_voltage, now_iso)

        existing_resp = await client.get(
            f"{SUPABASE_URL}/rest/v1/alerts"
            f"?node_id=eq.{node_id}&status=in.(ACTIVE,CAUTION)&select=id,status&order=created_at.desc&limit=1",
            headers=_supabase_headers(),
        )
        existing_rows = existing_resp.json() if existing_resp.status_code == 200 else []

        if existing_rows:
            existing_id = str(existing_rows[0]["id"])
            patch_payload = {
                "status": "ACTIVE",
                "species": species,
                "confidence": round(confidence, 4),
                "image_url": image_url,
                "last_verified_at": now_iso,
                "caution_until": None,
            }
            patch_resp = await client.patch(
                f"{SUPABASE_URL}/rest/v1/alerts?id=eq.{existing_id}",
                headers={**_supabase_headers(), "Prefer": "return=representation"},
                json=patch_payload,
            )
            if _is_missing_lifecycle_col(patch_resp):
                patch_resp = await client.patch(
                    f"{SUPABASE_URL}/rest/v1/alerts?id=eq.{existing_id}",
                    headers={**_supabase_headers(), "Prefer": "return=representation"},
                    json={
                        "status": "ACTIVE",
                        "species": species,
                        "confidence": round(confidence, 4),
                        "image_url": image_url,
                    },
                )
            if patch_resp.status_code not in (200, 204):
                raise HTTPException(
                    status_code=502,
                    detail=f"Supabase alert update failed ({patch_resp.status_code}): {patch_resp.text[:200]}",
                )
            await _sync_node_road_state(client, node_id, "ALERT", species)
            return existing_id, True

        insert_payload = {
            "node_id": node_id,
            "species": species,
            "confidence": round(confidence, 4),
            "image_url": image_url,
            "latitude": latitude,
            "longitude": longitude,
            "battery_voltage": round(battery_voltage, 2),
            "status": "ACTIVE",
            "last_verified_at": now_iso,
            "caution_until": None,
        }
        alert_resp = await client.post(
            f"{SUPABASE_URL}/rest/v1/alerts",
            headers={**_supabase_headers(), "Prefer": "return=representation"},
            json=insert_payload,
        )
        if _is_missing_lifecycle_col(alert_resp):
            alert_resp = await client.post(
                f"{SUPABASE_URL}/rest/v1/alerts",
                headers={**_supabase_headers(), "Prefer": "return=representation"},
                json={
                    "node_id": node_id,
                    "species": species,
                    "confidence": round(confidence, 4),
                    "image_url": image_url,
                    "latitude": latitude,
                    "longitude": longitude,
                    "battery_voltage": round(battery_voltage, 2),
                    "status": "ACTIVE",
                },
            )
        if alert_resp.status_code not in (200, 201, 204):
            raise HTTPException(
                status_code=502,
                detail=f"Supabase alert insert failed ({alert_resp.status_code}): {alert_resp.text[:200]}",
            )
        inserted = alert_resp.json() if alert_resp.text else []
        alert_id = str(inserted[0]["id"]) if isinstance(inserted, list) and inserted else ""
        await _sync_node_road_state(client, node_id, "ALERT", species)
        return alert_id, False


async def _transition_active_to_caution(node_id: str) -> Tuple[Optional[str], Optional[str]]:
    now = datetime.now(timezone.utc)
    now_iso = now.isoformat()
    caution_until_iso = (now + timedelta(seconds=CAUTION_DURATION_SECONDS)).isoformat()

    async with httpx.AsyncClient(timeout=12.0) as client:
        await client.patch(
            f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}",
            headers={**_supabase_headers(), "Prefer": "return=minimal"},
            json={"last_seen": now_iso, "status": "ONLINE"},
        )

        active_resp = await client.get(
            f"{SUPABASE_URL}/rest/v1/alerts?node_id=eq.{node_id}&status=eq.ACTIVE&select=id,species&order=created_at.desc",
            headers=_supabase_headers(),
        )
        active_rows = active_resp.json() if active_resp.status_code == 200 else []
        if not active_rows:
            return None, None

        patch_resp = await client.patch(
            f"{SUPABASE_URL}/rest/v1/alerts?node_id=eq.{node_id}&status=eq.ACTIVE",
            headers={**_supabase_headers(), "Prefer": "return=representation"},
            json={
                "status": "CAUTION",
                "caution_until": caution_until_iso,
                "last_verified_at": now_iso,
            },
        )
        if _is_missing_lifecycle_col(patch_resp):
            patch_resp = await client.patch(
                f"{SUPABASE_URL}/rest/v1/alerts?node_id=eq.{node_id}&status=eq.ACTIVE",
                headers={**_supabase_headers(), "Prefer": "return=representation"},
                json={"status": "CAUTION"},
            )
        if patch_resp.status_code not in (200, 204):
            raise HTTPException(
                status_code=502,
                detail=f"Failed to transition alert to CAUTION ({patch_resp.status_code}): {patch_resp.text[:200]}",
            )

        species_label = str(active_rows[0].get("species") or "Wildlife")
        await _sync_node_road_state(client, node_id, "CAUTION", species_label)
        return str(active_rows[0]["id"]), caution_until_iso


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------
@app.get("/api/health")
async def health_check() -> Dict[str, Any]:
    supabase_status = await _check_supabase_connection()
    return {
        "status": "ok",
        "service": "wildguard-fastapi",
        "gemini_model": GEMINI_MODEL,
        "gemini_configured": bool(GEMINI_API_KEY),
        "roboflow_model_id": GEMINI_MODEL,
        "roboflow_configured": bool(GEMINI_API_KEY),
        "vision_configured": bool(GEMINI_API_KEY),
        "supabase_status": supabase_status,
        "default_confidence_threshold": DEFAULT_CONFIDENCE_THRESHOLD,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


@app.get("/api/nodes")
async def list_nodes() -> Dict[str, Any]:
    if not _supabase_configured():
        raise HTTPException(status_code=503, detail="Supabase credentials are not configured.")

    now = datetime.now(timezone.utc)
    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.get(
            f"{SUPABASE_URL}/rest/v1/nodes?select={NODE_SELECT_FULL}&order=id.asc",
            headers=_supabase_headers(),
        )
        if _is_missing_node_col(resp):
            resp = await client.get(
                f"{SUPABASE_URL}/rest/v1/nodes?select={NODE_SELECT_SEC9}&order=id.asc",
                headers=_supabase_headers(),
            )
        if resp.status_code != 200:
            resp = await client.get(
                f"{SUPABASE_URL}/rest/v1/nodes?select=*&order=id.asc",
                headers=_supabase_headers(),
            )
        if resp.status_code != 200:
            raise HTTPException(status_code=502, detail="Failed to fetch nodes from Supabase.")

        rows = resp.json() if resp.text else []
        virtual_node_ids = {"NODE-02"}
        stale_ids: List[str] = []
        enriched: List[Dict[str, Any]] = []
        now_epoch = int(now.timestamp())
        for row in rows:
            item = dict(row)
            item.pop("latest_frame_base64", None)
            row_id = str(item.get("id") or "")
            sync_state = _merge_sync_state(row_id, item)
            item.update(sync_state)
            if row_id in virtual_node_ids:
                sim_age_sec = (now_epoch % 45) + 5
                item["status"] = "ONLINE"
                item["last_seen"] = (now - timedelta(seconds=sim_age_sec)).isoformat()
                item["wifi_rssi"] = -63 + (((now_epoch // 15) % 5) - 2)
                item["is_virtual"] = True
            else:
                item["is_virtual"] = False
                if _is_node_stale(item.get("last_seen"), now):
                    if item.get("status") != "OFFLINE":
                        stale_ids.append(row_id)
                    item["status"] = "OFFLINE"
            enriched.append(item)

        for stale_id in stale_ids:
            await client.patch(
                f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{stale_id}",
                headers={**_supabase_headers(), "Prefer": "return=minimal"},
                json={"status": "OFFLINE"},
            )

    return {"nodes": enriched, "source": "supabase"}


@app.post("/api/heartbeat")
async def node_heartbeat(
    payload: Dict[str, Any] = Body(...),
    x_node_key: Optional[str] = Header(default=None, alias="X-Node-Key"),
) -> Dict[str, Any]:
    _require_node_key(x_node_key)
    node_id = str(payload.get("node_id") or "NODE-01").strip()
    if not NODE_ID_PATTERN.match(node_id):
        raise HTTPException(status_code=400, detail="Invalid node_id format.")

    raw_rssi = payload.get("wifi_rssi", -60)
    try:
        wifi_rssi = max(-120, min(0, int(raw_rssi)))
    except (TypeError, ValueError):
        wifi_rssi = -60

    now_iso = datetime.now(timezone.utc).isoformat()
    if not _supabase_configured():
        return {
            **_to_sync_payload(_merge_sync_state(node_id, None)),
            "node_id": node_id,
            "wifi_rssi": wifi_rssi,
            "last_seen": now_iso,
        }

    async with httpx.AsyncClient(timeout=10.0) as client:
        sync_state = await _upsert_node_heartbeat(
            client,
            node_id=node_id,
            latitude=12.8007,
            longitude=77.5770,
            battery_voltage=12.6,
            now_iso=now_iso,
            wifi_rssi=wifi_rssi,
        )

    return {
        **_to_sync_payload(sync_state),
        "node_id": node_id,
        "status": "ONLINE",
        "wifi_rssi": wifi_rssi,
        "last_seen": now_iso,
    }


@app.get("/api/nodes/{node_id}/config")
async def get_node_config(
    node_id: str,
    x_node_key: Optional[str] = Header(default=None, alias="X-Node-Key"),
) -> Dict[str, Any]:
    _require_node_key(x_node_key)
    if not NODE_ID_PATTERN.match(node_id):
        raise HTTPException(status_code=400, detail="Invalid node_id format.")
    if not _supabase_configured():
        return {"node_id": node_id, **_to_sync_payload(_merge_sync_state(node_id, None))}

    async with httpx.AsyncClient(timeout=8.0) as client:
        sync_state = await _fetch_node_sync_state(client, node_id)

    return {"node_id": node_id, **_to_sync_payload(sync_state)}


@app.patch("/api/nodes/{node_id}/settings")
async def update_node_settings(
    node_id: str,
    payload: Dict[str, Any] = Body(...),
    authorization: Optional[str] = Header(default=None, alias="Authorization"),
) -> Dict[str, Any]:
    _require_admin_auth(authorization)
    if not NODE_ID_PATTERN.match(node_id):
        raise HTTPException(status_code=400, detail="Invalid node_id format.")
    if not _supabase_configured():
        raise HTTPException(status_code=503, detail="Supabase credentials are not configured.")

    async with httpx.AsyncClient(timeout=10.0) as client:
        current = await _fetch_node_sync_state(client, node_id)
        patch_body: Dict[str, Any] = {}

        if "flash_enabled" in payload:
            patch_body["flash_enabled"] = bool(payload["flash_enabled"])
        if "live_stream_enabled" in payload:
            patch_body["live_stream_enabled"] = bool(payload["live_stream_enabled"])
        elif "live_stream" in payload:
            patch_body["live_stream_enabled"] = bool(payload["live_stream"])
        if "stream_profile" in payload:
            patch_body["stream_profile"] = _normalize_stream_profile(payload["stream_profile"])
        for bool_key in (
            "override_enabled",
            "override_green",
            "override_white",
            "override_red",
            "override_buzzer",
            "override_lcd_enabled",
        ):
            if bool_key in payload:
                patch_body[bool_key] = bool(payload[bool_key])
        if "override_lcd_line1" in payload:
            patch_body["override_lcd_line1"] = _normalize_lcd_line(payload["override_lcd_line1"])
        if "override_lcd_line2" in payload:
            patch_body["override_lcd_line2"] = _normalize_lcd_line(payload["override_lcd_line2"])
        if "lcd_scroll_speed_ms" in payload:
            patch_body["lcd_scroll_speed_ms"] = _normalize_scroll_speed(payload["lcd_scroll_speed_ms"])

        if "force_road_state" in payload:
            forced = _normalize_road_state(payload["force_road_state"])
            patch_body["road_state"] = forced
            if forced == "SAFE":
                patch_body["active_species"] = None
            patch_body["state_command_seq"] = int(current["state_command_seq"]) + 1

        if not patch_body:
            raise HTTPException(status_code=400, detail="Provide at least one valid setting to update.")

        next_state = _merge_sync_state(node_id, patch_body)

        if patch_body.get("road_state") == "SAFE":
            await client.patch(
                f"{SUPABASE_URL}/rest/v1/alerts?node_id=eq.{node_id}&status=in.(ACTIVE,CAUTION)",
                headers={**_supabase_headers(), "Prefer": "return=minimal"},
                json={"status": "CLEARED", "caution_until": None},
            )

        resp = await client.patch(
            f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}",
            headers={**_supabase_headers(), "Prefer": "return=representation"},
            json=patch_body,
        )
        warning: Optional[str] = None
        if _is_missing_node_col(resp):
            sec9_body = {
                k: v
                for k, v in patch_body.items()
                if k in ("flash_enabled", "live_stream_enabled")
            }
            if sec9_body:
                await client.patch(
                    f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}",
                    headers={**_supabase_headers(), "Prefer": "return=minimal"},
                    json=sec9_body,
                )
            warning = (
                "Run Section 10 of supabase/schema.sql to persist overrides, marquee LCD, "
                "road_state, and stream profile in Supabase."
            )
        elif resp.status_code not in (200, 204):
            raise HTTPException(
                status_code=502,
                detail=f"Failed to update node settings ({resp.status_code}): {resp.text[:200]}",
            )
        elif resp.status_code == 200 and resp.text:
            rows = resp.json()
            if isinstance(rows, list) and rows:
                next_state = _merge_sync_state(node_id, rows[0])

    sync_payload = _to_sync_payload(next_state)
    result: Dict[str, Any] = {
        **sync_payload,
        "node_id": node_id,
        "live_stream_enabled": sync_payload["live_stream"],
    }
    if warning:
        result["warning"] = warning
    return result


@app.post("/api/nodes/{node_id}/admin-clear")
async def admin_clear_node(
    node_id: str,
    authorization: Optional[str] = Header(default=None, alias="Authorization"),
) -> Dict[str, Any]:
    _require_admin_auth(authorization)
    if not NODE_ID_PATTERN.match(node_id):
        raise HTTPException(status_code=400, detail="Invalid node_id format.")
    if not _supabase_configured():
        raise HTTPException(status_code=503, detail="Supabase credentials are not configured.")

    async with httpx.AsyncClient(timeout=12.0) as client:
        clear_resp = await client.patch(
            f"{SUPABASE_URL}/rest/v1/alerts?node_id=eq.{node_id}&status=in.(ACTIVE,CAUTION)",
            headers={**_supabase_headers(), "Prefer": "return=representation"},
            json={"status": "CLEARED", "caution_until": None},
        )
        if _is_missing_lifecycle_col(clear_resp):
            clear_resp = await client.patch(
                f"{SUPABASE_URL}/rest/v1/alerts?node_id=eq.{node_id}&status=in.(ACTIVE,CAUTION)",
                headers={**_supabase_headers(), "Prefer": "return=representation"},
                json={"status": "CLEARED"},
            )
        if clear_resp.status_code not in (200, 204):
            raise HTTPException(
                status_code=502,
                detail=f"Failed to clear alerts ({clear_resp.status_code}): {clear_resp.text[:200]}",
            )
        cleared_rows = clear_resp.json() if clear_resp.text else []
        if not isinstance(cleared_rows, list):
            cleared_rows = []
        sync_payload = await _sync_node_road_state(client, node_id, "SAFE", None)

    return {
        **sync_payload,
        "cleared": True,
        "node_id": node_id,
        "cleared_count": len(cleared_rows),
        "state": "SAFE",
        "alerts": cleared_rows,
    }


@app.post("/api/nodes/{node_id}/stream-frame")
async def upload_stream_frame(
    node_id: str,
    file: UploadFile = File(...),
    x_node_key: Optional[str] = Header(default=None, alias="X-Node-Key"),
) -> Dict[str, Any]:
    _require_node_key(x_node_key)
    if not NODE_ID_PATTERN.match(node_id):
        raise HTTPException(status_code=400, detail="Invalid node_id format.")

    content_type = (file.content_type or "image/jpeg").lower()
    if content_type not in ALLOWED_MIME_TYPES:
        raise HTTPException(status_code=415, detail="Unsupported frame MIME type.")

    frame_bytes = await file.read()
    if not frame_bytes:
        raise HTTPException(status_code=400, detail="Uploaded frame is empty.")
    if len(frame_bytes) > MAX_STREAM_FRAME_BYTES:
        raise HTTPException(status_code=413, detail="Stream frame exceeds 2 MB limit.")

    frame_b64 = base64.b64encode(frame_bytes).decode("ascii")
    now_iso = datetime.now(timezone.utc).isoformat()

    if not _supabase_configured():
        return {
            **_to_sync_payload(_merge_sync_state(node_id, {"live_stream_enabled": True})),
            "node_id": node_id,
            "updated_at": now_iso,
        }

    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.patch(
            f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}&select={NODE_SYNC_SELECT_FULL}",
            headers={**_supabase_headers(), "Prefer": "return=representation"},
            json={
                "latest_frame_base64": frame_b64,
                "latest_frame_at": now_iso,
                "last_seen": now_iso,
                "status": "ONLINE",
            },
        )
        if _is_missing_node_col(resp):
            resp = await client.patch(
                f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}",
                headers={**_supabase_headers(), "Prefer": "return=representation"},
                json={"last_seen": now_iso, "status": "ONLINE"},
            )
        rows = resp.json() if resp.status_code == 200 and resp.text else []
        row = rows[0] if isinstance(rows, list) and rows else None
        sync_state = _merge_sync_state(node_id, row)

    return {
        **_to_sync_payload(sync_state),
        "node_id": node_id,
        "updated_at": now_iso,
    }


@app.get("/api/nodes/{node_id}/stream-frame")
async def get_stream_frame(
    node_id: str,
    response: Response,
    authorization: Optional[str] = Header(default=None, alias="Authorization"),
) -> Dict[str, Any]:
    _verify_bearer_token(authorization)
    if not NODE_ID_PATTERN.match(node_id):
        raise HTTPException(status_code=400, detail="Invalid node_id format.")

    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, proxy-revalidate"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"

    if not _supabase_configured():
        return {"node_id": node_id, "live_stream": False, "image_base64": None, "updated_at": None}

    async with httpx.AsyncClient(timeout=8.0) as client:
        resp = await client.get(
            f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}&select=live_stream_enabled,flash_enabled,stream_profile,road_state,active_species,state_command_seq,latest_frame_base64,latest_frame_at,status,last_seen,wifi_rssi&limit=1",
            headers=_supabase_headers(),
        )
        if _is_missing_node_col(resp):
            resp = await client.get(
                f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}&select=live_stream_enabled,flash_enabled,latest_frame_base64,latest_frame_at,status,last_seen,wifi_rssi&limit=1",
                headers=_supabase_headers(),
            )
        rows = resp.json() if resp.status_code == 200 and resp.text else []
        row = rows[0] if isinstance(rows, list) and rows else {}
        sync_state = _merge_sync_state(node_id, row)

    return {
        "node_id": node_id,
        "live_stream": sync_state["live_stream_enabled"],
        "flash_enabled": sync_state["flash_enabled"],
        "stream_profile": sync_state["stream_profile"],
        "road_state": sync_state["road_state"],
        "active_species": sync_state["active_species"],
        "state_command_seq": sync_state["state_command_seq"],
        "image_base64": row.get("latest_frame_base64"),
        "updated_at": row.get("latest_frame_at"),
        "status": row.get("status", "ONLINE"),
        "last_seen": row.get("last_seen"),
        "wifi_rssi": row.get("wifi_rssi", -60),
    }


@app.post("/api/detect")
async def detect_wildlife(
    file: UploadFile = File(...),
    node_id: str = Form("NODE-01"),
    latitude: float = Form(12.8007),
    longitude: float = Form(77.5770),
    battery_voltage: float = Form(12.6),
    confidence_threshold: float = Form(DEFAULT_CONFIDENCE_THRESHOLD),
    dry_run: bool = Form(False),
    is_recheck: bool = Form(False),
    x_node_key: Optional[str] = Header(default=None, alias="X-Node-Key"),
    x_lab_mode: Optional[str] = Header(default=None, alias="X-Lab-Mode"),
    authorization: Optional[str] = Header(default=None, alias="Authorization"),
) -> Dict[str, Any]:
    is_lab_request = (x_lab_mode or "").strip().lower() == "true"
    if is_lab_request:
        _verify_bearer_token(authorization)
    else:
        _require_node_key(x_node_key)

    if not GEMINI_API_KEY:
        raise HTTPException(
            status_code=503,
            detail="GEMINI_API_KEY environment variable is not configured on the server.",
        )

    if not NODE_ID_PATTERN.match(node_id):
        raise HTTPException(status_code=400, detail="Invalid node_id format.")

    if not (0.05 <= confidence_threshold <= 0.99):
        raise HTTPException(
            status_code=400,
            detail="confidence_threshold must be between 0.05 and 0.99.",
        )

    if not (-90.0 <= latitude <= 90.0 and -180.0 <= longitude <= 180.0):
        raise HTTPException(status_code=400, detail="Invalid GPS coordinates.")

    content_type = (file.content_type or "image/jpeg").lower()
    if content_type not in ALLOWED_MIME_TYPES:
        raise HTTPException(
            status_code=415,
            detail=f"Unsupported image type '{content_type}'. Use JPEG, PNG, or WebP.",
        )

    image_bytes = await file.read()
    if not image_bytes:
        raise HTTPException(status_code=400, detail="Uploaded image file is empty.")
    if len(image_bytes) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="Image exceeds 10 MB size limit.")

    request_start = time.perf_counter()
    try:
        async with httpx.AsyncClient(timeout=25.0) as client:
            raw_predictions, model_used, inference_ms = await _call_gemini_vision(
                client, image_bytes, content_type
            )
    except httpx.TimeoutException as exc:
        raise HTTPException(status_code=504, detail="Gemini Vision inference timed out.") from exc
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=422, detail=f"Failed to contact Gemini Vision API: {str(exc)}"
        ) from exc

    effective_threshold = (
        max(confidence_threshold, DEFAULT_CONFIDENCE_THRESHOLD)
        if not is_lab_request
        else confidence_threshold
    )
    filtered_predictions = sorted(
        [p for p in raw_predictions if p["confidence"] >= effective_threshold],
        key=lambda item: item["confidence"],
        reverse=True,
    )

    alert_triggered = len(filtered_predictions) > 0
    top_species: Optional[str] = filtered_predictions[0]["class"] if alert_triggered else None
    top_confidence: float = filtered_predictions[0]["confidence"] if alert_triggered else 0.0

    image_url: Optional[str] = None
    saved_to_db = False
    lifecycle_state = "ACTIVE" if alert_triggered else "SAFE"
    caution_seconds = 0
    caution_until: Optional[str] = None
    alert_id: Optional[str] = None
    save_reason: str

    if dry_run:
        save_reason = "Dry Run mode enabled — switch Execution Mode to 'Simulate Live Alert' to persist photo & alert."
    elif alert_triggered:
        if not _supabase_configured():
            raise HTTPException(
                status_code=503,
                detail="SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set when dry_run=false.",
            )
        image_url = await _upload_to_supabase_storage(
            image_bytes=image_bytes,
            content_type="image/jpeg" if content_type == "image/jpg" else content_type,
            node_id=node_id,
            species=top_species or "Wildlife",
        )
        alert_id, was_updated = await _upsert_active_alert(
            node_id=node_id,
            species=top_species or "Wildlife",
            confidence=top_confidence,
            image_url=image_url,
            latitude=latitude,
            longitude=longitude,
            battery_voltage=battery_voltage,
        )
        saved_to_db = True
        lifecycle_state = "ACTIVE"
        if was_updated:
            save_reason = (
                "Re-verified ongoing crossing — updated existing ACTIVE alert in Supabase."
                if is_recheck
                else "Ongoing crossing refreshed — updated existing ACTIVE alert in Supabase."
            )
        else:
            save_reason = "Uploaded photo to Supabase Storage (wildlife-images) and logged new ACTIVE alert."
    else:
        if _supabase_configured():
            transitioned_id, next_caution_until = await _transition_active_to_caution(node_id)
            if transitioned_id:
                alert_id = transitioned_id
                caution_until = next_caution_until
                caution_seconds = CAUTION_DURATION_SECONDS
                lifecycle_state = "CAUTION"
                saved_to_db = True
                save_reason = "Animal left frame — transitioned ACTIVE alert to 60s CAUTION (GO SLOW) cooldown."
            else:
                save_reason = "No wildlife detected >= threshold (Road Clear)."
        else:
            save_reason = "No wildlife detected >= threshold (Road Clear)."

    total_ms = int(round((time.perf_counter() - request_start) * 1000))

    return {
        "alert": alert_triggered,
        "state": lifecycle_state,
        "caution_seconds": caution_seconds,
        "caution_until": caution_until,
        "is_recheck": is_recheck,
        "alert_id": alert_id,
        "species": top_species,
        "confidence": top_confidence,
        "latency_ms": inference_ms,
        "inference_ms": inference_ms,
        "total_ms": total_ms,
        "image_url": image_url,
        "saved_to_db": saved_to_db,
        "save_reason": save_reason,
        "engine_used": "gemini-vision",
        "model_used": model_used,
        "predictions": filtered_predictions,
    }


@app.patch("/api/alerts/{alert_id}/acknowledge")
async def acknowledge_alert(
    alert_id: str,
    payload: Dict[str, Any] = Body(default={}),
    authorization: Optional[str] = Header(default=None, alias="Authorization"),
) -> Dict[str, Any]:
    _require_admin_auth(authorization)
    if not re.match(r"^[a-zA-Z0-9_-]{8,64}$", alert_id):
        raise HTTPException(status_code=400, detail="Invalid alert identifier.")
    if not _supabase_configured():
        raise HTTPException(status_code=503, detail="Supabase credentials are not configured.")

    next_status = "RESOLVED" if payload.get("status") == "RESOLVED" else "CLEARED"
    async with httpx.AsyncClient(timeout=12.0) as client:
        update_resp = await client.patch(
            f"{SUPABASE_URL}/rest/v1/alerts?id=eq.{alert_id}",
            headers={**_supabase_headers(), "Prefer": "return=representation"},
            json={"status": next_status, "caution_until": None},
        )
        if _is_missing_lifecycle_col(update_resp):
            update_resp = await client.patch(
                f"{SUPABASE_URL}/rest/v1/alerts?id=eq.{alert_id}",
                headers={**_supabase_headers(), "Prefer": "return=representation"},
                json={"status": next_status},
            )
        if update_resp.status_code not in (200, 204):
            raise HTTPException(status_code=502, detail="Failed to update alert status in Supabase.")
        rows = update_resp.json() if update_resp.text else []
        if not rows:
            raise HTTPException(status_code=404, detail="Alert not found.")
        updated_alert = rows[0]
        sync = await _reevaluate_node_road_state(client, str(updated_alert.get("node_id") or ""))

    return {
        "alert": updated_alert,
        "road_state": sync["road_state"],
        "state_command_seq": sync["state_command_seq"],
    }


@app.post("/api/nodes/{node_id}/clear")
async def clear_node_caution(
    node_id: str,
    x_node_key: Optional[str] = Header(default=None, alias="X-Node-Key"),
) -> Dict[str, Any]:
    _require_node_key(x_node_key)
    if not NODE_ID_PATTERN.match(node_id):
        raise HTTPException(status_code=400, detail="Invalid node_id format.")
    if not _supabase_configured():
        raise HTTPException(status_code=503, detail="Supabase credentials are not configured.")

    now_iso = datetime.now(timezone.utc).isoformat()
    async with httpx.AsyncClient(timeout=12.0) as client:
        await client.patch(
            f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}",
            headers={**_supabase_headers(), "Prefer": "return=minimal"},
            json={"last_seen": now_iso, "status": "ONLINE"},
        )

        clear_resp = await client.patch(
            f"{SUPABASE_URL}/rest/v1/alerts?node_id=eq.{node_id}&status=eq.CAUTION",
            headers={**_supabase_headers(), "Prefer": "return=representation"},
            json={"status": "CLEARED", "caution_until": None},
        )
        if _is_missing_lifecycle_col(clear_resp):
            clear_resp = await client.patch(
                f"{SUPABASE_URL}/rest/v1/alerts?node_id=eq.{node_id}&status=eq.CAUTION",
                headers={**_supabase_headers(), "Prefer": "return=representation"},
                json={"status": "CLEARED"},
            )
        if clear_resp.status_code not in (200, 204):
            raise HTTPException(
                status_code=502,
                detail=f"Failed to clear CAUTION alerts ({clear_resp.status_code}): {clear_resp.text[:200]}",
            )

        cleared_rows = clear_resp.json() if clear_resp.text else []
        if not isinstance(cleared_rows, list):
            cleared_rows = []
        sync_payload = await _sync_node_road_state(client, node_id, "SAFE", None)

    return {
        **sync_payload,
        "cleared": True,
        "node_id": node_id,
        "cleared_count": len(cleared_rows),
        "state": "SAFE",
        "alerts": cleared_rows,
    }


@app.delete("/api/alerts/{alert_id}")
async def delete_alert(
    alert_id: str,
    authorization: Optional[str] = Header(default=None, alias="Authorization"),
) -> Dict[str, Any]:
    _require_admin_auth(authorization)
    if not re.match(r"^[a-zA-Z0-9_-]{8,64}$", alert_id):
        raise HTTPException(status_code=400, detail="Invalid alert identifier.")
    if not _supabase_configured():
        raise HTTPException(status_code=503, detail="Supabase credentials are not configured.")

    async with httpx.AsyncClient(timeout=15.0) as client:
        existing_resp = await client.get(
            f"{SUPABASE_URL}/rest/v1/alerts?id=eq.{alert_id}&select=id,node_id,image_url",
            headers=_supabase_headers(),
        )
        rows = existing_resp.json() if existing_resp.status_code == 200 else []
        if not rows:
            raise HTTPException(status_code=404, detail="Alert not found.")

        affected_node_id = str(rows[0].get("node_id") or "")
        storage_deleted = False
        image_url = str(rows[0].get("image_url") or "")
        prefix = f"{SUPABASE_URL}/storage/v1/object/public/{STORAGE_BUCKET}/"
        if image_url.startswith(prefix):
            obj_path = image_url[len(prefix) :].split("?")[0]
            if obj_path and ".." not in obj_path and not obj_path.startswith("/"):
                del_storage = await client.delete(
                    f"{SUPABASE_URL}/storage/v1/object/{STORAGE_BUCKET}/{obj_path}",
                    headers=_supabase_headers(),
                )
                storage_deleted = del_storage.status_code in (200, 204)

        del_row = await client.delete(
            f"{SUPABASE_URL}/rest/v1/alerts?id=eq.{alert_id}",
            headers=_supabase_headers(),
        )
        if del_row.status_code not in (200, 204):
            raise HTTPException(status_code=502, detail="Failed to delete alert from Supabase.")

        if affected_node_id:
            await _reevaluate_node_road_state(client, affected_node_id)

    return {"deleted": True, "id": alert_id, "storage_deleted": storage_deleted}

