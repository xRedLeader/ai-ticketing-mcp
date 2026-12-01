CREATE TABLE review_host_targets (
target text PRIMARY KEY,
reviewer_id uuid NOT NULL REFERENCES actors(id),
instance_id uuid NOT NULL,
scope text NOT NULL,
provision_workspaces boolean NOT NULL,
state text NOT NULL CHECK(state IN ('online','offline')),
observed_at timestamptz NOT NULL
);
CREATE TABLE review_target_checks (
project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
target text NOT NULL REFERENCES review_host_targets(target),
generation uuid,
instance_id uuid NOT NULL,
scope text NOT NULL,
checked_at timestamptz NOT NULL,
issue text CHECK(issue IN ('REVIEWER_MISMATCH','REVIEWER_NOT_AUTHORIZED','PROJECT_NOT_INDEPENDENT','WORKSPACE_UNAVAILABLE','EVIDENCE_UNAVAILABLE','REVIEW_DISPATCH_ERROR')),
PRIMARY KEY(project_id,target)
);
