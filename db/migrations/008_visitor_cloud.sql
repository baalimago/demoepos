-- The cloud or hosting provider an address belongs to (server/cloud.mjs): '' for none, null for
-- not looked up yet (rows from before 0.92.0, filled in by the server after it starts). Such
-- visits are machines and are left out of "People", whatever their user agent says.
alter table visitors add column cloud text check (char_length(cloud) <= 40);
