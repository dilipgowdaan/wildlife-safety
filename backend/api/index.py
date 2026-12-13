"""
WildGuard — IoT-Based Smart Wildlife Road Safety System
FastAPI Backend (Vercel Serverless Ready)

Endpoints:
  GET    /api/health          -> API status, configured Gemini Vision model, and Supabase connection status
  POST   /api/detect          -> Gemini Vision (gemini-2.5-flash) structured animal detection + Supabase Storage & DB alert logging
  DELETE /api/alerts/{id}     -> Deletes an alert row and removes its JPEG photo from Supabase Storage
"""

from __future__ import annotations

import base64
import json
import os
import re
import struct
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

import httpx
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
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

MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MB
ALLOWED_MIME_TYPES = {"image/jpeg", "image/jpg", "image/png", "image/webp"}
NODE_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
CAUTION_DURATION_SECONDS = 60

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
    version="2.0.0",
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
# Helpers
# ---------------------------------------------------------------------------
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


def _get_image_dimensions(data: bytes) -> Tuple[int, int]:
    """Extract exact pixel dimensions from PNG, WebP, or JPEG headers without external deps."""
    n = len(data)
    # PNG
    if n >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n":
        w, h = struct.unpack(">II", data[16:24])
        if w > 0 and h > 0:
            return w, h

    # WebP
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

    # JPEG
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


async def _upsert_node_heartbeat(
    client: httpx.AsyncClient,
    node_id: str,
    latitude: float,
    longitude: float,
    battery_voltage: float,
    now_iso: str,
) -> None:
    node_patch = await client.patch(
        f"{SUPABASE_URL}/rest/v1/nodes?id=eq.{node_id}",
        headers={**_supabase_headers(), "Prefer": "return=representation"},
        json={
            "battery_voltage": round(battery_voltage, 2),
            "last_seen": now_iso,
            "status": "ONLINE",
        },
    )
    if node_patch.status_code == 200 and node_patch.json() == []:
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
    """
    Updates an existing ACTIVE/CAUTION alert for node_id (avoiding duplicate rows),
    or inserts a fresh ACTIVE alert row if none is currently open.
    Returns (alert_id, was_updated).
    """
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
        return alert_id, False


async def _transition_active_to_caution(node_id: str) -> Tuple[Optional[str], Optional[str]]:
    """
    If node_id has any ACTIVE alert(s), transitions them to CAUTION for 60s.
    Returns (alert_id, caution_until_iso) or (None, None) if no ACTIVE alert existed.
    """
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
            f"{SUPABASE_URL}/rest/v1/alerts?node_id=eq.{node_id}&status=eq.ACTIVE&select=id&order=created_at.desc",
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
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


@app.post("/api/detect")
async def detect_wildlife(
    file: UploadFile = File(...),
    node_id: str = Form("NODE-01"),
    latitude: float = Form(12.8007),
    longitude: float = Form(77.5770),
    battery_voltage: float = Form(12.6),
    confidence_threshold: float = Form(0.55),
    dry_run: bool = Form(False),
    is_recheck: bool = Form(False),
) -> Dict[str, Any]:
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

    filtered_predictions = sorted(
        [p for p in raw_predictions if p["confidence"] >= confidence_threshold],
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
                save_reason = "No wildlife detected (Road Clear) — no active alert to transition."
        else:
            save_reason = "No wildlife detected (Road Clear) — only confirmed animal alerts are stored in Supabase."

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


@app.post("/api/nodes/{node_id}/clear")
async def clear_node_caution(node_id: str) -> Dict[str, Any]:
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

    return {
        "cleared": True,
        "node_id": node_id,
        "cleared_count": len(cleared_rows),
        "state": "SAFE",
        "alerts": cleared_rows,
    }


@app.delete("/api/alerts/{alert_id}")
async def delete_alert(alert_id: str) -> Dict[str, Any]:
    if not re.match(r"^[a-zA-Z0-9_-]{8,64}$", alert_id):
        raise HTTPException(status_code=400, detail="Invalid alert identifier.")
    if not _supabase_configured():
        raise HTTPException(status_code=503, detail="Supabase credentials are not configured.")

    async with httpx.AsyncClient(timeout=15.0) as client:
        existing_resp = await client.get(
            f"{SUPABASE_URL}/rest/v1/alerts?id=eq.{alert_id}&select=id,image_url",
            headers=_supabase_headers(),
        )
        rows = existing_resp.json() if existing_resp.status_code == 200 else []
        if not rows:
            raise HTTPException(status_code=404, detail="Alert not found.")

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

    return {"deleted": True, "id": alert_id, "storage_deleted": storage_deleted}
