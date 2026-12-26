import os
import re
import hmac
import json
import time
import base64
import binascii
import hashlib
import secrets
import threading
import requests
from collections import defaultdict, deque
from pathlib import Path
from typing import Optional, Literal
from google import genai
from google.genai import types
from fastapi import FastAPI, HTTPException, Header, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel
from supabase import create_client, Client

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

BASE_DIR = Path(__file__).resolve().parent

from telegram_notifier import send_telegram_alert
from email_notifier import send_email_alert, is_email_configured, get_email_provider_label

# ==========================================
# Configuration & Setup
# ==========================================

app = FastAPI(title="CampusFix API")

_raw_origins = os.getenv("ALLOWED_ORIGINS", "*").strip()
ALLOWED_ORIGINS = [o.strip() for o in _raw_origins.split(",") if o.strip()] if _raw_origins else ["*"]

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")
GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite")
client = (
    genai.Client(api_key=GEMINI_API_KEY, http_options={"timeout": 20000})
    if GEMINI_API_KEY
    else None
)

SUPABASE_URL = os.getenv("SUPABASE_URL")
SUPABASE_KEY = os.getenv("SUPABASE_KEY")

supabase: Optional[Client] = None
if SUPABASE_URL and SUPABASE_KEY:
    try:
        supabase = create_client(SUPABASE_URL, SUPABASE_KEY)
    except Exception as e:
        print(f"Supabase connection warning: {e}")

def _get_token_secret() -> str:
    explicit = os.getenv("ADMIN_TOKEN_SECRET")
    if explicit:
        return explicit
    seed = f"{os.getenv('SUPABASE_URL', '')}:{os.getenv('SUPABASE_KEY', '')}:campusfix-admin"
    return hashlib.sha256(seed.encode("utf-8")).hexdigest()

ADMIN_TOKEN_SECRET = _get_token_secret()
TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7  # 7 days

# ==========================================
# Security Helpers (scrypt + HMAC Tokens)
# ==========================================

def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1)
    return f"scrypt${base64.b64encode(salt).decode()}${base64.b64encode(dk).decode()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, salt_b64, dk_b64 = stored.split("$", 2)
        if algo != "scrypt":
            return False
        salt = base64.b64decode(salt_b64)
        expected = base64.b64decode(dk_b64)
        dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1)
        return hmac.compare_digest(dk, expected)
    except Exception:
        return False


def create_admin_token(college_id: str, email: str) -> str:
    payload = {
        "cid": college_id,
        "email": email,
        "exp": int(time.time()) + TOKEN_TTL_SECONDS,
    }
    raw = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
    sig = hmac.new(ADMIN_TOKEN_SECRET.encode(), raw.encode(), hashlib.sha256).hexdigest()
    return f"{raw}.{sig}"


def decode_admin_token(token: str) -> Optional[dict]:
    try:
        raw, sig = token.split(".", 1)
        expected_sig = hmac.new(ADMIN_TOKEN_SECRET.encode(), raw.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expected_sig):
            return None
        padded = raw + "=" * (-len(raw) % 4)
        payload = json.loads(base64.urlsafe_b64decode(padded).decode())
        if payload.get("exp", 0) < int(time.time()):
            return None
        return payload
    except Exception:
        return None


def require_college_admin(authorization: Optional[str]) -> dict:
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Admin sign-in required.")
    token = authorization.split(" ", 1)[1].strip()
    payload = decode_admin_token(token)
    if not payload or not payload.get("cid"):
        raise HTTPException(status_code=401, detail="Invalid or expired session. Please sign in again.")

    res = supabase.table("colleges").select("id, name, city, email, telegram_chat_id, claimed").eq("id", payload["cid"]).execute()
    if not res.data:
        raise HTTPException(status_code=401, detail="College account not found.")
    return res.data[0]


def slugify_college(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.strip().lower()).strip("-")
    return slug[:48] or f"college-{int(time.time()) % 10000}"


_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_PHOTO_DATA_URI_RE = re.compile(r"^data:image/(?:jpeg|jpg|png|webp|gif);base64,(.+)$", re.DOTALL | re.IGNORECASE)
_MAX_PHOTO_BYTES = 2 * 1024 * 1024

_rate_limit_buckets: dict[str, deque] = defaultdict(deque)
_rate_limit_lock = threading.Lock()


def _check_rate_limit(request: Request, scope: str, max_requests: int, window_seconds: int = 60) -> None:
    client_ip = (
        request.headers.get("x-forwarded-for", "").split(",")[0].strip()
        or (request.client.host if request.client else "unknown")
    )
    key = f"{scope}:{client_ip}"
    now = time.monotonic()
    with _rate_limit_lock:
        bucket = _rate_limit_buckets[key]
        while bucket and now - bucket[0] >= window_seconds:
            bucket.popleft()
        if len(bucket) >= max_requests:
            raise HTTPException(status_code=429, detail="Too many requests. Please try again shortly.")
        bucket.append(now)


def _validate_photo_data_uri(photo: Optional[str]) -> Optional[str]:
    if not photo:
        return None
    stripped = photo.strip()
    match = _PHOTO_DATA_URI_RE.match(stripped)
    if not match:
        raise HTTPException(
            status_code=400,
            detail="Invalid photo format. Must be a base64 data URI for jpeg, jpg, png, webp, or gif.",
        )
    try:
        raw_bytes = base64.b64decode(match.group(1).strip(), validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status_code=400, detail="Invalid base64 photo encoding.")
    if len(raw_bytes) > _MAX_PHOTO_BYTES:
        raise HTTPException(status_code=400, detail="Photo exceeds maximum size of 2 MB.")
    return stripped

# ==========================================
# Pydantic Schemas
# ==========================================

class ReportCreate(BaseModel):
    description: str
    location: str
    room: Optional[str] = ""
    photo: Optional[str] = None
    lat: Optional[float] = None
    lng: Optional[float] = None
    college_id: Optional[str] = None
    college_name: Optional[str] = None


class ReportStatusUpdate(BaseModel):
    status: Literal["Reported", "Assigned", "In progress", "Resolved"]
    resolvedAt: Optional[int] = None


class CollegeRegister(BaseModel):
    name: str
    city: Optional[str] = ""
    email: str
    password: str
    telegram_chat_id: Optional[str] = ""


class CollegeLogin(BaseModel):
    email: str
    password: str


class CollegeSettingsUpdate(BaseModel):
    city: Optional[str] = None
    telegram_chat_id: Optional[str] = None

# ==========================================
# AI Triage & Scoring Helpers
# ==========================================

ALLOWED_CATEGORIES = {
    "Electrical",
    "Plumbing and water",
    "IT and Wi-Fi",
    "Lab equipment",
    "Furniture",
    "Cleanliness",
    "Civil and structure",
    "Safety and security",
    "General",
}


def _sanitize_ai_triage(parsed: object, description: str) -> dict:
    fallback = _fallback_triage(description)
    if not isinstance(parsed, dict):
        return fallback

    category = parsed.get("category")
    if not isinstance(category, str) or category not in ALLOWED_CATEGORIES:
        category = "General"

    raw_sev = parsed.get("severity")
    try:
        severity = max(1, min(5, int(raw_sev)))
    except (TypeError, ValueError):
        severity = fallback["severity"]

    safety = bool(parsed.get("safety", False))

    dept = parsed.get("dept")
    if not isinstance(dept, str) or not dept.strip():
        dept = fallback["dept"]
    else:
        dept = dept.strip()

    summary = parsed.get("summary")
    if not isinstance(summary, str) or not summary.strip():
        summary = fallback["summary"]
    else:
        summary = summary.strip()
        if len(summary) > 70:
            summary = summary[:67].rstrip() + "..."

    dup_of = parsed.get("duplicate_of")
    if not isinstance(dup_of, str) or not dup_of.strip():
        dup_of = None
    else:
        dup_of = dup_of.strip()

    return {
        "category": category,
        "dept": dept,
        "severity": severity,
        "safety": safety,
        "summary": summary,
        "duplicate_of": dup_of,
    }


def _fallback_triage(description: str) -> dict:
    return {
        "category": "General",
        "dept": "Campus admin office",
        "severity": 2,
        "safety": False,
        "summary": (description[:67] + "...") if len(description) > 70 else description,
        "duplicate_of": None,
    }


def triage_issue_with_ai(
    description: str,
    location: str = "",
    room: str = "",
    candidates: Optional[list] = None,
) -> dict:
    """Uses Gemini to classify the issue and detect whether it duplicates an open ticket."""
    if not client:
        print("AI Triage Fallback Triggered: GEMINI_API_KEY not configured.")
        return _fallback_triage(description)

    candidates = candidates or []
    candidate_lines = [
        {
            "id": c.get("id"),
            "room": c.get("room") or "",
            "category": c.get("category"),
            "summary": c.get("summary"),
            "description": (c.get("description") or "")[:160],
        }
        for c in candidates[:25]
    ]

    duplicate_instructions = (
        f"""
    Open tickets already at "{location}":
    {json.dumps(candidate_lines, ensure_ascii=False)}

    For "duplicate_of":
    - Set to the exact "id" string of an existing open ticket ONLY if this new report describes the SAME specific physical issue/incident (same broken item, same leak, same outage, etc., and compatible room/spot).
    - Do NOT merge different problems just because they share a building or category (e.g. a broken lock and a bomb threat, or two unrelated issues in different rooms, must NOT be merged).
    - If it is a distinct issue or you are unsure, set "duplicate_of" to null.
        """
        if candidate_lines
        else '\n    - "duplicate_of": null'
    )

    prompt = f"""
    Analyze this campus issue report:
    - Location: "{location}"
    - Room/Spot: "{room}"
    - Description: "{description}"

    Return ONLY a raw JSON object with the following keys:
    - "category": Must be one of ["Electrical", "Plumbing and water", "IT and Wi-Fi", "Lab equipment", "Furniture", "Cleanliness", "Civil and structure", "Safety and security", "General"].
    - "dept": The department responsible.
    - "severity": Integer from 1 to 5 (5 is most severe).
    - "safety": Boolean (true if there is an immediate physical hazard or danger, false otherwise).
    - "summary": A concise, one-sentence summary of the issue (max 70 characters).
    - "duplicate_of": String ticket id or null.{duplicate_instructions}
    """

    max_retries = 2
    for attempt in range(max_retries):
        try:
            response = client.models.generate_content(
                model=GEMINI_MODEL,
                contents=prompt,
                config=types.GenerateContentConfig(
                    response_mime_type="application/json",
                ),
            )

            raw_text = response.text.strip()
            if raw_text.startswith("```"):
                raw_text = raw_text.strip("`")
                if raw_text.startswith("json"):
                    raw_text = raw_text[4:].strip()

            return _sanitize_ai_triage(json.loads(raw_text), description)

        except Exception as e:
            if "503" in str(e) and attempt < max_retries - 1:
                wait_time = 2 ** attempt
                print(f"Traffic spike detected. Retrying in {wait_time}s...")
                time.sleep(wait_time)
                continue

            print(f"AI Triage Fallback Triggered: {e}")
            return _fallback_triage(description)


def _sla_hours_for(severity: int, safety: bool) -> int:
    if safety or severity >= 5:
        return 12
    if severity == 4:
        return 24
    if severity == 3:
        return 48
    return 72


def _compute_college_stats(college_reports: list, now_ms: Optional[int] = None) -> dict:
    now_ms = now_ms or int(time.time() * 1000)
    points = 0
    verified_count = 0
    resolved_pending_count = 0
    open_count = 0
    overdue_count = 0
    on_time_count = 0
    total_flags = 0
    fix_hours_list = []

    by_severity = {
        s: {"severity": s, "total": 0, "verified": 0, "on_time": 0, "fix_hours": []}
        for s in range(5, 0, -1)
    }

    for r in college_reports:
        sev = int(r.get("severity") or 2)
        sev = max(1, min(5, sev))
        safety = bool(r.get("safety"))
        sla = int(r.get("sla_hours") or _sla_hours_for(sev, safety))
        status = r.get("status") or "Reported"
        created_at = int(r.get("createdAt") or r.get("createdat") or now_ms)
        resolved_at = r.get("resolvedAt") or r.get("resolvedat")
        flags = int(r.get("flag_count") or 0)

        total_flags += flags
        points -= flags * 25
        by_severity[sev]["total"] += 1

        if status == "Verified Closed":
            verified_count += 1
            by_severity[sev]["verified"] += 1
            points += sev * 10
            if resolved_at:
                hrs = max(0.1, (int(resolved_at) - created_at) / 3600000.0)
                fix_hours_list.append(hrs)
                by_severity[sev]["fix_hours"].append(hrs)
                if hrs <= sla:
                    on_time_count += 1
                    by_severity[sev]["on_time"] += 1
                    points += 15
        elif status == "Resolved":
            resolved_pending_count += 1
            points += sev * 3
            if resolved_at:
                hrs = max(0.1, (int(resolved_at) - created_at) / 3600000.0)
                fix_hours_list.append(hrs)
                by_severity[sev]["fix_hours"].append(hrs)
        else:
            open_count += 1
            hrs_open = (now_ms - created_at) / 3600000.0
            if hrs_open > sla:
                overdue_count += 1
                points -= 10

    total_reports = len(college_reports)
    on_time_rate = round((on_time_count / verified_count) * 100) if verified_count else 0
    avg_fix_hours = round(sum(fix_hours_list) / len(fix_hours_list), 1) if fix_hours_list else None

    severity_breakdown = []
    for s in range(5, 0, -1):
        row = by_severity[s]
        v = row["verified"]
        fh = row["fix_hours"]
        severity_breakdown.append({
            "severity": s,
            "total": row["total"],
            "verified": v,
            "on_time": row["on_time"],
            "on_time_rate": round((row["on_time"] / v) * 100) if v else None,
            "avg_fix_hours": round(sum(fh) / len(fh), 1) if fh else None,
        })

    return {
        "points": points,
        "total_reports": total_reports,
        "open_count": open_count,
        "resolved_pending_count": resolved_pending_count,
        "verified_count": verified_count,
        "flag_count": total_flags,
        "overdue_count": overdue_count,
        "on_time_count": on_time_count,
        "on_time_rate": on_time_rate,
        "avg_fix_hours": avg_fix_hours,
        "by_severity": severity_breakdown,
    }


def _safe_insert_report(new_report: dict) -> dict:
    payload = dict(new_report)
    optional_cols = ("college_id", "flag_count", "sla_hours", "lat", "lng")
    for _ in range(len(optional_cols) + 1):
        try:
            supabase.table("reports").insert(payload).execute()
            return payload
        except Exception as e:
            err_lower = str(e).lower()
            missing = [col for col in optional_cols if col in payload and f"'{col}'" in err_lower]
            if not missing and "pgrst204" in err_lower:
                missing = [col for col in optional_cols if col in payload and col in err_lower]
            if missing:
                print(f"Supabase Insert Warning (dropping missing column {missing}): {e}")
                for col in missing:
                    payload.pop(col, None)
                continue
            raise
    return payload

# ==========================================
# Static Frontend Routes
# ==========================================

def _serve_file(filename: str, media_type: Optional[str] = None):
    path = BASE_DIR / filename
    if path.exists():
        return FileResponse(path, media_type=media_type)
    raise HTTPException(status_code=404, detail=f"{filename} not found")


@app.get("/")
def serve_landing():
    if (BASE_DIR / "landing.html").exists():
        return FileResponse(BASE_DIR / "landing.html")
    return _serve_file("index.html")


@app.get("/student")
def serve_student():
    return _serve_file("index.html")


@app.get("/admin")
def serve_admin():
    return _serve_file("admin.html")


@app.get("/style.css")
def serve_css():
    return _serve_file("style.css", media_type="text/css")


@app.get("/landing.css")
def serve_landing_css():
    return _serve_file("landing.css", media_type="text/css")


@app.get("/script.js")
def serve_js():
    return _serve_file("script.js", media_type="application/javascript")


@app.get("/admin.js")
def serve_admin_js():
    return _serve_file("admin.js", media_type="application/javascript")

# ==========================================
# Health & Service Check Endpoints
# ==========================================

@app.get("/api")
@app.get("/api/health")
def health_check():
    return {
        "status": "ok",
        "app": "CampusFix API",
        "db_configured": supabase is not None,
        "ai_configured": client is not None,
        "ai_model": GEMINI_MODEL,
        "telegram_configured": bool(os.getenv("TELEGRAM_BOT_TOKEN")),
        "email_configured": is_email_configured(),
        "email_provider": get_email_provider_label(),
    }


@app.post("/api/health/test")
def test_services(authorization: Optional[str] = Header(default=None)):
    """Runs live connectivity checks against Supabase, Gemini AI, and Telegram."""
    require_college_admin(authorization)
    results = {
        "api": {"ok": True, "detail": "FastAPI responding", "latency_ms": 0},
    }

    if not supabase:
        results["database"] = {"ok": False, "detail": "SUPABASE_URL or SUPABASE_KEY missing", "latency_ms": 0}
    else:
        t0 = time.perf_counter()
        try:
            supabase.table("reports").select("id").limit(1).execute()
            results["database"] = {
                "ok": True,
                "detail": "Connected to reports table",
                "latency_ms": int((time.perf_counter() - t0) * 1000),
            }
        except Exception as e:
            results["database"] = {
                "ok": False,
                "detail": f"Check failed ({type(e).__name__})",
                "latency_ms": int((time.perf_counter() - t0) * 1000),
            }

    if not client:
        results["ai"] = {"ok": False, "model": GEMINI_MODEL, "detail": "GEMINI_API_KEY missing", "latency_ms": 0}
    else:
        t0 = time.perf_counter()
        try:
            client.models.get(model=GEMINI_MODEL)
            results["ai"] = {
                "ok": True,
                "model": GEMINI_MODEL,
                "detail": f"Model {GEMINI_MODEL} available",
                "latency_ms": int((time.perf_counter() - t0) * 1000),
            }
        except Exception as e:
            results["ai"] = {
                "ok": False,
                "model": GEMINI_MODEL,
                "detail": f"Check failed ({type(e).__name__})",
                "latency_ms": int((time.perf_counter() - t0) * 1000),
            }

    token = os.getenv("TELEGRAM_BOT_TOKEN")
    if not token:
        results["telegram"] = {
            "ok": False,
            "detail": "TELEGRAM_BOT_TOKEN missing",
            "latency_ms": 0,
        }
    else:
        t0 = time.perf_counter()
        try:
            res = requests.get(f"https://api.telegram.org/bot{token}/getMe", timeout=5)
            data = res.json() if res.ok else {}
            if res.ok and data.get("ok"):
                bot_name = data.get("result", {}).get("username", "bot")
                results["telegram"] = {
                    "ok": True,
                    "detail": f"@{bot_name} ready",
                    "latency_ms": int((time.perf_counter() - t0) * 1000),
                }
            else:
                results["telegram"] = {
                    "ok": False,
                    "detail": f"HTTP {res.status_code}",
                    "latency_ms": int((time.perf_counter() - t0) * 1000),
                }
        except Exception as e:
            results["telegram"] = {
                "ok": False,
                "detail": f"Check failed ({type(e).__name__})",
                "latency_ms": int((time.perf_counter() - t0) * 1000),
            }

    if not is_email_configured():
        results["email"] = {
            "ok": False,
            "detail": "RESEND_API_KEY or SMTP credentials missing",
            "latency_ms": 0,
        }
    else:
        results["email"] = {
            "ok": True,
            "detail": f"{get_email_provider_label()} configured",
            "latency_ms": 0,
        }

    return results

# ==========================================
# College Auth & Account Endpoints
# ==========================================

def _telegram_connect_code(college_id: str, bucket_offset: int = 0) -> str:
    bucket = int(time.time() // 600) - bucket_offset
    sig = hmac.new(
        ADMIN_TOKEN_SECRET.encode(),
        f"tg:{college_id}:{bucket}".encode(),
        hashlib.sha256,
    ).hexdigest()[:16]
    return f"cf_{sig}"


@app.post("/api/auth/telegram/connect")
def start_telegram_connect(authorization: Optional[str] = Header(default=None)):
    college = require_college_admin(authorization)
    token = os.getenv("TELEGRAM_BOT_TOKEN")
    if not token:
        raise HTTPException(status_code=503, detail="TELEGRAM_BOT_TOKEN not configured on server.")
    try:
        res = requests.get(f"https://api.telegram.org/bot{token}/getMe", timeout=6)
        data = res.json() if res.ok else {}
        bot_username = data.get("result", {}).get("username") if data.get("ok") else None
        if not bot_username:
            raise HTTPException(status_code=502, detail="Could not look up Telegram bot username.")
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=502, detail="Could not reach Telegram API.")

    code = _telegram_connect_code(college["id"], 0)
    return {
        "bot_username": bot_username,
        "code": code,
        "dm_url": f"https://t.me/{bot_username}?start={code}",
        "group_url": f"https://t.me/{bot_username}?startgroup={code}",
    }


@app.post("/api/auth/telegram/verify")
def verify_telegram_connect(authorization: Optional[str] = Header(default=None)):
    college = require_college_admin(authorization)
    token = os.getenv("TELEGRAM_BOT_TOKEN")
    if not token:
        raise HTTPException(status_code=503, detail="TELEGRAM_BOT_TOKEN not configured on server.")

    valid_codes = {
        _telegram_connect_code(college["id"], 0),
        _telegram_connect_code(college["id"], 1),
    }

    try:
        res = requests.get(f"https://api.telegram.org/bot{token}/getUpdates", params={"limit": 50}, timeout=8)
        data = res.json() if res.ok else {}
        if not res.ok or not data.get("ok"):
            raise HTTPException(status_code=502, detail="Could not read updates from Telegram.")
        updates = data.get("result", [])
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=502, detail="Could not reach Telegram API.")

    matched_chat = None
    for upd in reversed(updates):
        msg = upd.get("message") or upd.get("channel_post") or {}
        text = (msg.get("text") or "").strip()
        if any(code in text for code in valid_codes):
            matched_chat = msg.get("chat")
            break

    if not matched_chat or matched_chat.get("id") is None:
        raise HTTPException(
            status_code=404,
            detail="No Start message found yet. Open the Telegram link, tap Start, then click Verify again.",
        )

    chat_id_str = str(matched_chat["id"])
    chat_label = matched_chat.get("title") or matched_chat.get("username") or matched_chat.get("first_name") or chat_id_str

    supabase.table("colleges").update({"telegram_chat_id": chat_id_str}).eq("id", college["id"]).execute()

    try:
        requests.post(
            f"https://api.telegram.org/bot{token}/sendMessage",
            json={
                "chat_id": chat_id_str,
                "text": f"CampusFix connected! Urgent alerts for {college['name']} will be sent here.",
            },
            timeout=5,
        )
    except Exception:
        pass

    return {"ok": True, "telegram_chat_id": chat_id_str, "chat_label": chat_label}


@app.post("/api/auth/register")
def register_college(body: CollegeRegister, request: Request):
    _check_rate_limit(request, "auth_register", max_requests=15)
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")
    name = body.name.strip()
    email = body.email.strip().lower()
    if len(name) < 2:
        raise HTTPException(status_code=400, detail="College name is required.")
    if not _EMAIL_RE.match(email):
        raise HTTPException(status_code=400, detail="Valid official email is required.")
    if len(body.password) < 6:
        raise HTTPException(status_code=400, detail="Password must be at least 6 characters.")

    try:
        existing_email = supabase.table("colleges").select("id").eq("email", email).execute()
        if existing_email.data:
            raise HTTPException(status_code=409, detail="An account with this email already exists.")

        college_id = slugify_college(name)
        existing_college = supabase.table("colleges").select("*").eq("id", college_id).execute()
        pw_hash = hash_password(body.password)

        if existing_college.data and not existing_college.data[0].get("claimed"):
            row = existing_college.data[0]
            updated = (
                supabase.table("colleges")
                .update({
                    "name": name,
                    "city": (body.city or row.get("city") or "").strip(),
                    "email": email,
                    "password_hash": pw_hash,
                    "telegram_chat_id": (body.telegram_chat_id or "").strip(),
                    "claimed": True,
                })
                .eq("id", college_id)
                .execute()
            )
            college = updated.data[0]
        else:
            if existing_college.data:
                for _ in range(5):
                    candidate_id = f"{college_id[:43]}-{secrets.token_hex(2)}"
                    check = supabase.table("colleges").select("id").eq("id", candidate_id).execute()
                    if not check.data:
                        college_id = candidate_id
                        break
                else:
                    raise HTTPException(status_code=409, detail="Unable to allocate unique college ID. Please try again.")
            new_college = {
                "id": college_id,
                "name": name,
                "city": (body.city or "").strip(),
                "email": email,
                "password_hash": pw_hash,
                "telegram_chat_id": (body.telegram_chat_id or "").strip(),
                "claimed": True,
                "created_at": int(time.time() * 1000),
            }
            created = supabase.table("colleges").insert(new_college).execute()
            college = created.data[0]

        token = create_admin_token(college["id"], email)
        safe_college = {k: v for k, v in college.items() if k != "password_hash"}
        return {"token": token, "college": safe_college}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Registration failed: {e}")


@app.post("/api/auth/login")
def login_college(body: CollegeLogin, request: Request):
    _check_rate_limit(request, "auth_login", max_requests=15)
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")
    email = body.email.strip().lower()
    try:
        res = supabase.table("colleges").select("*").eq("email", email).execute()
        if not res.data:
            raise HTTPException(status_code=401, detail="Invalid email or password.")
        college = res.data[0]
        if not college.get("password_hash") or not verify_password(body.password, college["password_hash"]):
            raise HTTPException(status_code=401, detail="Invalid email or password.")
        token = create_admin_token(college["id"], email)
        safe_college = {k: v for k, v in college.items() if k != "password_hash"}
        return {"token": token, "college": safe_college}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/auth/me")
def get_me(authorization: Optional[str] = Header(default=None)):
    college = require_college_admin(authorization)
    return {"college": college}


@app.patch("/api/auth/college")
def update_college_settings(body: CollegeSettingsUpdate, authorization: Optional[str] = Header(default=None)):
    college = require_college_admin(authorization)
    payload = {}
    if body.city is not None:
        payload["city"] = body.city.strip()
    if body.telegram_chat_id is not None:
        payload["telegram_chat_id"] = body.telegram_chat_id.strip()
    if not payload:
        return {"college": college}
    updated = supabase.table("colleges").update(payload).eq("id", college["id"]).execute()
    row = updated.data[0]
    return {"college": {k: v for k, v in row.items() if k != "password_hash"}}

# ==========================================
# Colleges, Leaderboard & Profile Endpoints
# ==========================================

@app.get("/api/colleges")
def list_colleges():
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")
    try:
        res = supabase.table("colleges").select("id, name, city, claimed").order("name").execute()
        return res.data or []
    except Exception as e:
        print(f"Colleges lookup warning: {e}")
        return []


def _fetch_leaderboard_data() -> tuple[list, dict]:
    try:
        colleges_res = supabase.table("colleges").select("id, name, city, claimed").execute()
        colleges = colleges_res.data or []
    except Exception as e:
        print(f"Leaderboard colleges warning: {e}")
        colleges = []

    try:
        reports_res = supabase.table("reports").select("*").execute()
        all_reports = reports_res.data or []
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

    by_college = {}
    for r in all_reports:
        cid = r.get("college_id") or "unassigned"
        by_college.setdefault(cid, []).append(r)

    known_ids = {c["id"] for c in colleges}
    if "unassigned" in by_college and "unassigned" not in known_ids:
        colleges.append({"id": "unassigned", "name": "General Campus", "city": "", "claimed": False})

    now_ms = int(time.time() * 1000)
    board = []
    for c in colleges:
        c_reports = by_college.get(c["id"], [])
        stats = _compute_college_stats(c_reports, now_ms)
        board.append({
            "id": c["id"],
            "name": c["name"],
            "city": c.get("city") or "",
            "claimed": bool(c.get("claimed")),
            **stats,
        })

    board.sort(key=lambda x: (x["points"], x["on_time_rate"], x["verified_count"]), reverse=True)
    for idx, item in enumerate(board, start=1):
        item["rank"] = idx
    return board, by_college


@app.get("/api/leaderboard")
def get_leaderboard():
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")
    board, _ = _fetch_leaderboard_data()
    return board


@app.get("/api/colleges/{college_id}")
def get_college_profile(college_id: str):
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")

    board, by_college = _fetch_leaderboard_data()
    entry = next((item for item in board if item["id"] == college_id), None)
    if not entry:
        raise HTTPException(status_code=404, detail="College not found.")

    c_reports = list(by_college.get(college_id, []))
    c_reports.sort(key=lambda r: int(r.get("createdAt") or r.get("createdat") or 0), reverse=True)
    return {
        "college": {
            "id": entry["id"],
            "name": entry["name"],
            "city": entry["city"],
            "claimed": entry["claimed"],
            "rank": entry["rank"],
        },
        "stats": entry,
        "reports": c_reports[:30],
    }

# ==========================================
# Reports & Admin Queue Endpoints
# ==========================================

@app.get("/api/reports")
def get_reports(college_id: Optional[str] = Query(default=None)):
    """Fetches reports from Supabase, optionally filtered by college_id."""
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")
    try:
        query = supabase.table("reports").select("*")
        if college_id:
            query = query.eq("college_id", college_id)
        response = query.execute()
        return response.data
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/admin/reports")
def get_admin_reports(authorization: Optional[str] = Header(default=None)):
    """Fetches reports strictly for the authenticated college admin."""
    college = require_college_admin(authorization)
    try:
        response = supabase.table("reports").select("*").eq("college_id", college["id"]).execute()
        return response.data
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


def _resolve_or_create_college(college_id: Optional[str], college_name: Optional[str]) -> Optional[dict]:
    if not supabase:
        return None
    if college_id:
        try:
            res = supabase.table("colleges").select("id, name, email, telegram_chat_id").eq("id", college_id).execute()
            if res.data:
                return res.data[0]
        except Exception:
            pass
    if college_name and college_name.strip():
        name = college_name.strip()
        cid = slugify_college(name)
        try:
            res = supabase.table("colleges").select("id, name, email, telegram_chat_id").eq("id", cid).execute()
            if res.data:
                return res.data[0]
            created = supabase.table("colleges").insert({
                "id": cid,
                "name": name,
                "city": "",
                "claimed": False,
                "created_at": int(time.time() * 1000),
            }).execute()
            return created.data[0]
        except Exception as e:
            print(f"College auto-create warning: {e}")
    return None


@app.post("/api/reports")
def create_report(report_in: ReportCreate, request: Request):
    """Classifies issue with AI, checks for semantic duplicates, saves report, and triggers alerts."""
    _check_rate_limit(request, "reports_create", max_requests=10)
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")

    validated_photo = _validate_photo_data_uri(report_in.photo)

    college = _resolve_or_create_college(report_in.college_id, report_in.college_name)
    resolved_college_id = college["id"] if college else report_in.college_id
    college_chat_id = college.get("telegram_chat_id") if college else None
    college_email = (college.get("email") if college else None) or os.getenv("ALERT_EMAIL")
    college_label = college.get("name", "") if college else ""

    # 1. Fetch open candidate tickets at the same location (+ college if set)
    candidates = []
    try:
        q = (
            supabase.table("reports")
            .select("*")
            .eq("location", report_in.location)
            .not_.in_("status", ["Resolved", "Verified Closed"])
        )
        if resolved_college_id:
            q = q.eq("college_id", resolved_college_id)
        else:
            q = q.is_("college_id", "null")
        existing = q.execute()
        candidates = existing.data or []
    except Exception as e:
        print(f"Candidate lookup error: {e}")

    # 2. AI Classification + AI Duplicate Detection
    ai_data = triage_issue_with_ai(
        description=report_in.description,
        location=report_in.location,
        room=report_in.room or "",
        candidates=candidates,
    )
    print(f"--> AI Triage Result: {ai_data}")

    current_time = int(time.time() * 1000)

    # Merge only if Gemini explicitly identified an existing duplicate ticket
    candidate_map = {c.get("id"): c for c in candidates if c.get("id")}
    dup_id = ai_data.get("duplicate_of")
    if dup_id and dup_id in candidate_map:
        dup = candidate_map[dup_id]
        new_count = dup.get("reports", 1) + 1
        dup_update = {"reports": new_count}
        if (dup.get("lat") is None or dup.get("lng") is None) and report_in.lat is not None and report_in.lng is not None:
            dup_update["lat"] = report_in.lat
            dup_update["lng"] = report_in.lng
            dup["lat"] = report_in.lat
            dup["lng"] = report_in.lng
        supabase.table("reports").update(dup_update).eq("id", dup["id"]).execute()
        dup["reports"] = new_count
        print(f"--> AI merged into existing issue {dup['id']}. Total reports: {new_count}")

        if ai_data["safety"] or ai_data["severity"] >= 4:
            priority_str = "CRITICAL" if ai_data["severity"] == 5 else "HIGH"
            location_label = f"{report_in.location} ({report_in.room})" if report_in.room else report_in.location
            escalated_prio = f"{priority_str} (Escalated: {new_count} reports)"
            send_telegram_alert(
                issue_id=dup["id"],
                category=ai_data["category"],
                priority=escalated_prio,
                location=location_label,
                description=ai_data["summary"],
                photo_b64=validated_photo,
                chat_id=college_chat_id or None,
            )
            send_email_alert(
                to_email=college_email,
                issue_id=dup["id"],
                category=ai_data["category"],
                priority=escalated_prio,
                location=location_label,
                description=ai_data["summary"],
                college_name=college_label,
            )
        return {"merged": True, "report": dup}

    # 3. Create New Ticket
    new_id = f"CF-{secrets.token_hex(4).upper()}"
    sla_hours = _sla_hours_for(int(ai_data.get("severity") or 2), bool(ai_data.get("safety")))
    new_report = {
        "id": new_id,
        "college_id": resolved_college_id,
        "summary": ai_data["summary"],
        "category": ai_data["category"],
        "dept": ai_data["dept"],
        "severity": ai_data["severity"],
        "safety": ai_data["safety"],
        "location": report_in.location,
        "room": report_in.room,
        "lat": report_in.lat,
        "lng": report_in.lng,
        "reports": 1,
        "verifications": 0,
        "flag_count": 0,
        "sla_hours": sla_hours,
        "status": "Reported",
        "createdAt": current_time,
        "resolvedAt": None,
        "photo": validated_photo,
        "description": report_in.description,
    }

    try:
        new_report = _safe_insert_report(new_report)
        print(f"--> Saved new ticket {new_id} to Supabase")
    except Exception as e:
        print(f"Supabase Insert Error: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to save report: {e}")

    # 4. Telegram & Email Alerts for High Urgency or Safety Risks
    if ai_data["safety"] or ai_data["severity"] >= 4:
        print(f"--> Triggering alerts for {new_id}...")
        priority_str = "CRITICAL" if ai_data["severity"] == 5 else "HIGH"
        location_label = f"{report_in.location} ({report_in.room})" if report_in.room else report_in.location
        send_telegram_alert(
            issue_id=new_id,
            category=ai_data["category"],
            priority=priority_str,
            location=location_label,
            description=ai_data["summary"],
            photo_b64=validated_photo,
            chat_id=college_chat_id or None,
        )
        send_email_alert(
            to_email=college_email,
            issue_id=new_id,
            category=ai_data["category"],
            priority=priority_str,
            location=location_label,
            description=ai_data["summary"],
            college_name=college_label,
        )
    else:
        print("--> Normal priority issue. Skipping urgent alerts.")

    return {"merged": False, "report": new_report}


@app.patch("/api/reports/{report_id}")
def update_report_status(
    report_id: str,
    update_data: ReportStatusUpdate,
    authorization: Optional[str] = Header(default=None),
):
    """Updates status and resolution timestamp (college admin auth required)."""
    college = require_college_admin(authorization)

    existing = supabase.table("reports").select("id, college_id").eq("id", report_id).execute()
    if not existing.data:
        raise HTTPException(status_code=404, detail="Report not found")
    if existing.data[0].get("college_id") != college["id"]:
        raise HTTPException(status_code=403, detail="You can only update reports for your own college.")

    payload = {"status": update_data.status}
    if update_data.status == "Resolved":
        payload["resolvedAt"] = int(time.time() * 1000)
    else:
        payload["resolvedAt"] = None

    try:
        response = supabase.table("reports").update(payload).eq("id", report_id).execute()
        if not response.data:
            raise HTTPException(status_code=404, detail="Report not found")
        return response.data[0]
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/reports/{report_id}/verify")
def verify_report(report_id: str, request: Request):
    """Increments the verification count for a resolved issue (capped at 3)."""
    _check_rate_limit(request, "reports_verify", max_requests=20)
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")

    try:
        res = supabase.table("reports").select("verifications, status").eq("id", report_id).execute()
        if not res.data:
            raise HTTPException(status_code=404, detail="Report not found")

        current_status = res.data[0].get("status")
        current_count = res.data[0].get("verifications") or 0
        if current_status == "Verified Closed":
            full = supabase.table("reports").select("*").eq("id", report_id).execute()
            return full.data[0]
        if current_status != "Resolved":
            raise HTTPException(status_code=400, detail="Only Resolved reports can be verified.")

        new_count = min(current_count + 1, 3)
        payload = {"verifications": new_count}
        if new_count >= 3:
            payload["status"] = "Verified Closed"

        updated = supabase.table("reports").update(payload).eq("id", report_id).execute()
        return updated.data[0]
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/reports/{report_id}/flag")
def flag_report(report_id: str, request: Request):
    """Marks a resolved issue as not fixed yet, reopening it and recording the flag."""
    _check_rate_limit(request, "reports_flag", max_requests=20)
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")
    try:
        res = supabase.table("reports").select("*").eq("id", report_id).execute()
        if not res.data:
            raise HTTPException(status_code=404, detail="Report not found")
        current_status = res.data[0].get("status")
        if current_status not in ("Resolved", "Verified Closed"):
            raise HTTPException(status_code=400, detail="Only Resolved or Verified Closed reports can be flagged.")
        current_flags = int(res.data[0].get("flag_count") or 0)
        payload = {
            "status": "In progress",
            "verifications": 0,
            "severity": 5,
            "resolvedAt": None,
            "flag_count": current_flags + 1,
        }
        try:
            updated = supabase.table("reports").update(payload).eq("id", report_id).execute()
            return updated.data[0]
        except Exception as col_err:
            if "flag_count" in str(col_err).lower() or "pgrst204" in str(col_err).lower():
                payload.pop("flag_count", None)
                updated = supabase.table("reports").update(payload).eq("id", report_id).execute()
                return updated.data[0]
            raise
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


if __name__ == "__main__":
    import uvicorn
    print("Starting CampusFix locally on http://127.0.0.1:8000 ...")
    uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=True)
