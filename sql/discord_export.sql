-- =====================================================================
-- Discord-Export für abgeschlossene Events
-- Einmal im Supabase SQL-Editor ausführen (kann gefahrlos wiederholt werden).
-- Setzt die bestehenden Tabellen public.events und public.members voraus.
--
-- Warum über die Datenbank und nicht direkt aus dem Browser?
--  * Discord erlaubt Webhook-Aufrufe aus dem Browser nicht zuverlässig (CORS).
--  * Die Webhook-Adresse ist ein Geheimnis: Wer sie kennt, kann in den Kanal
--    posten. Sie wird hier gespeichert und nie wieder vollständig ausgeliefert.
-- Gesendet wird mit der Erweiterung pg_net (bei Supabase enthalten).
-- =====================================================================

create extension if not exists pg_net;

-- ---------- Hilfsfunktion: Darf der angemeldete Account abhaken (Sophia)? ----------
create or replace function public.discord_is_checker()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (select 1 from public.members where user_id = auth.uid() and can_check);
$$;

-- ---------- Webhook-Adresse (genau eine Zeile) ----------
create table if not exists public.discord_settings (
  id          smallint primary key default 1 check (id = 1),
  webhook_url text,
  updated_at  timestamptz not null default now(),
  updated_by  uuid
);
alter table public.discord_settings enable row level security;
-- Keine Policies: Niemand liest die Tabelle direkt, nur über die Funktionen unten.
revoke all on public.discord_settings from anon, authenticated;

-- ---------- Welche Events wurden gepostet? ----------
create table if not exists public.event_posts (
  event_id    bigint primary key references public.events(id) on delete cascade,
  status      text not null default 'pending' check (status in ('pending', 'ok', 'error')),
  request_id  bigint,
  http_status int,
  error       text,
  posted_at   timestamptz not null default now(),
  posted_by   uuid
);
alter table public.event_posts enable row level security;
revoke all on public.event_posts from anon, authenticated;
grant select on public.event_posts to authenticated;
drop policy if exists event_posts_select on public.event_posts;
create policy event_posts_select on public.event_posts
  for select to authenticated using (public.discord_is_checker());

-- ---------- Webhook: Status (gekürzt), speichern, entfernen ----------
create or replace function public.discord_webhook_info()
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare
  v_url text;
  v_at  timestamptz;
begin
  if not public.discord_is_checker() then
    raise exception 'Das darf nur die Person mit Abhak-Recht.' using errcode = '42501';
  end if;
  select webhook_url, updated_at into v_url, v_at from public.discord_settings where id = 1;
  if v_url is null then
    return jsonb_build_object('configured', false);
  end if;
  return jsonb_build_object(
    'configured', true,
    'masked', regexp_replace(v_url, '^https://([^/]+)/api/webhooks/([0-9]{4})[0-9]*/.*$', '\1/api/webhooks/\2…/••••••'),
    'updated_at', v_at
  );
end;
$$;

create or replace function public.set_discord_webhook(p_url text)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_url text := nullif(btrim(p_url), '');
begin
  if not public.discord_is_checker() then
    raise exception 'Das darf nur die Person mit Abhak-Recht.' using errcode = '42501';
  end if;
  if v_url is not null and v_url !~ '^https://((ptb\.|canary\.)?discord\.com|discordapp\.com)/api/webhooks/[0-9]+/[A-Za-z0-9_-]+$' then
    raise exception 'Das ist keine gültige Discord-Webhook-Adresse.' using errcode = '22023';
  end if;
  insert into public.discord_settings (id, webhook_url, updated_at, updated_by)
  values (1, v_url, now(), auth.uid())
  on conflict (id) do update
    set webhook_url = excluded.webhook_url, updated_at = now(), updated_by = auth.uid();
end;
$$;

-- ---------- Senden (intern) ----------
create or replace function public._discord_send(p_payload jsonb)
returns bigint
language plpgsql security definer
set search_path = public
as $$
declare
  v_url  text;
  v_body jsonb;
begin
  select webhook_url into v_url from public.discord_settings where id = 1;
  if v_url is null then
    raise exception 'Es ist noch keine Webhook-Adresse hinterlegt.' using errcode = '22023';
  end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'Ungültige Nachricht.' using errcode = '22023';
  end if;
  if octet_length(p_payload::text) > 30000 then
    raise exception 'Die Nachricht ist zu groß für Discord.' using errcode = '22023';
  end if;
  -- Niemals jemanden pingen, egal was in Aufgabentexten steht
  v_body := (p_payload - 'allowed_mentions')
            || jsonb_build_object('allowed_mentions', jsonb_build_object('parse', '[]'::jsonb));
  return net.http_post(
    url := v_url || '?wait=true',
    body := v_body,
    headers := '{"Content-Type": "application/json"}'::jsonb,
    timeout_milliseconds := 10000
  );
end;
$$;
revoke execute on function public._discord_send(jsonb) from public, anon, authenticated;

-- ---------- Testnachricht ----------
create or replace function public.discord_test_webhook()
returns bigint
language plpgsql security definer
set search_path = public
as $$
begin
  if not public.discord_is_checker() then
    raise exception 'Das darf nur die Person mit Abhak-Recht.' using errcode = '42501';
  end if;
  return public._discord_send(jsonb_build_object(
    'username', 'Kalender',
    'embeds', jsonb_build_array(jsonb_build_object(
      'title', 'Testnachricht',
      'description', 'Der Webhook ist richtig eingerichtet. Hier landen künftig die Zusammenfassungen abgeschlossener Events. ✅',
      'color', 9055160,
      'timestamp', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
    ))
  ));
end;
$$;

-- ---------- Zusammenfassung eines beendeten Events posten ----------
-- Die Zusammenfassung baut die Website (js/summary.js), die Datenbank prüft
-- Rechte und ob das Event vorbei ist (höchstens 30 Tage her), und schickt sie ab.
-- Beliebig oft möglich.
create or replace function public.post_event_summary(p_event_id bigint, p_payload jsonb)
returns bigint
language plpgsql security definer
set search_path = public
as $$
declare
  v_end   date;
  v_today date := (now() at time zone 'Europe/Berlin')::date;
  v_req   bigint;
begin
  if not public.discord_is_checker() then
    raise exception 'Das darf nur die Person mit Abhak-Recht.' using errcode = '42501';
  end if;
  select end_date into v_end from public.events where id = p_event_id;
  if not found then
    raise exception 'Das Event gibt es nicht mehr.' using errcode = '22023';
  end if;
  if v_end >= v_today then
    raise exception 'Das Event läuft noch.' using errcode = '22023';
  end if;
  if v_end < v_today - 30 then
    raise exception 'Das Event ist schon länger als 30 Tage vorbei.' using errcode = '22023';
  end if;

  v_req := public._discord_send(p_payload);

  insert into public.event_posts (event_id, status, request_id, http_status, error, posted_at, posted_by)
  values (p_event_id, 'pending', v_req, null, null, now(), auth.uid())
  on conflict (event_id) do update
    set status = 'pending', request_id = excluded.request_id, http_status = null,
        error = null, posted_at = now(), posted_by = auth.uid();
  return v_req;
end;
$$;

-- ---------- Ergebnis eines Sendeversuchs abfragen ----------
-- pg_net sendet im Hintergrund. Die Website fragt hier nach, ob Discord angenommen hat.
create or replace function public.discord_request_result(p_request_id bigint)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  r        record;
  v_ok     boolean;
  v_error  text;
begin
  if not public.discord_is_checker() then
    raise exception 'Das darf nur die Person mit Abhak-Recht.' using errcode = '42501';
  end if;
  select status_code, content, timed_out, error_msg into r
  from net._http_response where id = p_request_id;
  if not found then
    return jsonb_build_object('done', false);
  end if;

  v_ok := coalesce(r.status_code between 200 and 299, false);
  if not v_ok then
    v_error := left(coalesce(
      r.error_msg,
      case when r.timed_out then 'Zeitüberschreitung' end,
      r.content,
      'Unbekannter Fehler'
    ), 500);
  end if;

  update public.event_posts
     set status = case when v_ok then 'ok' else 'error' end,
         http_status = r.status_code,
         error = v_error
   where request_id = p_request_id;

  return jsonb_build_object('done', true, 'ok', v_ok, 'status', r.status_code, 'error', v_error);
end;
$$;
