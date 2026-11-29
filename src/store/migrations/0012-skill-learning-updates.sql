-- Phase 3: a reviewed correction waits beside the applied skill, owners can lock or pin a
-- learned skill, and every applied version is kept for history and rollback.

alter table skills add column pending_patch_body text;
alter table skills add column pending_patch_reason text;
alter table skills add column pending_patch_created_at timestamptz;
alter table skills add column locked boolean not null default false;
alter table skills add column pinned boolean not null default false;

alter table skills add constraint skills_pending_patch_complete check (
  (pending_patch_body is null and pending_patch_reason is null and pending_patch_created_at is null)
  or (pending_patch_body is not null and pending_patch_reason is not null and pending_patch_created_at is not null)
);

create table skill_versions (
  id text primary key,
  owner_id text not null references owners (id),
  skill_id text not null references skills (id) on delete cascade,
  version integer not null check (version > 0),
  body text not null,
  description text not null,
  source text not null check (source in ('learned', 'edited', 'rollback')),
  created_at timestamptz not null,
  unique (skill_id, version)
);
create index skill_versions_owner_skill_idx on skill_versions (owner_id, skill_id, version);
