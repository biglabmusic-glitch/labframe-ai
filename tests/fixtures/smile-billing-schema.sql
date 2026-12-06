-- Minimal Storage metadata for the billing test. Users and API roles come from jobs-schema.sql.
alter role service_role bypassrls;
create schema storage;
create table storage.objects (
  bucket_id text not null,
  name text not null,
  primary key (bucket_id, name)
);
grant usage on schema storage to service_role;
grant select on storage.objects to service_role;
grant select, update on public.users to service_role;
