-- =====================================================================
-- v9: Würfeltest – Probewürfe mit dem echten Server-Würfel
-- Einmal im Supabase SQL-Editor ausführen (kann gefahrlos wiederholt werden).
--
-- dice_test(event, anzahl) würfelt mit GENAU der Funktion (dice_roll) und der
-- gespeicherten Formel, mit denen auch die echten Tagesaufgaben gewürfelt
-- werden. Die Probewürfe werden nirgends gespeichert und ändern nichts.
--
-- Last: höchstens 10.000 Würfe pro Aufruf und höchstens 100.000 einzelne
-- Würfel insgesamt (bis "10d6" volle 10.000 Würfe, bei "50d6" 2.000).
-- Gemessen: 10.000 Würfe "2d6" brauchen rund 35 ms, die Antwort ~150 KB.
-- =====================================================================

-- Mitglied? (auch in v8 enthalten, hier nochmal, falls v8 fehlt)
create or replace function public.is_member()
 returns boolean
 language sql
 stable
 security definer
 set search_path to ''
as $function$
  select exists (select 1 from public.members where user_id = auth.uid());
$function$;

-- Wie viele einzelne Würfel stecken in einem Wurf der Formel?
create or replace function public.dice_cost(ast jsonb, depth integer default 0)
 returns integer
 language plpgsql
 immutable
 set search_path to ''
as $function$
declare
  t text := ast->>'t';
  x jsonb;
  s int := 0;
begin
  if depth > 30 then
    raise exception 'Die Würfelformel ist zu tief verschachtelt.';
  end if;
  if t = 'num' then
    return 0;
  elsif t = 'dice' then
    return coalesce((ast->>'n')::int, 0);
  elsif t in ('add', 'sub') then
    return public.dice_cost(ast->'a', depth + 1) + public.dice_cost(ast->'b', depth + 1);
  elsif t in ('max', 'min') then
    for x in select v from jsonb_array_elements(ast->'args') as e(v) loop
      s := s + public.dice_cost(x, depth + 1);
    end loop;
    return s;
  end if;
  return 0;
end;
$function$;

create or replace function public.dice_test(p_event_id bigint, p_count integer default 1000)
 returns jsonb
 language plpgsql
 volatile
 security definer
 set search_path to ''
as $function$
declare
  v_ast   jsonb;
  v_expr  text;
  v_cost  int;
  v_max   int;
  v_n     int;
  v_vals  int[];
  v_det   text[];
  v_t0    timestamptz := clock_timestamp();
begin
  if not public.is_member() then
    raise exception 'Der Würfeltest ist nur für angemeldete Mitglieder.' using errcode = '42501';
  end if;
  select dice_ast, dice_expr into v_ast, v_expr from public.events where id = p_event_id;
  if not found then
    raise exception 'Event nicht gefunden.';
  end if;
  if v_ast is null then
    raise exception 'Dieses Event hat keine Würfelformel.';
  end if;

  -- Kostenbremse: höchstens 10.000 Würfe und höchstens 100.000 einzelne Würfel
  v_cost := greatest(1, public.dice_cost(v_ast));
  v_max  := least(10000, greatest(100, 100000 / v_cost));
  v_n    := least(greatest(coalesce(p_count, 1000), 1), v_max);

  select array_agg((x->>'v')::int order by g), array_agg(x->>'d' order by g)
    into v_vals, v_det
  from (select g, public.dice_roll(v_ast) as x from generate_series(1, v_n) as g) as s;

  return jsonb_build_object(
    'expr', v_expr,
    'requested', p_count,
    'count', v_n,
    'max', v_max,
    'ms', round(extract(epoch from clock_timestamp() - v_t0) * 1000),
    'values', to_jsonb(v_vals),
    'details', to_jsonb(v_det)
  );
end;
$function$;

revoke execute on function public.dice_test(bigint, integer) from public, anon;
grant execute on function public.dice_test(bigint, integer) to authenticated;

notify pgrst, 'reload schema';
