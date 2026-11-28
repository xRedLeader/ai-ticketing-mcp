CREATE INDEX events_assignment_provenance ON events(project_id,entity_id,seq DESC)
WHERE type IN ('work.claimed','ticket.assigned') OR
  (type IN ('ticket.updated','ticket.invalidated') AND json_type(data,'$.assignment_unchanged') IS NOT 'true');
