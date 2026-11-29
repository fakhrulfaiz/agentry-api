-- A pending note may propose to replace one of the agent's active notes; approving it swaps them.
alter table agent_notes add column replaces text;
