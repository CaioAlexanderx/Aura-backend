// ============================================================
// AURA DOJÔ — Testes Integração: F4 turmas, matrículas e presença
// Cobre:
//   turmas: POST cria (escopo dojo_id do token) + weekdays fora 0-6 → 422;
//           GET lista; DELETE com presença → 409 HAS_HISTORY
//   matrículas: enroll duplicado → 409 ALREADY_ENROLLED; inativo → 422
//   presença: PUT upsert em lote re-salvável → { saved }
//   summary: total_present/30d/90d + by_class + recent
//   QR: GET token do aluno; toggle OFF → 409 QR_DESABILITADO;
//       token de outro dojô → 403 DOJO_MISMATCH; checkin feliz + repetido
//       → already_checked; sem aula hoje → 409 NO_CLASS_TODAY;
//       sem NENHUMA matrícula → 409 NOT_ENROLLED
//   Canal B: PUT settings → 403 PORTAL_READ_ONLY
//
// ⚠️ QA 27/07/2026: a busca da turma do dia passou a trazer TODAS as
// matrículas do aluno (turmas ativas) e a filtrar o weekday em JS —
// continua sendo UMA query na mesma posição da fila, mas o rows:[] mudou
// de significado: agora quer dizer "não matriculado em NENHUMA turma"
// (NOT_ENROLLED), não "sem aula hoje". O caso de NO_CLASS_TODAY foi
// reescrito para o cenário que o nome dele sempre descreveu.
//
// Padrão karateDojoBilling.test.js: db.query.mockReset() em afterEach.
// ============================================================
'use strict';

const request = require('supertest');
const jwt = require('jsonwebtoken');

let app, db, svc;
beforeAll(() => {
  ({ app } = require('../../src/index'));
  db = require('../../src/config/database');
  svc = require('../../src/services/karateDojoClassService');
});

const SECRET = 'aura-test-secret-2026';
const fedId = 'fed00000-0000-0000-0000-000000000001';
const dojoId = 'd0000000-0000-0000-0000-000000000002';
const otherDojo = 'd0000000-0000-0000-0000-00000000000f';
const sid = 'a1000000-0000-0000-0000-00000000000a';
const cid = 'c1000000-0000-0000-0000-00000000000c';
const base = `/api/v1/federation/${fedId}/dojo`;

const canalA = () => ({
  Authorization: `Bearer ${jwt.sign(
    { id: 'u1', email: 'sensei@dojo.com.br', type: 'access', dojo_id: dojoId, federation_id: fedId },
    SECRET,
    { expiresIn: '1h' }
  )}`,
});

const canalB = () => ({
  Authorization: `Bearer ${jwt.sign(
    { type: 'portal', scope: 'dojo_portal', dojo_id: dojoId, federation_id: fedId },
    SECRET,
    { expiresIn: '1h' }
  )}`,
});

afterEach(() => {
  db.query.mockReset();
});

describe('F4 — turmas, matrículas e presença do dojô', () => {
  test('GET classes sem token → 401', async () => {
    const res = await request(app).get(`${base}/classes`);
    expect(res.status).toBe(401);
  });

  test('POST turma (Canal A) → 201; dojo_id vem do TOKEN; weekdays ordenados', async () => {
    db.query.mockResolvedValueOnce({
      rows: [{ id: 'cl1', name: 'Infantil', weekdays: [1, 3], start_time: '18:00', end_time: '19:00', modality: 'karate', active: true }],
    });
    const res = await request(app)
      .post(`${base}/classes`)
      .set(canalA())
      .send({ name: 'Infantil', weekdays: [3, 1], start_time: '18:00', end_time: '19:00', modality: 'karate' });

    expect(res.status).toBe(201);
    expect(res.body.id).toBe('cl1');
    expect(res.body.weekdays).toEqual([1, 3]);
    expect(res.body.students_count).toBe(0);
    // escopo: dojo_id do INSERT é o do token
    expect(db.query.mock.calls[0][1][0]).toBe(dojoId);
    // weekdays normalizados/ordenados no payload enviado ao banco
    expect(db.query.mock.calls[0][1][2]).toEqual([1, 3]);
  });

  test('POST turma weekdays fora de 0-6 → 422 (sem tocar o banco)', async () => {
    const res = await request(app)
      .post(`${base}/classes`)
      .set(canalA())
      .send({ name: 'Turma', weekdays: [1, 7] });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(db.query).not.toHaveBeenCalled();
  });

  test('POST turma name vazio → 422', async () => {
    const res = await request(app).post(`${base}/classes`).set(canalA()).send({ name: '  ', weekdays: [1] });
    expect(res.status).toBe(422);
    expect(db.query).not.toHaveBeenCalled();
  });

  // ── turma na VIRADA DO DIA é barrada no cadastro ──
  //
  // 19/08/2026 — a janela de tolerância do check-in por QR é linear dentro
  // de uma data e não cruza a meia-noite (bloco CHECKIN_WINDOW_* em
  // karateDojoClassService.js). Turma com start_time em 23:00–00:29 teria
  // a janela vazando pro dia vizinho e o check-in falharia na hora da aula.
  // Barra no cadastro em vez de deixar quebrar na cara do aluno. A faixa é
  // DERIVADA das constantes da janela — por isso o teste calcula os limites
  // a partir delas em vez de hardcodar '00:30'/'22:59'.
  describe('start_time na virada do dia → 422 (janela do check-in não cruza a meia-noite)', () => {
    const svc = require('../../src/services/karateDojoClassService');
    const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const primeiroValido = svc.CHECKIN_WINDOW_BEFORE_MIN;        // 00:30
    const ultimoValido = 1439 - svc.CHECKIN_WINDOW_AFTER_MIN;    // 22:59

    test.each([
      ['00:00', 'meia-noite cravada'],
      ['00:29', 'último minuto da borda de baixo'],
      ['23:00', 'primeiro minuto da borda de cima'],
      ['23:50', 'o caso que derrubava o CI'],
      ['23:59', 'último minuto do dia'],
    ])('POST com start_time %s (%s) → 422, sem tocar o banco', async (start_time) => {
      const res = await request(app)
        .post(`${base}/classes`)
        .set(canalA())
        .send({ name: 'Madrugada', weekdays: [1], start_time });

      expect(res.status).toBe(422);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(db.query).not.toHaveBeenCalled();
    });

    test.each([
      [hhmm(primeiroValido), 'primeira hora válida da faixa'],
      [hhmm(ultimoValido), 'última hora válida da faixa'],
      ['18:00', 'horário real da única turma cadastrada'],
    ])('POST com start_time %s (%s) → 201 (a barreira não pega horário legítimo)', async (start_time) => {
      db.query.mockResolvedValueOnce({
        rows: [{ id: 'cl9', name: 'Turma', weekdays: [1], start_time, end_time: null, modality: null, active: true }],
      });
      const res = await request(app)
        .post(`${base}/classes`)
        .set(canalA())
        .send({ name: 'Turma', weekdays: [1], start_time });

      expect(res.status).toBe(201);
      expect(db.query).toHaveBeenCalled();
    });

    test('PATCH movendo turma existente pra virada do dia → 422 (o write path fecha junto)', async () => {
      const res = await request(app)
        .patch(`${base}/classes/${cid}`)
        .set(canalA())
        .send({ start_time: '23:30' });

      expect(res.status).toBe(422);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(db.query).not.toHaveBeenCalled();
    });

    test('end_time na virada NÃO é barrado — só start_time entra na janela', async () => {
      db.query.mockResolvedValueOnce({
        rows: [{ id: 'cl9', name: 'Turma', weekdays: [1], start_time: '22:30', end_time: '23:59', modality: null, active: true }],
      });
      const res = await request(app)
        .post(`${base}/classes`)
        .set(canalA())
        .send({ name: 'Turma', weekdays: [1], start_time: '22:30', end_time: '23:59' });

      expect(res.status).toBe(201);
    });

    test('GET settings entrega a faixa pro front montar a dica (sem hardcodar do outro lado)', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ qr_checkin_enabled: true }] });
      const res = await request(app).get(`${base}/classes/settings`).set(canalA());

      expect(res.status).toBe(200);
      // os MESMOS limites que a validação aplica — se alguém mexer nas
      // constantes da janela, front e backend andam juntos
      expect(res.body.class_start_time_range).toEqual({
        min: hhmm(primeiroValido),
        max: hhmm(ultimoValido),
      });
    });

    test('GET settings com migration pendente (42P01) ainda entrega a faixa', async () => {
      db.query.mockRejectedValueOnce(Object.assign(new Error('no table'), { code: '42P01' }));
      const res = await request(app).get(`${base}/classes/settings`).set(canalA());

      expect(res.status).toBe(200);
      expect(res.body.qr_checkin_enabled).toBe(false);
      // a faixa é constante do código, não depende do banco
      expect(res.body.class_start_time_range).toEqual({ min: '00:30', max: '22:59' });
    });

    test('turma SEM start_time continua permitida (fallback do F4 não regride)', async () => {
      db.query.mockResolvedValueOnce({
        rows: [{ id: 'cl9', name: 'Sem horário', weekdays: [1], start_time: null, end_time: null, modality: null, active: true }],
      });
      const res = await request(app)
        .post(`${base}/classes`)
        .set(canalA())
        .send({ name: 'Sem horário', weekdays: [1] });

      expect(res.status).toBe(201);
    });
  });

  test('GET classes → lista com students_count', async () => {
    db.query.mockResolvedValueOnce({
      rows: [{ id: 'cl1', name: 'Infantil', weekdays: [1, 3], start_time: '18:00', end_time: null, modality: null, active: true, students_count: 5 }],
    });
    const res = await request(app).get(`${base}/classes`).set(canalA());
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].students_count).toBe(5);
    expect(db.query.mock.calls[0][1][0]).toBe(dojoId);
  });

  test('DELETE turma COM presenças → 409 HAS_HISTORY', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ id: cid }] })       // turma existe
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] }); // tem presença
    const res = await request(app).delete(`${base}/classes/${cid}`).set(canalA());
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('HAS_HISTORY');
  });

  test('DELETE turma SEM presenças → delete real', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ id: cid }] }) // turma existe
      .mockResolvedValueOnce({ rows: [] })            // sem presença
      .mockResolvedValueOnce({ rows: [] });           // DELETE
    const res = await request(app).delete(`${base}/classes/${cid}`).set(canalA());
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
  });

  test('enroll aluno inativo → 422 STUDENT_INACTIVE (sem INSERT)', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ id: cid, name: 'Infantil' }] })  // assertClass
      .mockResolvedValueOnce({ rows: [{ id: sid, status: 'inactive' }] }); // aluno
    const res = await request(app).post(`${base}/classes/${cid}/enroll`).set(canalA()).send({ student_id: sid });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('STUDENT_INACTIVE');
    expect(db.query).toHaveBeenCalledTimes(2);
  });

  test('enroll DUPLICADO → 409 ALREADY_ENROLLED', async () => {
    const dup = Object.assign(new Error('dup'), { code: '23505' });
    db.query
      .mockResolvedValueOnce({ rows: [{ id: cid, name: 'Infantil' }] })   // assertClass
      .mockResolvedValueOnce({ rows: [{ id: sid, status: 'active' }] })   // aluno ativo
      .mockRejectedValueOnce(dup);                                        // INSERT viola UNIQUE
    const res = await request(app).post(`${base}/classes/${cid}/enroll`).set(canalA()).send({ student_id: sid });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ALREADY_ENROLLED');
  });

  test('PUT attendance — upsert em lote re-salvável → { saved }', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ id: cid, name: 'Infantil' }] }) // assertClass
      .mockResolvedValueOnce({ rows: [{ saved: 1, cleared: 0 }] });     // upsert (CTE) contadores
    const res = await request(app)
      .put(`${base}/classes/${cid}/attendance`)
      .set(canalA())
      .send({ date: '2026-07-20', records: [{ student_id: sid, present: true }] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ saved: 1, cleared: 0 });
    // escopo por dojô do token no upsert
    expect(db.query.mock.calls[1][1][0]).toBe(dojoId);
  });

  // ── #1491: editar e excluir presenças ──
  const aid = 'e1000000-0000-0000-0000-0000000000e1';
  const cid2 = 'c2000000-0000-0000-0000-00000000000c';

  test('PUT attendance com present null → "não marcado" APAGA o registro (cleared)', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ id: cid, name: 'Infantil' }] }) // assertClass
      .mockResolvedValueOnce({ rows: [{ saved: 1, cleared: 1 }] });     // CTE delete+upsert
    const other = 'a2000000-0000-0000-0000-00000000000b';
    const res = await request(app)
      .put(`${base}/classes/${cid}/attendance`)
      .set(canalA())
      .send({ date: '2026-12-03', records: [{ student_id: sid, present: null }, { student_id: other, present: false }] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ saved: 1, cleared: 1 });
    const params = db.query.mock.calls[1][1];
    expect(params[0]).toBe(dojoId);
    expect(params[3]).toEqual([other]);   // grava só quem tem true/false
    expect(params[4]).toEqual([false]);
    expect(params[5]).toEqual([sid]);     // null vai pra lista de exclusão
    expect(db.query.mock.calls[1][0]).toMatch(/DELETE FROM karate_dojo_attendance/);
  });

  test('DELETE chamada do dia → apaga todos os registros da turma/data, escopo do token', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ id: cid, name: 'Iniciante' }] })           // assertClass
      .mockResolvedValueOnce({ rows: [{ id: 'x1' }, { id: 'x2' }, { id: 'x3' }] }); // DELETE RETURNING
    const res = await request(app).delete(`${base}/classes/${cid}/attendance?date=2026-12-03`).set(canalA());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: 3, class_id: cid, date: '2026-12-03' });
    expect(db.query.mock.calls[1][1]).toEqual([dojoId, cid, '2026-12-03']);
  });

  test('DELETE chamada do dia SEM date → 422 (nunca apaga tudo)', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: cid, name: 'Iniciante' }] }); // assertClass
    const res = await request(app).delete(`${base}/classes/${cid}/attendance`).set(canalA());
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  test('PATCH presença: presente→ausente + nova data + nova turma', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ id: cid2, name: 'Avançado' }] }) // assertClass(destino)
      .mockResolvedValueOnce({ rows: [{ id: aid, class_id: cid2, student_id: sid, date: '2026-12-04', present: false, method: 'qr' }] });
    const res = await request(app)
      .patch(`${base}/attendance/${aid}`)
      .set(canalA())
      .send({ present: false, date: '2026-12-04', class_id: cid2 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: aid, class_id: cid2, student_id: sid, date: '2026-12-04', present: false, method: 'qr' });
    const [sql, params] = db.query.mock.calls[1];
    expect(sql).toMatch(/UPDATE karate_dojo_attendance/);
    expect(params.slice(0, 2)).toEqual([aid, dojoId]);
  });

  test('PATCH presença colidindo com registro existente → 409 ATTENDANCE_CONFLICT', async () => {
    const dup = Object.assign(new Error('dup'), { code: '23505' });
    db.query.mockRejectedValueOnce(dup);
    const res = await request(app).patch(`${base}/attendance/${aid}`).set(canalA()).send({ date: '2026-12-04' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ATTENDANCE_CONFLICT');
  });

  test('PATCH presença com present não-booleano → 422 (sem tocar o banco)', async () => {
    const res = await request(app).patch(`${base}/attendance/${aid}`).set(canalA()).send({ present: null });
    expect(res.status).toBe(422);
    expect(db.query).not.toHaveBeenCalled();
  });

  test('PATCH presença de outro dojô / inexistente → 404', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    const res = await request(app).patch(`${base}/attendance/${aid}`).set(canalA()).send({ present: true });
    expect(res.status).toBe(404);
  });

  test('DELETE presença individual (ex.: check-in por QR) → deleted', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: aid }] });
    const res = await request(app).delete(`${base}/attendance/${aid}`).set(canalA());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true, id: aid });
    expect(db.query.mock.calls[0][1]).toEqual([aid, dojoId]);
  });

  test('DELETE presença com id inválido → 404 sem tocar o banco', async () => {
    const res = await request(app).delete(`${base}/attendance/nao-e-uuid`).set(canalA());
    expect(res.status).toBe(404);
    expect(db.query).not.toHaveBeenCalled();
  });

  test('Canal B: DELETE presença → 403 PORTAL_READ_ONLY', async () => {
    const res = await request(app).delete(`${base}/attendance/${aid}`).set(canalB());
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PORTAL_READ_ONLY');
    expect(db.query).not.toHaveBeenCalled();
  });

  test('PUT attendance date inválida → 422', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: cid, name: 'Infantil' }] }); // assertClass
    const res = await request(app)
      .put(`${base}/classes/${cid}/attendance`)
      .set(canalA())
      .send({ date: '2026/07/20', records: [{ student_id: sid, present: true }] });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  test('GET attendance-summary → totais + by_class + recent', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ id: sid }] })                                                              // aluno existe
      .mockResolvedValueOnce({ rows: [{ total_present: 12, present_30d: 4, present_90d: 10 }] })                   // totais
      .mockResolvedValueOnce({ rows: [{ class_id: 'cl1', class_name: 'Infantil', present_count: 12, last_present_date: '2026-07-18' }] }) // by_class
      .mockResolvedValueOnce({ rows: [{ date: '2026-07-18', class_name: 'Infantil', present: true, method: 'manual' }] });               // recent
    const res = await request(app).get(`${base}/students/${sid}/attendance-summary`).set(canalA());
    expect(res.status).toBe(200);
    expect(res.body.total_present).toBe(12);
    expect(res.body.present_30d).toBe(4);
    expect(res.body.by_class).toHaveLength(1);
    expect(res.body.by_class[0].last_present_date).toBe('2026-07-18');
    expect(res.body.recent[0].method).toBe('manual');
  });

  test('#1496 GET attendance-summary inclui assiduidade (% 30d/3m/6m/12m, faltas seguidas, série mensal)', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ id: sid }] })
      .mockResolvedValueOnce({ rows: [{ total_present: 1, present_30d: 1, present_90d: 1 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      // loadStatsRows: turmas, alunos, matrículas, presenças
      .mockResolvedValueOnce({ rows: [{ id: cid, name: 'Infantil', active: true }] })
      .mockResolvedValueOnce({ rows: [{ id: sid, full_name: 'Ana', belt_label: 'Branca' }] })
      .mockResolvedValueOnce({ rows: [{ class_id: cid, student_id: sid, enrolled_at: '2020-01-01' }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app).get(`${base}/students/${sid}/attendance-summary`).set(canalA());
    expect(res.status).toBe(200);
    expect(res.body.assiduidade).toMatchObject({ pct_30d: null, absence_streak: 0, alert: false });
    expect(Object.keys(res.body.assiduidade.windows)).toEqual(['30d', '3m', '6m', '12m']);
    expect(res.body.assiduidade.monthly).toHaveLength(12);
  });

  test('#1496 GET attendance/stats → % por aluno e por turma, período padrão 30 dias', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ id: cid, name: 'Infantil', active: true }] })
      .mockResolvedValueOnce({ rows: [{ id: sid, full_name: 'Ana', belt_label: 'Branca' }] })
      .mockResolvedValueOnce({ rows: [{ class_id: cid, student_id: sid, enrolled_at: '2020-01-01' }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app).get(`${base}/attendance/stats`).set(canalB());
    expect(res.status).toBe(200);
    expect(res.body.period.days).toBe(30);
    expect(res.body.students[0]).toMatchObject({ student_id: sid, marked: 0, pct: null });
    expect(res.body.classes[0]).toMatchObject({ class_id: cid, sessions: 0 });
    // escopo SEMPRE pelo dojô do token
    expect(db.query.mock.calls[0][1][0]).toBe(dojoId);
  });

  test('#1496 GET attendance/stats com período invertido → 422 sem tocar o banco', async () => {
    const res = await request(app).get(`${base}/attendance/stats?from=2026-12-10&to=2026-12-01`).set(canalA());
    expect(res.status).toBe(422);
    expect(db.query).not.toHaveBeenCalled();
  });

  test('GET student qr → token stateless (2 partes)', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: sid }] }); // aluno existe
    const res = await request(app).get(`${base}/students/${sid}/qr`).set(canalA());
    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.token.split('.')).toHaveLength(2);
    // o token verifica para o par (aluno, dojô)
    expect(svc.verifyQrToken(res.body.token)).toEqual({ student_id: sid, dojo_id: dojoId });
  });

  test('checkin com toggle OFF → 409 QR_DESABILITADO', async () => {
    const token = svc.signQrToken({ student_id: sid, dojo_id: dojoId });
    db.query.mockResolvedValueOnce({ rows: [{ qr_checkin_enabled: false }] }); // getSettings
    const res = await request(app).post(`${base}/classes/checkin`).set(canalA()).send({ token });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('QR_DESABILITADO');
  });

  test('checkin com token de OUTRO dojô → 403 DOJO_MISMATCH (sem tocar o banco)', async () => {
    const token = svc.signQrToken({ student_id: sid, dojo_id: otherDojo });
    const res = await request(app).post(`${base}/classes/checkin`).set(canalA()).send({ token });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('DOJO_MISMATCH');
    expect(db.query).not.toHaveBeenCalled();
  });

  test('checkin feliz (class_id) → marca present/qr; repetir → already_checked', async () => {
    const token = svc.signQrToken({ student_id: sid, dojo_id: dojoId });
    // 1ª vez: sem presença prévia → already_checked false
    db.query
      .mockResolvedValueOnce({ rows: [{ qr_checkin_enabled: true }] })                    // getSettings
      .mockResolvedValueOnce({ rows: [{ id: sid, full_name: 'Aluno', belt_label: 'Branca' }] }) // aluno
      .mockResolvedValueOnce({ rows: [{ id: cid, name: 'Infantil' }] })                   // turma
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] })                               // matrícula ok
      .mockResolvedValueOnce({ rows: [] })                                                // sem presença prévia
      .mockResolvedValueOnce({ rows: [] });                                               // INSERT/upsert
    const r1 = await request(app).post(`${base}/classes/checkin`).set(canalA())
      .send({ token, class_id: cid, date: '2026-07-20' });
    expect(r1.status).toBe(200);
    expect(r1.body.already_checked).toBe(false);
    expect(r1.body.student.id).toBe(sid);
    expect(r1.body.class.id).toBe(cid);

    db.query.mockReset();

    // 2ª vez: já presente → already_checked true (idempotente)
    db.query
      .mockResolvedValueOnce({ rows: [{ qr_checkin_enabled: true }] })
      .mockResolvedValueOnce({ rows: [{ id: sid, full_name: 'Aluno', belt_label: 'Branca' }] })
      .mockResolvedValueOnce({ rows: [{ id: cid, name: 'Infantil' }] })
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] })
      .mockResolvedValueOnce({ rows: [{ present: true }] }) // já presente
      .mockResolvedValueOnce({ rows: [] });
    const r2 = await request(app).post(`${base}/classes/checkin`).set(canalA())
      .send({ token, class_id: cid, date: '2026-07-20' });
    expect(r2.status).toBe(200);
    expect(r2.body.already_checked).toBe(true);
  });

  test('checkin sem class_id, MATRICULADO mas sem aula hoje → 409 NO_CLASS_TODAY', async () => {
    const token = svc.signQrToken({ student_id: sid, dojo_id: dojoId });
    db.query
      .mockResolvedValueOnce({ rows: [{ qr_checkin_enabled: true }] })                    // getSettings
      .mockResolvedValueOnce({ rows: [{ id: sid, full_name: 'Aluno', belt_label: null }] }) // aluno
      // matriculado numa turma de QUARTA (3); 2026-07-20 é segunda (weekday 1)
      .mockResolvedValueOnce({ rows: [{ id: cid, name: 'Infantil', start_time: '18:00', weekdays: [3] }] });
    const res = await request(app).post(`${base}/classes/checkin`).set(canalA())
      .send({ token, date: '2026-07-20' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NO_CLASS_TODAY');
  });

  test('checkin sem class_id e SEM NENHUMA matrícula → 409 NOT_ENROLLED (é cadastro, não agenda)', async () => {
    const token = svc.signQrToken({ student_id: sid, dojo_id: dojoId });
    db.query
      .mockResolvedValueOnce({ rows: [{ qr_checkin_enabled: true }] })                    // getSettings
      .mockResolvedValueOnce({ rows: [{ id: sid, full_name: 'Aluno', belt_label: null }] }) // aluno
      .mockResolvedValueOnce({ rows: [] });                                               // nenhuma matrícula
    const res = await request(app).post(`${base}/classes/checkin`).set(canalA())
      .send({ token, date: '2026-07-20' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NOT_ENROLLED');
    expect(res.body.error).toBe('Aluno não está matriculado em nenhuma turma.');
  });

  test('Canal B: PUT settings → 403 PORTAL_READ_ONLY (sem tocar o banco)', async () => {
    const res = await request(app).put(`${base}/classes/settings`).set(canalB()).send({ qr_checkin_enabled: true });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PORTAL_READ_ONLY');
    expect(db.query).not.toHaveBeenCalled();
  });

  test('Canal B: GET classes OK (portal lê)', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    const res = await request(app).get(`${base}/classes`).set(canalB());
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });
});
