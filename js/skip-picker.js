// Datumsauswahl mit Mehrfachauswahl für Ausnahmetage.
// Zeigt die Monate des Eventzeitraums; einzelne Tage per Klick an/aus,
// über die Wochentag-Knöpfe alle Tage eines Wochentags auf einmal.
import { h, ymd, parseYmd, addDays, fmtShort } from './util.js';

const WD = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
const WD_LONG = ['Montage', 'Dienstage', 'Mittwoche', 'Donnerstage', 'Freitage', 'Samstage', 'Sonntage'];
const dowOf = (ds) => (parseYmd(ds).getDay() + 6) % 7; // 0 = Montag
const MAX_DAYS = 367;

export function createSkipPicker(root, summaryEl, onChange = () => {}) {
  let start = null;
  let end = null;
  const selected = new Set();
  let blocked = new Set(); // schon gewürfelt oder bestätigt: kann nicht mehr frei werden
  let fixed = new Set();   // vergangene Ausnahmetage: bleiben frei

  const inRange = (ds) => !!start && ds >= start && ds <= end;
  const selectable = (ds) => inRange(ds) && !blocked.has(ds) && !fixed.has(ds);
  const rangeDays = () => {
    const out = [];
    if (!start) return out;
    for (let d = parseYmd(start); ymd(d) <= end; d = addDays(d, 1)) out.push(ymd(d));
    return out;
  };
  const weekdayState = (w) => {
    const days = rangeDays().filter((d) => dowOf(d) === w && selectable(d));
    return { days, all: days.length > 0 && days.every((d) => selected.has(d)) };
  };

  function toggle(ds) {
    if (!selectable(ds)) return;
    if (selected.has(ds)) selected.delete(ds); else selected.add(ds);
    refresh();
  }
  function toggleWeekday(w) {
    const { days, all } = weekdayState(w);
    for (const d of days) if (all) selected.delete(d); else selected.add(d);
    refresh();
  }

  // Zustand der vorhandenen Knöpfe aktualisieren (ohne neu zu bauen, damit der Fokus bleibt)
  function refresh() {
    for (const b of root.querySelectorAll('.skip-day')) {
      const on = selected.has(b.dataset.day);
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
    for (const b of root.querySelectorAll('.skip-wd')) {
      const { days, all } = weekdayState(Number(b.dataset.wd));
      b.disabled = !days.length;
      b.setAttribute('aria-pressed', String(all));
      b.classList.toggle('on', all);
    }
    const list = get();
    summaryEl.textContent = list.length
      ? `${list.length === 1 ? '1 Ausnahmetag' : `${list.length} Ausnahmetage`}: `
        + list.map((d) => `${WD[dowOf(d)]} ${fmtShort(d)}`).join(', ')
      : 'Keine Ausnahmetage.';
    onChange(list);
  }

  function render() {
    if (!start) {
      root.replaceChildren(h('p', { class: 'hint', text: 'Bitte zuerst einen gültigen Zeitraum wählen.' }));
      summaryEl.textContent = '';
      return;
    }
    const quick = h('div', { class: 'skip-quick', role: 'group', 'aria-label': 'Alle Tage eines Wochentags umschalten' },
      h('span', { class: 'hint', text: 'Alle:' }),
      ...WD.map((n, w) => h('button', {
        type: 'button', class: 'btn small skip-wd', 'data-wd': w, text: n,
        title: `Alle ${WD_LONG[w]} im Zeitraum an- oder abwählen`, 'aria-label': `Alle ${WD_LONG[w]}`,
        onclick: () => toggleWeekday(w),
      })),
    );

    const months = h('div', { class: 'skip-months' });
    const s = parseYmd(start);
    const e = parseYmd(end);
    for (let m = new Date(s.getFullYear(), s.getMonth(), 1); m <= e; m = new Date(m.getFullYear(), m.getMonth() + 1, 1)) {
      const title = m.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });
      const grid = h('div', { class: 'skip-grid', role: 'group', 'aria-label': title },
        ...WD.map((n) => h('span', { class: 'skip-head', 'aria-hidden': 'true', text: n })));
      const lead = (m.getDay() + 6) % 7;
      for (let i = 0; i < lead; i++) grid.append(h('span', { 'aria-hidden': 'true' }));
      for (let d = new Date(m); d.getMonth() === m.getMonth(); d = addDays(d, 1)) {
        const ds = ymd(d);
        if (!inRange(ds)) {
          grid.append(h('span', { class: 'skip-out', 'aria-hidden': 'true', text: d.getDate() }));
          continue;
        }
        const lockedOn = fixed.has(ds);
        const lockedOff = blocked.has(ds);
        grid.append(h('button', {
          type: 'button',
          class: 'skip-day' + (lockedOn ? ' fixed' : '') + (lockedOff ? ' blocked' : ''),
          'data-day': ds,
          text: d.getDate(),
          disabled: lockedOn || lockedOff,
          title: lockedOn ? 'Schon vorbei, bleibt Ausnahmetag'
            : lockedOff ? 'Schon gewürfelt oder bestätigt, kann kein Ausnahmetag mehr werden' : null,
          'aria-label': d.toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long' })
            + (lockedOn ? ', Ausnahmetag, nicht mehr änderbar' : lockedOff ? ', schon gewürfelt' : ''),
          onclick: () => toggle(ds),
        }));
      }
      months.append(h('div', { class: 'skip-month' }, h('div', { class: 'skip-mtitle', text: title }), grid));
    }
    root.replaceChildren(quick, months);
    refresh();
  }

  function setRange(s, e) {
    const ok = s && e && e >= s && (parseYmd(e) - parseYmd(s)) / 86400000 < MAX_DAYS;
    start = ok ? s : null;
    end = ok ? e : null;
    // Tage außerhalb des Zeitraums fallen weg (vergangene, feste bleiben im Speicher,
    // die Datenbank entscheidet beim Speichern)
    if (ok) for (const d of [...selected]) if (!inRange(d)) selected.delete(d);
    render();
  }
  function setSelected(days) {
    selected.clear();
    for (const d of days || []) selected.add(d);
    for (const d of fixed) selected.add(d);
    render();
  }
  function setLocks({ blocked: b = [], fixed: f = [] } = {}) {
    blocked = new Set(b);
    fixed = new Set(f);
  }
  function get() {
    return [...selected].filter(inRange).sort();
  }

  return { setRange, setSelected, setLocks, get };
}
