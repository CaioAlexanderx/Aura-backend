// ============================================================
// AURA DOJÔ — #1482: ordenar a lista de alunos (nome, faixa, idade)
//
// GET /dojo/students?sort=name|belt|age&order=asc|desc ordena NO SERVIDOR,
// então a ordem vale para a lista inteira, não só a página carregada.
// O ORDER BY sai de uma whitelist fixa — valor da query nunca entra na SQL.
// ============================================================
'use strict';

const svc = require('../src/services/karateDojoStudentService');

describe('#1482 — parseSort', () => {
  test('default é nome A→Z', () => {
    expect(svc.parseSort({})).toEqual({ sort: 'name', order: 'asc' });
  });
  test('aceita os 3 critérios e os 2 sentidos', () => {
    expect(svc.parseSort({ sort: 'belt', order: 'desc' })).toEqual({ sort: 'belt', order: 'desc' });
    expect(svc.parseSort({ sort: 'age', order: 'DESC' })).toEqual({ sort: 'age', order: 'desc' });
  });
  test('lixo vira default (nunca 422, nunca vai pra SQL)', () => {
    expect(svc.parseSort({ sort: 'full_name; DROP TABLE x', order: 'sideways' })).toEqual({ sort: 'name', order: 'asc' });
    expect(svc.parseSort({ sort: '__proto__' })).toEqual({ sort: 'name', order: 'asc' });
  });
});

describe('#1482 — orderByClause', () => {
  test('nome', () => {
    expect(svc.orderByClause({})).toBe('s.full_name ASC, s.id ASC');
    expect(svc.orderByClause({ sort: 'name', order: 'desc' })).toBe('s.full_name DESC, s.id ASC');
  });
  test('faixa usa belt_order (escala única #1481), sem faixa no fim nos dois sentidos', () => {
    expect(svc.orderByClause({ sort: 'belt', order: 'asc' })).toBe('s.belt_order ASC NULLS LAST, s.full_name ASC, s.id ASC');
    expect(svc.orderByClause({ sort: 'belt', order: 'desc' })).toBe('s.belt_order DESC NULLS LAST, s.full_name ASC, s.id ASC');
  });
  test('idade: asc = mais novo primeiro (nascimento mais recente); sem nascimento no fim', () => {
    expect(svc.orderByClause({ sort: 'age', order: 'asc' })).toBe('s.birth_date DESC NULLS LAST, s.full_name ASC, s.id ASC');
    expect(svc.orderByClause({ sort: 'age', order: 'desc' })).toBe('s.birth_date ASC NULLS LAST, s.full_name ASC, s.id ASC');
  });
});
