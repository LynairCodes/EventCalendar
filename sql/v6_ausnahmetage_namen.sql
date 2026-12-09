-- =====================================================================
-- v6: Eigene Bezeichnungen für Ausnahmetage (pro Event)
-- Erst NACH sql/v5_ausnahmetage.sql ausführen. Kann gefahrlos wiederholt werden.
--   skip_label: kurzer Name in der Kalenderzelle (statt "frei"), max. 20 Zeichen
--   skip_title: Tagesbezeichnung in der Tagesansicht (statt "Ausnahmetag"), max. 60 Zeichen
--   skip_note:  optionale Beschreibung (Markdown), max. 1.000 Zeichen
-- =====================================================================

alter table public.events add column if not exists skip_label text;
alter table public.events add column if not exists skip_title text;
alter table public.events add column if not exists skip_note  text;

alter table public.events drop constraint if exists events_skip_label_check;
alter table public.events drop constraint if exists events_skip_title_check;
alter table public.events drop constraint if exists events_skip_note_check;
alter table public.events add constraint events_skip_label_check check (skip_label is null or char_length(skip_label) between 1 and 20);
alter table public.events add constraint events_skip_title_check check (skip_title is null or char_length(skip_title) between 1 and 60);
alter table public.events add constraint events_skip_note_check  check (skip_note  is null or char_length(skip_note) between 1 and 1000);

drop function if exists public.create_event(text, boolean, text, text, date, date, integer, text, jsonb, jsonb, date[]);
create or replace function public.create_event(
  p_title text, p_daily_confirm boolean, p_daily_label text, p_description text,
  p_start date, p_end date, p_tasks_per_day integer, p_dice_expr text, p_dice_ast jsonb, p_tasks jsonb,
  p_skip_days date[] default '{}',
  p_skip_label text default null, p_skip_title text default null, p_skip_note text default null)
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
  if char_length(trim(coalesce(p_skip_label, ''))) > 20 then
    raise exception 'Der Name im Kalender darf höchstens 20 Zeichen haben.';
  end if;
  if char_length(trim(coalesce(p_skip_title, ''))) > 60 then
    raise exception 'Die Tagesbezeichnung darf höchstens 60 Zeichen haben.';
  end if;
  if char_length(trim(coalesce(p_skip_note, ''))) > 1000 then
    raise exception 'Die Beschreibung der Ausnahmetage darf höchstens 1.000 Zeichen haben.';
  end if;

  insert into public.events
    (title, daily_confirm, daily_label, description, start_date, end_date, tasks_per_day, dice_expr, dice_ast, tasks_from, skip_days,
     skip_label, skip_title, skip_note, created_by)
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
    nullif(trim(coalesce(p_skip_label, '')), ''),
    nullif(trim(coalesce(p_skip_title, '')), ''),
    nullif(trim(coalesce(p_skip_note, '')), ''),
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

drop function if exists public.update_event(bigint, text, boolean, text, text, date, date, integer, text, jsonb, jsonb, date[]);
-- p_skip_days = null lässt die Ausnahmetage unverändert,
-- p_skip_label/_title/_note = null lassen die Bezeichnungen unverändert ('' löscht sie)
create or replace function public.update_event(
  p_event_id bigint, p_title text, p_daily_confirm boolean, p_daily_label text, p_description text,
  p_start date, p_end date, p_tasks_per_day integer, p_dice_expr text, p_dice_ast jsonb, p_tasks jsonb,
  p_skip_days date[] default null,
  p_skip_label text default null, p_skip_title text default null, p_skip_note text default null)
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
  if char_length(trim(coalesce(p_skip_label, ''))) > 20 then
    raise exception 'Der Name im Kalender darf höchstens 20 Zeichen haben.';
  end if;
  if char_length(trim(coalesce(p_skip_title, ''))) > 60 then
    raise exception 'Die Tagesbezeichnung darf höchstens 60 Zeichen haben.';
  end if;
  if char_length(trim(coalesce(p_skip_note, ''))) > 1000 then
    raise exception 'Die Beschreibung der Ausnahmetage darf höchstens 1.000 Zeichen haben.';
  end if;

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
      skip_label    = case when p_skip_label is null then skip_label else nullif(trim(p_skip_label), '') end,
      skip_title    = case when p_skip_title is null then skip_title else nullif(trim(p_skip_title), '') end,
      skip_note     = case when p_skip_note  is null then skip_note  else nullif(trim(p_skip_note), '')  end,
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

grant execute on function public.create_event(text, boolean, text, text, date, date, integer, text, jsonb, jsonb, date[], text, text, text) to authenticated;
grant execute on function public.update_event(bigint, text, boolean, text, text, date, date, integer, text, jsonb, jsonb, date[], text, text, text) to authenticated;

-- Supabase soll die geänderten Funktionen sofort kennen
notify pgrst, 'reload schema';
