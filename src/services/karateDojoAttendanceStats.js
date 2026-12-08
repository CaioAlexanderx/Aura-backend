// ============================================================
// AURA DOJÔ — #1496: assiduidade (%) por aluno e por turma
//
// Assiduidade = presenças ÷ aulas MARCADAS, num período [from, to].
//
// REGRAS (definidas pela Sensei em 08/12/2026 — se ela mudar alguma, é
// AQUI que se ajusta; nenhum outro lugar do código decide isso):
//
//  1. Só conta o que foi MARCADO. Cada registro em karate_dojo_attendance
//     é uma aula do aluno: present=true soma presença, present=false soma
//     falta. "Não marcado" (sem registro) NÃO conta nada: nem presença,
//     nem falta, nem aula. Motivo: o aluno fica matriculado em mais de uma
//     turma (ex.: Iniciante seg/qua + Geral sex) só pra poder receber a
//     presença; nos dias em que ele não faz aquela turma, fica não marcado
//     e isso não pode derrubar o %.
//  2. A matrícula não muda a conta: presença em qualquer turma vale. O %
//     é mostrado por turma (by_class) e o geral junta todas.
//  3. % da turma = presenças ÷ marcações de todos os alunos naquela turma.
//  4. ALERTA de baixa frequência: % < LOW_PCT (com pelo menos
//     LOW_PCT_MIN_MARKED aulas marcadas, pra não alarmar aluno novo)
//     OU ABSENCE_STREAK_ALERT faltas seguidas (marcadas).
//  5. Assiduidade NÃO bloqueia exame por enquanto (só é mostrada).
//
// Períodos padrão do app: 30 dias, 3, 6 e 12 meses (intervalos usuais
// entre exames) + datas livres.
//
// O cálculo é uma função PURA (computeAttendanceStats) sobre linhas já
// buscadas — testável sem banco. Datas sempre como STRING 'YYYY-MM-DD'
// (comparação lexicográfica é cronológica; nada de new Date('YYYY-MM-DD')).
// ============================================================
'use strict';

const LOW_PCT = 60;
const LOW_PCT_MIN_MARKED = 4;
const ABSENCE_STREAK_ALERT = 3;
const DEFAULT_PERIOD_DAYS = 30;
const MAX_PERIOD_DAYS = 400;
const SUMMARY_WINDOWS = Object.freeze([
  { key: '30d', days: 30 },
  { key: '3m', days: 90 },
  { key: '6m', days: 180 },
  { key: '12m', days: 365 },
]);

const THRESHOLDS = Object.freeze({
  low_pct: LOW_PCT,
  low_pct_min_marked: LOW_PCT_MIN_MARKED,
  absence_streak: ABSENCE_STREAK_ALERT,
});

function pct(num, den) {
  if (!den) return null;
  return Math.round((num / den) * 1000) / 10;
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
 * @param {Array<{class_id,student_id}>} p.enrollments  matrículas atuais (só informativo)
 * @param {Array<{class_id,student_id,date,present}>} p.records
 * @param {string} p.from  'YYYY-MM-DD'
 * @param {string} p.to    'YYYY-MM-DD'
 */
function computeAttendanceStats({ students, classes, enrollments, records, from, to }) {
  const recs = (records || []).filter((r) => r && r.date >= from && r.date <= to);
  const className = new Map((classes || []).map((c) => [c.id, c.name]));
  const studentIds = new Set((students || []).map((s) => s.id));

  const enrolled = new Set((enrollments || []).map((e) => `${e.student_id}|${e.class_id}`));
  const recsBy = new Map(); // sid -> registros
  for (const r of recs) {
    if (!studentIds.has(r.student_id)) continue;
    if (!recsBy.has(r.student_id)) recsBy.set(r.student_id, []);
    recsBy.get(r.student_id).push(r);
  }

  const classAgg = new Map(); // cid -> { marked, present, students:Set, dates:Set, alerts }
  const agg = (cid) => {
    if (!classAgg.has(cid)) classAgg.set(cid, { marked: 0, present: 0, students: new Set(), dates: new Set(), alerts: 0 });
    return classAgg.get(cid);
  };
  for (const e of enrollments || []) if (studentIds.has(e.student_id)) agg(e.class_id).students.add(e.student_id);

  const outStudents = [];
  for (const s of students || []) {
    const mine = (recsBy.get(s.id) || []).slice().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    const per = new Map(); // cid -> { marked, present }
    let present = 0;
    let lastPresent = null;
    for (const r of mine) {
      if (!per.has(r.class_id)) per.set(r.class_id, { marked: 0, present: 0 });
      const c = per.get(r.class_id);
      c.marked += 1;
      const a = agg(r.class_id);
      a.marked += 1;
      a.students.add(s.id);
      a.dates.add(r.date);
      if (r.present === true) {
        c.present += 1;
        a.present += 1;
        present += 1;
        if (!lastPresent) lastPresent = r.date;
      }
    }
    // faltas seguidas: das marcações mais recentes para trás, até a 1ª presença
    let streak = 0;
    for (const r of mine) {
      if (r.present === true) break;
      streak += 1;
    }
    const marked = mine.length;
    const p = pct(present, marked);
    const reasons = [];
    if (p != null && marked >= LOW_PCT_MIN_MARKED && p < LOW_PCT) reasons.push('low_pct');
    if (streak >= ABSENCE_STREAK_ALERT) reasons.push('absence_streak');

    const byClass = [...per.entries()].map(([cid, c]) => ({
      class_id: cid,
      class_name: className.get(cid) || null,
      enrolled: enrolled.has(`${s.id}|${cid}`),
      marked: c.marked,
      present: c.present,
      absent: c.marked - c.present,
      pct: pct(c.present, c.marked),
    })).sort((a, b) => String(a.class_name).localeCompare(String(b.class_name)));

    if (reasons.length) for (const cid of per.keys()) agg(cid).alerts += 1;

    outStudents.push({
      student_id: s.id,
      full_name: s.full_name,
      belt_label: s.belt_label || null,
      // escala única do #1481 (Branca 10 … Preta 91+): o app ordena por faixa
      belt_order: s.belt_order != null ? Number(s.belt_order) : null,
      marked,
      present,
      absent: marked - present,
      pct: p,
      last_present_date: lastPresent,
      absence_streak: streak,
      alert: reasons.length > 0,
      alert_reasons: reasons,
      by_class: byClass,
    });
  }

  const outClasses = (classes || []).map((c) => {
    const a = classAgg.get(c.id) || { marked: 0, present: 0, students: new Set(), dates: new Set(), alerts: 0 };
    return {
      class_id: c.id,
      class_name: c.name,
      sessions: a.dates.size, // dias com pelo menos uma marcação
      students: a.students.size,
      marked: a.marked,
      present: a.present,
      pct: pct(a.present, a.marked),
      alerts: a.alerts,
    };
  });

  const totMarked = outStudents.reduce((n, s) => n + s.marked, 0);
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
      marked: totMarked,
      present: totPresent,
      pct: pct(totPresent, totMarked),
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
    out.push({ month: from.slice(0, 7), marked: s.marked, present: s.present, pct: s.pct });
  }
  return out;
}

module.exports = {
  LOW_PCT,
  LOW_PCT_MIN_MARKED,
  ABSENCE_STREAK_ALERT,
  SUMMARY_WINDOWS,
  DEFAULT_PERIOD_DAYS,
  MAX_PERIOD_DAYS,
  THRESHOLDS,
  computeAttendanceStats,
  monthlySeries,
  resolvePeriod,
  addDays,
};
