// Würfeltest: wertet Probewürfe des Servers aus.
// Reine Rechenlogik ohne DOM, damit sie sich leicht prüfen lässt.
//
// Tests (alle vergleichen mit dem, was ein FAIRER Würfel mit dieser Formel liefert):
//   * Häufigkeit jedes Ergebnisses (Chi-Quadrat-Anpassungstest)
//   * Durchschnitt (z-Test)
//   * einzelne Würfelaugen (Chi-Quadrat, je Würfelgröße)
//   * Pi-Schätzung aus Paaren von Würfelaugen (Viertelkreis)
//   * Auffälligkeiten in der Reihenfolge: Zusammenhang aufeinanderfolgender
//     Würfe, gleiche Ergebnisse direkt hintereinander, erste vs. zweite Hälfte
import { Dice } from './dice.js';

// ---------- Statistik-Helfer ----------
// Komplementäre Fehlerfunktion (Numerical Recipes, Genauigkeit ~1e-7)
function erfc(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418
    + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587
    + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}
// Zweiseitiger p-Wert zu einem z-Wert
export const pFromZ = (z) => Math.min(1, erfc(Math.abs(z) / Math.SQRT2));

function lnGamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091,
    -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x;
  const tmp = x + 5.5 - (x + 0.5) * Math.log(x + 5.5);
  let ser = 1.000000000190015;
  for (const ci of c) ser += ci / ++y;
  return -tmp + Math.log(2.5066282746310005 * ser / x);
}
// Regularisierte obere unvollständige Gammafunktion Q(a, x)
function gammaQ(a, x) {
  if (x <= 0) return 1;
  if (x < a + 1) {
    let sum = 1 / a, del = sum, ap = a;
    for (let n = 0; n < 500; n++) { ap++; del *= x / ap; sum += del; if (Math.abs(del) < Math.abs(sum) * 1e-12) break; }
    return Math.max(0, 1 - sum * Math.exp(-x + a * Math.log(x) - lnGamma(a)));
  }
  let b = x + 1 - a, c = 1e300, d = 1 / b, h = d;
  for (let i = 1; i < 500; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b; if (Math.abs(d) < 1e-300) d = 1e-300;
    c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-12) break;
  }
  return Math.min(1, Math.exp(-x + a * Math.log(x) - lnGamma(a)) * h);
}
// p-Wert des Chi-Quadrat-Tests
export const chiSquareP = (chi2, df) => (df > 0 ? gammaQ(df / 2, chi2 / 2) : 1);

// Chi-Quadrat-Anpassung; Klassen mit erwartet < 5 werden zusammengelegt
function chiSquare(obs, exp) {
  const bins = [];
  let o = 0, e = 0;
  for (let i = 0; i < obs.length; i++) {
    o += obs[i]; e += exp[i];
    if (e >= 5) { bins.push([o, e]); o = 0; e = 0; }
  }
  if (e > 0 || o > 0) {
    if (bins.length) { bins[bins.length - 1][0] += o; bins[bins.length - 1][1] += e; } else bins.push([o, e]);
  }
  const chi2 = bins.reduce((s, [bo, be]) => s + (be > 0 ? (bo - be) ** 2 / be : 0), 0);
  const df = bins.length - 1;
  return { chi2, df, p: chiSquareP(chi2, df), bins: bins.length };
}

// Bewertung eines p-Werts in Worten
export function rate(p) {
  if (p == null || Number.isNaN(p)) return { level: 'na', text: 'nicht prüfbar' };
  if (p >= 0.05) return { level: 'ok', text: 'unauffällig' };
  if (p >= 0.01) return { level: 'warn', text: 'leicht ungewöhnlich' };
  return { level: 'bad', text: 'auffällig' };
}

// ---------- Auswertung ----------
// e: Event (dice_expr), tasks: [{ text, numbers }], res: Antwort von dice_test
export function analyzeDice(e, tasks, res) {
  const values = res.values || [];
  const n = values.length;
  const dist = Dice.distribution(Dice.parse(e.dice_expr));
  const lo = dist.lo;
  const hi = lo + dist.p.length - 1;
  const prob = (v) => (v >= lo && v <= hi ? dist.p[v - lo] : 0);

  const taskFor = new Map();
  for (const t of tasks || []) for (const num of t.numbers || []) if (!taskFor.has(num)) taskFor.set(num, t.text);

  // 1) Häufigkeiten
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  const outside = values.filter((v) => v < lo || v > hi).length;
  const rows = [];
  for (let v = lo; v <= hi; v++) {
    const p = prob(v);
    if (p === 0 && !counts.has(v)) continue;
    const obs = counts.get(v) || 0;
    const exp = n * p;
    const sd = Math.sqrt(n * p * (1 - p));
    rows.push({ v, task: taskFor.get(v) || null, obs, exp, share: n ? obs / n : 0, p, z: sd > 0 ? (obs - exp) / sd : 0 });
  }
  const freq = chiSquare(rows.map((r) => r.obs), rows.map((r) => r.exp));

  // Aufgaben zusammengefasst (mehrere Zahlen können zur selben Aufgabe gehören)
  const byTask = new Map();
  for (const r of rows) {
    const k = r.task || '–';
    const t = byTask.get(k) || { task: r.task, numbers: [], obs: 0, exp: 0 };
    t.numbers.push(r.v); t.obs += r.obs; t.exp += r.exp;
    byTask.set(k, t);
  }
  const tasksOut = [...byTask.values()].sort((a, b) => b.exp - a.exp);

  // 2) Durchschnitt
  const mean = dist.p.reduce((s, p, i) => s + p * (lo + i), 0);
  const variance = dist.p.reduce((s, p, i) => s + p * (lo + i - mean) ** 2, 0);
  const avg = n ? values.reduce((a, b) => a + b, 0) / n : 0;
  const se = Math.sqrt(variance / Math.max(1, n));
  const meanZ = se > 0 ? (avg - mean) / se : 0;

  // 3) Einzelne Würfelaugen aus den Details ("2d6[3,5]")
  const faces = []; // { s, f } in Wurfreihenfolge
  for (const d of res.details || []) {
    for (const m of String(d).matchAll(/(\d+)d(\d+)\[([\d,]+)\]/g)) {
      const s = Number(m[2]);
      for (const f of m[3].split(',')) faces.push({ s, f: Number(f) });
    }
  }
  const bySides = new Map();
  for (const x of faces) {
    if (!bySides.has(x.s)) bySides.set(x.s, new Array(x.s).fill(0));
    bySides.get(x.s)[x.f - 1]++;
  }
  const faceTests = [...bySides.entries()].map(([s, cnt]) => {
    const total = cnt.reduce((a, b) => a + b, 0);
    const exp = new Array(s).fill(total / s);
    return { sides: s, total, counts: cnt, ...chiSquare(cnt, exp) };
  });

  // 4) Pi: Paare von Augen eines Würfeltyps als Punkte im Einheitsquadrat.
  //    Liegt (x, y) im Viertelkreis, zählt der Punkt. Anteil × 4 ≈ Pi.
  //    Weil Würfelaugen nur ein Raster ergeben, liefert auch ein perfekter
  //    Würfel nicht exakt Pi; verglichen wird darum mit dem Wert, den ein
  //    fairer Würfel auf genau diesem Raster erwarten lässt.
  let pi = null;
  const mainSides = [...bySides.entries()].sort((a, b) => b[1].reduce((x, y) => x + y, 0) - a[1].reduce((x, y) => x + y, 0))[0]?.[0];
  if (mainSides) {
    const s = mainSides;
    const seq = faces.filter((x) => x.s === s).map((x) => x.f);
    const coord = (f) => (f - 0.5) / s;
    let inside = 0, pairs = 0;
    for (let i = 0; i + 1 < seq.length; i += 2) {
      pairs++;
      if (coord(seq[i]) ** 2 + coord(seq[i + 1]) ** 2 <= 1) inside++;
    }
    let grid = 0;
    for (let a = 1; a <= s; a++) for (let b = 1; b <= s; b++) if (coord(a) ** 2 + coord(b) ** 2 <= 1) grid++;
    const q0 = grid / (s * s);
    const q = pairs ? inside / pairs : 0;
    const sd = Math.sqrt(q0 * (1 - q0) / Math.max(1, pairs));
    pi = {
      sides: s, pairs, inside,
      estimate: 4 * q,
      fairExpected: 4 * q0,
      error: 4 * q - Math.PI,
      z: sd > 0 ? (q - q0) / sd : 0,
    };
    pi.p = pFromZ(pi.z);
  }

  // 5) Reihenfolge
  // a) Zusammenhang zwischen aufeinanderfolgenden Würfen (Autokorrelation)
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) {
    den += (values[i] - avg) ** 2;
    if (i + 1 < n) num += (values[i] - avg) * (values[i + 1] - avg);
  }
  const lag1 = den > 0 ? num / den : 0;
  const lag1Z = lag1 * Math.sqrt(n);
  // b) Gleiches Ergebnis direkt hintereinander
  let repeats = 0, longest = n ? 1 : 0, run = 1, longestValue = values[0];
  for (let i = 1; i < n; i++) {
    if (values[i] === values[i - 1]) { repeats++; run++; } else run = 1;
    if (run > longest) { longest = run; longestValue = values[i]; }
  }
  const pSame = dist.p.reduce((s, p) => s + p * p, 0);
  const repExp = Math.max(0, n - 1) * pSame;
  const repSd = Math.sqrt(Math.max(1, n - 1) * pSame * (1 - pSame));
  const repZ = repSd > 0 ? (repeats - repExp) / repSd : 0;
  // c) Erste gegen zweite Hälfte (verändert sich der Würfel mit der Zeit?)
  const half = Math.floor(n / 2);
  const m1 = half ? values.slice(0, half).reduce((a, b) => a + b, 0) / half : 0;
  const m2 = n - half ? values.slice(half).reduce((a, b) => a + b, 0) / (n - half) : 0;
  const driftSe = Math.sqrt(variance / Math.max(1, half) + variance / Math.max(1, n - half));
  const driftZ = driftSe > 0 ? (m2 - m1) / driftSe : 0;

  // Gesamturteil: mehrere Tests -> einzelne Ausreißer sind normal.
  const tests = [
    { key: 'freq', label: 'Häufigkeit der Ergebnisse', p: freq.p },
    { key: 'mean', label: 'Durchschnitt', p: pFromZ(meanZ) },
    ...faceTests.map((f) => ({ key: `faces${f.sides}`, label: `Augen der W${f.sides}`, p: f.p })),
    ...(pi ? [{ key: 'pi', label: 'Pi-Test', p: pi.p }] : []),
    { key: 'lag', label: 'Zusammenhang aufeinanderfolgender Würfe', p: pFromZ(lag1Z) },
    { key: 'rep', label: 'Gleiche Ergebnisse direkt hintereinander', p: pFromZ(repZ) },
    { key: 'drift', label: 'Erste gegen zweite Hälfte', p: pFromZ(driftZ) },
  ];
  // "deutlich": ein Test extrem (p < 0,0002) oder zwei Tests sehr klar (p < 0,002).
  // Damit schlägt ein fairer Würfel nur selten falsch an (gemessen < 1 %).
  const k = tests.length;
  const extreme = tests.filter((t) => t.p < 0.0002).length;
  const clear = tests.filter((t) => t.p < 0.002).length;
  const flagged = tests.filter((t) => t.p < 0.01).length;
  let verdict;
  if (outside) verdict = { level: 'bad', text: `${outside} Würfe lagen außerhalb dessen, was die Formel erlaubt. Das darf bei einem korrekten Würfel nie passieren.` };
  else if (extreme || clear >= 2) verdict = { level: 'bad', text: 'Mehrere oder sehr deutliche Auffälligkeiten. Am besten den Test wiederholen; tritt es wieder auf, lohnt ein genauer Blick.' };
  else if (flagged) verdict = { level: 'warn', text: `${flagged === 1 ? 'Ein Test' : `${flagged} Tests`} von ${k} ${flagged === 1 ? 'ist' : 'sind'} auffällig. Bei so vielen Tests passiert das auch mit einem fairen Würfel ab und zu. Wiederhole den Test: verschwindet es, ist alles in Ordnung.` };
  else {
    const mild = tests.filter((t) => t.p < 0.05).length;
    verdict = { level: 'ok', text: mild
      ? `Keine Auffälligkeiten. ${mild === 1 ? 'Ein Test ist' : `${mild} Tests sind`} leicht ungewöhnlich, das ist bei ${k} Tests ganz normal. Der Würfel verhält sich wie ein fairer Würfel.`
      : `Alle ${k} Tests sind unauffällig. Der Würfel verhält sich wie ein fairer Würfel.` };
  }

  return {
    n, requested: res.requested, max: res.max, ms: res.ms, expr: e.dice_expr,
    lo, hi, rows, freq, tasks: tasksOut, outside,
    mean: { theory: mean, observed: avg, sd: Math.sqrt(variance), se, z: meanZ, p: pFromZ(meanZ) },
    faceTests, pi,
    order: {
      lag1, lag1Z, lag1P: pFromZ(lag1Z),
      repeats, repExp, repP: pFromZ(repZ), longest, longestValue,
      m1, m2, driftZ, driftP: pFromZ(driftZ),
    },
    tests, verdict,
  };
}
