-- ─────────────────────────────────────────────────────────────────────────────
-- Max Gainz — session extras (meta)
--
-- Run in: Supabase dashboard → SQL Editor → New query → paste → Run.
-- Idempotent: safe to run again. Non-destructive: adds one nullable column and
-- a size/shape check, deletes nothing.
--
-- Why: a session row only stored its core fields. These were kept on the device
-- that logged the workout, and lost there too on the next cloud load:
--   adhoc        true for an add-on workout (does not count as a Path day)
--   progKey      which programme it belonged to ('ULF', 'PPL', 'library:<id>', …)
--                — exercise rotation counts cycles per programme with it
--   equipTier    the equipment tier of a HIIT series session
--   notes        the note typed on a logged activity
--   progressions the weight changes applied after the workout
-- The app now uploads them in `meta` and reads them back, so every device sees
-- the same history.
--
-- The app works before and after this runs: until the column exists, its first
-- upload with extras gets a schema error, it uploads without them, and the
-- extras stay on this device. Once it exists, the app copies the extras it
-- still holds into the matching rows by itself.
--
-- The owner-only RLS policies from rls_owner_only.sql already cover the new
-- column (they are per row), including the UPDATE the app uses to copy extras.
-- ─────────────────────────────────────────────────────────────────────────────

alter table public.sessions add column if not exists meta jsonb;

-- A JSON object, at most 16 KB (the app sends far less: it trims notes to
-- 1,000 characters and keeps at most 40 progressions).
do $mg$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'sessions_meta_shape'
       and conrelid = 'public.sessions'::regclass
  ) then
    alter table public.sessions
      add constraint sessions_meta_shape
      check (meta is null or (jsonb_typeof(meta) = 'object' and octet_length(meta::text) <= 16384));
  end if;
end
$mg$;

-- Make PostgREST pick up the new column immediately.
notify pgrst, 'reload schema';

-- ── Check (read-only): the column exists and how many rows carry extras ─────
-- Run again later: the count grows as devices open the new build and copy
-- their extras up.
select count(*)                                   as sessions,
       count(meta)                                as with_extras,
       count(*) filter (where meta ? 'adhoc')     as add_ons,
       count(*) filter (where meta ? 'progKey')   as with_programme
  from public.sessions;
