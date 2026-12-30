-- The person's own domain of a published site, what a TXT record has to say so that Netlify lets it in, and since when it works.
alter table published_sites add column domain text;
alter table published_sites add column domain_proof text;
alter table published_sites add column domain_live_at timestamptz;
