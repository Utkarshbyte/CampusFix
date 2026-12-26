CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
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
    status TEXT DEFAULT 'Reported',
    "createdAt" BIGINT,
    "resolvedAt" BIGINT,
    photo TEXT,
    description TEXT
);