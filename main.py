import os
import sys
import json
import time
import requests
from pathlib import Path
from typing import Optional, Literal
from google import genai
from google.genai import types
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel
from supabase import create_client, Client

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

# Base directory for resolving static assets
BASE_DIR = Path(__file__).resolve().parent

# Telegram alert helper
from telegram_notifier import send_telegram_alert

# ==========================================
# Configuration & Setup
# ==========================================

app = FastAPI(title="CampusFix AI Backend")

# Allow frontend requests
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"], 
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Initialize the Gemini SDK
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")
GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite")
client = (
    genai.Client(api_key=GEMINI_API_KEY, http_options={"timeout": 20000})
    if GEMINI_API_KEY
    else None
)

# Initialize Supabase
SUPABASE_URL = os.getenv("SUPABASE_URL")
SUPABASE_KEY = os.getenv("SUPABASE_KEY")

supabase: Optional[Client] = None
if SUPABASE_URL and SUPABASE_KEY:
    try:
        supabase = create_client(SUPABASE_URL, SUPABASE_KEY)
    except Exception as e:
        print(f"Supabase connection warning: {e}")

# ==========================================
# Pydantic Schemas
# ==========================================

class ReportCreate(BaseModel):
    description: str
    location: str
    room: Optional[str] = ""
    lat: Optional[float] = None
    lng: Optional[float] = None
    photo: Optional[str] = None

class ReportStatusUpdate(BaseModel):
    status: Literal["Reported", "Assigned", "In progress", "Resolved", "Verified Closed"]
    resolvedAt: Optional[int] = None

# ==========================================
# Helper Functions
# ==========================================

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

            return json.loads(raw_text)

        except Exception as e:
            if "503" in str(e) and attempt < max_retries - 1:
                wait_time = 2 ** attempt
                print(f"Traffic spike detected. Retrying in {wait_time}s...")
                time.sleep(wait_time)
                continue

            print(f"AI Triage Fallback Triggered: {e}")
            return _fallback_triage(description)

# ==========================================
# Static Frontend Routes (for Vercel & Local)
# ==========================================

@app.get("/")
def serve_index():
    index_file = BASE_DIR / "index.html"
    if index_file.exists():
        return FileResponse(index_file)
    return {"message": "CampusFix API running"}

@app.get("/style.css")
def serve_css():
    css_file = BASE_DIR / "style.css"
    if css_file.exists():
        return FileResponse(css_file, media_type="text/css")
    raise HTTPException(status_code=404, detail="style.css not found")

@app.get("/script.js")
def serve_js():
    js_file = BASE_DIR / "script.js"
    if js_file.exists():
        return FileResponse(js_file, media_type="application/javascript")
    raise HTTPException(status_code=404, detail="script.js not found")

# ==========================================
# API Endpoints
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
        "telegram_configured": bool(os.getenv("TELEGRAM_BOT_TOKEN") and os.getenv("TELEGRAM_CHAT_ID")),
    }


@app.post("/api/health/test")
def test_services():
    """Runs live connectivity checks against Supabase, Gemini AI, and Telegram."""
    results = {
        "api": {"ok": True, "detail": "FastAPI responding", "latency_ms": 0},
    }

    # 1. Supabase Database check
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
                "detail": str(e)[:120],
                "latency_ms": int((time.perf_counter() - t0) * 1000),
            }

    # 2. Gemini AI check
    if not client:
        results["ai"] = {"ok": False, "model": GEMINI_MODEL, "detail": "GEMINI_API_KEY missing", "latency_ms": 0}
    else:
        t0 = time.perf_counter()
        try:
            client.models.generate_content(
                model=GEMINI_MODEL,
                contents="Reply with OK",
                config=types.GenerateContentConfig(max_output_tokens=4),
            )
            results["ai"] = {
                "ok": True,
                "model": GEMINI_MODEL,
                "detail": f"Model {GEMINI_MODEL} responded",
                "latency_ms": int((time.perf_counter() - t0) * 1000),
            }
        except Exception as e:
            results["ai"] = {
                "ok": False,
                "model": GEMINI_MODEL,
                "detail": str(e)[:120],
                "latency_ms": int((time.perf_counter() - t0) * 1000),
            }

    # 3. Telegram Bot check
    token = os.getenv("TELEGRAM_BOT_TOKEN")
    chat_id = os.getenv("TELEGRAM_CHAT_ID")
    if not token or not chat_id:
        results["telegram"] = {
            "ok": False,
            "detail": "TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID missing",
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
                "detail": str(e)[:120],
                "latency_ms": int((time.perf_counter() - t0) * 1000),
            }

    return results

@app.get("/api/reports")
def get_reports():
    """Fetches all reports from Supabase."""
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")
    try:
        response = supabase.table("reports").select("*").execute()
        return response.data
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/api/reports")
def create_report(report_in: ReportCreate):
    """Classifies issue with AI, checks for duplicates, saves report, and triggers alerts."""
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")

    # 1. Fetch open candidate tickets at the same location for AI duplicate matching
    candidates = []
    try:
        existing = (
            supabase.table("reports")
            .select("*")
            .eq("location", report_in.location)
            .not_.in_("status", ["Resolved", "Verified Closed"])
            .execute()
        )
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
        supabase.table("reports").update({"reports": new_count}).eq("id", dup["id"]).execute()
        dup["reports"] = new_count
        print(f"--> AI merged into existing issue {dup['id']}. Total reports: {new_count}")

        if ai_data["safety"] or ai_data["severity"] >= 4:
            priority_str = "CRITICAL" if ai_data["severity"] == 5 else "HIGH"
            location_label = f"{report_in.location} ({report_in.room})" if report_in.room else report_in.location
            send_telegram_alert(
                issue_id=dup["id"],
                category=ai_data["category"],
                priority=f"{priority_str} (Escalated: {new_count} reports)",
                location=location_label,
                description=ai_data["summary"],
                photo_b64=report_in.photo
            )
        return {"merged": True, "report": dup}

    # 3. Create New Ticket
    new_id = f"CF-{int(time.time()) % 100000}" 
    new_report = {
        "id": new_id,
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
        "status": "Reported",
        "createdAt": current_time,
        "resolvedAt": None,
        "photo": report_in.photo,
        "description": report_in.description
    }
    
    try:
        supabase.table("reports").insert(new_report).execute()
        print(f"--> Saved new ticket {new_id} to Supabase")
    except Exception as e:
        err_lower = str(e).lower()
        if "pgrst204" in err_lower or "lat" in err_lower or "lng" in err_lower:
            print(f"Supabase Insert Warning (retrying without lat/lng): {e}")
            fallback_report = {k: v for k, v in new_report.items() if k not in ("lat", "lng")}
            try:
                supabase.table("reports").insert(fallback_report).execute()
                new_report = fallback_report
                print(f"--> Saved new ticket {new_id} to Supabase (without lat/lng)")
            except Exception as retry_err:
                print(f"Supabase Insert Error: {retry_err}")
                raise HTTPException(status_code=500, detail=f"Failed to save report: {retry_err}")
        else:
            print(f"Supabase Insert Error: {e}")
            raise HTTPException(status_code=500, detail=f"Failed to save report: {e}")

    # 4. Telegram Alert for High Urgency or Safety Risks
    if ai_data["safety"] or ai_data["severity"] >= 4:
        print(f"--> Triggering Telegram alert for {new_id}...")
        priority_str = "CRITICAL" if ai_data["severity"] == 5 else "HIGH"
        location_label = f"{report_in.location} ({report_in.room})" if report_in.room else report_in.location
        send_telegram_alert(
            issue_id=new_id,
            category=ai_data["category"],
            priority=priority_str,
            location=location_label,
            description=ai_data["summary"],
            photo_b64=report_in.photo
        )
    else:
        print("--> Normal priority issue. Skipping Telegram alert.")

    return {"merged": False, "report": new_report}

@app.patch("/api/reports/{report_id}")
def update_report_status(report_id: str, update_data: ReportStatusUpdate):
    """Updates status and resolution timestamp."""
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")

    payload = {"status": update_data.status}
    if update_data.status == "Resolved":
        payload["resolvedAt"] = update_data.resolvedAt or int(time.time() * 1000)
    else:
        payload["resolvedAt"] = None

    try:
        response = supabase.table("reports").update(payload).eq("id", report_id).execute()
        if not response.data:
            raise HTTPException(status_code=404, detail="Report not found")
        return response.data[0]
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/api/reports/{report_id}/verify")
def verify_report(report_id: str):
    """Increments the verification count for a resolved issue."""
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")
    
    try:
        # Fetch current verifications
        res = supabase.table("reports").select("verifications, status").eq("id", report_id).execute()
        if not res.data:
            raise HTTPException(status_code=404, detail="Report not found")
            
        current_status = res.data[0].get("status")
        current_count = res.data[0].get("verifications") or 0
        if current_status == "Verified Closed" or current_count >= 3:
            if current_count > 3 or current_status != "Verified Closed":
                updated = (
                    supabase.table("reports")
                    .update({"verifications": 3, "status": "Verified Closed"})
                    .eq("id", report_id)
                    .execute()
                )
                return updated.data[0]
            full = supabase.table("reports").select("*").eq("id", report_id).execute()
            return full.data[0]

        new_count = min(current_count + 1, 3)
        payload = {"verifications": new_count}
        # Automatically close the ticket when 3 students confirm it
        if new_count >= 3:
            payload["status"] = "Verified Closed"

        updated = supabase.table("reports").update(payload).eq("id", report_id).execute()
        return updated.data[0]
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/api/reports/{report_id}/flag")
def flag_report(report_id: str):
    """Flags a fake resolution, reopening the ticket with critical severity."""
    if not supabase:
        raise HTTPException(status_code=503, detail="Database credentials not configured.")
    try:
        payload = {
            "status": "In progress",
            "verifications": 0,                             
            "severity": 5,  # Automatically escalate to maximum severity
            "resolvedAt": None
        }
        updated = supabase.table("reports").update(payload).eq("id", report_id).execute()
        return updated.data[0]
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

if __name__ == "__main__":
    import uvicorn
    print("Starting CampusFix locally on http://127.0.0.1:8000 ...")
    uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=True)
