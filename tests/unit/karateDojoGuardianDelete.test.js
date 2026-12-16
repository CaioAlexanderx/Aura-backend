// #1505 — excluir responsável: impacto + confirmação (padrão do #1207).
'use strict';

jest.mock('../../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
const db = require('../../src/config/database');
const svc = require('../../src/services/karateDojoGuardianDelete');

const DOJO = 'd0000000-0000-0000-0000-000000000001';
const MAE = 'a0000000-0000-0000-0000-00000000000a';
const PAI = 'b0000000-0000-0000-0000-00000000000b';

// Despacha por âncora `-- tag:`; BEGIN/COMMIT/SAVEPOINT respondem vazio.
function clientWith(handlers) {
  const calls = [];
  const client = {
    calls,
    release: jest.fn(),
    query: jest.fn(async (sql, params) => {
      calls.push({ sql, params });
      const t = String(sql).trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)/.test(t)) return { rows: [] };
      for (const [tag, fn] of handlers) {
        if (t.includes(`tag:${tag}`)) return fn(params);
      }
      throw new Error('query inesperada: ' + t.slice(0, 80));
    }),
  };
  db.connect.mockResolvedValue(client);
  return client;
}

const base = (over = {}) => [
  ['guardian_delete_load', () => ({ rows: [{ id: MAE, full_name: 'Mãe Teste' }] })],
  ['guardian_delete_students', () => ({ rows: over.students || [] })],
  ['guardian_delete_remaining', () => ({ rows: over.remaining || [] })],
  ['guardian_delete_subs', () => ({ rows: [{ n: over.subs || 0 }] })],
  ['guardian_delete_charges', () => ({ rows: [{ pending: over.pending || 0, pending_total: over.pendingTotal || 0, paid: over.paid || 0 }] })],
  ['student_guardian_demote', () => ({ rows: [] })],
  ['student_guardian_link_upsert', () => ({ rows: [] })],
  ['student_guardian_primary_sync', () => ({ rows: [] })],
  ['student_guardian_payer_sync', () => ({ rows: over.subIds || [] })],
  ['student_guardian_charge_payer_sync', () => ({ rowCount: over.chargesMoved || 0 })],
  ['guardian_delete', () => ({ rows: [{ id: MAE }] })],
];

const tagCalls = (client, tag) => client.calls.filter((c) => String(c.sql).includes(`tag:${tag}\n`) || String(c.sql).includes(`tag:${tag} `) || new RegExp(`tag:${tag}\\s`).test(c.sql));

afterEach(() => jest.clearAllMocks());

test('sem aluno e sem cobrança: apaga direto, sem confirmação', async () => {
  const client = clientWith(base());
  const r = await svc.deleteGuardian(DOJO, MAE, {});
  expect(r.deleted).toBe(true);
  expect(r.impact.has_impact).toBe(false);
  expect(tagCalls(client, 'guardian_delete')).toHaveLength(1);
  expect(client.release).toHaveBeenCalled();
});

test('com aluno e sem confirmação: 409 HAS_LINKS com o impacto, nada apagado', async () => {
  const client = clientWith(base({
    students: [{ id: 's1', full_name: 'Aluno', is_minor: true, was_financial: true, legacy_id: null }],
    remaining: [{ student_id: 's1', id: PAI, full_name: 'Pai Teste', is_primary: false }],
    subs: 1, pending: 2, pendingTotal: 300,
  }));
  await expect(svc.deleteGuardian(DOJO, MAE, {})).rejects.toMatchObject({
    status: 409,
    code: 'HAS_LINKS',
    impact: expect.objectContaining({
      students_count: 1,
      financial_changes: 1,
      minors_left_without_guardian: 0,
      subscriptions_active: 1,
      charges_pending: 2,
      students: [expect.objectContaining({ financial_after: { id: PAI, full_name: 'Pai Teste' }, left_without_guardian: false })],
    }),
  });
  expect(tagCalls(client, 'guardian_delete')).toHaveLength(0);
  expect(client.calls.some((c) => /^ROLLBACK/.test(String(c.sql).trim()))).toBe(true);
});

test('confirmado: o próximo responsável vira financeiro e o pagador acompanha', async () => {
  const client = clientWith(base({
    students: [{ id: 's1', full_name: 'Aluno', is_minor: true, was_financial: true, legacy_id: null }],
    remaining: [{ student_id: 's1', id: PAI, full_name: 'Pai Teste', is_primary: false }],
    subs: 1, subIds: [{ id: 'sub1' }], chargesMoved: 2,
  }));
  const r = await svc.deleteGuardian(DOJO, MAE, { confirm: 'true' });
  expect(r.deleted).toBe(true);
  expect(r.payer_moved).toEqual({ subscriptions: 1, charges: 2 });
  const upsert = tagCalls(client, 'student_guardian_link_upsert')[0];
  expect(upsert.params).toEqual(['s1', PAI, null, true]);
  expect(tagCalls(client, 'student_guardian_primary_sync')[0].params).toEqual([PAI, 's1', DOJO]);
  expect(tagCalls(client, 'student_guardian_payer_sync')[0].params).toEqual([DOJO, 's1', PAI]);
  // a ordem importa: rebaixa/promove ANTES de apagar
  const idxDelete = client.calls.findIndex((c) => /tag:guardian_delete\s/.test(c.sql));
  const idxSync = client.calls.findIndex((c) => /tag:student_guardian_primary_sync/.test(c.sql));
  expect(idxSync).toBeLessThan(idxDelete);
  expect(client.calls.some((c) => String(c.sql).trim() === 'COMMIT')).toBe(true);
});

test('menor que fica sem ninguém: aviso no impacto e pagador volta ao aluno', async () => {
  const client = clientWith(base({
    students: [{ id: 's1', full_name: 'Aluno', is_minor: true, was_financial: true, legacy_id: null }],
    subIds: [{ id: 'sub1' }],
  }));
  const r = await svc.deleteGuardian(DOJO, MAE, { confirm: true });
  expect(r.impact.minors_left_without_guardian).toBe(1);
  expect(r.impact.students[0].financial_after).toBeNull();
  expect(tagCalls(client, 'student_guardian_link_upsert')).toHaveLength(0);
  expect(tagCalls(client, 'student_guardian_primary_sync')[0].params[0]).toBeNull();
  expect(tagCalls(client, 'student_guardian_payer_sync')[0].params[2]).toBeNull();
});

test('não era o financeiro: ninguém é promovido, financeiro continua o mesmo', async () => {
  const client = clientWith(base({
    students: [{ id: 's1', full_name: 'Aluno', is_minor: false, was_financial: false, legacy_id: PAI, legacy_name: 'Pai Teste' }],
    remaining: [{ student_id: 's1', id: PAI, full_name: 'Pai Teste', is_primary: true }],
  }));
  const r = await svc.deleteGuardian(DOJO, MAE, { confirm: true });
  expect(r.impact.financial_changes).toBe(0);
  expect(r.impact.students[0].financial_after).toEqual({ id: PAI, full_name: 'Pai Teste' });
  expect(tagCalls(client, 'student_guardian_demote')).toHaveLength(0);
  expect(tagCalls(client, 'student_guardian_primary_sync')).toHaveLength(0);
});

test('responsável de outro dojô (ou inexistente): 404', async () => {
  clientWith([['guardian_delete_load', () => ({ rows: [] })]]);
  await expect(svc.deleteGuardian(DOJO, MAE, { confirm: true })).rejects.toMatchObject({ status: 404 });
});

test('billing ausente (42P01) conta zero no impacto', async () => {
  const handlers = base();
  handlers.splice(3, 1, ['guardian_delete_subs', () => { const e = new Error('relation "karate_dojo_subscriptions" does not exist'); e.code = '42P01'; throw e; }]);
  db.query.mockImplementation(async (sql, params) => {
    for (const [tag, fn] of handlers) if (String(sql).includes(`tag:${tag}`)) return fn(params);
    throw new Error('inesperada');
  });
  const impact = await svc.getGuardianDeleteImpact(DOJO, MAE);
  expect(impact.subscriptions_active).toBe(0);
  expect(impact.has_impact).toBe(false);
});
