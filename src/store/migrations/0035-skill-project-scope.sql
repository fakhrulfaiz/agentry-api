-- Project skills: a skill of scope 'project' belongs to one project and is used by every chat in it.
-- A project skill is archived (lifecycle) with its project, never moved to the library. Names stay unique per owner.

alter table skills add column project_id text;
alter table skills drop constraint skills_scope_check;
alter table skills add constraint skills_scope_check check (scope in ('library', 'agent', 'project'));
alter table skills drop constraint skills_check;
alter table skills add constraint skills_scope_owner_check check (
  (scope = 'agent') = (agent_id is not null) and (scope = 'project') = (project_id is not null)
);
create index skills_owner_project_idx on skills (owner_id, project_id);
