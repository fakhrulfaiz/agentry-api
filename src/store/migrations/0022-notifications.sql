-- Notifier settings (kinds, quiet hours, destinations, tasks to tell about) as one document per owner.
create table notification_settings (
  owner_id text primary key references owners (id) on delete cascade,
  data jsonb not null
);
