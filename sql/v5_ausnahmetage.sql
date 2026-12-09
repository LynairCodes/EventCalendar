-- =====================================================================
-- v5: Ausnahmetage und bis zu 5 Aufgaben pro Tag
-- Einmal im Supabase SQL-Editor ausführen (kann gefahrlos wiederholt werden).
--
-- Ausnahmetage gehören zum Event, aber an ihnen gibt es
--   * keine Tagesaufgabe (weder von Hand noch automatisch gewürfelt),
--   * keine Tagesbestätigung,
--   * und damit auch keine Strafe.
-- Fristen anderer Tage ändern sich nicht: Die Aufgabe vom Vortag eines
-- Ausnahmetags wird wie immer am Ausnahmetag um 15 Uhr zur Strafe.
--
-- Regeln beim Bearbeiten:
--   * Ein Tag kann nur Ausnahmetag werden, solange für ihn weder gewürfelt
--     noch bestätigt wurde (sonst gingen Daten verloren).
--   * Ein vergangener Ausnahmetag (Frist vorbei) bleibt Ausnahmetag, damit
--     nicht nachträglich Strafen entstehen.
-- =====================================================================

-- ---------- Spalte ----------
alter table public.events add column if not exists skip_days date[] not null default '{}';

-- ---------- Bis zu 5 Aufgaben pro Tag ----------
do $$
declare c record;
begin
  for c in
    select conname, conrelid::regclass as tbl
    from pg_constraint
    where connamespace = 'public'::regnamespace and contype = 'c'
      and ((conrelid = 'public.events'::regclass and pg_get_constraintdef(oid) like '%tasks_per_day >= 0%')
        or (conrelid = 'public.daily_rolls'::regclass and pg_get_constraintdef(oid) like '%slot >= 1%'))
  loop
    execute format('alter table %s drop constraint %I', c.tbl, c.conname);
  end loop;
end $$;
alter table public.events add constraint events_tasks_per_day_check check (tasks_per_day between 0 and 5);
alter table public.daily_rolls add constraint daily_rolls_slot_check check (slot between 1 and 5);

create or replace function public.validate_event_input(p_title text, p_start date, p_end date, p_tasks_per_day integer, p_dice_ast jsonb, p_tasks jsonb)
 returns void
 language plpgsql
 set search_path to ''
as $function$
declare
  v_range   int[];
  v_task    jsonb;
  v_nums    int[];
  v_covered int[] := '{}';
  v_cd      int;
  k         int;
begin
  if p_title is null or char_length(trim(p_title)) not between 1 and 100 then
    raise exception 'Der Titel muss 1 bis 100 Zeichen haben.';
  end if;
  if p_start is null or p_end is null or p_end < p_start then
    raise exception 'Das Enddatum liegt vor dem Startdatum.';
  end if;
  if p_end - p_start > 366 then
    raise exception 'Ein Event darf höchstens ein Jahr dauern.';
  end if;
  if p_tasks_per_day is null or p_tasks_per_day not between 0 and 5 then
    raise exception 'Pro Tag sind 0 bis 5 Aufgaben möglich.';
  end if;

  if p_tasks_per_day = 0 then
    return;
  end if;

  if p_dice_ast is null then
    raise exception 'Für Tagesaufgaben wird eine Würfelformel gebraucht.';
  end if;
  v_range := public.dice_range(p_dice_ast);
  if v_range[2] - v_range[1] > 500 then
    raise exception 'Die Formel hat zu viele mögliche Ergebnisse (höchstens 501).';
  end if;
  if jsonb_typeof(p_tasks) is distinct from 'array'
     or jsonb_array_length(p_tasks) not between 1 and 501 then
    raise exception 'Bitte mindestens eine Aufgabe hinterlegen.';
  end if;

  for v_task in select tk from jsonb_array_elements(p_tasks) as e(tk) loop
    if coalesce(char_length(trim(v_task->>'text')), 0) not between 1 and 300 then
      raise exception 'Jede Aufgabe braucht einen Text (höchstens 300 Zeichen).';
    end if;
    if jsonb_typeof(v_task->'numbers') is distinct from 'array' then
      raise exception 'Jede Aufgabe braucht mindestens eine Zahl.';
    end if;
    select array_agg(num::int) into v_nums
    from jsonb_array_elements_text(v_task->'numbers') as n(num);
    if v_nums is null then
      raise exception 'Die Aufgabe "%" hat keine Zahlen.', v_task->>'text';
    end if;
    v_cd := nullif(v_task->>'cooldown_days', '')::int;
    if v_cd is not null then
      if v_cd not between 1 and 365 then
        raise exception 'Ein Cooldown muss zwischen 1 und 365 Tagen liegen.';
      end if;
      if coalesce(char_length(trim(v_task->>'alt_text')), 0) not between 1 and 300 then
        raise exception 'Für die Aufgabe "%" mit Cooldown fehlt die Alternative.', v_task->>'text';
      end if;
    end if;
    if v_nums && v_covered then
      raise exception 'Eine Zahl ist mehreren Aufgaben zugeordnet.';
    end if;
    v_covered := v_covered || v_nums;
  end loop;

  for k in v_range[1]..v_range[2] loop
    if not (k = any(v_covered)) then
      raise exception 'Für das Würfelergebnis % ist keine Aufgabe hinterlegt.', k;
    end if;
  end loop;
  if exists (select 1 from unnest(v_covered) as c(val) where val < v_range[1] or val > v_range[2]) then
    raise exception 'Eine Aufgabe enthält eine Zahl, die nie gewürfelt werden kann.';
  end if;
end;
$function$;

-- ---------- Hilfsfunktionen ----------
-- Ausnahmetage aufräumen: nur Tage im Zeitraum, ohne Doppelte, sortiert
create or replace function public.normalize_skip_days(p_days date[], p_start date, p_end date)
 returns date[]
 language sql
 immutable
 set search_path to ''
as $function$
  select coalesce(array_agg(distinct d order by d), '{}')
  from unnest(coalesce(p_days, '{}'::date[])) as u(d)
  where d between p_start and p_end;
$function$;

-- ---------- Würfeln: nie an Ausnahmetagen ----------
create or replace function public.insert_roll(p_event_id bigint, p_day date, p_slot integer, p_by uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_ast  jsonb;
  v_skip boolean;
  v_roll jsonb;
  v_res  int;
  v_task public.event_tasks;
  v_text text;
  v_alt  boolean := false;
begin
  select dice_ast, p_day = any(skip_days) into v_ast, v_skip
  from public.events where id = p_event_id;
  if v_ast is null or v_skip then
    return;
  end if;
  v_roll := public.dice_roll(v_ast);
  v_res  := (v_roll->>'v')::int;

  select * into v_task
  from public.event_tasks
  where event_id = p_event_id and v_res = any(numbers)
  order by id
  limit 1;

  v_text := coalesce(v_task.text, 'Keine Aufgabe hinterlegt');

  -- Cooldown: kam dieselbe Aufgabe in den letzten X Tagen schon dran?
  -- (auch ein früherer Wurf am selben Tag zählt)
  if v_task.cooldown_days is not null and exists (
    select 1 from public.daily_rolls r
    where r.event_id = p_event_id
      and not r.alt_used
      and coalesce(r.base_text, r.task_text) = v_task.text
      and r.day > p_day - v_task.cooldown_days
      and r.day <= p_day
      and not (r.day = p_day and r.slot >= p_slot)
  ) then
    v_text := v_task.alt_text;
    v_alt  := true;
  end if;

  insert into public.daily_rolls
    (event_id, day, slot, result, detail, task_id, task_text, base_text, alt_used, rolled_by)
  values (
    p_event_id, p_day, p_slot, v_res,
    (v_roll->>'d') || ' = ' || v_res,
    v_task.id,
    v_text,
    v_task.text,
    v_alt,
    p_by
  )
  on conflict do nothing;
end;
$function$;

create or replace function public.roll_tasks(p_event_id bigint, p_day date)
 returns setof public.daily_rolls
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_event public.events;
  i       int;
begin
  select * into v_event from public.events where id = p_event_id;
  if not found then
    raise exception 'Event nicht gefunden.';
  end if;

  if public.can_check() then
    -- Sophia: nur innerhalb der Frist
    if not public.task_open(p_day) then
      raise exception 'Würfeln ist am Tag selbst und am Folgetag bis 15 Uhr möglich.';
    end if;
  elsif public.can_create_events() and v_event.created_by = auth.uid() then
    -- Petra: eigene Events, ohne zeitliche Beschränkung,
    -- aber nur, wenn Sophia es in den Einstellungen freigegeben hat
    if not coalesce((select creator_can_roll from public.app_settings where id = 1), false) then
      raise exception 'Das Würfeln ist für dich gerade nicht freigegeben.';
    end if;
  else
    raise exception 'Keine Berechtigung zum Würfeln.';
  end if;

  if v_event.tasks_per_day = 0 then
    raise exception 'Dieses Event hat keine Tagesaufgaben.';
  end if;
  if p_day < v_event.start_date or p_day > v_event.end_date then
    raise exception 'Dieser Tag gehört nicht zum Event.';
  end if;
  if p_day = any(v_event.skip_days) then
    raise exception 'Das ist ein Ausnahmetag, an dem gibt es keine Aufgabe.';
  end if;

  -- Nur fehlende Würfe ergänzen, vorhandene bleiben unverändert
  for i in 1..v_event.tasks_per_day loop
    perform public.insert_roll(p_event_id, p_day, i, auth.uid());
  end loop;

  return query
    select * from public.daily_rolls
    where event_id = p_event_id and day = p_day
    order by slot;
end;
$function$;

create or replace function public.settle_missed_rolls()
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  r record;
  d date;
  i int;
begin
  for r in
    select id, start_date, end_date, tasks_per_day, tasks_from, skip_days
    from public.events
    where tasks_per_day > 0 and tasks_from is not null
      and public.task_deadline(greatest(start_date, tasks_from)) <= now()
  loop
    d := greatest(r.start_date, r.tasks_from);
    while d <= r.end_date and public.task_deadline(d) <= now() loop
      if not (d = any(r.skip_days)) then
        for i in 1..r.tasks_per_day loop
          if not exists (
            select 1 from public.daily_rolls
            where event_id = r.id and day = d and slot = i
          ) then
            perform public.insert_roll(r.id, d, i, null);
          end if;
        end loop;
      end if;
      d := d + 1;
    end loop;
  end loop;
end;
$function$;

-- ---------- Bestätigen: nie an Ausnahmetagen ----------
drop policy if exists "tag bestaetigen" on public.event_checks;
create policy "tag bestaetigen" on public.event_checks
  for insert
  with check (
    public.can_check()
    and checked_by = auth.uid()
    and day = public.app_today() - 1
    and exists (
      select 1 from public.events e
      where e.id = event_checks.event_id
        and e.daily_confirm
        and event_checks.day between e.start_date and e.end_date
        and not (event_checks.day = any(e.skip_days))
    )
  );

-- ---------- Event anlegen / bearbeiten mit Ausnahmetagen ----------
drop function if exists public.create_event(text, boolean, text, text, date, date, integer, text, jsonb, jsonb);
create or replace function public.create_event(
  p_title text, p_daily_confirm boolean, p_daily_label text, p_description text,
  p_start date, p_end date, p_tasks_per_day integer, p_dice_expr text, p_dice_ast jsonb, p_tasks jsonb,
  p_skip_days date[] default '{}')
 returns bigint
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_id bigint;
begin
  if not public.can_create_events() then
    raise exception 'Keine Berechtigung, Events anzulegen.';
  end if;
  if char_length(coalesce(p_daily_label, '')) > 150 then
    raise exception 'Die Tagesbeschreibung darf höchstens 150 Zeichen haben.';
  end if;
  if char_length(coalesce(p_description, '')) > 10000 then
    raise exception 'Die Beschreibung darf höchstens 10.000 Zeichen haben.';
  end if;
  perform public.validate_event_input(p_title, p_start, p_end, p_tasks_per_day, p_dice_ast, p_tasks);

  insert into public.events
    (title, daily_confirm, daily_label, description, start_date, end_date, tasks_per_day, dice_expr, dice_ast, tasks_from, skip_days, created_by)
  values (
    trim(p_title),
    coalesce(p_daily_confirm, false),
    nullif(trim(coalesce(p_daily_label, '')), ''),
    nullif(trim(coalesce(p_description, '')), ''),
    p_start, p_end, p_tasks_per_day,
    case when p_tasks_per_day > 0 then p_dice_expr end,
    case when p_tasks_per_day > 0 then p_dice_ast end,
    public.app_today(),
    public.normalize_skip_days(p_skip_days, p_start, p_end),
    auth.uid()
  )
  returning id into v_id;

  if p_tasks_per_day > 0 then
    insert into public.event_tasks (event_id, text, numbers, cooldown_days, alt_text)
    select v_id,
           trim(tk->>'text'),
           array(select num::int from jsonb_array_elements_text(tk->'numbers') as n(num)),
           nullif(tk->>'cooldown_days', '')::int,
           case when nullif(tk->>'cooldown_days', '') is not null
                then trim(tk->>'alt_text') end
    from jsonb_array_elements(p_tasks) as e(tk);
  end if;

  return v_id;
end;
$function$;

drop function if exists public.update_event(bigint, text, boolean, text, text, date, date, integer, text, jsonb, jsonb);
-- p_skip_days = null lässt die Ausnahmetage unverändert
create or replace function public.update_event(
  p_event_id bigint, p_title text, p_daily_confirm boolean, p_daily_label text, p_description text,
  p_start date, p_end date, p_tasks_per_day integer, p_dice_expr text, p_dice_ast jsonb, p_tasks jsonb,
  p_skip_days date[] default null)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_old_tpd  int;
  v_old_skip date[];
  v_skip     date[];
  v_bad      date;
begin
  if not public.can_create_events() then
    raise exception 'Keine Berechtigung, Events zu bearbeiten.';
  end if;
  select tasks_per_day, skip_days into v_old_tpd, v_old_skip
  from public.events where id = p_event_id and created_by = auth.uid();
  if not found then
    raise exception 'Event nicht gefunden oder nicht von dir angelegt.';
  end if;
  if char_length(coalesce(p_daily_label, '')) > 150 then
    raise exception 'Die Tagesbeschreibung darf höchstens 150 Zeichen haben.';
  end if;
  if char_length(coalesce(p_description, '')) > 10000 then
    raise exception 'Die Beschreibung darf höchstens 10.000 Zeichen haben.';
  end if;
  perform public.validate_event_input(p_title, p_start, p_end, p_tasks_per_day, p_dice_ast, p_tasks);

  v_skip := public.normalize_skip_days(coalesce(p_skip_days, v_old_skip), p_start, p_end);

  -- Neue Ausnahmetage nur für Tage ohne Wurf und ohne Bestätigung
  select min(d) into v_bad
  from unnest(v_skip) as u(d)
  where not (d = any(v_old_skip))
    and (exists (select 1 from public.daily_rolls r where r.event_id = p_event_id and r.day = d)
      or exists (select 1 from public.event_checks c where c.event_id = p_event_id and c.day = d));
  if v_bad is not null then
    raise exception 'Für den % wurde schon gewürfelt oder bestätigt. Dieser Tag kann kein Ausnahmetag mehr werden.',
      to_char(v_bad, 'DD.MM.YYYY');
  end if;

  -- Vergangene Ausnahmetage bleiben, sonst entstünden nachträglich Strafen
  select min(d) into v_bad
  from unnest(v_old_skip) as u(d)
  where d between p_start and p_end
    and not (d = any(v_skip))
    and public.task_deadline(d) <= now();
  if v_bad is not null then
    raise exception 'Der % ist schon vorbei und bleibt ein Ausnahmetag.', to_char(v_bad, 'DD.MM.YYYY');
  end if;

  delete from public.event_checks
  where event_id = p_event_id and (day < p_start or day > p_end);
  delete from public.daily_rolls
  where event_id = p_event_id and (day < p_start or day > p_end);

  update public.events
  set title         = trim(p_title),
      daily_confirm = coalesce(p_daily_confirm, false),
      daily_label   = nullif(trim(coalesce(p_daily_label, '')), ''),
      description   = nullif(trim(coalesce(p_description, '')), ''),
      start_date    = p_start,
      end_date      = p_end,
      tasks_per_day = p_tasks_per_day,
      dice_expr     = case when p_tasks_per_day > 0 then p_dice_expr end,
      dice_ast      = case when p_tasks_per_day > 0 then p_dice_ast end,
      skip_days     = v_skip,
      -- Mehr Aufgaben pro Tag: keine rückwirkenden Strafen
      tasks_from    = case when p_tasks_per_day > v_old_tpd then public.app_today()
                           else coalesce(tasks_from, public.app_today()) end
  where id = p_event_id;

  delete from public.event_tasks where event_id = p_event_id;
  if p_tasks_per_day > 0 then
    insert into public.event_tasks (event_id, text, numbers, cooldown_days, alt_text)
    select p_event_id,
           trim(tk->>'text'),
           array(select num::int from jsonb_array_elements_text(tk->'numbers') as n(num)),
           nullif(tk->>'cooldown_days', '')::int,
           case when nullif(tk->>'cooldown_days', '') is not null
                then trim(tk->>'alt_text') end
    from jsonb_array_elements(p_tasks) as e(tk);
  end if;
end;
$function$;

grant execute on function public.create_event(text, boolean, text, text, date, date, integer, text, jsonb, jsonb, date[]) to authenticated;
grant execute on function public.update_event(bigint, text, boolean, text, text, date, date, integer, text, jsonb, jsonb, date[]) to authenticated;

-- Supabase soll die geänderten Funktionen sofort kennen
notify pgrst, 'reload schema';
