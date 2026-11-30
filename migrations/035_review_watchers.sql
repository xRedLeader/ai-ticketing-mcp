CREATE TABLE review_watchers (
project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
source text NOT NULL CHECK(source IN ('shared','standalone')),
instance_id uuid NOT NULL,
reviewer_id uuid NOT NULL REFERENCES actors(id),
authority text NOT NULL CHECK(authority IN ('binding','advisory','none')),
state text NOT NULL CHECK(state IN ('healthy','offline','disabled','yielded')),
observed_at timestamptz NOT NULL,
generation uuid,
active boolean NOT NULL,
operation_id uuid,
conflict_at timestamptz,
issue text CHECK(issue IN ('PROVIDER_UNAVAILABLE','REVIEW_WATCHER_BUSY','REVIEW_FAILED','RECORD_FAILED','REVIEW_DISPATCH_ERROR')),
PRIMARY KEY(project_id,source)
);
