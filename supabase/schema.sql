-- Turfland Clinic Schedule — Supabase schema
-- Single paste into the Supabase dashboard SQL editor. Idempotent-ish:
-- safe to re-run (tables/indexes use IF NOT EXISTS, policies are dropped
-- and recreated, functions/triggers use CREATE OR REPLACE / DROP IF EXISTS).
--
-- Access model:
--   anon (public link, no login): SELECT only on schedule data tables.
--     No access at all to profiles or change_log.
--   editor (authenticated, profiles.role = 'editor', active):
--     read/write schedule data; read change_log.
--   admin (profiles.role = 'admin', active): editor rights plus write
--     access to statuses, settings, and profiles.
-- Editor accounts are created by the manage-editors Edge Function
-- (service role), never directly by clients.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- tables

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text unique not null,
  display_name text,
  role text not null check (role in ('admin', 'editor', 'viewer', 'residency_coordinator')),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.people (
  id uuid primary key default gen_random_uuid(),
  display_name text unique not null,
  sort_name text,
  type text,
  team text,
  team_raw text,
  pgy int,
  start_date date,
  end_date date,
  sort_order int,
  active boolean not null default true
);

create table if not exists public.statuses (
  id uuid primary key default gen_random_uuid(),
  name text unique not null,
  category text,
  components text[] not null default '{}',
  counts_in_clinic_total boolean not null default false,
  is_absence boolean not null default false,
  color text,
  sort_order int,
  active boolean not null default true
);

create table if not exists public.assignments (
  person_id uuid not null references public.people (id),
  date date not null,
  half text not null check (half in ('AM', 'PM')),
  status_id uuid not null references public.statuses (id),
  note text,
  source text not null default 'editor',
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (person_id, date, half)
);

create table if not exists public.week_notes (
  week_start date primary key,
  clinic_notes text,
  residents_notes text,
  half_day_notes jsonb not null default '[]'::jsonb,
  stray_notes jsonb not null default '[]'::jsonb
);

create table if not exists public.absences_manual (
  id uuid primary key default gen_random_uuid(),
  week_start date,
  display_name text,
  dates_text text,
  note text,
  coverage_text text,
  sort_order int
);

create table if not exists public.coverage_notes (
  person_id uuid not null references public.people (id),
  week_start date not null,
  coverage_text text,
  note_override text,
  dates_text text,
  primary key (person_id, week_start)
);

create table if not exists public.rotation_blocks (
  id uuid primary key default gen_random_uuid(),
  label text unique,
  header text,
  start_date date,
  end_date date
);

create table if not exists public.rotations (
  id uuid primary key default gen_random_uuid(),
  person_id uuid references public.people (id),
  person_raw text,
  block_id uuid references public.rotation_blocks (id),
  rotation_text text,
  kind text not null default 'block'
);

create table if not exists public.fm3_blocks (
  id uuid primary key default gen_random_uuid(),
  label text,
  block_id uuid references public.rotation_blocks (id),
  start_date date,
  end_date date,
  person_id uuid references public.people (id),
  person_raw text
);

create table if not exists public.call_schedule (
  id uuid primary key default gen_random_uuid(),
  kind text,
  date date,
  person_id uuid references public.people (id),
  person_raw text
);

create table if not exists public.default_patterns (
  person_id uuid not null references public.people (id),
  weekday int not null check (weekday between 1 and 5),
  half text not null check (half in ('AM', 'PM')),
  status_id uuid not null references public.statuses (id),
  primary key (person_id, weekday, half)
);

create table if not exists public.settings (
  key text primary key,
  value text
);

create table if not exists public.change_log (
  id bigint generated always as identity primary key,
  actor uuid,
  table_name text,
  record_key text,
  old_value jsonb,
  new_value jsonb,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- indexes

create index if not exists assignments_date_idx
  on public.assignments (date);
create index if not exists assignments_person_date_idx
  on public.assignments (person_id, date);
create index if not exists coverage_notes_week_idx
  on public.coverage_notes (week_start);
create index if not exists call_schedule_date_idx
  on public.call_schedule (date);
create index if not exists rotations_block_idx
  on public.rotations (block_id);
create index if not exists rotations_person_idx
  on public.rotations (person_id);
create index if not exists absences_manual_week_idx
  on public.absences_manual (week_start);
create index if not exists fm3_blocks_block_idx
  on public.fm3_blocks (block_id);
create index if not exists change_log_created_at_idx
  on public.change_log (created_at desc);

-- ------------------------------------------------------- helper functions
-- SECURITY DEFINER so policy checks can read profiles without recursing
-- into profiles RLS. STABLE: result is fixed within a statement.

create or replace function public.is_editor()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles
    where id = auth.uid()
      and active
      and role in ('admin', 'editor')
  );
$$;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles
    where id = auth.uid()
      and active
      and role = 'admin'
  );
$$;

create or replace function public.can_edit_blocks()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles
    where id = auth.uid()
      and active
      and role in ('admin', 'editor', 'residency_coordinator')
  );
$$;

revoke all on function public.is_editor() from public;
revoke all on function public.is_admin() from public;
revoke all on function public.can_edit_blocks() from public;
grant execute on function public.is_editor() to anon, authenticated;
grant execute on function public.is_admin() to anon, authenticated;
grant execute on function public.can_edit_blocks() to anon, authenticated;

-- ------------------------------------------------------------- triggers

-- Stamp updated_at (and updated_by from the signed-in editor) on assignments.
create or replace function public.touch_assignments()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now();
  new.updated_by := coalesce(auth.uid(), new.updated_by);
  return new;
end;
$$;

drop trigger if exists assignments_touch on public.assignments;
create trigger assignments_touch
  before update on public.assignments
  for each row execute function public.touch_assignments();

-- Record editor changes to assignments / people / coverage_notes.
-- SECURITY DEFINER so the insert into change_log works even though
-- clients have no INSERT grant/policy on change_log.
-- Rows changed with no signed-in user (SQL editor seed/import, service
-- role) are not logged, so the initial seed does not flood the log.
create or replace function public.log_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  v_new jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  v_row jsonb := coalesce(v_new, v_old);
  v_key text;
begin
  if auth.uid() is null then
    return coalesce(new, old);
  end if;

  v_key := case tg_table_name
    when 'assignments' then
      (v_row ->> 'person_id') || '|' || (v_row ->> 'date') || '|' || (v_row ->> 'half')
    when 'coverage_notes' then
      (v_row ->> 'person_id') || '|' || (v_row ->> 'week_start')
    else
      v_row ->> 'id'
  end;

  insert into public.change_log (actor, table_name, record_key, old_value, new_value)
  values (auth.uid(), tg_table_name, v_key, v_old, v_new);

  return coalesce(new, old);
end;
$$;

drop trigger if exists assignments_log_change on public.assignments;
create trigger assignments_log_change
  after insert or update or delete on public.assignments
  for each row execute function public.log_change();

drop trigger if exists people_log_change on public.people;
create trigger people_log_change
  after insert or update or delete on public.people
  for each row execute function public.log_change();

drop trigger if exists coverage_notes_log_change on public.coverage_notes;
create trigger coverage_notes_log_change
  after insert or update or delete on public.coverage_notes
  for each row execute function public.log_change();

-- ------------------------------------------------------------------- RLS

alter table public.profiles enable row level security;
alter table public.people enable row level security;
alter table public.statuses enable row level security;
alter table public.assignments enable row level security;
alter table public.week_notes enable row level security;
alter table public.absences_manual enable row level security;
alter table public.coverage_notes enable row level security;
alter table public.rotation_blocks enable row level security;
alter table public.rotations enable row level security;
alter table public.fm3_blocks enable row level security;
alter table public.call_schedule enable row level security;
alter table public.default_patterns enable row level security;
alter table public.settings enable row level security;
alter table public.change_log enable row level security;

-- Public read: schedule data tables (anon + authenticated).
-- profiles and change_log are deliberately NOT in this list.
do $$
declare
  t text;
begin
  foreach t in array array[
    'people', 'statuses', 'assignments', 'week_notes', 'absences_manual',
    'coverage_notes', 'rotation_blocks', 'rotations', 'fm3_blocks',
    'call_schedule', 'default_patterns', 'settings'
  ]
  loop
    execute format('drop policy if exists %I on public.%I', t || '_public_select', t);
    execute format(
      'create policy %I on public.%I for select to anon, authenticated using (true)',
      t || '_public_select', t
    );
  end loop;
end;
$$;

-- Editor write: schedule data tables.
do $$
declare
  t text;
begin
  foreach t in array array[
    'assignments', 'week_notes', 'absences_manual', 'coverage_notes',
    'people', 'rotation_blocks', 'rotations', 'fm3_blocks',
    'call_schedule', 'default_patterns'
  ]
  loop
    execute format('drop policy if exists %I on public.%I', t || '_editor_insert', t);
    execute format(
      'create policy %I on public.%I for insert to authenticated '
      || 'with check (public.is_editor())',
      t || '_editor_insert', t
    );
    execute format('drop policy if exists %I on public.%I', t || '_editor_update', t);
    execute format(
      'create policy %I on public.%I for update to authenticated '
      || 'using (public.is_editor()) with check (public.is_editor())',
      t || '_editor_update', t
    );
    execute format('drop policy if exists %I on public.%I', t || '_editor_delete', t);
    execute format(
      'create policy %I on public.%I for delete to authenticated '
      || 'using (public.is_editor())',
      t || '_editor_delete', t
    );
  end loop;
end;
$$;

-- Residency Coordinators may also write Resident/Rotation Blocks.
do $$
declare
  t text;
begin
  foreach t in array array['rotation_blocks', 'rotations']
  loop
    execute format('drop policy if exists %I on public.%I', t || '_editor_insert', t);
    execute format('create policy %I on public.%I for insert to authenticated with check (public.can_edit_blocks())', t || '_editor_insert', t);
    execute format('drop policy if exists %I on public.%I', t || '_editor_update', t);
    execute format('create policy %I on public.%I for update to authenticated using (public.can_edit_blocks()) with check (public.can_edit_blocks())', t || '_editor_update', t);
    execute format('drop policy if exists %I on public.%I', t || '_editor_delete', t);
    execute format('create policy %I on public.%I for delete to authenticated using (public.can_edit_blocks())', t || '_editor_delete', t);
  end loop;
end;
$$;

-- Admin-only write: statuses, settings, profiles.
do $$
declare
  t text;
begin
  foreach t in array array['statuses', 'settings', 'profiles']
  loop
    execute format('drop policy if exists %I on public.%I', t || '_admin_insert', t);
    execute format(
      'create policy %I on public.%I for insert to authenticated '
      || 'with check (public.is_admin())',
      t || '_admin_insert', t
    );
    execute format('drop policy if exists %I on public.%I', t || '_admin_update', t);
    execute format(
      'create policy %I on public.%I for update to authenticated '
      || 'using (public.is_admin()) with check (public.is_admin())',
      t || '_admin_update', t
    );
    execute format('drop policy if exists %I on public.%I', t || '_admin_delete', t);
    execute format(
      'create policy %I on public.%I for delete to authenticated '
      || 'using (public.is_admin())',
      t || '_admin_delete', t
    );
  end loop;
end;
$$;

-- Profiles: a signed-in user reads their own row; admins read all.
-- No anon policy exists, so anon cannot read profiles at all.
drop policy if exists profiles_select_own_or_admin on public.profiles;
create policy profiles_select_own_or_admin
  on public.profiles
  for select
  to authenticated
  using (id = auth.uid() or public.is_admin());

-- Change log: editors/admins read; nobody writes from a client
-- (the log_change trigger, running as definer, is the only writer).
drop policy if exists change_log_editor_select on public.change_log;
create policy change_log_editor_select
  on public.change_log
  for select
  to authenticated
  using (public.is_editor());

-- ----------------------------------------------------------------- grants
-- Grants open the door; RLS policies above decide row access.

grant usage on schema public to anon, authenticated, service_role;

-- Service role (Edge Functions) needs explicit table grants; RLS is
-- bypassed for service_role, so these grants are the whole gate.
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;

-- Public-read tables.
grant select on
  public.people,
  public.statuses,
  public.assignments,
  public.week_notes,
  public.absences_manual,
  public.coverage_notes,
  public.rotation_blocks,
  public.rotations,
  public.fm3_blocks,
  public.call_schedule,
  public.default_patterns,
  public.settings
to anon, authenticated;

-- Authenticated write (RLS restricts to editor/admin as appropriate).
grant insert, update, delete on
  public.assignments,
  public.week_notes,
  public.absences_manual,
  public.coverage_notes,
  public.people,
  public.rotation_blocks,
  public.rotations,
  public.fm3_blocks,
  public.call_schedule,
  public.default_patterns,
  public.statuses,
  public.settings,
  public.profiles
to authenticated;

-- Profiles: authenticated may select (RLS limits to own row / admin).
grant select on public.profiles to authenticated;

-- Change log: authenticated may select (RLS limits to editors);
-- no client insert/update/delete.
grant select on public.change_log to authenticated;
revoke insert, update, delete on public.change_log from anon, authenticated;

-- Belt and braces: anon gets nothing on profiles/change_log, and the
-- PUBLIC pseudo-role gets nothing anywhere (Supabase default privileges
-- may otherwise have granted broad access when tables were created).
revoke all on public.profiles, public.change_log from anon;
revoke all on
  public.profiles,
  public.people,
  public.statuses,
  public.assignments,
  public.week_notes,
  public.absences_manual,
  public.coverage_notes,
  public.rotation_blocks,
  public.rotations,
  public.fm3_blocks,
  public.call_schedule,
  public.default_patterns,
  public.settings,
  public.change_log
from public;


-- Public-endpoint rate limiting (request-account / forgot password)
create table if not exists public.rate_limits (
  key text primary key,
  window_start timestamptz not null default now(),
  count integer not null default 1
);
alter table public.rate_limits enable row level security;
grant all on public.rate_limits to service_role;


-- Change Log tracking for rotations / blocks / manual absences
drop trigger if exists rotations_log_change on public.rotations;
create trigger rotations_log_change after insert or update or delete on public.rotations
  for each row execute function public.log_change();
drop trigger if exists rotation_blocks_log_change on public.rotation_blocks;
create trigger rotation_blocks_log_change after insert or update or delete on public.rotation_blocks
  for each row execute function public.log_change();
drop trigger if exists absences_manual_log_change on public.absences_manual;
create trigger absences_manual_log_change after insert or update or delete on public.absences_manual
  for each row execute function public.log_change();

insert into public.statuses (name, category, components, counts_in_clinic_total, is_absence, sort_order, active)
values ('Lead Resident', 'other', array['Lead Resident'], false, false, 90, true),
  ('Lead Faculty', 'other', array['Lead Faculty'], false, false, 91, true)
on conflict (name) do nothing;
