CREATE TABLE IF NOT EXISTS public.colleges (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    city TEXT DEFAULT '',
    email TEXT UNIQUE,
    password_hash TEXT,
    telegram_chat_id TEXT DEFAULT '',
    claimed BOOLEAN DEFAULT FALSE,
    created_at BIGINT
);

CREATE TABLE IF NOT EXISTS public.reports (
    id TEXT PRIMARY KEY,
    college_id TEXT REFERENCES public.colleges(id) ON DELETE SET NULL,
    summary TEXT,
    category TEXT,
    dept TEXT,
    severity INT,
    safety BOOLEAN,
    location TEXT,
    room TEXT,
    lat DOUBLE PRECISION,
    lng DOUBLE PRECISION,
    reports INT DEFAULT 1,
    verifications INT DEFAULT 0,
    flag_count INT DEFAULT 0,
    sla_hours INT DEFAULT 48,
    status TEXT DEFAULT 'Reported',
    "createdAt" BIGINT,
    "resolvedAt" BIGINT,
    photo TEXT,
    description TEXT
);

CREATE INDEX IF NOT EXISTS idx_reports_college_id ON public.reports(college_id);
CREATE INDEX IF NOT EXISTS idx_reports_loc_status ON public.reports(location, status);
CREATE INDEX IF NOT EXISTS idx_reports_created_at ON public.reports("createdAt" DESC);

-- Security note: Enable Row Level Security (RLS) on public.colleges and public.reports
-- when using the Supabase service_role key on the backend so anon/authenticated
-- client keys cannot bypass backend authorization checks.
