-- A site published from the canvas remembers which app of which chat it came from.
alter table published_sites add column app_id text;
