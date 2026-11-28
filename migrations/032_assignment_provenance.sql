CREATE INDEX events_assignment_provenance ON events(project_id,entity_id,seq DESC)
WHERE type IN ('work.claimed','ticket.assigned') OR
  (type IN ('ticket.updated','ticket.invalidated') AND data->'assignment_unchanged' IS DISTINCT FROM 'true'::jsonb);
