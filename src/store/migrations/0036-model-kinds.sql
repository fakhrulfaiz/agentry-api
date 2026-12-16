-- What a configured model is for. Absent means a chat model; a decision model is only for a workflow's Decide step.
create table model_kinds (
  model text primary key,
  kind text not null check (kind in ('decision', 'embedding'))
);
