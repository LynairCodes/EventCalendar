// Dialog "Neues Event" / "Event bearbeiten": Zeitraum, Würfelformel, Verteilung und Aufgabenliste
import { sb, state, today, deadlinePassed } from './state.js';
import { createSkipPicker } from './skip-picker.js';
import { openDiceCheck } from './dice-check-ui.js';
import { load } from './data.js';
import { Dice } from './dice.js';
import { renderMarkdown } from './markdown.js';
import { $, h, ymd, shiftYmd, parseYmd, dayCount, fmtPct, fmtDate, friendlyError, setStatus } from './util.js';

const WD_SHORT = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];

let cf;
let skipPicker;
const skipNames = new Map(); // Tag -> { label, title } (bleibt erhalten, wenn ein Tag kurz abgewählt wird)
let distOpen = false;
let editing = null; // Event, das gerade bearbeitet wird (null = neues Event)

// [1,2,3,5,7,8] -> "1-3, 5, 7-8"
function formatNumbers(nums) {
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    parts.push(j > i ? `${sorted[i]}-${sorted[j]}` : String(sorted[i]));
    i = j;
  }
  return parts.join(', ');
}

// Eine Aufgabe: Ergebnisse, Text, Chance und optional Cooldown mit Alternative
function taskRow(numbers = '', text = '', cooldown = null, alt = '') {
  const hasCd = cooldown != null;
  const cdRow = h('div', { class: 'cd-row', hidden: !hasCd },
    h('label', { class: 'cd-days' }, 'Cooldown',
      h('input', { class: 'cd', type: 'number', min: '1', max: '365', step: '1', inputmode: 'numeric', value: hasCd ? String(cooldown) : '3', 'aria-label': 'Cooldown in Tagen' }),
      'Tage'),
    h('input', { class: 'alt', maxlength: '300', value: alt, autocomplete: 'off', placeholder: 'Alternative, z. B. Nasch-Verbot', 'aria-label': 'Alternative Aufgabe während des Cooldowns' }),
  );
  const cdBtn = h('button', {
    type: 'button', class: 'btn icon cd-toggle' + (hasCd ? ' on' : ''), text: 'CD',
    title: 'Cooldown einstellen', 'aria-label': 'Cooldown für diese Aufgabe', 'aria-pressed': String(hasCd),
    onclick: () => {
      const on = cdBtn.getAttribute('aria-pressed') !== 'true';
      cdBtn.setAttribute('aria-pressed', String(on));
      cdBtn.classList.toggle('on', on);
      cdRow.hidden = !on;
      if (on) cdRow.querySelector('.alt').focus();
      updateDiceUI();
    },
  });
  const item = h('div', { class: 'task-item' },
    h('div', { class: 'task-row' },
      h('input', { class: 'nums', 'aria-label': 'Würfelergebnisse für diese Aufgabe', placeholder: 'z. B. 1-2', value: numbers, autocomplete: 'off' }),
      h('input', { class: 'txt', 'aria-label': 'Aufgabe', placeholder: 'Aufgabe', maxlength: '300', value: text, autocomplete: 'off' }),
      h('span', { class: 'prob' }),
      h('span', { class: 'row-btns' },
        cdBtn,
        h('button', { type: 'button', class: 'btn icon', 'aria-label': 'Aufgabe entfernen', text: '×', onclick: () => { item.remove(); updateDiceUI(); } }),
      ),
    ),
    cdRow,
  );
  return item;
}

// Aufgaben pro Tag: ganze Zahl von 0 bis 5
const MAX_TASKS_PER_DAY = 5;
function tasksPerDay() {
  const n = Math.round(Number(cf.tpd.value));
  return Number.isFinite(n) ? Math.min(MAX_TASKS_PER_DAY, Math.max(0, n)) : 0;
}
function stepTasks(delta) {
  cf.tpd.value = String(Math.min(MAX_TASKS_PER_DAY, Math.max(0, tasksPerDay() + delta)));
  updateDiceUI();
}

// ---------- Tabs ----------
const TABS = ['general', 'skip', 'tasks'];
function selectTab(name, focus = false) {
  for (const t of TABS) {
    const on = t === name;
    const tab = $(`tab-${t}`);
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    $(`panel-${t}`).hidden = !on;
    if (on && focus) tab.focus();
  }
}
function initTabs() {
  for (const t of TABS) $(`tab-${t}`).addEventListener('click', () => selectTab(t));
  // Pfeiltasten wechseln zwischen den Reitern
  $('tab-general').parentElement.addEventListener('keydown', (ev) => {
    const i = TABS.findIndex((t) => $(`tab-${t}`) === document.activeElement);
    if (i < 0) return;
    const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: TABS.length - 1 }[ev.key];
    if (next == null) return;
    ev.preventDefault();
    selectTab(TABS[(next + TABS.length) % TABS.length], true);
  });
}
function updateBadges() {
  const n = skipPicker.get().length;
  $('badge-skip').textContent = n ? String(n) : '';
  const tpd = tasksPerDay();
  $('badge-tasks').textContent = tpd ? `${tpd}/Tag` : '';
}

// Bei einem Fehler in den passenden Reiter springen, damit man ihn sieht
function tabForError(msg) {
  if (/Ausnahmetag|Name im Kalender|Tagesbezeichnung/.test(msg)) return 'skip';
  if (/Aufgabe|Würfel|Formel|Cooldown|Ergebnis|Zahl/.test(msg)) return 'tasks';
  if (/Titel|Datum|Startdatum|Enddatum|Jahr|Beschreibung|Bestätigung/.test(msg)) return 'general';
  return null;
}
function showFormError(msg) {
  $('create-error').textContent = msg;
  const t = tabForError(msg);
  if (t) selectTab(t);
}

// ---------- Namen der Ausnahmetage ----------
function renderSkipNames(days) {
  const box = $('skip-names');
  if (!days.length) { box.replaceChildren(); return; }
  const input = (ds, k, ph, max, label) => {
    const el = h('input', {
      maxlength: String(max), placeholder: ph, autocomplete: 'off', 'aria-label': label,
      value: skipNames.get(ds)?.[k] || '',
    });
    el.addEventListener('input', () => {
      const cur = { ...(skipNames.get(ds) || {}) };
      cur[k] = el.value;
      skipNames.set(ds, cur);
    });
    return el;
  };
  const rows = days.map((ds) => {
    const when = `${WD_SHORT[parseYmd(ds).getDay()]} ${fmtDate(ds)}`;
    return h('div', { class: 'skip-name-row' },
      h('span', { class: 'skip-name-day', text: when }),
      input(ds, 'label', 'frei', 20, `Name im Kalender für ${when}`),
      input(ds, 'title', 'Ausnahmetag', 60, `Tagesbezeichnung für ${when}`),
    );
  });
  box.replaceChildren(
    h('div', { class: 'skip-name-scroll', tabindex: '0', 'aria-label': 'Ausgewählte Ausnahmetage' },
      h('div', { class: 'skip-name-head', 'aria-hidden': 'true' },
        h('span', { text: 'Tag' }), h('span', { text: 'Name im Kalender' }), h('span', { text: 'Tagesbezeichnung' })),
      ...rows),
    h('p', { class: 'hint', text: 'Der Name steht kurz in der Kalenderzelle, die Tagesbezeichnung beim Öffnen des Tages. Leer lassen für „frei“ bzw. „Ausnahmetag“.' }),
  );
}
function onSkipChange(days) {
  renderSkipNames(days);
  updateBadges();
}
function skipNamesPayload() {
  const out = {};
  for (const ds of skipPicker.get()) {
    const n = skipNames.get(ds);
    const label = n?.label?.trim() || '';
    const title = n?.title?.trim() || '';
    if (label || title) out[ds] = { label, title };
  }
  return out;
}

function setMode(event) {
  editing = event;
  selectTab('general');
  cf.reset();
  $('create-error').textContent = '';
  distOpen = false;
  $('create-title').textContent = event ? 'Event bearbeiten' : 'Neues Event';
  cf.querySelector('button[type=submit]').textContent = event ? 'Änderungen speichern' : 'Event anlegen';
  $('edit-note').hidden = !event;
  setPreview(false);
}

// Markdown-Vorschau der Beschreibung ein-/ausschalten
function setPreview(on) {
  const btn = $('desc-preview-btn');
  btn.setAttribute('aria-pressed', String(on));
  btn.textContent = on ? 'Bearbeiten' : 'Vorschau';
  cf.description.hidden = on;
  const pv = $('desc-preview');
  pv.hidden = !on;
  if (on) {
    pv.replaceChildren(cf.description.value.trim()
      ? renderMarkdown(cf.description.value)
      : h('p', { class: 'empty', text: 'Noch keine Beschreibung.' }));
  }
}

// Textfeld nur zeigen, wenn die tägliche Bestätigung aktiv ist
function syncDailyConfirm() {
  $('daily-label-wrap').hidden = !cf.dailyconfirm.checked;
  syncSkipSet();
}

// Ausnahmetage nur anbieten, wenn es überhaupt etwas zu tun gibt
function syncSkipSet() {
  $('skip-inactive').hidden = tasksPerDay() > 0 || cf.dailyconfirm.checked;
  updateBadges();
}
const syncSkipRange = () => skipPicker.setRange(cf.start.value, cf.end.value);

function openCreate() {
  setMode(null);
  syncDailyConfirm();
  cf.start.value = today() ?? ymd(new Date());
  cf.end.value = shiftYmd(cf.start.value, 6);
  cf.formula.value = '1d6';
  $('task-rows').replaceChildren(taskRow());
  skipNames.clear();
  skipPicker.setLocks();
  skipPicker.setRange(cf.start.value, cf.end.value);
  skipPicker.setSelected([]);
  updateDiceUI();
  $('create-dialog').showModal();
}

export async function openEdit(e) {
  const [taskRes, rollRes, checkRes] = await Promise.all([
    sb.from('event_tasks').select('text, numbers, cooldown_days, alt_text').eq('event_id', e.id).order('id'),
    sb.from('daily_rolls').select('day').eq('event_id', e.id),
    sb.from('event_checks').select('day').eq('event_id', e.id),
  ]);
  const error = taskRes.error || rollRes.error || checkRes.error;
  if (error) { setStatus('Event konnte nicht geladen werden: ' + friendlyError(error), true); return; }
  const tasks = taskRes.data;
  const skip = e.skip_days || [];
  // Gewürfelte oder bestätigte Tage können nicht mehr frei werden,
  // vergangene Ausnahmetage bleiben frei
  const used = new Set([...rollRes.data, ...checkRes.data].map((r) => r.day));
  skipPicker.setLocks({
    blocked: [...used].filter((d) => !skip.includes(d)),
    fixed: skip.filter((d) => deadlinePassed(d)),
  });

  setMode(e);
  cf.evtitle.value = e.title;
  cf.description.value = e.description || '';
  cf.dailyconfirm.checked = !!e.daily_confirm;
  cf.dailylabel.value = e.daily_label || '';
  syncDailyConfirm();
  cf.start.value = e.start_date;
  cf.end.value = e.end_date;
  skipNames.clear();
  for (const [ds, n] of Object.entries(e.skip_names || {})) skipNames.set(ds, { label: n.label || '', title: n.title || '' });
  skipPicker.setRange(e.start_date, e.end_date);
  skipPicker.setSelected(skip);
  cf.tpd.value = String(e.tasks_per_day);
  cf.formula.value = e.dice_expr || '1d6';
  const rows = tasks.map((t) => taskRow(formatNumbers(t.numbers), t.text, t.cooldown_days, t.alt_text || ''));
  $('task-rows').replaceChildren(...(rows.length ? rows : [taskRow()]));
  updateDiceUI();
  $('create-dialog').showModal();
}

// Wie viele bestätigte oder gewürfelte Tage fallen durch den neuen Zeitraum weg?
function lostDays(e, start, end) {
  const days = new Set();
  const prefix = e.id + '|';
  const collect = (k) => {
    if (!k.startsWith(prefix)) return;
    const day = k.split('|')[1];
    if (day < start || day > end) days.add(day);
  };
  for (const k of state.eventChecks.keys()) collect(k);
  for (const k of state.rolls.keys()) collect(k);
  return [...days].sort();
}

function renderDist(dist) {
  const max = Math.max(...dist.p);
  const showPct = dist.p.length <= 16;
  const step = Math.ceil(dist.p.length / 20);
  const bars = h('div', {
    class: 'bars', role: 'img',
    'aria-label': 'Verteilung der Würfelergebnisse: ' + dist.p.map((p, i) => `${dist.lo + i}: ${fmtPct(p)}`).join(', '),
  });
  const axis = h('div', { class: 'axis', 'aria-hidden': 'true' });
  dist.p.forEach((p, i) => {
    const v = dist.lo + i;
    bars.append(h('div', { class: 'col', title: `${v}: ${fmtPct(p)}` },
      showPct ? h('span', { class: 'pct', text: fmtPct(p) }) : null,
      h('span', { class: 'fill', style: `height:${(p / max) * (showPct ? 82 : 100)}%` }),
    ));
    axis.append(h('span', { text: i % step === 0 ? v : '' }));
  });
  $('dist').replaceChildren(bars, axis);
}

// Prüft Formel und Aufgabenliste und aktualisiert die Anzeige.
// Rückgabe: { ok, ast, tasks } oder { ok: false, error }
// "Würfel prüfen" testet die GESPEICHERTE Formel: nur beim Bearbeiten,
// und gesperrt, solange die Formel im Formular davon abweicht
const normFormula = (f) => String(f || '').replace(/\s+/g, '').toLowerCase();
function syncDiceCheck() {
  const saved = editing && editing.tasks_per_day > 0 && editing.dice_expr;
  $('dicecheck-box').hidden = !saved;
  if (!saved) return;
  const changed = normFormula(cf.formula.value) !== normFormula(editing.dice_expr);
  $('open-dicecheck').disabled = changed;
  $('dicecheck-hint').textContent = changed
    ? `Die Formel wurde geändert. Geprüft werden kann nur die gespeicherte Formel (${editing.dice_expr}): erst speichern, dann prüfen.`
    : 'Lässt den Server 1.000 oder 10.000 Probewürfe mit dieser Formel machen und prüft, ob der Würfel fair ist.';
}

function updateDiceUI() {
  const tpd = tasksPerDay();
  $('dice-set').hidden = tpd === 0;
  syncDiceCheck();
  syncSkipSet();
  $('toggle-dist').setAttribute('aria-expanded', String(distOpen));
  $('toggle-dist').textContent = distOpen ? 'Verteilung ausblenden' : 'Verteilung anzeigen';
  const info = $('formula-info');
  const cov = $('coverage');
  const rows = [...$('task-rows').children];

  let ast, dist;
  try {
    ast = Dice.parse(cf.formula.value);
    dist = Dice.distribution(ast);
    cf.formula.setAttribute('aria-invalid', 'false');
  } catch (err) {
    cf.formula.setAttribute('aria-invalid', 'true');
    info.textContent = err.message;
    info.className = 'error';
    $('dist').hidden = true;
    cov.textContent = '';
    rows.forEach((r) => (r.querySelector('.prob').textContent = ''));
    return { ok: false, error: 'Die Würfelformel ist ungültig: ' + err.message };
  }

  const lo = dist.lo;
  const hi = dist.lo + dist.p.length - 1;
  const mean = dist.p.reduce((acc, p, i) => acc + p * (lo + i), 0);
  info.className = 'hint';
  info.textContent = `Mögliche Ergebnisse: ${lo} bis ${hi}, im Schnitt ${mean.toLocaleString('de-DE', { maximumFractionDigits: 2 })}`;
  $('dist').hidden = !distOpen;
  if (distOpen) renderDist(dist);

  const count = new Map();
  const tasks = [];
  let rowError = null;
  for (const r of rows) {
    const numsEl = r.querySelector('.nums');
    const text = r.querySelector('.txt').value.trim();
    const probEl = r.querySelector('.prob');
    const nStr = numsEl.value.trim();
    numsEl.setAttribute('aria-invalid', 'false');
    probEl.textContent = '';
    if (!nStr && !text) continue;
    let nums;
    try {
      nums = [...new Set(Dice.parseNumbers(nStr))];
      if (!nums.length) throw new Error('Bitte mindestens ein Ergebnis eintragen.');
    } catch (err) {
      numsEl.setAttribute('aria-invalid', 'true');
      rowError ??= err.message;
      continue;
    }
    if (!text) rowError ??= 'Jede Aufgabe braucht einen Text.';

    // Cooldown (optional)
    let cooldown_days = null;
    let alt_text = null;
    const cdOn = r.querySelector('.cd-toggle').getAttribute('aria-pressed') === 'true';
    const cdEl = r.querySelector('.cd');
    const altEl = r.querySelector('.alt');
    cdEl.setAttribute('aria-invalid', 'false');
    altEl.setAttribute('aria-invalid', 'false');
    if (cdOn) {
      cooldown_days = Number(cdEl.value);
      alt_text = altEl.value.trim();
      if (!Number.isInteger(cooldown_days) || cooldown_days < 1 || cooldown_days > 365) {
        cdEl.setAttribute('aria-invalid', 'true');
        rowError ??= 'Ein Cooldown muss zwischen 1 und 365 Tagen liegen.';
      }
      if (!alt_text) {
        altEl.setAttribute('aria-invalid', 'true');
        rowError ??= `Für „${text || 'eine Aufgabe'}“ mit Cooldown fehlt die Alternative.`;
      }
    }

    let p = 0;
    for (const n of nums) {
      count.set(n, (count.get(n) || 0) + 1);
      if (n >= lo && n <= hi) p += dist.p[n - lo];
    }
    probEl.textContent = fmtPct(p);
    tasks.push({ text, numbers: nums, cooldown_days, alt_text });
  }

  const missing = [], doubled = [], outside = [];
  for (let v = lo; v <= hi; v++) {
    const c = count.get(v) || 0;
    if (c === 0) missing.push(v);
    if (c > 1) doubled.push(v);
  }
  for (const n of count.keys()) if (n < lo || n > hi) outside.push(n);
  outside.sort((a, b) => a - b);

  const problems = [];
  if (rowError) problems.push(rowError);
  if (missing.length) problems.push(`Ohne Aufgabe: ${missing.join(', ')}.`);
  if (doubled.length) problems.push(`Mehrfach vergeben: ${doubled.join(', ')}.`);
  if (outside.length) problems.push(`Kann nie gewürfelt werden: ${outside.join(', ')}.`);
  if (!tasks.length && !rowError) problems.unshift('Noch keine Aufgaben eingetragen.');

  if (problems.length) {
    cov.className = 'error';
    cov.textContent = problems.join(' ');
    return { ok: false, error: problems.join(' ') };
  }
  cov.className = 'okmsg';
  cov.textContent = `Alle Ergebnisse von ${lo} bis ${hi} haben genau eine Aufgabe.`;
  return { ok: true, ast, tasks };
}

async function submit(ev) {
  ev.preventDefault();
  $('create-error').textContent = '';
  const title = cf.evtitle.value.trim();
  const dailyConfirm = cf.dailyconfirm.checked;
  const description = cf.description.value.trim();
  if (description.length > 10000) { showFormError('Die Beschreibung darf höchstens 10.000 Zeichen haben.'); return; }
  const dailyLabel = cf.dailylabel.value.trim();
  const start = cf.start.value;
  const end = cf.end.value;
  const tpd = tasksPerDay();
  if (!title) { showFormError('Gib einen Titel ein.'); cf.evtitle.focus(); return; }
  if (!start || !end) { showFormError('Wähle Start- und Enddatum.'); return; }
  if (end < start) { showFormError('Das Enddatum liegt vor dem Startdatum.'); return; }
  if (dayCount(start, end) > 367) { showFormError('Ein Event darf höchstens ein Jahr dauern.'); return; }

  const payload = {
    p_title: title, p_daily_confirm: dailyConfirm, p_daily_label: dailyLabel || null, p_description: description || null, p_start: start, p_end: end, p_tasks_per_day: tpd,
    p_dice_expr: null, p_dice_ast: null, p_tasks: [], p_skip_days: skipPicker.get(),
    p_skip_names: skipNamesPayload(),
  };
  if (tpd > 0) {
    const r = updateDiceUI();
    if (!r.ok) { showFormError(r.error); selectTab('tasks'); return; }
    payload.p_dice_expr = cf.formula.value.trim();
    payload.p_dice_ast = r.ast;
    payload.p_tasks = r.tasks;
  }

  if (editing) {
    const lost = lostDays(editing, start, end);
    if (lost.length && !confirm(
      `Durch den neuen Zeitraum fallen ${lost.length} Tag(e) mit Bestätigungen oder Würfen weg `
      + `(${lost.map(fmtDate).join(', ')}). Diese Daten werden gelöscht. Fortfahren?`,
    )) return;
  }

  const btn = cf.querySelector('button[type=submit]');
  btn.disabled = true;
  const { error } = editing
    ? await sb.rpc('update_event', { p_event_id: editing.id, ...payload })
    : await sb.rpc('create_event', payload);
  btn.disabled = false;
  if (error) {
    showFormError((editing ? 'Änderungen konnten nicht gespeichert werden: ' : 'Event konnte nicht angelegt werden: ')
      + friendlyError(error));
    return;
  }

  $('create-dialog').close();
  const s = parseYmd(start);
  state.year = s.getFullYear();
  state.month = s.getMonth();
  setStatus(editing ? 'Änderungen gespeichert.' : 'Event angelegt.');
  editing = null;
  load();
}

export function initEventForm() {
  cf = $('create-form');
  skipPicker = createSkipPicker($('skip-cal'), $('skip-summary'), onSkipChange);
  initTabs();
  $('open-dicecheck').addEventListener('click', () => { if (editing) openDiceCheck(editing); });
  cf.start.addEventListener('change', syncSkipRange);
  cf.end.addEventListener('change', syncSkipRange);
  cf.addEventListener('input', (ev) => {
    if (ev.target.closest('#dice-set') || ev.target === cf.tpd) updateDiceUI();
  });
  cf.tpd.addEventListener('change', () => { cf.tpd.value = String(tasksPerDay()); updateDiceUI(); });
  cf.querySelectorAll('.stepper [data-step]').forEach((b) =>
    b.addEventListener('click', () => stepTasks(Number(b.dataset.step))));
  $('desc-preview-btn').addEventListener('click', () => {
    setPreview($('desc-preview-btn').getAttribute('aria-pressed') !== 'true');
  });
  cf.dailyconfirm.addEventListener('change', () => {
    syncDailyConfirm();
    if (cf.dailyconfirm.checked) cf.dailylabel.focus();
  });
  cf.addEventListener('submit', submit);

  $('toggle-dist').addEventListener('click', () => { distOpen = !distOpen; updateDiceUI(); });

  $('add-task').addEventListener('click', () => {
    const row = taskRow();
    $('task-rows').append(row);
    row.querySelector('.nums').focus();
    updateDiceUI();
  });

  $('fill-tasks').addEventListener('click', () => {
    let ast;
    try { ast = Dice.parse(cf.formula.value); } catch { updateDiceUI(); return; }
    const [lo, hi] = Dice.range(ast);
    const hasText = [...$('task-rows').querySelectorAll('.txt')].some((i) => i.value.trim());
    if (hasText && !confirm('Die bisherigen Aufgaben werden ersetzt. Fortfahren?')) return;
    const rows = [];
    for (let v = lo; v <= hi; v++) rows.push(taskRow(String(v), ''));
    $('task-rows').replaceChildren(...rows);
    rows[0]?.querySelector('.txt').focus();
    updateDiceUI();
  });

  $('open-create').addEventListener('click', openCreate);
  $('create-dialog').addEventListener('close', () => { editing = null; });
}
