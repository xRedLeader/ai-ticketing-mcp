CREATE TABLE review_dispatches (
project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
reviewer_id TEXT NOT NULL REFERENCES actors(id),
target TEXT NOT NULL CHECK(length(target) BETWEEN 1 AND 64 AND substr(target,1,1) GLOB '[a-z]' AND target NOT GLOB '*[^a-z0-9_-]*'),
generation TEXT NOT NULL,
heartbeat_at TEXT,
issue TEXT
);
