-- An agent whose learning keeps failing is a problem too (`usage/problems.ts`).
alter table problems drop constraint problems_kind_check;
alter table problems add constraint problems_kind_check
  check (kind in ('turn_failed', 'stalled', 'waiting_long', 'schedule_failed', 'limit_reached', 'limit_warning', 'learning_failed'));
