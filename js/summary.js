// Zusammenfassung eines Langzeitevents: Statistik über alle Tage berechnen,
// daraus ein Discord-Embed und einen Markdown-Export bauen.
// Reine Logik ohne DOM, damit sie sich leicht prüfen lässt.
import { COLORS, TZ, DEADLINE_HOUR } from './config.js';
import { Dice } from './dice.js';

// ---------- Datum (ohne util.js, damit das Modul auch ohne Browser läuft) ----------
const pad = (n) => String(n).padStart(2, '0');
const nextDay = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  const x = new Date(Date.UTC(y, m - 1, d + 1));
  return `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`;
};
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
const dm = (s) => `${s.slice(8, 10)}.${s.slice(5, 7)}.`;
const dmy = (s) => `${dm(s)}${s.slice(0, 4)}`;
const WEEKDAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
const WEEKDAYS_LONG = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
const dow = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
const weekday = (s) => WEEKDAYS[dow(s)];
const berlinFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const berlin = (ts) => {
  const p = Object.fromEntries(berlinFmt.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
};

// ---------- Zahlen ----------
const de = (x, digits = 1) => x.toLocaleString('de-DE', { maximumFractionDigits: digits });
const pct = (x) => `${Math.round(x * 100)}\u00a0%`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const duration = (days) => {
  if (days < 14) return plural(days, 'Tag', 'Tage');
  const w = Math.floor(days / 7), r = days % 7;
  return `${plural(days, 'Tag', 'Tage')} (${plural(w, 'Woche', 'Wochen')}${r ? ` und ${plural(r, 'Tag', 'Tage')}` : ''})`;
};

// ---------- Statistik ----------
// data: { checks, rolls, taskChecks, penaltyChecks } (Zeilen aus Supabase)
//   rolls: day, slot, result, detail, task_text, base_text, alt_used, rolled_by, rolled_at
//   taskChecks: day, slot, checked_at · penaltyChecks: day, slot, done_at · checks: day, checked_at
// opts.taskClosed(ds) / opts.confirmClosed(ds): Ist die Frist für diesen Tag vorbei?
// Ohne Angabe gilt alles als abgeschlossen. Noch offene Fristen zählen als "läuft noch".
export function computeSummary(e, data, opts = {}) {
  const taskClosed = opts.taskClosed ?? (() => true);
  const confirmClosed = opts.confirmClosed ?? (() => true);
  const confirmed = new Map(data.checks.map((r) => [r.day, r]));
  const done = new Map(data.taskChecks.map((r) => [`${r.day}|${r.slot}`, r]));
  const late = new Map(data.penaltyChecks.map((r) => [`${r.day}|${r.slot}`, r]));
  const rollsByDay = new Map();
  for (const r of data.rolls) {
    if (r.day < e.start_date || r.day > e.end_date) continue;
    if (!rollsByDay.has(r.day)) rollsByDay.set(r.day, []);
    rollsByDay.get(r.day).push(r);
  }
  for (const list of rollsByDay.values()) list.sort((a, b) => a.slot - b.slot);

  const s = {
    days: [], entries: [], openList: [],
    total: 0, onTime: 0, late: 0, open: 0, pending: 0, auto: 0, alt: 0, preRolled: 0, skipDays: 0,
    confirmed: 0, confirmPending: 0, perfect: 0, streak: 0, streakStart: null, streakEnd: null,
    sameDay: 0, nextDay: 0, lateDays: [],
  };
  const taskStats = new Map();
  const results = [];
  const wd = Array.from({ length: 7 }, () => ({ decided: 0, onTime: 0 }));
  let run = 0, runStart = null;
  const skipSet = new Set(e.skip_days || []);

  for (let ds = e.start_date; ds <= e.end_date; ds = nextDay(ds)) {
    const rolls = rollsByDay.get(ds) || [];
    // Ausnahmetag: zählt weder für Aufgaben noch für Bestätigungen, unterbricht keine Serie
    if (skipSet.has(ds) && !rolls.length) {
      s.skipDays++;
      const n = e.skip_names?.[ds] || {};
      s.days.push({ day: ds, st: 'skip', conf: null, confPending: false, skipName: n.title || n.label || null });
      continue;
    }
    let dOpen = 0, dLate = 0, dPending = 0;
    for (const r of rolls) {
      const k = `${ds}|${r.slot}`;
      const status = done.has(k) ? 'done' : late.has(k) ? 'late' : taskClosed(ds) ? 'penalty' : 'pending';
      s.total++;
      if (!r.rolled_by) s.auto++;
      if (r.alt_used) s.alt++;
      if (r.rolled_at && berlin(r.rolled_at).date < ds) s.preRolled++;
      if (Number.isFinite(Number(r.result)) && r.result != null) results.push(Number(r.result));

      const ts = taskStats.get(r.task_text) || { text: r.task_text, n: 0, done: 0, late: 0 };
      ts.n++;
      if (status === 'done') {
        s.onTime++; ts.done++;
        const at = done.get(k).checked_at;
        if (at) {
          const b = berlin(at);
          if (b.date <= ds) s.sameDay++; else s.nextDay++;
        }
      } else if (status === 'late') {
        s.late++; dLate++; ts.late++;
        const at = late.get(k).done_at;
        if (at) s.lateDays.push(Math.max(1, daysBetween(ds, berlin(at).date)));
      } else if (status === 'pending') { s.pending++; dPending++; }
      else { s.open++; dOpen++; s.openList.push({ day: ds, text: r.task_text }); }
      if (status !== 'pending') { wd[dow(ds)].decided++; if (status === 'done') wd[dow(ds)].onTime++; }
      taskStats.set(r.task_text, ts);
      s.entries.push({ day: ds, slot: r.slot, text: r.task_text, base: r.base_text, result: r.result, detail: r.detail, status, auto: !r.rolled_by, alt: !!r.alt_used });
    }

    // Noch nicht gewürfelt, aber die Frist läuft noch
    if (!rolls.length && e.tasks_per_day > 0 && !taskClosed(ds)) dPending++;
    let conf = e.daily_confirm ? confirmed.has(ds) : null;
    if (conf) s.confirmed++;
    const confPending = conf === false && !confirmClosed(ds);
    if (confPending) { s.confirmPending++; conf = null; }
    let st;
    if (dOpen || (!rolls.length && conf === false)) st = 'bad';
    else if (dPending || confPending) st = 'pending';
    else if (!rolls.length && conf === null) st = 'none';
    else if (dLate || conf === false) st = 'partial';
    else st = 'perfect';
    s.days.push({ day: ds, st, conf, confPending });

    if (st === 'perfect') {
      s.perfect++;
      if (!run) runStart = ds;
      run++;
      if (run > s.streak) { s.streak = run; s.streakStart = runStart; s.streakEnd = ds; }
    } else if (st !== 'none' && st !== 'pending') run = 0;
  }

  s.dayCount = s.days.length;
  s.skipList = s.days.filter((d) => d.st === 'skip');
  s.activeDays = s.days.filter((d) => !['none', 'pending', 'skip'].includes(d.st)).length;
  s.pendingDays = s.days.filter((d) => d.st === 'pending').length;
  s.decided = s.total - s.pending;
  s.confDays = s.dayCount - s.confirmPending - s.skipDays;
  s.manual = s.total - s.auto;
  s.topTasks = [...taskStats.values()].sort((a, b) => b.n - a.n || a.text.localeCompare(b.text, 'de')).slice(0, 5);
  s.distinctTasks = taskStats.size;
  s.avgLateDays = s.lateDays.length ? s.lateDays.reduce((a, b) => a + b, 0) / s.lateDays.length : null;
  s.maxLateDays = s.lateDays.length ? Math.max(...s.lateDays) : null;

  // Stärkster / schwächster Wochentag (erst ab zwei Wochen sinnvoll)
  if (s.dayCount >= 14) {
    const ranked = wd.map((w, i) => ({ i, ...w, ratio: w.decided ? w.onTime / w.decided : null }))
      .filter((w) => w.decided >= 2).sort((a, b) => b.ratio - a.ratio || b.decided - a.decided);
    if (ranked.length >= 3 && ranked[0].ratio !== ranked.at(-1).ratio) {
      s.bestDay = { name: WEEKDAYS_LONG[ranked[0].i], ratio: ranked[0].ratio };
      s.worstDay = { name: WEEKDAYS_LONG[ranked.at(-1).i], ratio: ranked.at(-1).ratio };
    }
  }

  s.dice = diceStats(e, results);

  // Hauptkennzahl: pünktlich erledigte Aufgaben, sonst bestätigte Tage
  if (s.decided) s.score = { ratio: s.onTime / s.decided, label: 'der Aufgaben pünktlich gemeldet' };
  else if (e.daily_confirm && s.confDays) s.score = { ratio: s.confirmed / s.confDays, label: 'der Tage bestätigt' };
  else s.score = null;
  return s;
}

// Würfelstatistik: Häufigkeiten, Durchschnitt, Vergleich mit der Formel
function diceStats(e, results) {
  if (!results.length) return null;
  const counts = new Map();
  for (const v of results) counts.set(v, (counts.get(v) || 0) + 1);
  const n = results.length;
  const d = {
    n,
    avg: results.reduce((a, b) => a + b, 0) / n,
    min: Math.min(...results),
    max: Math.max(...results),
    counts,
    top: [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 3).map(([v, c]) => ({ v, c })),
    expr: e.dice_expr || null,
  };
  // Seltenste gewürfelte Zahlen (ohne die, die schon bei den häufigsten stehen)
  const topSet = new Set(d.top.map((t) => t.v));
  d.rare = [...counts.entries()].filter(([v]) => !topSet.has(v))
    .sort((a, b) => a[1] - b[1] || a[0] - b[0]).slice(0, 3).map(([v, c]) => ({ v, c }));
  try {
    if (!e.dice_expr) throw new Error('keine Formel');
    const dist = Dice.distribution(Dice.parse(e.dice_expr));
    const prob = (v) => (v >= dist.lo && v < dist.lo + dist.p.length ? dist.p[v - dist.lo] : 0);
    d.lo = dist.lo;
    d.hi = dist.lo + dist.p.length - 1;
    d.mean = dist.p.reduce((acc, p, i) => acc + p * (dist.lo + i), 0);
    for (const t of [...d.top, ...d.rare]) t.expected = prob(t.v) * n;
    // Tendenz: Abweichung des Durchschnitts, gemessen an der Spanne der Formel
    const rel = (d.avg - d.mean) / Math.max(1, d.hi - d.lo);
    d.trend = Math.abs(rel) < 0.04 ? { icon: '➡️', text: 'genau im Schnitt' }
      : rel > 0 ? { icon: '↗️', text: rel > 0.12 ? 'deutlich hoch' : 'eher hoch' }
        : { icon: '↘️', text: rel < -0.12 ? 'deutlich niedrig' : 'eher niedrig' };
    // Größte Abweichung nach oben: die "Glückszahl" dieses Events
    let lucky = null;
    for (const [v, c] of counts) {
      const exp = prob(v) * n;
      if (c >= 2 && exp > 0 && (!lucky || c / exp > lucky.factor)) lucky = { v, c, expected: exp, factor: c / exp };
    }
    if (lucky && lucky.factor >= 1.5) d.lucky = lucky;
    if (d.hi - d.lo <= 20) {
      d.never = [];
      for (let v = d.lo; v <= d.hi; v++) if (!counts.has(v) && prob(v) > 0) d.never.push(v);
    }
  } catch { /* ohne Formel nur die reinen Zahlen */ }
  return d;
}

function verdict(s) {
  if (!s.score) return null;
  const r = s.score.ratio;
  if (s.pendingDays) return r === 1 ? 'Bisher makellos. 🏆' : r >= 0.6 ? 'Bisher gut dabei. 👍' : 'Zwischenstand.';
  if (r === 1 && !s.open) return 'Makellos. Alles pünktlich erledigt. 🏆';
  if (r >= 0.85) return 'Starke Leistung! 💪';
  if (r >= 0.6) return 'Solide durchgezogen. 👍';
  if (r >= 0.3) return 'Da ist noch Luft nach oben.';
  return 'Das war wohl nicht ganz die Zeit dafür …';
}

// ---------- Discord ----------
// Discord-Markdown in Nutzertexten entschärfen
export const escapeDiscord = (t) => String(t ?? '').replace(/[\\*_~`|>#[\]<]/g, '\\$&');
const cut = (t, n) => (t.length <= n ? t : t.slice(0, n - 1) + '…');
const DAY_EMOJI = { perfect: '🟩', partial: '🟨', bad: '🟥', pending: '🟦', skip: '🟪', none: '⬜' };
const bar = (r) => { const n = Math.round(r * 10); return '▰'.repeat(n) + '▱'.repeat(10 - n); };

export const colorInt = (id) => parseInt(COLORS[id % COLORS.length].slice(1), 16);

// Verlauf als Wochenzeilen: "`01.12.` 🟩🟩🟨🟩🟩🟥🟩"
function dayGrid(s) {
  const lines = [];
  for (let i = 0; i < s.days.length; i += 7) {
    const chunk = s.days.slice(i, i + 7);
    lines.push(`\`${dm(chunk[0].day)}\` ${chunk.map((d) => DAY_EMOJI[d.st]).join('')}`);
  }
  return lines.join('\n');
}

// Zeilen sammeln, bis ein Feld (max. 1024 Zeichen) voll ist
function fitLines(lines, total, max = 1000) {
  const out = [];
  let len = 0;
  for (const ln of lines) {
    if (len + ln.length + 1 > max - 30) break;
    out.push(ln);
    len += ln.length + 1;
  }
  if (total > out.length) out.push(`… und ${total - out.length} weitere`);
  return out.join('\n');
}

export function buildEmbed(e, s, { siteUrl } = {}) {
  const desc = [`**${dmy(e.start_date)} – ${dmy(e.end_date)}** · ${duration(s.dayCount)}${s.skipDays ? `, davon ${plural(s.skipDays, 'Ausnahmetag', 'Ausnahmetage')}` : ''}`];
  if (s.score) {
    desc.push('', `${bar(s.score.ratio)}  **${pct(s.score.ratio)}** ${s.score.label}`, `*${verdict(s)}*`);
  }
  if (s.pendingDays) desc.push('*Zwischenstand: Für die letzten Tage läuft die Frist noch.*');
  if (s.activeDays || s.pendingDays || s.skipDays) {
    const grid = dayGrid(s);
    if (grid.length < 2600) {
      const legend = ['🟩 alles pünktlich', '🟨 nachgeholt oder unbestätigt', '🟥 offen'];
      if (s.pendingDays) legend.push('🟦 Frist läuft noch');
      if (s.skipDays) legend.push('🟪 Ausnahmetag');
      legend.push('⬜ nichts fällig');
      desc.push('', '**Verlauf**', grid, `*${legend.join(' · ')}*`);
    }
  }

  const fields = [];
  const inline = (name, value) => fields.push({ name, value: String(value), inline: true });
  const block = (name, value) => fields.push({ name, value: cut(String(value), 1024), inline: false });

  // Kennzahlen in festen Dreierreihen. Fehlt ein optionales Feld, füllt ein
  // unsichtbarer Platzhalter die Lücke, damit die Reihen nicht verrutschen.
  const f = (name, value) => ({ name, value: String(value), inline: true });
  const rows = [
    [
      s.total ? f('🎲 Gewürfelt', `${plural(s.total, 'Aufgabe', 'Aufgaben')}${s.auto ? `\n*davon ${s.auto}× automatisch*` : ''}`) : null,
      s.total ? f('✅ Pünktlich gemeldet', `${s.onTime} von ${s.decided}`) : null,
      s.sameDay || s.nextDay ? f('⏰ Wann gemeldet', `${s.sameDay}× noch am Tag selbst\n${s.nextDay}× am Folgetag bis ${DEADLINE_HOUR} Uhr`) : null,
    ],
    [
      s.alt ? f('🔁 Cooldown-Alternative', `${s.alt}×`) : null,
      s.total ? f('↺ Als Strafe nachgeholt', String(s.late)) : null,
      s.avgLateDays != null ? f('⌛ Strafen nachgeholt', `Ø nach ${de(s.avgLateDays)} ${s.avgLateDays === 1 ? 'Tag' : 'Tagen'}\n*längstens ${plural(s.maxLateDays, 'Tag', 'Tage')}*`) : null,
    ],
    [
      s.bestDay ? f('📆 Wochentage', `Lieblingstag: **${s.bestDay.name}** (${pct(s.bestDay.ratio)})\nFaulenztag: **${s.worstDay.name}** (${pct(s.worstDay.ratio)})`) : null,
      e.daily_confirm ? f('📅 Tagesbestätigung', `${s.confirmed} von ${s.confDays} Tagen`) : null,
      s.pending ? f('⏳ Frist läuft', String(s.pending)) : null,
    ],
  ].map((r) => r.filter(Boolean)).filter((r) => r.length);
  rows.forEach((r, i) => {
    if (i < rows.length - 1) while (r.length < 3) r.push(f('\u200b', '\u200b'));
    fields.push(...r);
  });

  // Ausnahmetage mit ihren Namen
  if (s.skipList.length) {
    const lines = s.skipList.map((d) => `\`${dm(d.day)}\` ${d.skipName ? escapeDiscord(cut(d.skipName, 60)) : '*Ausnahmetag*'}`);
    block('🟪 Ausnahmetage', fitLines(lines, lines.length));
  }

  // Würfel: eine kompakte Zeile über die volle Breite, darunter häufigste | seltenste
  const d = s.dice;
  if (d) {
    const info = [];
    if (d.expr) info.push(`Formel \`${escapeDiscord(d.expr)}\``);
    info.push(`Ø gewürfelt **${de(d.avg)}**`);
    if (d.mean != null) info.push(`Ø laut Formel ${de(d.mean)}`, `${d.trend.icon} ${d.trend.text}`);
    info.push(`Spanne ${d.min}–${d.max}${d.lo != null ? ` *(möglich ${d.lo}–${d.hi})*` : ''}`);
    block('🎲 Würfel', info.join(' · '));
    const numLine = (t, mark) => `${mark} **${t.v}** · ${t.c}×${t.expected != null ? ` *(erw. ${de(t.expected)})*` : ''}`;
    const top = d.top.map((t, i) => numLine(t, ['🥇', '🥈', '🥉'][i]));
    if (d.lucky) top.push(`🍀 Glückszahl **${d.lucky.v}** *(${de(d.lucky.factor)}× so oft)*`);
    inline('🔢 Häufigste Zahlen', top.join('\n'));
    if (d.rare.length || d.never?.length) {
      const rare = d.rare.map((t) => numLine(t, '▫️'));
      if (d.never?.length) rare.push(`🙈 Nie: ${d.never.join(', ')}`);
      inline('🔍 Seltenste Zahlen', rare.join('\n'));
    }
  }

  if (s.topTasks.length) {
    const lines = s.topTasks.map((t) => {
      const extra = [t.done ? `${t.done}× pünktlich` : null, t.late ? `${t.late}× nachgeholt` : null].filter(Boolean).join(', ');
      return `**${t.n}×** ${escapeDiscord(cut(t.text, 110))}${extra ? ` · ${extra}` : ''}`;
    });
    block(`🎯 Häufigste Aufgaben (${s.distinctTasks} verschiedene)`, fitLines(lines, lines.length));
  }
  if (s.openList.length) {
    const lines = s.openList.slice(0, 10).map((p) => `\`${dm(p.day)}\` ${escapeDiscord(cut(p.text, 100))}`);
    block('⚠️ Noch offene Strafen', fitLines(lines, s.openList.length));
  }

  const embed = {
    title: cut(`🗓️ ${e.title}`, 256),
    description: cut(desc.join('\n'), 4096),
    color: colorInt(e.id),
    fields: fields.slice(0, 25),
    // Discord hängt den Zeitstempel selbst an: "… • Heute um 12:41 Uhr"
    footer: { text: `Eventkalender · ${s.pendingDays ? 'Zwischenstand' : 'Abschlussbericht'}` },
    timestamp: new Date().toISOString(),
  };
  if (siteUrl && /^https:\/\//.test(siteUrl)) embed.url = siteUrl;
  // Sicherheitsnetz für Discords Gesamtlimit: unwichtigste Felder zuerst weglassen
  while (embedLength(embed) > 5900 && embed.fields.length) embed.fields.pop();
  return { username: 'Kalender', embeds: [embed] };
}

// Gesamtlänge laut Discord-Regeln (max. 6000 Zeichen pro Nachricht)
export function embedLength(embed) {
  return (embed.title || '').length + (embed.description || '').length + (embed.footer?.text || '').length
    + (embed.fields || []).reduce((n, f) => n + f.name.length + f.value.length, 0);
}

// ---------- Markdown-Export (vollständiges Protokoll zum Archivieren) ----------
const STATUS_MD = { done: '✅ pünktlich', late: '↺ als Strafe nachgeholt', penalty: '❗ offen', pending: '⏳ Frist läuft' };
const mdCell = (t) => String(t ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function buildMarkdown(e, s) {
  const out = [`# ${e.title}`, '', `**Zeitraum:** ${dmy(e.start_date)} – ${dmy(e.end_date)}, ${duration(s.dayCount)}${s.skipDays ? `, davon ${plural(s.skipDays, 'Ausnahmetag', 'Ausnahmetage')}` : ''}`];
  if (s.score) out.push(`**${s.pendingDays ? 'Zwischenstand' : 'Ergebnis'}:** ${pct(s.score.ratio)} ${s.score.label}. ${verdict(s)}`);

  out.push('', '## Aufgaben', '');
  if (s.total) {
    out.push(`- Gewürfelt: ${plural(s.total, 'Aufgabe', 'Aufgaben')} (${s.manual}× von Hand, ${s.auto}× automatisch vom Server)`);
    out.push(`- Pünktlich gemeldet: ${s.onTime} von ${s.decided}`);
    out.push(`- Als Strafe nachgeholt: ${s.late}${s.avgLateDays != null ? ` (im Schnitt nach ${de(s.avgLateDays)} Tagen, längstens ${plural(s.maxLateDays, 'Tag', 'Tage')})` : ''}`);
    out.push(`- Noch offen: ${s.open}`);
    if (s.pending) out.push(`- Frist läuft noch: ${s.pending}`);
    if (s.sameDay || s.nextDay) out.push(`- Davon gemeldet: ${s.sameDay}× noch am Tag selbst, ${s.nextDay}× am Folgetag bis ${DEADLINE_HOUR} Uhr`);
    if (s.alt) out.push(`- Cooldown-Alternative: ${s.alt}×`);
    if (s.preRolled) out.push(`- Vorab gewürfelt: ${s.preRolled}×`);
  } else out.push('- Keine Tagesaufgaben');
  if (e.daily_confirm) out.push(`- Tagesbestätigung: ${s.confirmed} von ${s.confDays} Tagen${e.daily_label ? ` („${e.daily_label}“)` : ''}`);
  if (s.activeDays) out.push(`- Tage ohne Patzer: ${s.perfect} von ${s.activeDays}, längste Serie: ${plural(s.streak, 'Tag', 'Tage')} am Stück${s.streak ? ` (${dmy(s.streakStart)} – ${dmy(s.streakEnd)})` : ''}`);
  if (s.bestDay) out.push(`- Lieblingstag: ${s.bestDay.name} (${pct(s.bestDay.ratio)}), Faulenztag: ${s.worstDay.name} (${pct(s.worstDay.ratio)})`);

  const d = s.dice;
  if (d) {
    out.push('', '## Würfel', '');
    if (d.expr) out.push(`- Formel: \`${d.expr}\``);
    out.push(`- Ø gewürfelt: ${de(d.avg)}${d.mean != null ? `, Ø laut Formel: ${de(d.mean)}, Tendenz: ${d.trend.text}` : ''}`);
    out.push(`- Gewürfelte Spanne: ${d.min} bis ${d.max}${d.lo != null ? ` (möglich ${d.lo} bis ${d.hi})` : ''}`);
    if (d.lucky) out.push(`- Glückszahl: ${d.lucky.v} (${d.lucky.c}×, ${de(d.lucky.factor)}× so oft wie erwartet)`);
    if (d.never?.length) out.push(`- Nie gefallen: ${d.never.join(', ')}`);
    out.push('', '| Zahl | Anzahl | Erwartet |', '| ---: | ---: | ---: |');
    for (const [v, c] of [...d.counts.entries()].sort((a, b) => a[0] - b[0])) {
      const exp = d.top.find((t) => t.v === v)?.expected;
      const expected = d.mean != null ? de(exp ?? expectedFor(e, v, d.n)) : '–';
      out.push(`| ${v} | ${c} | ${expected} |`);
    }
  }

  if (s.topTasks.length) {
    out.push('', `## Häufigste Aufgaben (${s.distinctTasks} verschiedene)`, '');
    for (const t of s.topTasks) {
      const extra = [t.done ? `${t.done}× pünktlich` : null, t.late ? `${t.late}× nachgeholt` : null].filter(Boolean).join(', ');
      out.push(`- ${t.n}× ${t.text}${extra ? ` (${extra})` : ''}`);
    }
  }

  if (s.entries.length || e.daily_confirm) {
    out.push('', '## Tag für Tag', '');
    const head = ['Datum'];
    if (e.daily_confirm) head.push('Bestätigt');
    if (s.entries.length) head.push('Wurf', 'Aufgabe', 'Status');
    out.push(`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`);
    const byDay = new Map();
    for (const en of s.entries) { if (!byDay.has(en.day)) byDay.set(en.day, []); byDay.get(en.day).push(en); }
    for (const day of s.days) {
      const list = byDay.get(day.day) || [null];
      list.forEach((en, i) => {
        const row = [i === 0 ? `${weekday(day.day)} ${dmy(day.day)}` : ''];
        const free = day.st === 'skip';
        if (e.daily_confirm) row.push(i === 0 ? (free ? '☾' : day.conf ? '✅' : day.confPending ? '⏳' : '–') : '');
        if (s.entries.length) {
          row.push(en ? mdCell(en.detail ?? en.result ?? '') : '');
          row.push(en ? mdCell(en.text) + (en.alt ? ` *(Alternative für „${mdCell(en.base)}“)*` : '') : free ? `*${mdCell(day.skipName || 'Ausnahmetag')}*` : '–');
          row.push(en ? STATUS_MD[en.status] + (en.auto ? ', autom. gewürfelt' : '') : '');
        }
        out.push(`| ${row.join(' | ')} |`);
      });
    }
  }

  if (e.description) out.push('', '## Beschreibung', '', e.description.trim());
  out.push('', `*Exportiert am ${new Date().toLocaleString('de-DE', { timeZone: TZ })}*`, '');
  return out.join('\n');
}

function expectedFor(e, v, n) {
  try {
    const dist = Dice.distribution(Dice.parse(e.dice_expr));
    return (v >= dist.lo && v < dist.lo + dist.p.length ? dist.p[v - dist.lo] : 0) * n;
  } catch { return 0; }
}
