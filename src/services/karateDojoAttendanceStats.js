// ============================================================
// AURA DOJÔ — #1496: assiduidade (%) por aluno e por turma
//
// Assiduidade = presenças ÷ aulas esperadas, num período [from, to].
//
// REGRAS (propostas à Sensei em 08/12/2026 — se ela mudar alguma, é
// AQUI que se ajusta; nenhum outro lugar do código decide isso):
//
//  1. AULA = um DIA COM CHAMADA da turma: uma data em que a turma tem
//     pelo menos um registro em karate_dojo_attendance (manual ou QR).
//     Dia de turma sem nenhum registro (feriado, aula cancelada, sensei
//     esqueceu) NÃO conta para ninguém.
//  2. AULA ESPERADA para o aluno numa turma em que ele está matriculado:
//     toda aula da turma a partir da data de matrícula (enrolled_at) —
//     e também qualquer aula em que ele TEM registro, mesmo antes da
//     matrícula (chamada retroativa).
//  3. Aluno matriculado, aula com chamada, mas ele NÃO foi marcado
//     (nem presente nem ausente) → conta como FALTA.
//  4. Presença numa turma em que o aluno NÃO está matriculado (aula
//     extra, ou turma antiga de onde saiu) entra como BÔNUS no % geral
//     (soma no numerador, não no denominador), limitado a 100%. Falta
//     registrada nessa turma é ignorada.
//  5. ALERTA de baixa frequência: % < LOW_PCT (com pelo menos
//     LOW_PCT_MIN_EXPECTED aulas esperadas, pra não alarmar aluno novo)
//     OU ABSENCE_STREAK_ALERT faltas seguidas nas turmas matriculadas.
//
// O cálculo é uma função PURA (computeAttendanceStats) sobre linhas já
// buscadas — testável sem banco. As queries ficam em loadStatsRows.
// Datas sempre como STRING 'YYYY-MM-DD' (comparação lexicográfica é
// cronológica nesse formato; nada de new Date('YYYY-MM-DD')).
// ============================================================
'use strict';

const LOW_PCT = 60;
const LOW_PCT_MIN_EXPECTED = 4;
const ABSENCE_STREAK_ALERT = 3;
const DEFAULT_PERIOD_DAYS = 30;
const MAX_PERIOD_DAYS = 400;

const THRESHOLDS = Object.freeze({
  low_pct: LOW_PCT,
  low_pct_min_expected: LOW_PCT_MIN_EXPECTED,
  absence_streak: ABSENCE_STREAK_ALERT,
});

function pct(num, den) {
  if (!den) return null;
  return Math.min(100, Math.round((num / den) * 1000) / 10);
}

// 'YYYY-MM-DD' ± n dias, tz-safe (UTC puro sobre a string).
function addDays(dateStr, n) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

function daysBetween(a, b) {
  const [y1, m1, d1] = a.split('-').map(Number);
  const [y2, m2, d2] = b.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

/**
 * @param {object} p
 * @param {Array<{id,full_name,belt_label}>} p.students   alunos considerados (ativos)
 * @param {Array<{id,name}>} p.classes
 * @param {Array<{class_id,student_id,enrolled_at}>} p.enrollments  matrículas atuais
 * @param {Array<{class_id,student_id,date,present}>} p.records     presenças NO período
 * @param {string} p.from  'YYYY-MM-DD'
 * @param {string} p.to    'YYYY-MM-DD'
 */
function computeAttendanceStats({ students, classes, enrollments, records, from, to }) {
  const inRange = (d) => d >= from && d <= to;
  const recs = (records || []).filter((r) => r && inRange(r.date));

  // aulas (dias com chamada) por turma, ordenadas
  const sessionsByClass = new Map();
  for (const r of recs) {
    if (!sessionsByClass.has(r.class_id)) sessionsByClass.set(r.class_id, new Set());
    sessionsByClass.get(r.class_id).add(r.date);
  }
  const sessionList = (cid) => [...(sessionsByClass.get(cid) || [])].sort();

  // registro por (turma|aluno|data)
  const recKey = (cid, sid, d) => `${cid}|${sid}|${d}`;
  const recMap = new Map();
  for (const r of recs) recMap.set(recKey(r.class_id, r.student_id, r.date), r.present === true);

  const enrolledBy = new Map(); // sid -> Map(cid -> enrolled_at)
  for (const e of enrollments || []) {
    if (!enrolledBy.has(e.student_id)) enrolledBy.set(e.student_id, new Map());
    enrolledBy.get(e.student_id).set(e.class_id, e.enrolled_at || '0000-01-01');
  }

  const className = new Map((classes || []).map((c) => [c.id, c.name]));
  const studentIds = new Set((students || []).map((s) => s.id));

  // presenças "extra" (turma sem matrícula) por aluno/turma
  const extraBy = new Map(); // sid -> Map(cid -> count)
  for (const r of recs) {
    if (!studentIds.has(r.student_id) || r.present !== true) continue;
    const enr = enrolledBy.get(r.student_id);
    if (enr && enr.has(r.class_id)) continue;
    if (!extraBy.has(r.student_id)) extraBy.set(r.student_id, new Map());
    const m = extraBy.get(r.student_id);
    m.set(r.class_id, (m.get(r.class_id) || 0) + 1);
  }

  const classAgg = new Map(); // cid -> { expected, present, students:Set }
  const outStudents = [];

  for (const s of students || []) {
    const enr = enrolledBy.get(s.id) || new Map();
    const timeline = []; // { date, present } das aulas esperadas (todas as turmas)
    const byClass = [];
    let expected = 0;
    let present = 0;
    let lastPresent = null;

    for (const [cid, enrolledAt] of enr) {
      let ce = 0;
      let cp = 0;
      for (const d of sessionList(cid)) {
        const k = recKey(cid, s.id, d);
        const has = recMap.has(k);
        if (d < enrolledAt && !has) continue;
        const p = has ? recMap.get(k) : false; // não marcado = falta
        ce += 1;
        if (p) cp += 1;
        timeline.push({ date: d, present: p });
      }
      expected += ce;
      present += cp;
      byClass.push({
        class_id: cid,
        class_name: className.get(cid) || null,
        enrolled: true,
        expected: ce,
        present: cp,
        pct: pct(cp, ce),
      });
      if (!classAgg.has(cid)) classAgg.set(cid, { expected: 0, present: 0, students: new Set(), low: 0 });
      const a = classAgg.get(cid);
      a.expected += ce;
      a.present += cp;
      a.students.add(s.id);
    }

    let extra = 0;
    for (const [cid, n] of extraBy.get(s.id) || []) {
      extra += n;
      byClass.push({
        class_id: cid,
        class_name: className.get(cid) || null,
        enrolled: false,
        expected: 0,
        present: n,
        pct: null,
      });
    }

    for (const r of recs) {
      if (r.student_id === s.id && r.present === true && (!lastPresent || r.date > lastPresent)) lastPresent = r.date;
    }

    // faltas seguidas: das aulas esperadas mais recentes para trás, até a
    // primeira presença. Duas turmas no mesmo dia = duas aulas.
    timeline.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    let streak = 0;
    for (const t of timeline) {
      if (t.present) break;
      streak += 1;
    }

    const p = pct(present + extra, expected);
    const lowPct = p != null && expected >= LOW_PCT_MIN_EXPECTED && p < LOW_PCT;
    const lowStreak = streak >= ABSENCE_STREAK_ALERT;
    const reasons = [];
    if (lowPct) reasons.push('low_pct');
    if (lowStreak) reasons.push('absence_streak');

    byClass.sort((a, b) => (a.enrolled === b.enrolled ? String(a.class_name).localeCompare(String(b.class_name)) : a.enrolled ? -1 : 1));

    outStudents.push({
      student_id: s.id,
      full_name: s.full_name,
      belt_label: s.belt_label || null,
      expected,
      present,
      extra,
      absent: expected - present,
      pct: p,
      last_present_date: lastPresent,
      absence_streak: streak,
      alert: reasons.length > 0,
      alert_reasons: reasons,
      by_class: byClass,
    });

    if (reasons.length) {
      for (const cid of enr.keys()) classAgg.get(cid).low += 1;
    }
  }

  const outClasses = (classes || []).map((c) => {
    const a = classAgg.get(c.id) || { expected: 0, present: 0, students: new Set(), low: 0 };
    return {
      class_id: c.id,
      class_name: c.name,
      sessions: (sessionsByClass.get(c.id) || new Set()).size,
      students: a.students.size,
      expected: a.expected,
      present: a.present,
      pct: pct(a.present, a.expected),
      alerts: a.low,
    };
  });

  const totExpected = outStudents.reduce((n, s) => n + s.expected, 0);
  const totPresent = outStudents.reduce((n, s) => n + s.present, 0);

  // ordem padrão: quem precisa de atenção primeiro (alerta, menor %)
  outStudents.sort((a, b) => {
    if (a.alert !== b.alert) return a.alert ? -1 : 1;
    const pa = a.pct == null ? 101 : a.pct;
    const pb = b.pct == null ? 101 : b.pct;
    if (pa !== pb) return pa - pb;
    return String(a.full_name).localeCompare(String(b.full_name));
  });

  return {
    period: { from, to, days: daysBetween(from, to) + 1 },
    thresholds: THRESHOLDS,
    overall: {
      expected: totExpected,
      present: totPresent,
      pct: pct(totPresent, totExpected),
      alerts: outStudents.filter((s) => s.alert).length,
      students: outStudents.length,
    },
    classes: outClasses,
    students: outStudents,
  };
}

// Normaliza ?from&to. Sem nada → últimos DEFAULT_PERIOD_DAYS dias até hoje.
function resolvePeriod(fromArg, toArg, today, isValidDateStr) {
  const to = toArg ? String(toArg).trim() : today;
  const from = fromArg ? String(fromArg).trim() : addDays(to, -(DEFAULT_PERIOD_DAYS - 1));
  if (!isValidDateStr(from) || !isValidDateStr(to)) {
    const e = new Error('from/to devem estar no formato YYYY-MM-DD');
    e.status = 422; e.code = 'VALIDATION_ERROR';
    throw e;
  }
  if (from > to) {
    const e = new Error('from deve ser anterior ou igual a to');
    e.status = 422; e.code = 'VALIDATION_ERROR';
    throw e;
  }
  if (daysBetween(from, to) + 1 > MAX_PERIOD_DAYS) {
    const e = new Error(`Período máximo de ${MAX_PERIOD_DAYS} dias`);
    e.status = 422; e.code = 'VALIDATION_ERROR';
    throw e;
  }
  return { from, to };
}

// Série mês a mês (últimos `months` meses até `today`) de UM aluno.
function monthlySeries({ student, classes, enrollments, records, today, months = 6 }) {
  const [y, m] = today.split('-').map(Number);
  const out = [];
  for (let i = months - 1; i >= 0; i--) {
    const dt = new Date(Date.UTC(y, m - 1 - i, 1));
    const from = dt.toISOString().slice(0, 10);
    const last = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
    const to = last > today ? today : last;
    const st = computeAttendanceStats({ students: [student], classes, enrollments, records, from, to });
    const s = st.students[0];
    out.push({ month: from.slice(0, 7), expected: s.expected, present: s.present, extra: s.extra, pct: s.pct });
  }
  return out;
}

module.exports = {
  LOW_PCT,
  LOW_PCT_MIN_EXPECTED,
  ABSENCE_STREAK_ALERT,
  DEFAULT_PERIOD_DAYS,
  MAX_PERIOD_DAYS,
  THRESHOLDS,
  computeAttendanceStats,
  monthlySeries,
  resolvePeriod,
  addDays,
};
