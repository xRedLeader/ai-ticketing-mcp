ALTER TABLE projects ADD COLUMN github_enabled INTEGER NOT NULL DEFAULT 0 CHECK (github_enabled IN (0, 1));
