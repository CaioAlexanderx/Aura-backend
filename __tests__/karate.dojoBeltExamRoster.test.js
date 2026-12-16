// ============================================================
// AURA DOJÔ — convocados do exame (migration 494, pedido do Caio 08/12)
//   • PUT salva a lista inteira (prune + upsert), rascunho higienizado
//   • GET devolve na ordem; 494 pendente → vazio com schema_pending
//   • exame cancelado / aluno de outro dojô / portal → recusado
//   • lançar resultado limpa a convocação daqueles alunos
// Mesmo estilo dos outros testes do exame: mock por âncora SQL.
// ============================================================
'use strict';

jest.mock('../src/services/karateCertificateService');
jest.mock('../src/services/karateDojoLinkStatus');
jest.mock('../src/utils/r2Storage');

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const db = require('../src/config/database');
const examSvc = require('../src/services/karateDojoBeltExamService');
const rosterSvc = require('../src/services/karateDojoBeltExamRosterService');
const examRouter = require('../src/routes/karateDojoBeltExams');

const FED_ID = '11111111-1111-4111-8111-111111111111';
const DOJO_ID = '22222222-2222-4222-8222-222222222222';
const EXAM_ID = '33333333-3333-4333-8333-333333333333';
const S1 = '44444444-4444-4444-8444-444444444444';
const S2 = '55555555-5555-4555-8555-555555555555';
const OUTRO = '66666666-6666-4666-8666-666666666666';
const SECRET = 'aura-test-secret-2026';

const tokenA = jwt.sign(
  { type: 'access', id: 'user-sensei-1', name: 'Sensei', dojo_id: DOJO_ID, federation_id: FED_ID },
  SECRET,
  { expiresIn: '1h' }
);
const tokenB = jwt.sign(
  { type: 'portal', scope: 'dojo_portal', dojo_id: DOJO_ID, federation_id: FED_ID },
  SECRET,
  { expiresIn: '1h' }
);

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/federation/:id', examRouter);
  return app;
}

const tagOf = (sql) => {
  const m = String(sql).match(/--\s*f(?:81|94):([a-z-]+)/i);
  return m ? m[1] : null;
};

let state;

function examRow() {
  return {
    id: EXAM_ID, dojo_id: DOJO_ID, federation_id: FED_ID, exam_date: '2026-12-20', title: 'Exame de dezembro',
    examiner_name: null, location: null, notes: null, status: state.examStatus, created_by_name: 'Sensei',
    created_at: '2026-12-08T10:00:00Z', updated_at: '2026-12-08T10:00:00Z',
  };
}

function missing() {
  const e = new Error('relation "karate_dojo_belt_exam_roster" does not exist');
  e.code = '42P01';
  return e;
}

beforeEach(() => {
  examSvc.__resetColumnCache();
  state = {
    examStatus: 'draft',
    rosterMissing: false,
    students: [S1, S2],
    roster: [
      { student_id: S2, position: 0, draft: { kihon: 'circulo', lixo: 'x' }, full_name: 'Bruno', belt_label: 'Amarela' },
      { student_id: S1, position: 1, draft: {}, full_name: 'Ana', belt_label: 'Branca' },
    ],
    calls: { prune: [], upsert: [], clear: [] },
  };
  db.query.mockReset();
  db.query.mockImplementation((sql, params) => {
    const p = params || [];
    switch (tagOf(sql)) {
      case 'probe-exam-cols':
        return Promise.resolve({ rows: [{ column_name: 'location' }] });
      case 'load-exam':
        return Promise.resolve({ rows: p[0] === EXAM_ID ? [examRow()] : [] });
      case 'list-roster':
        if (state.rosterMissing) return Promise.reject(missing());
        return Promise.resolve({ rows: state.roster });
      case 'clear-roster':
        state.calls.clear.push(p[2]);
        return Promise.resolve({ rowCount: p[2].length });
      default:
        return Promise.resolve({ rows: [] });
    }
  });
  db.connect.mockReset();
  db.connect.mockImplementation(() =>
    Promise.resolve({
      release: jest.fn(),
      query: jest.fn((sql, params) => {
        const p = params || [];
        switch (tagOf(sql)) {
          case 'check-students':
            return Promise.resolve({ rows: p[1].filter((id) => state.students.includes(id)).map((id) => ({ id })) });
          case 'prune-roster':
            if (state.rosterMissing) return Promise.reject(missing());
            state.calls.prune.push(p[2]);
            return Promise.resolve({ rowCount: 0 });
          case 'upsert-roster':
            state.calls.upsert.push({ student_id: p[2], position: p[3], draft: JSON.parse(p[4]) });
            return Promise.resolve({ rowCount: 1 });
          default:
            return Promise.resolve({ rows: [] });
        }
      }),
    })
  );
});

const url = `/federation/${FED_ID}/dojo/graduation-exams/${EXAM_ID}/roster`;

describe('494 — convocados do exame', () => {
  test('GET devolve na ordem salva, com rascunho higienizado', async () => {
    const res = await request(buildApp()).get(url).set('Authorization', `Bearer ${tokenA}`);
    expect(res.status).toBe(200);
    expect(res.body.data.map((r) => r.student_id)).toEqual([S2, S1]);
    expect(res.body.data[0].draft).toEqual({ kihon: 'circulo' });
    expect(res.body.schema_pending).toBe(false);
  });

  test('GET sem a migration 494 → lista vazia com schema_pending (não 500)', async () => {
    state.rosterMissing = true;
    const res = await request(buildApp()).get(url).set('Authorization', `Bearer ${tokenA}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ data: [], schema_pending: true });
  });

  test('PUT substitui a lista: apaga quem saiu, grava posição e só campos válidos do rascunho', async () => {
    const res = await request(buildApp())
      .put(url)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        items: [
          { student_id: S1, draft: { kihon: 'triangulo_traco', kata: 'quadrado', result: 'talvez', notes: '  chegou cedo ' } },
          { student_id: S2, draft: { result: 'approved', to_belt_level: 'laranja', to_belt_kyu: 8 } },
          { student_id: S1 },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ saved: 2 });
    expect(state.calls.prune).toEqual([[S1, S2]]);
    expect(state.calls.upsert).toEqual([
      { student_id: S1, position: 0, draft: { kihon: 'triangulo_traco', notes: 'chegou cedo' } },
      { student_id: S2, position: 1, draft: { result: 'approved', to_belt_level: 'laranja', to_belt_kyu: 8 } },
    ]);
  });

  test('PUT com lista vazia limpa todos os convocados', async () => {
    const res = await request(buildApp()).put(url).set('Authorization', `Bearer ${tokenA}`).send({ items: [] });
    expect(res.status).toBe(200);
    expect(state.calls.prune).toEqual([[]]);
    expect(state.calls.upsert).toEqual([]);
  });

  test('aluno de outro dojô → 404, nada gravado', async () => {
    const res = await request(buildApp())
      .put(url)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ items: [{ student_id: S1 }, { student_id: OUTRO }] });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('ALUNO_NAO_ENCONTRADO');
    expect(state.calls.upsert).toEqual([]);
  });

  test('exame cancelado não aceita convocação; sem items → 400', async () => {
    state.examStatus = 'cancelled';
    let res = await request(buildApp()).put(url).set('Authorization', `Bearer ${tokenA}`).send({ items: [] });
    expect(res.status).toBe(409);
    state.examStatus = 'draft';
    res = await request(buildApp()).put(url).set('Authorization', `Bearer ${tokenA}`).send({});
    expect(res.status).toBe(400);
  });

  test('PUT sem a migration 494 → 503 SCHEMA_PENDING', async () => {
    state.rosterMissing = true;
    const res = await request(buildApp()).put(url).set('Authorization', `Bearer ${tokenA}`).send({ items: [{ student_id: S1 }] });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SCHEMA_PENDING');
  });

  test('portal (Canal B) lê mas não escreve', async () => {
    const get = await request(buildApp()).get(url).set('Authorization', `Bearer ${tokenB}`);
    expect(get.status).toBe(200);
    const put = await request(buildApp()).put(url).set('Authorization', `Bearer ${tokenB}`).send({ items: [] });
    expect(put.status).toBe(403);
  });

  test('clearStudents ignora ids inválidos e tolera a 494 pendente', async () => {
    expect(await rosterSvc.clearStudents({ dojoId: DOJO_ID, examId: EXAM_ID, studentIds: ['x', S1] })).toBe(1);
    expect(state.calls.clear).toEqual([[S1]]);
    db.query.mockImplementationOnce(() => Promise.reject(missing()));
    expect(await rosterSvc.clearStudents({ dojoId: DOJO_ID, examId: EXAM_ID, studentIds: [S2] })).toBe(0);
  });
});
