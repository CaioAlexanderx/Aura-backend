// #1496 — assiduidade (%): regras do cálculo puro.
'use strict';

const {
  computeAttendanceStats, monthlySeries, resolvePeriod, THRESHOLDS,
} = require('../../src/services/karateDojoAttendanceStats');

const C1 = 'c1'; const C2 = 'c2';
const A = { id: 'a', full_name: 'Ana', belt_label: 'Branca' };
const B = { id: 'b', full_name: 'Bruno', belt_label: 'Amarela' };
const classes = [{ id: C1, name: 'Iniciante' }, { id: C2, name: 'Avançada' }];
const rec = (class_id, student_id, date, present) => ({ class_id, student_id, date, present });

describe('computeAttendanceStats', () => {
  const base = { classes, from: '2026-12-01', to: '2026-12-31' };

  test('aula = dia com chamada; não marcado conta como falta', () => {
    const r = computeAttendanceStats({
      ...base,
      students: [A, B],
      enrollments: [
        { class_id: C1, student_id: 'a', enrolled_at: '2026-01-01' },
        { class_id: C1, student_id: 'b', enrolled_at: '2026-01-01' },
      ],
      records: [
        rec(C1, 'a', '2026-12-02', true), rec(C1, 'b', '2026-12-02', true),
        rec(C1, 'a', '2026-12-04', true), // b não marcado → falta
        rec(C1, 'a', '2026-12-09', false), rec(C1, 'b', '2026-12-09', true),
      ],
    });
    const a = r.students.find((s) => s.student_id === 'a');
    const b = r.students.find((s) => s.student_id === 'b');
    expect(a).toMatchObject({ expected: 3, present: 2, pct: 66.7, absence_streak: 1 });
    expect(b).toMatchObject({ expected: 3, present: 2, pct: 66.7, absence_streak: 0 });
    expect(r.classes.find((c) => c.class_id === C1)).toMatchObject({ sessions: 3, expected: 6, present: 4, pct: 66.7 });
    expect(r.classes.find((c) => c.class_id === C2)).toMatchObject({ sessions: 0, pct: null });
  });

  test('aulas antes da matrícula não contam, salvo se o aluno tem registro', () => {
    const r = computeAttendanceStats({
      ...base,
      students: [A, B],
      enrollments: [
        { class_id: C1, student_id: 'a', enrolled_at: '2026-01-01' },
        { class_id: C1, student_id: 'b', enrolled_at: '2026-12-10' },
      ],
      records: [
        rec(C1, 'a', '2026-12-02', true),
        rec(C1, 'a', '2026-12-04', true), rec(C1, 'b', '2026-12-04', true), // retroativa
        rec(C1, 'a', '2026-12-11', true), rec(C1, 'b', '2026-12-11', true),
      ],
    });
    expect(r.students.find((s) => s.student_id === 'b')).toMatchObject({ expected: 2, present: 2, pct: 100 });
  });

  test('presença em turma sem matrícula é bônus no geral, limitado a 100%', () => {
    const r = computeAttendanceStats({
      ...base,
      students: [A],
      enrollments: [{ class_id: C1, student_id: 'a', enrolled_at: '2026-01-01' }],
      records: [
        rec(C1, 'a', '2026-12-02', true), rec(C1, 'a', '2026-12-04', false),
        rec(C2, 'a', '2026-12-05', true), rec(C2, 'a', '2026-12-06', true),
        rec(C2, 'a', '2026-12-07', false), // falta em turma extra: ignorada
      ],
    });
    const a = r.students[0];
    expect(a).toMatchObject({ expected: 2, present: 1, extra: 2, pct: 100 });
    expect(a.by_class.find((c) => c.class_id === C2)).toMatchObject({ enrolled: false, present: 2, pct: null });
    expect(r.classes.find((c) => c.class_id === C2).students).toBe(0);
  });

  test('alerta por % baixo exige mínimo de aulas; alerta por faltas seguidas', () => {
    const enr = [{ class_id: C1, student_id: 'a', enrolled_at: '2026-01-01' }];
    const days = ['2026-12-01', '2026-12-03', '2026-12-05', '2026-12-08', '2026-12-10'];
    const few = computeAttendanceStats({
      ...base, students: [A], enrollments: enr,
      records: [rec(C1, 'a', days[0], true), rec(C1, 'a', days[1], false), rec(C1, 'a', days[2], false)],
    });
    expect(few.students[0]).toMatchObject({ pct: 33.3, alert: false, absence_streak: 2 });

    const many = computeAttendanceStats({
      ...base, students: [A], enrollments: enr,
      records: days.map((d, i) => rec(C1, 'a', d, i === 0)),
    });
    expect(many.students[0]).toMatchObject({ pct: 20, absence_streak: 4, alert: true });
    expect(many.students[0].alert_reasons).toEqual(['low_pct', 'absence_streak']);
    expect(many.overall.alerts).toBe(1);
    expect(many.classes.find((c) => c.class_id === C1).alerts).toBe(1);
  });

  test('sem chamada no período → % nulo, sem alerta; ordena alertas primeiro', () => {
    const r = computeAttendanceStats({
      ...base, students: [A, B],
      enrollments: [
        { class_id: C1, student_id: 'a', enrolled_at: '2026-01-01' },
        { class_id: C2, student_id: 'b', enrolled_at: '2026-01-01' },
      ],
      records: ['2026-12-01', '2026-12-02', '2026-12-03'].map((d) => rec(C2, 'b', d, false)),
    });
    expect(r.students[0].student_id).toBe('b');
    expect(r.students[1]).toMatchObject({ student_id: 'a', pct: null, alert: false });
  });

  test('registros fora do período são ignorados', () => {
    const r = computeAttendanceStats({
      ...base, students: [A],
      enrollments: [{ class_id: C1, student_id: 'a', enrolled_at: '2026-01-01' }],
      records: [rec(C1, 'a', '2026-11-30', false), rec(C1, 'a', '2026-12-01', true)],
    });
    expect(r.students[0]).toMatchObject({ expected: 1, pct: 100 });
  });
});

describe('monthlySeries', () => {
  test('um ponto por mês, o mês corrente até hoje', () => {
    const out = monthlySeries({
      student: A, classes,
      enrollments: [{ class_id: C1, student_id: 'a', enrolled_at: '2026-01-01' }],
      records: [rec(C1, 'a', '2026-11-10', true), rec(C1, 'a', '2026-11-12', false), rec(C1, 'a', '2026-12-03', true)],
      today: '2026-12-08', months: 3,
    });
    expect(out.map((m) => m.month)).toEqual(['2026-10', '2026-11', '2026-12']);
    expect(out[0].pct).toBeNull();
    expect(out[1]).toMatchObject({ expected: 2, present: 1, pct: 50 });
    expect(out[2]).toMatchObject({ expected: 1, pct: 100 });
  });
});

describe('resolvePeriod', () => {
  const valid = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);
  test('padrão: últimos 30 dias até hoje', () => {
    expect(resolvePeriod(undefined, undefined, '2026-12-08', valid)).toEqual({ from: '2026-11-09', to: '2026-12-08' });
  });
  test('rejeita invertido e longo demais', () => {
    expect(() => resolvePeriod('2026-12-09', '2026-12-08', '2026-12-08', valid)).toThrow(/anterior/);
    expect(() => resolvePeriod('2024-01-01', '2026-12-08', '2026-12-08', valid)).toThrow(/máximo/);
  });
  test('limites expostos', () => {
    expect(THRESHOLDS).toEqual({ low_pct: 60, low_pct_min_expected: 4, absence_streak: 3 });
  });
});
