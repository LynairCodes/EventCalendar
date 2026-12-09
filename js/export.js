// Einstellungsseite: Discord-Webhook verwalten und abgeschlossene Events
// als Zusammenfassung posten oder als Markdown exportieren.
// Nur für die Person mit Abhak-Recht (can_check). Die Datenbank prüft das selbst.
import { sb, state, today, yesterday, deadlinePassed } from './state.js';
import { computeSummary, buildEmbed, buildMarkdown, embedLength } from './summary.js';
import { renderMarkdown } from './markdown.js';
import { $, h, color, shiftYmd, fmtDate, fmtStamp, friendlyError, setStatus } from './util.js';

const EVENT_COLS = 'id, title, daily_confirm, daily_label, description, start_date, end_date, tasks_per_day, dice_expr, skip_days, skip_label, skip_title, skip_note, created_by';
const PENDING_STALE_MS = 10 * 60 * 1000;
export const POST_WINDOW_DAYS = 30; // muss zu post_event_summary in sql/discord_export.sql passen

let events = [];          // beendete Events der letzten 30 Tage, neueste zuerst
const posts = new Map();  // event_id -> Zeile aus event_posts
const cache = new Map();  // event_id -> { summary, payload, markdown }
let webhookReady = false;
let busy = false;
const openPreviews = new Set();

const siteUrl = () => new URL('index.html', location.href).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errText = (error) => friendlyError(error) || 'Unbekannter Fehler';

// ---------- Webhook ----------
async function loadWebhook() {
  const { data, error } = await sb.rpc('discord_webhook_info');
  const stateEl = $('webhook-state');
  if (error) {
    webhookReady = false;
    stateEl.textContent = /discord_webhook_info|schema cache|does not exist/i.test(error.message)
      ? 'Die Datenbank kennt den Discord-Export noch nicht. Bitte einmal sql/discord_export.sql im Supabase SQL-Editor ausführen.'
      : 'Webhook-Status konnte nicht geladen werden: ' + errText(error);
    stateEl.className = 'error';
    return;
  }
  webhookReady = !!data.configured;
  stateEl.className = 'hint';
  stateEl.replaceChildren(...(webhookReady
    ? [h('span', { class: 'dot on', 'aria-hidden': 'true' }), ' Hinterlegt: ', h('code', { text: data.masked }),
      data.updated_at ? ` (seit ${fmtStamp(data.updated_at)})` : '']
    : [h('span', { class: 'dot', 'aria-hidden': 'true' }), ' Noch keine Webhook-Adresse hinterlegt.']));
  $('webhook-test').disabled = !webhookReady;
  $('webhook-remove').hidden = !webhookReady;
  $('webhook-form').url.placeholder = webhookReady
    ? 'Neue Adresse eintragen, um sie zu ersetzen'
    : 'https://discord.com/api/webhooks/…';
}

function normalizeUrl(raw) {
  const v = raw.trim();
  if (!v) return '';
  try {
    const u = new URL(v);
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`; // ?thread_id o. Ä. und Schrägstrich am Ende weg
  } catch { return v; }
}
const URL_RE = /^https:\/\/((ptb\.|canary\.)?discord\.com|discordapp\.com)\/api\/webhooks\/\d+\/[\w-]+$/;

async function saveWebhook(ev) {
  ev.preventDefault();
  const f = ev.target;
  const errEl = $('webhook-error');
  errEl.textContent = '';
  const url = normalizeUrl(f.url.value);
  if (!url) { errEl.textContent = 'Bitte füge die Webhook-Adresse aus Discord ein.'; f.url.focus(); return; }
  if (!URL_RE.test(url)) {
    errEl.textContent = 'Das sieht nicht wie eine Discord-Webhook-Adresse aus. Sie beginnt mit https://discord.com/api/webhooks/';
    f.url.focus();
    return;
  }
  const btn = f.querySelector('button[type=submit]');
  btn.disabled = true;
  const { error } = await sb.rpc('set_discord_webhook', { p_url: url });
  btn.disabled = false;
  if (error) { errEl.textContent = 'Speichern fehlgeschlagen: ' + errText(error); return; }
  f.reset();
  await loadWebhook();
  renderList();
  setStatus('Webhook gespeichert. Tipp: Schick eine Testnachricht.');
}

async function removeWebhook() {
  if (!confirm('Webhook-Adresse entfernen? Danach kann nichts mehr nach Discord gepostet werden, bis du eine neue einträgst.')) return;
  const { error } = await sb.rpc('set_discord_webhook', { p_url: null });
  if (error) { $('webhook-error').textContent = 'Entfernen fehlgeschlagen: ' + errText(error); return; }
  await loadWebhook();
  renderList();
  setStatus('Webhook entfernt.');
}

// Fragt bei der Datenbank nach, ob Discord die Nachricht angenommen hat
async function waitForResult(requestId, tries = 20) {
  for (let i = 0; i < tries; i++) {
    await sleep(i === 0 ? 800 : 1000);
    const { data, error } = await sb.rpc('discord_request_result', { p_request_id: requestId });
    if (error) return { done: true, ok: false, error: errText(error) };
    if (data.done) return data;
  }
  return { done: false };
}

function discordError(res) {
  if (res.status === 401 || res.status === 404) return 'Discord kennt diesen Webhook nicht (mehr). Bitte eine neue Adresse hinterlegen.';
  if (res.status === 429) return 'Discord bremst gerade (zu viele Nachrichten). Bitte gleich nochmal versuchen.';
  if (res.status === 400) return 'Discord hat die Nachricht abgelehnt: ' + (res.error || '');
  return 'Senden fehlgeschlagen' + (res.status ? ` (HTTP ${res.status})` : '') + (res.error ? `: ${res.error}` : '.');
}

async function sendTest() {
  const btn = $('webhook-test');
  const errEl = $('webhook-error');
  errEl.textContent = '';
  btn.disabled = true;
  btn.textContent = 'Wird gesendet …';
  try {
    const { data: req, error } = await sb.rpc('discord_test_webhook');
    if (error) { errEl.textContent = 'Senden fehlgeschlagen: ' + errText(error); return; }
    const res = await waitForResult(req);
    if (!res.done) setStatus('Discord hat noch nicht geantwortet. Schau im Kanal nach, ob die Nachricht angekommen ist.');
    else if (res.ok) setStatus('Testnachricht ist in Discord angekommen.');
    else errEl.textContent = discordError(res);
  } finally {
    btn.disabled = !webhookReady;
    btn.textContent = 'Testnachricht senden';
  }
}

// ---------- Abgeschlossene Events ----------
async function loadEvents() {
  const errEl = $('export-error');
  errEl.textContent = '';
  const [evRes, postRes] = await Promise.all([
    sb.from('events').select(EVENT_COLS)
      .lt('end_date', today()).gte('end_date', shiftYmd(today(), -POST_WINDOW_DAYS))
      .order('end_date', { ascending: false }).order('id', { ascending: false }),
    sb.from('event_posts').select('event_id, status, request_id, http_status, error, posted_at'),
  ]);
  if (evRes.error) { errEl.textContent = 'Events konnten nicht geladen werden: ' + errText(evRes.error); return; }
  events = evRes.data;
  posts.clear();
  if (!postRes.error) for (const p of postRes.data) posts.set(p.event_id, p);

  // Hängende Sendeversuche (Seite war zu) einmal nachprüfen
  const pending = [...posts.values()].filter((p) => p.status === 'pending' && p.request_id);
  await Promise.all(pending.map(async (p) => {
    const { data } = await sb.rpc('discord_request_result', { p_request_id: p.request_id });
    if (data?.done) Object.assign(p, { status: data.ok ? 'ok' : 'error', http_status: data.status, error: data.error });
  }));
  renderList();
}

async function getExport(e) {
  if (cache.has(e.id)) return cache.get(e.id);
  const [ec, dr, tc, pc] = await Promise.all([
    sb.from('event_checks').select('day, checked_at').eq('event_id', e.id),
    sb.from('daily_rolls').select('day, slot, result, detail, task_text, base_text, alt_used, rolled_by, rolled_at').eq('event_id', e.id),
    sb.from('task_checks').select('day, slot, checked_at').eq('event_id', e.id),
    sb.from('penalty_checks').select('day, slot, done_at').eq('event_id', e.id),
  ]);
  const err = ec.error || dr.error || tc.error || pc.error;
  if (err) throw new Error('Daten für „' + e.title + '“ konnten nicht geladen werden: ' + errText(err));
  // Läuft für die letzten Tage noch eine Frist, wird das als Zwischenstand gekennzeichnet
  const summary = computeSummary(e, { checks: ec.data, rolls: dr.data, taskChecks: tc.data, penaltyChecks: pc.data }, {
    taskClosed: deadlinePassed,
    confirmClosed: (ds) => ds < yesterday(), // bestätigt wird nur am Folgetag
  });
  const item = { summary, payload: buildEmbed(e, summary, { siteUrl: siteUrl() }), markdown: buildMarkdown(e, summary) };
  cache.set(e.id, item);
  return item;
}

function postInfo(p) {
  if (!p) return { cls: 'chip', text: 'Nicht gepostet' };
  if (p.status === 'ok') return { cls: 'chip ok', text: `Zuletzt gepostet am ${fmtStamp(p.posted_at)}` };
  if (p.status === 'error') return { cls: 'chip err', text: 'Fehler beim Posten', title: p.error || '' };
  const stale = Date.now() - Date.parse(p.posted_at) > PENDING_STALE_MS;
  return { cls: 'chip', text: stale ? 'Status unbekannt' : 'Wird gesendet …' };
}
const isPosted = (id) => posts.get(id)?.status === 'ok';

function renderList() {
  const list = $('export-list');
  const unposted = events.filter((e) => !isPosted(e.id));
  const all = $('post-all');
  all.hidden = !unposted.length;
  all.textContent = unposted.length === 1 ? '1 ungepostetes Event posten' : `Alle ${unposted.length} ungeposteten posten`;
  all.disabled = busy || !webhookReady;

  if (!events.length) {
    list.replaceChildren(h('li', { class: 'empty', text: `In den letzten ${POST_WINDOW_DAYS} Tagen ist kein Event zu Ende gegangen.` }));
    return;
  }
  list.replaceChildren(...events.map((e) => {
    const info = postInfo(posts.get(e.id));
    const open = openPreviews.has(e.id);
    const posted = isPosted(e.id);
    const li = h('li', { class: 'export-item', vars: { '--c': color(e.id) }, 'data-id': e.id },
      h('div', { class: 'export-row' },
        h('div', { class: 'export-main' },
          h('strong', { text: e.title }),
          h('span', { class: 'meta', text: `${fmtDate(e.start_date)} bis ${fmtDate(e.end_date)}` }),
        ),
        h('span', { class: info.cls, title: info.title || null, text: info.text }),
      ),
      h('div', { class: 'export-actions' },
        h('button', {
          type: 'button', class: 'btn small', 'aria-expanded': String(open),
          text: open ? 'Vorschau schließen' : 'Vorschau',
          onclick: () => { if (open) openPreviews.delete(e.id); else openPreviews.add(e.id); renderList(); },
        }),
        h('button', {
          type: 'button', class: 'btn small primary',
          text: posted ? 'Nochmal posten' : 'In Discord posten',
          disabled: busy || !webhookReady,
          title: webhookReady ? null : 'Zuerst eine Webhook-Adresse hinterlegen',
          onclick: () => postOne(e),
        }),
        h('button', { type: 'button', class: 'btn small', text: 'Markdown kopieren', disabled: busy, onclick: () => copyMarkdown(e) }),
        h('button', { type: 'button', class: 'btn small', text: 'Als Datei', disabled: busy, onclick: () => downloadMarkdown(e) }),
      ),
      posts.get(e.id)?.status === 'error' && posts.get(e.id).error
        ? h('p', { class: 'error', text: discordError({ status: posts.get(e.id).http_status, error: posts.get(e.id).error }) })
        : null,
    );
    if (open) {
      const box = h('div', { class: 'export-preview' }, h('p', { class: 'hint', text: 'Lädt …' }));
      li.append(box);
      getExport(e).then(({ payload }) => box.replaceChildren(discordPreview(payload)))
        .catch((err) => box.replaceChildren(h('p', { class: 'error', text: err.message })));
    }
    return li;
  }));
}

// ---------- Posten ----------
async function postEvent(e) {
  const { payload } = await getExport(e);
  const { data: req, error } = await sb.rpc('post_event_summary', { p_event_id: e.id, p_payload: payload });
  if (error) throw new Error(errText(error));
  posts.set(e.id, { event_id: e.id, status: 'pending', request_id: req, posted_at: new Date().toISOString() });
  renderList();
  const res = await waitForResult(req);
  const p = posts.get(e.id);
  if (!res.done) return false;
  Object.assign(p, { status: res.ok ? 'ok' : 'error', http_status: res.status, error: res.error });
  if (!res.ok) throw new Error(discordError(res));
  return true;
}

async function withBusy(fn) {
  if (busy) return;
  busy = true;
  $('export-error').textContent = '';
  renderList();
  try { await fn(); } catch (err) { $('export-error').textContent = err.message; } finally { busy = false; renderList(); }
}

function postOne(e) {
  withBusy(async () => {
    cache.delete(e.id); // frische Daten
    const ok = await postEvent(e);
    setStatus(ok ? `„${e.title}“ wurde in Discord gepostet.` : 'Discord hat noch nicht geantwortet. Der Status wird beim nächsten Öffnen geprüft.');
  });
}

function postAll() {
  const todo = events.filter((e) => !isPosted(e.id)).reverse(); // älteste zuerst
  if (!todo.length) return;
  if (!confirm(`${todo.length === 1 ? '1 Event' : `${todo.length} Events`} nach Discord posten?`)) return;
  withBusy(async () => {
    let n = 0;
    for (const e of todo) {
      if (n) await sleep(1500); // Discord nicht überfluten
      cache.delete(e.id);
      await postEvent(e);
      n++;
      setStatus(`${n} von ${todo.length} gepostet …`);
    }
    setStatus(n === 1 ? '1 Event gepostet.' : `${n} Events gepostet.`);
  });
}

// ---------- Markdown ----------
const fileName = (e) => `${e.title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim().replace(/\s+/g, '-') || 'event'}-${e.end_date}.md`;

async function copyMarkdown(e) {
  try {
    const { markdown } = await getExport(e);
    await navigator.clipboard.writeText(markdown);
    setStatus('Zusammenfassung als Markdown kopiert.');
  } catch (err) {
    $('export-error').textContent = err.message || 'Kopieren fehlgeschlagen.';
  }
}

async function downloadMarkdown(e) {
  try {
    const { markdown } = await getExport(e);
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
    const a = h('a', { href: url, download: fileName(e) });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    $('export-error').textContent = err.message;
  }
}

// ---------- Vorschau im Discord-Look ----------
// Discord-Untertext "-# …" als <small> darstellen, Rest wie normales Markdown
const dcMd = (text) => renderMarkdown(text.replace(/^-# (.*)$/gm, '<small>$1</small>'), 'md dc-md');

function discordPreview(payload) {
  const em = payload.embeds[0];
  const hex = '#' + em.color.toString(16).padStart(6, '0');
  const len = embedLength(em);
  return h('div', { class: 'dc' },
    h('div', { class: 'dc-head' },
      h('span', { class: 'dc-avatar', 'aria-hidden': 'true', text: 'K' }),
      h('strong', { text: payload.username }),
      h('span', { class: 'dc-bot', text: 'APP' }),
    ),
    h('div', { class: 'dc-embed', vars: { '--dc': hex } },
      h('div', { class: 'dc-title', text: em.title }),
      em.description ? dcMd(em.description) : null,
      h('div', { class: 'dc-fields' }, em.fields.map((f) => h('div', { class: 'dc-field' + (f.inline ? ' inline' : '') },
        h('div', { class: 'dc-fname', text: f.name }),
        dcMd(f.value),
      ))),
      h('div', { class: 'dc-footer', text: `${em.footer.text} · ${fmtStamp(em.timestamp)}` }),
    ),
    len > 6000 ? h('p', { class: 'error', text: `Zu lang für Discord (${len} von 6000 Zeichen).` }) : null,
  );
}

// ---------- Start ----------
export async function initExport(member) {
  if (!member?.can_check) return;
  $('export-card').hidden = false;
  $('webhook-form').addEventListener('submit', saveWebhook);
  $('webhook-test').addEventListener('click', sendTest);
  $('webhook-remove').addEventListener('click', removeWebhook);
  $('post-all').addEventListener('click', postAll);

  // Serverzeit, damit "abgeschlossen" nicht von der PC-Uhr abhängt
  const t0 = Date.now();
  const { data: clock, error } = await sb.rpc('app_clock');
  state.clockOffset = error ? 0 : Number(clock.now_ms) - (t0 + Date.now()) / 2;
  await sb.rpc('settle_missed_rolls'); // verpasste Würfe nachziehen, damit die Bilanz stimmt
  await Promise.all([loadWebhook(), loadEvents()]);
}
