CREATE TABLE review_dispatches (
project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
reviewer_id uuid NOT NULL REFERENCES actors(id),
target text NOT NULL CHECK(target ~ '^[a-z][a-z0-9_-]{0,63}$'),
generation uuid NOT NULL,
heartbeat_at timestamptz,
issue text
);
