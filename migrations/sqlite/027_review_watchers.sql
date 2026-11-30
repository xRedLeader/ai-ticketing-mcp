CREATE TABLE review_watchers (
project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
source TEXT NOT NULL CHECK(source IN ('shared','standalone')),
instance_id TEXT NOT NULL,
reviewer_id TEXT NOT NULL REFERENCES actors(id),
authority TEXT NOT NULL CHECK(authority IN ('binding','advisory','none')),
state TEXT NOT NULL CHECK(state IN ('healthy','offline','disabled','yielded')),
observed_at TEXT NOT NULL,
generation TEXT,
active INTEGER NOT NULL CHECK(active IN (0,1)),
operation_id TEXT,
conflict_at TEXT,
issue TEXT CHECK(issue IN ('PROVIDER_UNAVAILABLE','REVIEW_WATCHER_BUSY','REVIEW_FAILED','RECORD_FAILED','REVIEW_DISPATCH_ERROR')),
PRIMARY KEY(project_id,source)
);
