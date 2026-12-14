-- ─────────────────────────────────────────────────────────────────────────────
-- Max Gainz — "Delete My Account" removes the login too
--
-- Run in: Supabase dashboard → SQL Editor → New query → paste → Run.
-- Idempotent: safe to run again (re-creates the same function and grants).
-- If the check at the top fails, nothing is created and the error says why.
--
-- What it does
--   Adds public.delete_my_account(), which the app calls first when someone
--   deletes their account. In ONE transaction, for the signed-in caller only
--   (auth.uid(); the function takes no arguments, so nobody can name another
--   account), it deletes:
--     • workouts and the profile row   sessions, custom_weights
--     • feedback the account sent      feedback, plus its rate-limit rows
--     • the login itself               auth.users — which cascades to the
--       account's auth identities and sessions (every device is signed out and
--       its refresh tokens stop working) and to every table that references
--       auth.users ON DELETE CASCADE: shares, share_counts, ai_beta, ai_usage,
--       ai_consent, push_prefs, push_subscriptions, push_sent.
--   Any failure rolls the whole call back, and the app then says "Account NOT
--   deleted": it never reports a half-deleted account.
--
-- Until this has run, the app still deletes the workouts, profile, shared links
-- and reminders, and tells the person that their sign-in (email) still exists.
--
-- Not touched: Supabase's own auth audit log (sign-in events, kept by Supabase).
--
-- Security
--   SECURITY DEFINER (runs as this function's owner, the role running this
--   script, so it may delete from auth.users and row security hides nothing
--   from it; both are checked first); search_path = '' (every name is
--   schema-qualified); EXECUTE for signed-in users only, never anon.
-- ─────────────────────────────────────────────────────────────────────────────

-- 1. Checks before anything is created. The function's owner (the role running
--    this; on Supabase the SQL editor runs as postgres) must be allowed to
--    delete logins, or every call would fail. And row security must not hide
--    other accounts' rows from it, or a delete could miss rows while the app
--    reports the account gone: the role must bypass row security, or own each
--    table the function deletes from that has it switched on.
do $mg_check$
begin
  if not has_table_privilege(current_user, 'auth.users', 'DELETE') then
    raise exception 'delete_account.sql: role % may not delete from auth.users, so the function could not remove logins. Nothing was changed.', current_user;
  end if;
  if not exists (select 1 from pg_roles r where r.rolname = current_user and (r.rolsuper or r.rolbypassrls))
     and exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                  where n.nspname = 'public'
                    and c.relname in ('sessions', 'custom_weights', 'feedback', 'feedback_rate')
                    and c.relrowsecurity
                    and (c.relforcerowsecurity or pg_get_userbyid(c.relowner) <> current_user)) then
    raise exception 'delete_account.sql: row security could hide rows from role %, so deleting an account could leave data behind. Nothing was changed.', current_user;
  end if;
end
$mg_check$;

-- 2. The function.
create or replace function public.delete_my_account()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $mg$
declare
  uid uuid := auth.uid();
begin
  if uid is null then
    return jsonb_build_object('ok', false, 'reason', 'auth');
  end if;

  -- Keyed by a text user_id, with no foreign key to auth.users.
  delete from public.sessions       where user_id = uid::text;
  delete from public.custom_weights where user_id = uid::text;

  -- Feedback this account sent (anonymous feedback has no user_id), compared as
  -- text so the column's type does not matter, and before the login goes in
  -- case its foreign key does not cascade. Then the account's rate-limit rows.
  if to_regclass('public.feedback') is not null then
    delete from public.feedback where user_id::text = uid::text;
  end if;
  if to_regclass('public.feedback_rate') is not null then
    delete from public.feedback_rate where key = 'u:' || uid::text;
  end if;

  -- The login, and through ON DELETE CASCADE everything that references it.
  -- Already gone (a retry after a lost reply) deletes nothing and still succeeds.
  delete from auth.users where id = uid;

  return jsonb_build_object('ok', true);
end
$mg$;

revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;

-- ── Result grid ──────────────────────────────────────────────────────────────
-- Expect: every row "ok".
select 'delete_my_account installed, runs as owner, fixed search_path' as "check",
       case when exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                          where n.nspname = 'public' and p.proname = 'delete_my_account'
                            and p.prosecdef and exists (select 1 from unnest(p.proconfig) cfg where cfg like 'search_path=%'))
            then 'ok' else 'MISSING' end as status
union all
select 'signed-in users only (anon may not run it)',
       case when has_function_privilege('authenticated', 'public.delete_my_account()', 'EXECUTE')
             and not has_function_privilege('anon', 'public.delete_my_account()', 'EXECUTE')
            then 'ok' else 'WRONG GRANTS' end
union all
select 'owner may delete logins',
       case when has_table_privilege((select pg_get_userbyid(p.proowner) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                       where n.nspname = 'public' and p.proname = 'delete_my_account'), 'auth.users', 'DELETE')
            then 'ok' else 'NO' end
union all
-- A foreign key from the app's tables to auth.users that neither cascades nor
-- nulls would make every deletion fail (and roll back). feedback is cleared
-- before the login goes. (Supabase's own schemas are left out: the app keeps
-- nothing in them.)
select 'nothing in the app''s tables blocks deleting a login',
       coalesce((select 'BLOCKED BY ' || string_agg(n.nspname || '.' || r.relname, ', ')
                   from pg_constraint c
                   join pg_class r on r.oid = c.conrelid
                   join pg_namespace n on n.oid = r.relnamespace
                  where c.contype = 'f' and c.confrelid = 'auth.users'::regclass
                    and c.confdeltype not in ('c', 'n', 'd')
                    and n.nspname = 'public' and r.relname <> 'feedback'), 'ok');
