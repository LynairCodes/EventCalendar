// Dialog "Würfel prüfen": fordert Probewürfe beim Server an und zeigt die Auswertung.
import { sb } from './state.js';
import { analyzeDice, rate } from './dice-check.js';
import { $, h, friendlyError } from './util.js';

let current = null; // Event, das gerade geprüft wird
let running = false;

const de = (x, d = 1) => Number(x).toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d });
const int = (x) => Math.round(x).toLocaleString('de-DE');
const pct = (x, d = 1) => `${de(x * 100, d)} %`;
const pText = (p) => (p < 0.0001 ? 'p < 0,0001' : `p = ${de(p, p < 0.01 ? 4 : 2)}`);
const signed = (x, d = 1) => (x > 0 ? '+' : x < 0 ? '−' : '±') + de(Math.abs(x), d);

const ICON = { ok: '✓', warn: '!', bad: '✗', na: '–' };
function chip(p) {
  const r = rate(p);
  return h('span', { class: `dc-chip ${r.level}`, title: p != null ? pText(p) : null },
    h('span', { 'aria-hidden': 'true', text: ICON[r.level] }), ` ${r.text}`);
}
const sec = (title, ...kids) => h('section', { class: 'dc-sec' }, h('h4', { text: title }), ...kids);
const kv = (pairs) => h('dl', { class: 'dc-kv' }, pairs.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', {}, v)]));

// ---------- Diagramm: gewürfelt (Balken) gegen erwartet (Strich) ----------
function freqChart(a) {
  const max = Math.max(...a.rows.map((r) => Math.max(r.obs, r.exp)), 1);
  const many = a.rows.length > 40;
  const cols = a.rows.map((r) => {
    const label = `${r.v}${r.task ? ` (${r.task})` : ''}: ${int(r.obs)}× gewürfelt, erwartet ${de(r.exp)}×, ${signed(((r.obs - r.exp) / Math.max(r.exp, 1e-9)) * 100)} %`;
    return h('div', { class: 'dc-col', tabindex: '0', 'aria-label': label },
      h('div', { class: 'dc-plot' },
        h('div', { class: 'dc-bar', style: `height:${(r.obs / max) * 100}%` }),
        h('div', { class: 'dc-exp', style: `bottom:${(r.exp / max) * 100}%` }),
      ),
      h('div', { class: 'dc-x', text: many && r.v % 5 !== 0 ? '' : String(r.v) }),
      h('div', { class: 'dc-tip', role: 'tooltip' },
        h('strong', { text: `Ergebnis ${r.v}` }),
        r.task ? h('span', { text: r.task }) : null,
        h('span', { text: `${int(r.obs)}× gewürfelt (${pct(r.share)})` }),
        h('span', { text: `erwartet ${de(r.exp)}× (${pct(r.p)})` }),
      ),
    );
  });
  return h('figure', { class: 'dc-chart' },
    h('div', { class: 'dc-legend', 'aria-hidden': 'true' },
      h('span', {}, h('i', { class: 'lg-bar' }), 'gewürfelt'),
      h('span', {}, h('i', { class: 'lg-exp' }), 'erwartet bei fairem Würfel')),
    h('div', { class: 'dc-cols' + (many ? ' many' : ''), role: 'group', 'aria-label': 'Häufigkeit je Ergebnis' }, cols),
  );
}

function freqTable(a) {
  return h('div', { class: 'dc-table-wrap' },
    h('table', { class: 'dc-table' },
      h('thead', {}, h('tr', {},
        ...['Ergebnis', 'Aufgabe', 'Gewürfelt', 'Anteil', 'Erwartet', 'Abweichung'].map((t) => h('th', { scope: 'col', text: t })))),
      h('tbody', {}, a.rows.map((r) => h('tr', {},
        h('td', { class: 'num', text: String(r.v) }),
        h('td', { text: r.task || '–' }),
        h('td', { class: 'num', text: int(r.obs) }),
        h('td', { class: 'num', text: pct(r.share) }),
        h('td', { class: 'num', text: `${de(r.exp)} (${pct(r.p)})` }),
        h('td', { class: 'num', text: r.exp ? `${signed(((r.obs - r.exp) / r.exp) * 100)} %` : '–' }),
      ))),
    ),
  );
}

function taskTable(a) {
  if (a.tasks.length < 2 || !a.tasks.some((t) => t.task)) return null;
  return h('table', { class: 'dc-table' },
    h('thead', {}, h('tr', {}, ...['Aufgabe', 'Zahlen', 'Gewürfelt', 'Erwartet'].map((t) => h('th', { scope: 'col', text: t })))),
    h('tbody', {}, a.tasks.map((t) => h('tr', {},
      h('td', { text: t.task || 'ohne Aufgabe' }),
      h('td', { text: t.numbers.join(', ') }),
      h('td', { class: 'num', text: `${int(t.obs)} (${pct(t.obs / a.n)})` }),
      h('td', { class: 'num', text: `${de(t.exp)} (${pct(t.exp / a.n)})` }),
    ))),
  );
}

// ---------- Ergebnis ----------
function renderResult(a) {
  const capped = a.n < a.requested;
  const o = a.order;
  return [
    h('div', { class: `dc-verdict ${a.verdict.level}` },
      h('span', { class: 'dc-verdict-icon', 'aria-hidden': 'true', text: ICON[a.verdict.level] }),
      h('div', {},
        h('strong', { text: a.verdict.level === 'ok' ? 'Unauffällig' : a.verdict.level === 'warn' ? 'Leicht ungewöhnlich' : 'Auffällig' }),
        h('p', { text: a.verdict.text }),
      ),
    ),
    h('p', { class: 'hint', text: `${int(a.n)} Probewürfe mit der Formel ${a.expr}, gewürfelt vom Server in ${int(a.ms ?? 0)} ms.`
      + (capped ? ` Weil die Formel viele Würfel enthält, ist der Test auf ${int(a.max)} Würfe begrenzt.` : '')
      + ' Die Probewürfe werden nicht gespeichert.' }),

    sec('Häufigkeit der Ergebnisse', freqChart(a), freqTable(a),
      h('p', { class: 'dc-line' }, `Chi-Quadrat-Test: ${de(a.freq.chi2, 1)} bei ${a.freq.df} Freiheitsgraden, ${pText(a.freq.p)} `, chip(a.freq.p))),

    taskTable(a) ? sec('Nach Aufgaben', taskTable(a)) : null,

    sec('Durchschnitt', kv([
      ['Theoretisch', de(a.mean.theory, 3)],
      ['Probewürfe', de(a.mean.observed, 3)],
      ['Abweichung', `${signed(a.mean.observed - a.mean.theory, 3)} (das sind ${de(Math.abs(a.mean.z), 1)} Standardfehler)`],
      ['Bewertung', chip(a.mean.p)],
    ])),

    a.faceTests.length ? sec('Einzelne Würfelaugen',
      h('p', { class: 'hint', text: 'Jeder einzelne Würfel sollte jede Augenzahl gleich oft zeigen, unabhängig von der Formel.' }),
      ...a.faceTests.map((f) => h('div', { class: 'dc-faces' },
        h('p', { class: 'dc-line' }, `W${f.sides}: ${int(f.total)} Würfe, erwartet je Augenzahl ${de(f.total / f.sides)} `, chip(f.p)),
        f.sides <= 20 ? h('p', { class: 'dc-facecounts', text: f.counts.map((c, i) => `${i + 1}: ${int(c)}`).join(' · ') }) : null,
      ))) : null,

    a.pi ? sec('Pi-Test',
      h('p', { class: 'hint', text: `Je zwei Augen eines W${a.pi.sides} ergeben einen Punkt im Quadrat. Der Anteil der Punkte im Viertelkreis mal 4 nähert Pi an. `
        + 'Weil Würfelaugen nur ein Raster bilden, trifft selbst ein perfekter Würfel nicht genau Pi; verglichen wird darum mit dem Wert, den ein fairer Würfel auf diesem Raster liefert.' }),
      kv([
        ['Punkte', `${int(a.pi.pairs)}, davon ${int(a.pi.inside)} im Viertelkreis`],
        ['Schätzung', de(a.pi.estimate, 4)],
        ['Fairer Würfel (Raster)', de(a.pi.fairExpected, 4)],
        ['Echtes Pi', de(Math.PI, 4)],
        ['Abstand zu Pi', `${signed(a.pi.error, 4)} (${signed((a.pi.error / Math.PI) * 100, 2)} %)`],
        ['Bewertung', chip(a.pi.p ?? null)],
      ])) : null,

    sec('Reihenfolge',
      h('p', { class: 'hint', text: 'Ein fairer Würfel hat kein Gedächtnis: Ein Wurf verrät nichts über den nächsten.' }),
      kv([
        ['Zusammenhang aufeinanderfolgender Würfe', h('span', {}, `${signed(o.lag1, 3)} (0 = keiner) `, chip(o.lag1P))],
        ['Gleiches Ergebnis direkt hintereinander', h('span', {}, `${int(o.repeats)}× (erwartet ${de(o.repExp)}) `, chip(o.repP))],
        ['Längste Serie', `${o.longest}× hintereinander die ${o.longestValue}`],
        ['Erste gegen zweite Hälfte', h('span', {}, `Ø ${de(o.m1, 3)} → ${de(o.m2, 3)} `, chip(o.driftP))],
      ])),

    h('details', { class: 'dc-details' },
      h('summary', { text: 'Alle Tests im Überblick' }),
      h('p', { class: 'hint', text: 'Der p-Wert sagt, wie wahrscheinlich eine mindestens so große Abweichung bei einem fairen Würfel wäre. Unter 0,01 gilt als auffällig.' }),
      h('ul', { class: 'dc-tests' }, a.tests.map((t) => h('li', {}, h('span', { text: t.label }), h('span', { class: 'num', text: pText(t.p) }), chip(t.p)))),
    ),
  ];
}

async function run() {
  if (running || !current) return;
  running = true;
  const btn = $('dicecheck-run');
  const errEl = $('dicecheck-error');
  const out = $('dicecheck-result');
  errEl.textContent = '';
  btn.disabled = true;
  btn.textContent = 'Würfelt …';
  out.setAttribute('aria-busy', 'true');
  try {
    const count = Number(document.querySelector('input[name="dcn"]:checked')?.value || 10000);
    const [taskRes, testRes] = await Promise.all([
      sb.from('event_tasks').select('text, numbers').eq('event_id', current.id).order('id'),
      sb.rpc('dice_test', { p_event_id: current.id, p_count: count }),
    ]);
    if (testRes.error) {
      errEl.textContent = /dice_test|schema cache|does not exist/i.test(testRes.error.message)
        ? 'Die Datenbank kennt den Würfeltest noch nicht. Bitte einmal sql/v9_wuerfeltest.sql in Supabase ausführen.'
        : 'Würfeltest fehlgeschlagen: ' + friendlyError(testRes.error);
      return;
    }
    const a = analyzeDice(current, taskRes.data || [], testRes.data);
    out.replaceChildren(...renderResult(a).filter(Boolean));
  } catch (err) {
    errEl.textContent = 'Auswertung fehlgeschlagen: ' + (err.message || err);
  } finally {
    running = false;
    btn.disabled = false;
    btn.textContent = 'Nochmal prüfen';
    out.removeAttribute('aria-busy');
  }
}

export function openDiceCheck(e) {
  current = e;
  $('dicecheck-title').textContent = `Würfel prüfen: ${e.title}`;
  $('dicecheck-intro').textContent = `Der Server würfelt mit genau der Formel (${e.dice_expr}) und genau dem Verfahren, mit dem auch die echten Tagesaufgaben gewürfelt werden. `
    + 'Danach wird geprüft, ob die Ergebnisse zu einem fairen Würfel passen.';
  $('dicecheck-result').replaceChildren();
  $('dicecheck-error').textContent = '';
  $('dicecheck-run').textContent = 'Probewürfe starten';
  $('dicecheck-dialog').showModal();
}

export function initDiceCheck() {
  $('dicecheck-run').addEventListener('click', run);
}
