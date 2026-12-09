-- =====================================================================
-- EINMALIG: 06.12.2026 im laufenden Event nachträglich zum Ausnahmetag machen.
-- Erst ausführen, NACHDEM sql/v5_ausnahmetage.sql gelaufen ist.
--
-- Entfernt bewusst die Aufgabe(n) dieses Tages samt Haken, nachgeholter
-- Strafe und Tagesbestätigung. Andere Tage bleiben unberührt.
-- Bricht ab, wenn kein oder mehr als ein Event den 06.12. enthält.
-- =====================================================================
do $$
declare
  v_day    constant date := date '2026-12-06';
  v_ids    bigint[];
  v_id     bigint;
  n_rolls  int;
  n_checks int;
begin
  select array_agg(id order by id) into v_ids
  from public.events where v_day between start_date and end_date;

  if v_ids is null then
    raise exception 'Kein Event enthält den %.', to_char(v_day, 'DD.MM.YYYY');
  end if;
  if array_length(v_ids, 1) > 1 then
    raise exception 'Mehrere Events enthalten den % (IDs %). Bitte melden, welches gemeint ist.',
      to_char(v_day, 'DD.MM.YYYY'), v_ids;
  end if;
  v_id := v_ids[1];

  -- Würfe löschen (Haken und nachgeholte Strafen hängen daran und verschwinden mit)
  delete from public.daily_rolls where event_id = v_id and day = v_day;
  get diagnostics n_rolls = row_count;
  delete from public.event_checks where event_id = v_id and day = v_day;
  get diagnostics n_checks = row_count;

  update public.events
     set skip_days = public.normalize_skip_days(skip_days || v_day, start_date, end_date)
   where id = v_id;

  raise notice 'Event %: % ist jetzt Ausnahmetag (% Würfe und % Bestätigungen entfernt).',
    v_id, to_char(v_day, 'DD.MM.YYYY'), n_rolls, n_checks;
end $$;

-- Kontrolle: sollte genau eine Zeile mit dem 06.12. in skip_days zeigen
select id, title, start_date, end_date, skip_days
from public.events
where date '2026-12-06' = any(skip_days);
