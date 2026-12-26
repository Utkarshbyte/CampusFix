# CampusFix

CampusFix is a real-time issue reporting platform for universities. Students drop a pin on a campus map to report broken infrastructure instantly. The system automatically triages the ticket by urgency and sends direct Telegram alerts to the maintenance crew. See a problem, pin it, and get it fixed fast.

---

## Features

- **Quick Issue Reporting**: Upload or capture a photo, describe the issue by typing or using built-in voice input (`hi-IN` Hindi / `en-IN` English via the Web Speech API), and select the campus location and optional room/spot.
- **AI Triage & Routing**: Uses Google Gemini (`google-genai`, defaulting to `gemini-3.5-flash-lite`) with retry and fallback logic to extract:
  - **Category**: `Electrical`, `Plumbing and water`, `IT and Wi-Fi`, `Lab equipment`, `Furniture`, `Cleanliness`, `Civil and structure`, `Safety and security`, or `General`
  - **Responsible Department**
  - **Severity** (`1`–`5`) and **Safety Hazard Flag**
  - **One-sentence Summary** (max 70 characters)
- **Duplicate Detection & Escalation**: Automatically merges new unresolved reports matching the same location and category, increments the report count, and sends escalated alerts if urgent.
- **Real-Time Telegram Alerts**: Sends instant text or photo notifications (`sendMessage` / `sendPhoto`) to a configured Telegram chat for safety hazards or high-severity (`severity >= 4`) issues.
- **Live Issues & Campus Map**: Filterable list of reported issues paired with an interactive Leaflet.js map.
- **Community Verification & Flagging**:
  - Students can **verify** `Resolved` tickets—reaching **3 verifications** automatically transitions the ticket to `Verified Closed`.
  - Students can **flag** incomplete or false resolutions, reopening the ticket as `In progress` and escalating severity to `5`.
- **Staff Dashboard**: Displays live metrics, open issues by category, repeat problem spots, SLA overdue indicators (`critical`: 12h, `high`: 24h, `medium`: 48h, `low`: 72h), and a priority-sorted work queue with inline status updates.

---

## Tech Stack

- **Backend**: Python, FastAPI, Uvicorn, Pydantic
- **Database**: Supabase (PostgreSQL)
- **AI**: Google Gemini (`google-genai`)
- **Notifications**: Telegram Bot API (`requests`)
- **Frontend**: Vanilla HTML, CSS, JavaScript, Leaflet.js, Web Speech API
- **Deployment**: Vercel (`vercel.json` + `api/index.py`)

---

## Project Structure

```text
CampusFix/
├── api/
│   ├── __init__.py
│   ├── index.py                # Vercel serverless entrypoint
│   └── telegram_notifier.py    # Wrapper importing root telegram_notifier
├── main.py                     # FastAPI app, AI triage, API routes & static serving
├── telegram_notifier.py        # Telegram Bot API alert helper
├── database.sql                # Supabase PostgreSQL schema for `reports`
├── requirements.txt            # Python dependencies
├── .env.example                # Environment variable template
├── vercel.json                 # Vercel routing & Python build config
├── local_run.py                # Local run note (`python main.py`)
├── index.html                  # Frontend markup (Report, Live Issues, Dashboard)
├── script.js                   # Frontend logic, Leaflet map, Voice input, API calls
└── style.css                   # Maintenance-signage inspired UI styles
```

---

## Local Setup

### 1. Prerequisites

- Python 3.10+
- A [Supabase](https://supabase.com/) project
- A [Google Gemini API key](https://aistudio.google.com/)
- *(Optional)* A Telegram Bot token and Chat ID for urgent alerts

### 2. Install Dependencies

```bash
python -m venv .venv
# Windows PowerShell:
.venv\Scripts\Activate.ps1
# macOS/Linux:
# source .venv/bin/activate

pip install -r requirements.txt
```

### 3. Configure the Database

Run the SQL in [`database.sql`](database.sql) inside your Supabase **SQL Editor** to create the `reports` table:

```sql
CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    summary TEXT,
    category TEXT,
    dept TEXT,
    severity INT,
    safety BOOLEAN,
    location TEXT,
    room TEXT,
    reports INT DEFAULT 1,
    verifications INT DEFAULT 0,
    status TEXT DEFAULT 'Reported',
    "createdAt" BIGINT,
    "resolvedAt" BIGINT,
    photo TEXT,
    description TEXT
);
```

### 4. Set Environment Variables

Copy `.env.example` to `.env` and fill in your credentials:

```env
# Gemini API Key
GEMINI_API_KEY=your_gemini_api_key_here
GEMINI_MODEL=gemini-3.5-flash-lite

# Supabase Credentials
SUPABASE_URL=your_supabase_project_url
SUPABASE_KEY=your_supabase_publishable_or_service_key

# Telegram Alerts
TELEGRAM_BOT_TOKEN=your_telegram_bot_token
TELEGRAM_CHAT_ID=your_telegram_chat_id
```

### 5. Run Locally

```bash
python main.py
```

The FastAPI server starts on `http://127.0.0.1:8000` and serves both the API and the frontend (`index.html`, `style.css`, `script.js`).

---

## API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/` | Serves the frontend (`index.html`) |
| `GET` | `/api` or `/api/health` | Health check and service configuration status (`db_configured`, `ai_configured`, `telegram_configured`) |
| `GET` | `/api/reports` | Fetch all campus issue reports from Supabase |
| `POST` | `/api/reports` | Submit a new report (runs Gemini AI triage, checks for duplicates, saves to Supabase, and sends Telegram alerts if urgent) |
| `PATCH` | `/api/reports/{report_id}` | Update report status (`Reported`, `Assigned`, `In progress`, `Resolved`, `Verified Closed`) |
| `POST` | `/api/reports/{report_id}/verify` | Increment verification count on a resolved ticket (auto-closes as `Verified Closed` at 3 verifications) |
| `POST` | `/api/reports/{report_id}/flag` | Flag a false/incomplete resolution (reopens as `In progress` and escalates severity to `5`) |

---

## Deployment (Vercel)

This project is pre-configured for Vercel via `vercel.json` and `api/index.py`:

1. Push the repository to GitHub/GitLab/Bitbucket or deploy directly with the Vercel CLI (`vercel`).
2. Add all environment variables from `.env.example` in your Vercel project settings.
3. Deploy—Vercel builds `main.py` with `@vercel/python` and routes all traffic through it.

---

## License

See [LICENSE](LICENSE) for details.
