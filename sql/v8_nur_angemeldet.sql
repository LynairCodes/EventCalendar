-- =====================================================================
-- v8: Events und alles, was dazugehört, nur noch für angemeldete Mitglieder
-- Einmal im Supabase SQL-Editor ausführen (kann gefahrlos wiederholt werden).
--
-- Vorher durfte jeder (auch ohne Anmeldung) Events, Aufgaben, Würfe, Haken,
-- Bestätigungen und offene Strafen lesen. Der Supabase-Schlüssel steht
-- öffentlich im Code, darum reicht es nicht, das nur auf der Website zu
-- verstecken: Die Datenbank selbst gibt jetzt nur noch Mitgliedern
-- (Einträge in public.members) etwas heraus.
-- =====================================================================

-- Ist der angemeldete Account ein Mitglied (Petra oder Sophia)?
create or replace function public.is_member()
 returns boolean
 language sql
 stable
 security definer
 set search_path to ''
as $function$
  select exists (select 1 from public.members where user_id = auth.uid());
$function$;

-- ---------- Leserechte nur für Mitglieder ----------
drop policy if exists "events lesen" on public.events;
create policy "events lesen" on public.events
  for select to authenticated using (public.is_member());

drop policy if exists "aufgaben lesen" on public.event_tasks;
create policy "aufgaben lesen" on public.event_tasks
  for select to authenticated using (public.is_member());

drop policy if exists "wuerfe lesen" on public.daily_rolls;
create policy "wuerfe lesen" on public.daily_rolls
  for select to authenticated using (public.is_member());

drop policy if exists "bestaetigung lesen" on public.event_checks;
create policy "bestaetigung lesen" on public.event_checks
  for select to authenticated using (public.is_member());

drop policy if exists "aufgabenhaken lesen" on public.task_checks;
create policy "aufgabenhaken lesen" on public.task_checks
  for select to authenticated using (public.is_member());

drop policy if exists "strafen lesen" on public.penalty_checks;
create policy "strafen lesen" on public.penalty_checks
  for select to authenticated using (public.is_member());

drop policy if exists "einstellungen lesen" on public.app_settings;
create policy "einstellungen lesen" on public.app_settings
  for select to authenticated using (public.is_member());

-- Die Sicht "open_penalties" lief bisher mit den Rechten ihres Besitzers und
-- umging damit die Regeln oben. Jetzt gelten die Rechte dessen, der fragt.
alter view public.open_penalties set (security_invoker = true);

-- Ohne Anmeldung überhaupt kein Lesezugriff mehr auf diese Tabellen
revoke select on public.events, public.event_tasks, public.daily_rolls, public.event_checks,
  public.task_checks, public.penalty_checks, public.app_settings, public.open_penalties
  from anon;

-- Supabase soll die Änderungen sofort kennen
notify pgrst, 'reload schema';
