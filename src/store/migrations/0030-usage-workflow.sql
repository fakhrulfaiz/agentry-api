-- A workflow's model step is billed with no chat behind it (session_id 'workflow:<id>').

alter table usage_events drop constraint usage_events_source_check;
alter table usage_events add constraint usage_events_source_check check (source in ('chat', 'bot', 'schedule', 'learning', 'subagent', 'workflow'));
