-- Wochenverfügbarkeit für Mitarbeitende und Minijobber.
-- Additiv: keine Änderung an Urlaubs-/Abwesenheitsdaten oder bestehenden Einsatzdatensätzen.

create table if not exists public.employee_weekly_availability (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  availability_date date not null,
  availability_status text not null
    check (availability_status in ('available','unavailable','not_reported')),
  created_by uuid not null default auth.uid() references auth.users(id),
  updated_at timestamptz not null default now(),
  primary key (organization_id, user_id, availability_date)
);

alter table public.employee_weekly_availability enable row level security;

grant select, insert, update on public.employee_weekly_availability to authenticated;

drop policy if exists employee_weekly_availability_read_v1 on public.employee_weekly_availability;
create policy employee_weekly_availability_read_v1
  on public.employee_weekly_availability for select to authenticated
  using (
    user_id = (select auth.uid())
    or public.can_manage_hr_v1(organization_id)
  );

drop policy if exists employee_weekly_availability_insert_v1 on public.employee_weekly_availability;
create policy employee_weekly_availability_insert_v1
  on public.employee_weekly_availability for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and created_by = (select auth.uid())
    and public.employee_relationship_is_active_v1(organization_id, user_id, 'employee')
  );

drop policy if exists employee_weekly_availability_update_v1 on public.employee_weekly_availability;
create policy employee_weekly_availability_update_v1
  on public.employee_weekly_availability for update to authenticated
  using (
    user_id = (select auth.uid())
    and public.employee_relationship_is_active_v1(organization_id, user_id, 'employee')
  )
  with check (
    user_id = (select auth.uid())
    and created_by = (select auth.uid())
    and public.employee_relationship_is_active_v1(organization_id, user_id, 'employee')
  );

comment on table public.employee_weekly_availability is
  'Tagesbezogene Verfügbarkeitsmeldung; keine Abwesenheitsart oder Gesundheitsangaben.';

create or replace function public.personnel_available_on_v2(p_org uuid, p_user uuid, p_day date)
returns boolean
language sql
stable
set search_path = ''
as $function$
  select not (
    exists (
      select 1
      from public.employee_absences a
      where a.organization_id = p_org
        and a.user_id = p_user
        and a.status = 'approved'
        and p_day between a.starts_on and a.ends_on
    )
    or exists (
      select 1
      from public.personnel_availability_blocks b
      where b.organization_id = p_org
        and b.user_id = p_user
        and (p_day::timestamp at time zone 'Europe/Berlin') < b.ends_at
        and ((p_day + 1)::timestamp at time zone 'Europe/Berlin') > b.starts_at
    )
    or exists (
      select 1
      from public.employee_weekly_availability a
      where a.organization_id = p_org
        and a.user_id = p_user
        and a.availability_date = p_day
        and a.availability_status = 'unavailable'
    )
  );
$function$;

create or replace function public.personnel_week_capacity_status_v2(p_org uuid, p_monday date)
returns table(user_id uuid, day date, availability text, planned_hours numeric, assignment_count integer)
language plpgsql
stable
security definer
set search_path = ''
as $function$
begin
  if auth.uid() is null or not public.can_manage_resource_planning_v1(p_org) then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  if p_monday is null or extract(isodow from p_monday) <> 1 then
    raise exception 'start date must be Monday';
  end if;

  return query
  with days as (
    select (p_monday + n)::date as d from generate_series(0, 6) n
  ),
  staff as (
    select distinct c.user_id
    from public.resource_capacity_profiles c
    where c.organization_id = p_org and c.active = true
  )
  select
    s.user_id,
    d.d,
    case
      when not exists (
        select 1 from public.personnel_relationships r
        where r.organization_id = p_org and r.user_id = s.user_id
          and r.effective_from <= d.d
          and (r.effective_until is null or r.effective_until >= d.d)
      ) then 'not_configured'
      when exists (
        select 1 from public.employee_absences a
        where a.organization_id = p_org and a.user_id = s.user_id
          and a.status = 'approved' and d.d between a.starts_on and a.ends_on
      ) then 'unavailable'
      when exists (
        select 1 from public.personnel_availability_blocks b
        where b.organization_id = p_org and b.user_id = s.user_id
          and b.starts_at < ((d.d + 1)::timestamp at time zone 'Europe/Berlin')
          and b.ends_at > (d.d::timestamp at time zone 'Europe/Berlin')
      ) then 'unavailable'
      when exists (
        select 1 from public.employee_weekly_availability a
        where a.organization_id = p_org and a.user_id = s.user_id
          and a.availability_date = d.d and a.availability_status = 'unavailable'
      ) then 'unavailable'
      when exists (
        select 1 from public.employee_weekly_availability a
        where a.organization_id = p_org and a.user_id = s.user_id
          and a.availability_date = d.d and a.availability_status = 'available'
      ) then 'available'
      when exists (
        select 1 from public.employee_weekly_availability a
        where a.organization_id = p_org and a.user_id = s.user_id
          and a.availability_date = d.d and a.availability_status = 'not_reported'
      ) then 'not_configured'
      when not exists (
        select 1 from public.employee_work_patterns w
        where w.organization_id = p_org and w.user_id = s.user_id
          and w.weekday = extract(isodow from d.d)::integer
          and w.valid_from <= d.d and (w.valid_until is null or w.valid_until >= d.d)
      ) then 'not_configured'
      when exists (
        select 1 from public.employee_work_patterns w
        where w.organization_id = p_org and w.user_id = s.user_id
          and w.weekday = extract(isodow from d.d)::integer
          and w.valid_from <= d.d and (w.valid_until is null or w.valid_until >= d.d)
          and w.planned_hours = 0
      ) then 'unavailable'
      else 'available'
    end,
    (
      select max(w.planned_hours) from public.employee_work_patterns w
      where w.organization_id = p_org and w.user_id = s.user_id
        and w.weekday = extract(isodow from d.d)::integer
        and w.valid_from <= d.d and (w.valid_until is null or w.valid_until >= d.d)
    ),
    (
      select count(*)::integer from public.personnel_assignments_v1 a
      where a.organization_id = p_org and a.user_id = s.user_id
        and a.assignment_date = d.d and a.status = 'assigned'
    )
  from staff s cross join days d;
end;
$function$;

revoke all on function public.personnel_week_capacity_status_v2(uuid, date) from public, anon;
grant execute on function public.personnel_week_capacity_status_v2(uuid, date) to authenticated;
