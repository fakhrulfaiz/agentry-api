-- publish_site can also put a site on Vercel.
alter table published_sites drop constraint published_sites_destination_check;
alter table published_sites add constraint published_sites_destination_check check (destination in ('netlify', 'vercel', 'agentry'));
