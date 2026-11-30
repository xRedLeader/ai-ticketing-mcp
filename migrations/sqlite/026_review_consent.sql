-- Existing shared-host enrollment explicitly authorized binding OpenAI review of pending and future work.
ALTER TABLE review_dispatches ADD COLUMN authority TEXT NOT NULL DEFAULT 'binding' CHECK(authority IN ('advisory','binding'));
ALTER TABLE review_dispatches ADD COLUMN provider TEXT NOT NULL DEFAULT 'openai' CHECK(provider='openai');
ALTER TABLE review_dispatches ADD COLUMN evidence_scope TEXT NOT NULL DEFAULT 'submission_and_project_evidence' CHECK(evidence_scope='submission_and_project_evidence');
ALTER TABLE review_dispatches ADD COLUMN backlog TEXT NOT NULL DEFAULT 'include_pending' CHECK(backlog IN ('future_only','include_pending'));
ALTER TABLE review_dispatches ADD COLUMN after_event_seq INTEGER NOT NULL DEFAULT 0 CHECK(after_event_seq>=0);
