-- Applied to Supabase on 2026-12-08. Server-only scheduler; no automatic dispatch.
alter table public.winter_service_runs add column if not exists archived_at timestamptz, add column if not exists automatically_prepared boolean not null default false;
create unique index if not exists winter_one_automatic_run_per_day on public.winter_service_runs(organization_id,tour_template_id,service_date) where automatically_prepared;
CREATE OR REPLACE FUNCTION public.personnel_assignment_guard_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_internal boolean := false;
begin
 v_internal := session_user='postgres' and auth.uid() is null and pg_trigger_depth()>=2
 and new.assignment_type='winter_tour' and exists(select 1 from public.winter_service_runs r where r.id=new.reference_id and r.organization_id=new.organization_id and r.assigned_user_id=new.user_id and r.service_date=new.assignment_date and r.automatically_prepared and r.status='planned');
 if new.status <> 'assigned' then return new; end if;
 if not v_internal and auth.uid() is null then raise exception 'assignment not authorized' using errcode='42501'; end if;
 if not v_internal and not (public.is_platform_admin() or public.is_tenant_admin(new.organization_id) or public.is_tenant_admin_delegate(new.organization_id)) then
  raise exception 'assignment not authorized' using errcode='42501';
 end if;
 perform pg_advisory_xact_lock(hashtextextended(new.organization_id::text||':'||new.user_id::text||':'||new.assignment_date::text,0));
 if not exists(select 1 from public.personnel_relationships r
  where r.organization_id=new.organization_id and r.user_id=new.user_id
  and r.effective_from<=new.assignment_date and (r.effective_until is null or r.effective_until>=new.assignment_date)) then
  raise exception 'assignment unavailable: active personnel relationship missing' using errcode='23514';
 end if;
 if exists(select 1 from public.employee_absences a
  where a.organization_id=new.organization_id and a.user_id=new.user_id and a.status='approved'
  and new.assignment_date between a.starts_on and a.ends_on)
 or exists(select 1 from public.personnel_availability_blocks b
  where b.organization_id=new.organization_id and b.user_id=new.user_id
  and b.starts_at<((new.assignment_date+1)::timestamp at time zone 'Europe/Berlin')
  and b.ends_at>(new.assignment_date::timestamp at time zone 'Europe/Berlin')) then
  raise exception 'assignment unavailable: scheduling conflict' using errcode='23514';
 end if;
 if new.reference_id is not null and exists(select 1 from public.personnel_assignments_v1 x
  where x.organization_id=new.organization_id and x.user_id=new.user_id
  and x.assignment_date=new.assignment_date and x.assignment_type=new.assignment_type
  and x.reference_id=new.reference_id and x.status='assigned' and x.id<>new.id) then
  raise exception 'assignment unavailable: duplicate reference' using errcode='23505';
 end if;
 return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.sync_winter_run_status_v1(p_run_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'auth'
AS $function$
declare
    v_run public.winter_service_runs;
    v_status text;
begin
    select *
    into v_run
    from public.winter_service_runs
    where id = p_run_id;

    if not found then
        raise exception 'Winterdienst-Tour nicht gefunden.';
    end if;

    if not (
        v_run.assigned_user_id = auth.uid()
        or exists (
            select 1
            from public.profiles p
            where p.id = auth.uid()
              and p.active is true
              and p.role = 'platform_admin'
        )
        or exists (
            select 1
            from public.organization_memberships om
            where om.organization_id = v_run.organization_id
              and om.user_id = auth.uid()
              and om.role in ('tenant_admin','admin_delegate')
        )
    ) then
        raise exception 'Keine Berechtigung für diese Winterdienst-Tour.';
    end if;

    if v_run.status='cancelled' then return 'cancelled'; end if;

    select
        case
            when count(*) > 0
             and bool_and(wse.status = 'completed')
                then 'completed'
            when bool_or(wse.status = 'active')
                then 'active'
            else 'planned'
        end
    into v_status
    from public.winter_service_executions wse
    where wse.run_id = p_run_id;

    update public.winter_service_runs
    set status = v_status
    where id = p_run_id;

    return v_status;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.dispatch_winter_service_run_v1(p_run_id uuid, p_deep_link text DEFAULT NULL::text)
 RETURNS TABLE(delivery_created boolean, recipient_email text, dispatched_at timestamp with time zone, message text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_run public.winter_service_runs%rowtype;
  v_template_name text;
  v_start_time text;
  v_recipient_name text;
  v_recipient_email text;
  v_route_text text;
  v_object_count integer := 0;
  v_outbox_id uuid := gen_random_uuid();
  v_now timestamptz := now();
  v_allowed boolean := false;
  v_action_label text;
begin
  if auth.uid() is null then
    raise exception 'Nicht angemeldet.';
  end if;

  select *
  into v_run
  from public.winter_service_runs r
  where r.id = p_run_id
  for update;

  if not found then
    raise exception 'Winterdiensttour nicht gefunden.';
  end if;

  v_allowed :=
       public.is_platform_admin()
    or public.is_admin_delegate()
    or exists (
      select 1
      from public.organization_memberships m
      where m.organization_id = v_run.organization_id
        and m.user_id = auth.uid()
        and lower(coalesce(m.role::text,'')) in (
          'tenant_admin',
          'admin_delegate'
        )
    );

  if not v_allowed then
    raise exception
      'Keine Berechtigung zum Auslösen des Winterdiensteinsatzes.';
  end if;

  if lower(coalesce(v_run.status::text,'')) in (
    'completed',
    'cancelled'
  ) then
    raise exception
      'Abgeschlossene oder abgebrochene Touren können nicht ausgelöst werden.';
  end if;

  if v_run.assigned_user_id is null then
    raise exception
      'Der Winterdiensttour ist kein verantwortlicher Mitarbeiter zugewiesen.';
  end if;

  if v_run.dispatched_at is not null then
    return query
    select
      false,
      p.email,
      v_run.dispatched_at,
      'Einsatz wurde bereits ausgelöst.'::text
    from public.profiles p
    where p.id = v_run.assigned_user_id;

    return;
  end if;

  if v_run.automatically_prepared and (
    not public.is_winter_service_qualified_v1(v_run.organization_id,v_run.assigned_user_id,v_run.service_date)
    or not exists(select 1 from public.personnel_relationships pr where pr.organization_id=v_run.organization_id and pr.user_id=v_run.assigned_user_id and pr.effective_from<=v_run.service_date and (pr.effective_until is null or pr.effective_until>=v_run.service_date))
    or exists(select 1 from public.employee_absences a where a.organization_id=v_run.organization_id and a.user_id=v_run.assigned_user_id and a.status='approved' and v_run.service_date between a.starts_on and a.ends_on)
    or exists(select 1 from public.personnel_availability_blocks b where b.organization_id=v_run.organization_id and b.user_id=v_run.assigned_user_id and b.starts_at<((v_run.service_date+1)::timestamp at time zone 'Europe/Berlin') and b.ends_at>(v_run.service_date::timestamp at time zone 'Europe/Berlin'))
  ) then raise exception 'Mitarbeiter nicht verfügbar oder nicht qualifiziert. Bitte Vertretung zuweisen.'; end if;
  if v_run.service_date < (now() at time zone 'Europe/Berlin')::date then raise exception 'Einsatztag abgelaufen. Bitte einen aktuellen Einsatz anlegen.'; end if;

  select
    p.full_name,
    p.email
  into
    v_recipient_name,
    v_recipient_email
  from public.profiles p
  join public.organization_memberships m
    on m.user_id = p.id
   and m.organization_id = v_run.organization_id
  where p.id = v_run.assigned_user_id
    and p.active is true
    and p.deleted_at is null
    and nullif(trim(p.email),'') is not null
  limit 1;

  if nullif(trim(v_recipient_email),'') is null then
    raise exception
      'Für den zugewiesenen Mitarbeiter ist keine aktive E-Mail-Adresse hinterlegt.';
  end if;

  select
    t.name,
    t.default_start_time::text
  into
    v_template_name,
    v_start_time
  from public.winter_service_tour_templates t
  where t.id = v_run.tour_template_id;

  select
    count(*)::integer,
    string_agg(
      coalesce(o.name,'Objekt'),
      ' → '
      order by e.sort_order
    )
  into
    v_object_count,
    v_route_text
  from public.winter_service_executions e
  left join public.objects o
    on o.id = e.object_id
  where e.run_id = v_run.id;

  v_action_label :=
    case lower(coalesce(v_run.service_action::text,''))
      when 'control' then 'Kontrollfahrt'
      when 'grit' then 'Streuen'
      when 'clear' then 'Räumen'
      when 'clear_and_grit' then 'Räumen + Streuen'
      else 'Winterdienst'
    end;

  insert into public.notification_outbox(
    id,
    event_type,
    source_table,
    source_id,
    organization_id,
    object_id,
    recipient_scope,
    payload,
    status,
    attempt_count,
    created_at
  )
  values(
    v_outbox_id,
    'winter_service_run.dispatched',
    'winter_service_runs',
    v_run.id,
    v_run.organization_id,
    null,
    'assigned_user',
    jsonb_build_object(
      'tour_name',
        coalesce(v_template_name,'Winterdiensttour'),
      'service_date',
        v_run.service_date,
      'start_time',
        v_start_time,
      'service_action',
        v_action_label,
      'object_count',
        coalesce(v_object_count,0),
      'assignee_name',
        coalesce(v_recipient_name,v_recipient_email),
      'route_text',
        coalesce(v_route_text,''),
      'event_at',
        v_now,
      'deep_link',
        nullif(trim(coalesce(p_deep_link,'')),''),
      'dispatch_instruction',
        'Bitte jetzt ausrücken und die Winterdiensttour durchführen.'
    ),
    'pending',
    0,
    v_now
  );

  insert into public.notification_deliveries(
    id,
    outbox_id,
    recipient_user_id,
    recipient_organization_id,
    recipient_email,
    recipient_name,
    channel,
    status,
    attempt_count,
    last_error,
    created_at,
    delivery_email,
    sandbox_mode
  )
  values(
    gen_random_uuid(),
    v_outbox_id,
    v_run.assigned_user_id,
    v_run.organization_id,
    v_recipient_email,
    v_recipient_name,
    'email',
    'pending',
    0,
    null,
    v_now,
    v_recipient_email,
    false
  );

  update public.winter_service_runs
  set
    dispatched_at = v_now,
    dispatched_by = auth.uid()
  where id = v_run.id;

  return query
  select
    true,
    v_recipient_email,
    v_now,
    'Ausrückauftrag wurde in die Versandqueue eingestellt.'::text;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.maintain_winter_service_runs_v1()
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'private'
AS $function$
declare
  d_today date := (now() at time zone 'Europe/Berlin')::date;
  t record; d date; rid uuid; assignee uuid; archived_count integer:=0; created_count integer:=0;
begin
  if not pg_try_advisory_xact_lock(684290013::bigint) then return jsonb_build_object('busy',true); end if;
  for rid in
    update public.winter_service_runs r set status='cancelled',archived_at=now()
    where r.service_date<d_today and r.status='planned' and r.dispatched_at is null and r.started_at is null and r.completed_at is null
      and not exists(select 1 from public.winter_service_executions e where e.run_id=r.id and (e.status<>'planned' or e.started_at is not null or e.completed_at is not null or e.documentation_finding_id is not null or exists(select 1 from public.winter_service_execution_media m where m.execution_id=e.id)))
    returning r.id
  loop
    update public.winter_service_executions set status='cancelled',updated_at=now() where run_id=rid and status='planned';
    archived_count:=archived_count+1;
  end loop;
  for t in select * from public.winter_service_tour_templates where active and valid_from is not null and valid_until is not null and valid_from<=d_today+3 and valid_until>=d_today
  loop
    for d in select d_today+i from generate_series(0,3) i where d_today+i between t.valid_from and t.valid_until
    loop
      if exists(select 1 from public.winter_service_runs r where r.organization_id=t.organization_id and r.tour_template_id=t.id and r.service_date=d) then continue; end if;
      if not exists(select 1 from public.winter_service_tour_stops s where s.tour_template_id=t.id and s.organization_id=t.organization_id and s.active) then continue; end if;
      assignee:=t.default_assigned_user_id;
      if assignee is not null and (not public.is_winter_service_qualified_v1(t.organization_id,assignee,d)
        or not exists(select 1 from public.personnel_relationships pr where pr.organization_id=t.organization_id and pr.user_id=assignee and pr.effective_from<=d and (pr.effective_until is null or pr.effective_until>=d))
        or not exists(select 1 from public.profiles p where p.id=assignee and p.deleted_at is null)
        or exists(select 1 from public.employee_absences a where a.organization_id=t.organization_id and a.user_id=assignee and a.status='approved' and d between a.starts_on and a.ends_on)
        or exists(select 1 from public.personnel_availability_blocks b where b.organization_id=t.organization_id and b.user_id=assignee and (d::timestamp at time zone 'Europe/Berlin')<b.ends_at and ((d+1)::timestamp at time zone 'Europe/Berlin')>b.starts_at)) then assignee:=null; end if;
      rid:=gen_random_uuid();
      insert into public.winter_service_runs(id,organization_id,tour_template_id,service_date,status,planned_start_time,assigned_user_id,service_action,fallback_user_ids,automatically_prepared,created_by)
      values(rid,t.organization_id,t.id,d,'planned',t.default_start_time,assignee,t.default_service_action,coalesce(t.default_fallback_user_ids,'{}'::uuid[]),true,t.created_by)
      on conflict (organization_id,tour_template_id,service_date) where automatically_prepared do nothing;
      if not found then continue; end if;
      insert into public.winter_service_executions(organization_id,run_id,object_id,scope_id,sop_version_id,sort_order,status,assigned_user_id,service_action,created_by)
      select t.organization_id,rid,s.object_id,sc.id,sc.sop_version_id,s.sort_order,'planned',assignee,t.default_service_action,t.created_by
      from public.winter_service_tour_stops s
      left join lateral (select w.id,w.sop_version_id from public.winter_service_object_scopes w where w.organization_id=t.organization_id and w.object_id=s.object_id and w.active and (w.valid_from is null or w.valid_from<=d) and (w.valid_until is null or w.valid_until>=d) order by w.valid_from desc nulls last,w.created_at desc limit 1) sc on true
      where s.tour_template_id=t.id and s.organization_id=t.organization_id and s.active;
      created_count:=created_count+1;
    end loop;
  end loop;
  return jsonb_build_object('archived',archived_count,'created',created_count,'local_date',d_today);
end; $function$
;

revoke all on function private.maintain_winter_service_runs_v1() from public, anon, authenticated;
select cron.schedule('winter-service-maintenance-v1','1,16,31,46 * * * *','select private.maintain_winter_service_runs_v1();');
