// ============================================================
// AURA DOJÔ — #1486 (08/12/2026): PROFISSÃO do aluno (migration 491)
//
// Mesma estratégia de karate.dojoStudentParentage.test.js: a validação é
// testada nas funções puras. O fallback de schema (backend sobe ANTES da
// migration) é testado com um mock de db que decide pelo TEXTO da SQL
// (nunca fila posicional): enquanto a coluna "não existe", qualquer SQL
// que cite occupation falha com 42703 — igual ao Postgres de produção.
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({
  query: jest.fn(),
  connect: jest.fn(),
}));

const db = require('../src/config/database');
const svc = require('../src/services/karateDojoStudentService');

describe('#1486 — validateStudentPayload: occupation', () => {
  test('aceita e faz trim()', () => {
    const { errors, data } = svc.validateStudentPayload({
      full_name: 'Aluno Teste',
      occupation: '  Engenheira civil  ',
    });
    expect(errors).toEqual([]);
    expect(data.occupation).toBe('Engenheira civil');
  });

  test('campo AUSENTE é neutro — não entra em data', () => {
    const { errors, data } = svc.validateStudentPayload({ full_name: 'Aluno Teste' });
    expect(errors).toEqual([]);
    expect(data).not.toHaveProperty('occupation');
  });

  test('vazio, só espaços ou null viram null explícito — permite apagar num PATCH', () => {
    for (const v of ['', '   ', null]) {
      const { errors, data } = svc.validateStudentPayload({ occupation: v }, { partial: true });
      expect(errors).toEqual([]);
      expect(data.occupation).toBeNull();
    }
  });

  test('até 80 caracteres passa; acima disso é 422 (nunca corte silencioso)', () => {
    expect(svc.validateStudentPayload({ occupation: 'a'.repeat(80) }, { partial: true }).errors).toEqual([]);
    const { errors, data } = svc.validateStudentPayload({ occupation: 'a'.repeat(81) }, { partial: true });
    expect(errors.join(' ')).toMatch(/occupation/);
    expect(data).not.toHaveProperty('occupation');
  });

  test('OCCUPATION_COLS não colide com identidade/filiação nem entra no sync com a federação', () => {
    expect(svc.OCCUPATION_COLS).toEqual(['occupation']);
    expect(svc.IDENTITY_COLS).not.toContain('occupation');
    expect(svc.PARENTAGE_COLS).not.toContain('occupation');
    expect(svc.SYNCED_IDENTITY_COLS).not.toContain('occupation');
  });
});

describe('#1486 — migration 491 pendente: cadastro continua funcionando', () => {
  test('createStudent: 42703 em occupation degrada e grava o aluno sem a profissão', async () => {
    const seen = [];
    db.query.mockImplementation(async (sql, params) => {
      seen.push({ sql, params });
      if (/(?<!AS )\boccupation\b/.test(sql)) {
        const e = new Error('column "occupation" of relation "karate_dojo_students" does not exist');
        e.code = '42703';
        throw e;
      }
      return {
        rows: [{ id: 's1', full_name: 'Aluno Teste', status: 'active', consent_lgpd: false }],
      };
    });

    const s = await svc.createStudent('dojo-1', { full_name: 'Aluno Teste', occupation: 'Professora' });

    expect(s.id).toBe('s1');
    expect(s.occupation).toBeNull();
    // Uma tentativa com a coluna + UMA retentativa sem ela (nunca em cadeia).
    expect(seen).toHaveLength(2);
    expect(seen[1].sql).not.toMatch(/(?<!AS )\boccupation\b/);
  });
});
