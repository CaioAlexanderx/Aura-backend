// #1487 — o pagador do plano acompanha o responsável FINANCEIRO (principal).
'use strict';

const guardianLinks = require('../../src/services/karateDojoStudentGuardians');

function execWith(handlers) {
  const calls = [];
  return {
    calls,
    query: jest.fn(async (sql, params) => {
      calls.push({ sql, params });
      for (const [tag, fn] of handlers) {
        if (sql.includes(`tag:${tag}`)) return fn(params);
      }
      throw new Error('query inesperada: ' + sql.slice(0, 80));
    }),
  };
}

describe('syncSubscriptionPayer', () => {
  test('troca o pagador da assinatura ativa e das cobranças pendentes', async () => {
    const exec = execWith([
      ['student_guardian_payer_sync', () => ({ rows: [{ id: 'sub1' }] })],
      ['student_guardian_charge_payer_sync', () => ({ rowCount: 2 })],
    ]);
    const r = await guardianLinks.syncSubscriptionPayer(exec, 'dojo1', 'stu1', 'g-pai');
    expect(r).toEqual({ subscriptions: 1, charges: 2 });
    expect(exec.calls[0].params).toEqual(['dojo1', 'stu1', 'g-pai']);
    // só assinatura ativa e só quando o pagador já era um responsável
    expect(exec.calls[0].sql).toMatch(/canceled_at IS NULL/);
    expect(exec.calls[0].sql).toMatch(/payer_guardian_id IS NOT NULL/);
    // só cobranças pendentes, escopadas pelo dojô
    expect(exec.calls[1].sql).toMatch(/status = 'pending'/);
    expect(exec.calls[1].params).toEqual(['dojo1', ['sub1'], 'g-pai']);
  });

  test('sem assinatura com pagador-responsável: não toca em cobrança', async () => {
    const exec = execWith([
      ['student_guardian_payer_sync', () => ({ rows: [] })],
    ]);
    const r = await guardianLinks.syncSubscriptionPayer(exec, 'dojo1', 'stu1', 'g-pai');
    expect(r).toEqual({ subscriptions: 0, charges: 0 });
    expect(exec.calls).toHaveLength(1);
  });

  test('aluno sem responsável: pagador volta a ser o aluno (null)', async () => {
    const exec = execWith([
      ['student_guardian_payer_sync', () => ({ rows: [{ id: 'sub1' }] })],
      ['student_guardian_charge_payer_sync', () => ({ rowCount: 0 })],
    ]);
    await guardianLinks.syncSubscriptionPayer(exec, 'dojo1', 'stu1', undefined);
    expect(exec.calls[0].params[2]).toBeNull();
    expect(exec.calls[1].params[2]).toBeNull();
  });

  test('billing ausente (42P01) degrada sem derrubar o salvamento', async () => {
    const exec = { query: jest.fn(async () => { const e = new Error('relation "karate_dojo_subscriptions" does not exist'); e.code = '42P01'; throw e; }) };
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(guardianLinks.syncSubscriptionPayer(exec, 'd', 's', 'g')).resolves.toBeNull();
  });

  test('outro erro de banco sobe', async () => {
    const exec = { query: jest.fn(async () => { const e = new Error('boom'); e.code = '23503'; throw e; }) };
    await expect(guardianLinks.syncSubscriptionPayer(exec, 'd', 's', 'g')).rejects.toThrow('boom');
  });
});
