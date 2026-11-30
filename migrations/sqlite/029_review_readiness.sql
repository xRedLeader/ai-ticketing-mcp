CREATE TABLE review_host_targets (
target TEXT PRIMARY KEY,
reviewer_id TEXT NOT NULL REFERENCES actors(id),
instance_id TEXT NOT NULL,
scope TEXT NOT NULL,
provision_workspaces INTEGER NOT NULL CHECK(provision_workspaces IN (0,1)),
state TEXT NOT NULL CHECK(state IN ('online','offline')),
observed_at TEXT NOT NULL
);
CREATE TABLE review_target_checks (
project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
target TEXT NOT NULL REFERENCES review_host_targets(target),
generation TEXT,
instance_id TEXT NOT NULL,
scope TEXT NOT NULL,
checked_at TEXT NOT NULL,
issue TEXT CHECK(issue IN ('REVIEWER_MISMATCH','REVIEWER_NOT_AUTHORIZED','PROJECT_NOT_INDEPENDENT','WORKSPACE_UNAVAILABLE','EVIDENCE_UNAVAILABLE','REVIEW_DISPATCH_ERROR')),
PRIMARY KEY(project_id,target)
);
