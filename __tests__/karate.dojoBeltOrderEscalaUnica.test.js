// ============================================================
// AURA DOJÔ — #1481: belt_order numa escala ÚNICA
//
// O form do app gravava belt_order 1..9 e o exame/importador 10..100
// (beltDisplayRank). Misturadas, a pirâmide punha Laranja (30) acima de
// Preta (9). Agora o backend SEMPRE deriva belt_order do rótulo
// (beltOrderFromLabel) e ignora o número mandado pelo cliente.
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const svc = require('../src/services/karateDojoStudentService');

describe('#1481 — beltOrderFromLabel (escala de exibição única)', () => {
  test.each([
    ['Branca', 10],
    ['Amarela', 20],
    ['Laranja', 30],
    ['Verde', 40],
    ['Azul Claro', 50],
    ['Roxa', 60],
    ['Azul Escuro', 70],
    ['Marrom', 80],
    // formato do form do app (buildBeltName)
    ['Marrom 3°kyu', 80],
    ['Marrom 2°kyu', 81],
    ['Marrom 1°kyu', 82],
    ['Preta 1°', 91],
    // formato do exame de faixa (FPKT_LADDER)
    ['Marrom 2º kyu', 81],
    ['Marrom 1º kyu', 82],
    ['Preta 3º dan', 93],
    ['Preta', 91],
    // formato da planilha importada
    ['1º Kyu - Marrom', 82],
  ])('%s → %i', (label, expected) => {
    expect(svc.beltOrderFromLabel(label)).toBe(expected);
  });

  test('rótulo livre não reconhecido / vazio → null', () => {
    expect(svc.beltOrderFromLabel('Rosa')).toBeNull();
    expect(svc.beltOrderFromLabel('')).toBeNull();
    expect(svc.beltOrderFromLabel(null)).toBeNull();
  });

  test('Preta fica SEMPRE acima de Laranja (o bug do #1481)', () => {
    expect(svc.beltOrderFromLabel('Preta 1°')).toBeGreaterThan(svc.beltOrderFromLabel('Laranja'));
    expect(svc.beltOrderFromLabel('Preta 1°')).toBeGreaterThan(svc.beltOrderFromLabel('Marrom 1º kyu'));
  });
});

describe('#1481 — validateStudentPayload ignora belt_order do cliente quando há rótulo', () => {
  test('form antigo mandando Preta=9 grava 91', () => {
    const { errors, data } = svc.validateStudentPayload({ full_name: 'Fulano', belt_label: 'Preta 1°', belt_order: 9 });
    expect(errors).toEqual([]);
    expect(data.belt_order).toBe(91);
  });
  test('limpar a faixa zera a ordem', () => {
    const { data } = svc.validateStudentPayload({ belt_label: null, belt_order: 3 }, { partial: true });
    expect(data.belt_label).toBeNull();
    expect(data.belt_order).toBeNull();
  });
  test('PATCH sem belt_label não mexe em belt_label', () => {
    const { data } = svc.validateStudentPayload({ notes: 'x' }, { partial: true });
    expect(data.belt_label).toBeUndefined();
    expect(data.belt_order).toBeUndefined();
  });
});

describe('#1481 — migration 490 espelha os mesmos degraus', () => {
  const sql = fs.readFileSync(
    path.join(__dirname, '..', 'migrations', '490_karate_dojo_students_belt_order_escala_unica.sql'),
    'utf8'
  );
  test.each([
    ['azul[\\s_-]*escur', 70],
    ['\\mrox[ao]\\M', 60],
    ["'azul'", 50],
    ['\\mverde\\M', 40],
    ['\\mlaranja\\M', 30],
    ['\\mamarel[ao]\\M', 20],
    ['\\mbranc[ao]\\M', 10],
  ])('%s THEN %i', (pattern, rank) => {
    const re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "'?\\s+THEN\\s+" + rank + '\\b');
    expect(sql).toMatch(re);
  });
  test('é idempotente (só atualiza o que difere)', () => {
    expect(sql).toMatch(/IS DISTINCT FROM r\.new_order/);
  });
});
