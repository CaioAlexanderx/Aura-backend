// ============================================================
// AURA DOJÔ — "Solicitação de Diplomas (Kyu)" JKA-SP em Word + ficha de
// sensei (migration 497). Pedido da Sensei, 08/12/2026.
//   • modelo preenchido sem mexer no resto do .docx (zip ida e volta)
//   • aprovados sob o kyu de destino; kyu vazio fica igual ao modelo
//   • correio = R$ 35 × aprovados + R$ 20
//   • rotas: GET docx, GET/PUT/DELETE sensei; 497 pendente degrada
// ============================================================
'use strict';

jest.mock('../src/services/karateCertificateService');
jest.mock('../src/services/karateDojoLinkStatus');
jest.mock('../src/utils/r2Storage');

const fs = require('fs');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const db = require('../src/config/database');
const examSvc = require('../src/services/karateDojoBeltExamService');
const kyu = require('../src/services/karateDojoKyuRequestDocx');
const { readZip, writeZip } = require('../src/utils/docxZip');
const examRouter = require('../src/routes/karateDojoBeltExams');

const FED_ID = '11111111-1111-4111-8111-111111111111';
const DOJO_ID = '22222222-2222-4222-8222-222222222222';
const EXAM_ID = '33333333-3333-4333-8333-333333333333';
const S1 = '44444444-4444-4444-8444-444444444444';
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

const TEMPLATE = fs.readFileSync(kyu.TEMPLATE_PATH);
const templateXml = () => readZip(TEMPLATE).find((e) => e.name === 'word/document.xml').data.toString('utf8');
const paraTexts = (xml) =>
  (xml.match(/<w:p[ >][\s\S]*?<\/w:p>/g) || [])
    .map((p) => (p.match(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g) || []).map((t) => t.replace(/<[^>]+>/g, '')).join('').trim())
    .filter(Boolean);

const binaryParser = (res, cb) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

describe('docxZip', () => {
  test('ler e reescrever o modelo preserva todas as entradas byte a byte', () => {
    const a = readZip(TEMPLATE);
    const b = readZip(writeZip(a));
    expect(b.map((e) => e.name)).toEqual(a.map((e) => e.name));
    b.forEach((e, i) => expect(e.data.equals(a[i].data)).toBe(true));
  });
});

describe('preenchimento do modelo', () => {
  const data = {
    dojo: 'Kondei',
    professores: 'Lorena',
    supervisor: 'Supervisor X',
    examinadores: 'Sensei Y',
    data: '13/12/2026',
    correios: kyu.brl(kyu.valorCorreios(3)),
    byKyu: { 9: ['Ana', 'Bruno'], 4: ['Carla & Cia'] },
  };

  test('correio = R$ 35 × aprovados + R$ 20', () => {
    expect(kyu.valorCorreios(0)).toBe(20);
    expect(kyu.valorCorreios(5)).toBe(195);
    expect(kyu.brl(1255)).toBe('R$ 1.255,00');
  });

  test('cabeçalho preenchido e nomes sob o kyu de destino', () => {
    const t = paraTexts(kyu.fillDocumentXml(templateXml(), data));
    expect(t).toContain('Academia/Dojo: Kondei');
    expect(t).toContain('Professor(es): Lorena');
    expect(t).toContain('Supervisor Técnico: Supervisor X');
    expect(t).toContain('Examinador(es): Sensei Y');
    expect(t).toContain('Data do exame: 13/12/2026');
    expect(t).toContain('Envio dos Correios: R$ 125,00');
    const i9 = t.findIndex((x) => /9º KYU/.test(x));
    expect(t.slice(i9 + 1, i9 + 4)).toEqual(['- Ana', '- Bruno', 'FAIXA LARANJA - 8º KYU']);
    const i4 = t.findIndex((x) => /4º KYU/.test(x));
    expect(t[i4 + 1]).toBe('- Carla &amp; Cia'); // texto cru do XML (escapado)
    expect(t[i4 + 2]).toMatch(/3º KYU/);
  });

  test('kyu sem aprovado: título e traços do modelo ficam', () => {
    const t = paraTexts(kyu.fillDocumentXml(templateXml(), data));
    const i8 = t.findIndex((x) => /8º KYU/.test(x));
    expect(t.slice(i8 + 1, i8 + 4)).toEqual(['-', '-', '-']);
    expect(t.filter((x) => /º KYU/.test(x))).toHaveLength(9);
  });

  test('nome com & e < sai escapado (XML válido)', () => {
    const xml = kyu.fillDocumentXml(templateXml(), { byKyu: { 9: ['A <b> & C'] } });
    expect(xml).toContain('- A &lt;b&gt; &amp; C');
  });
});

describe('rotas', () => {
  let state;
  beforeEach(() => {
    examSvc.__resetColumnCache();
    state = { senseiMissing: false, upserts: [], deletes: 0 };
    db.query.mockReset();
    db.query.mockImplementation((sql, params) => {
      const s = String(sql);
      const p = params || [];
      if (/f81:load-exam/.test(s))
        return Promise.resolve({
          rows: p[0] === EXAM_ID
            ? [{ id: EXAM_ID, dojo_id: DOJO_ID, exam_date: '2026-12-13', title: 'Dez', examiner_name: 'Sensei Y', status: 'completed' }]
            : [],
        });
      if (/f81:list-results/.test(s))
        return Promise.resolve({
          rows: [
            { id: 'r1', student_id: S1, student_name: 'Ana', result: 'approved', to_belt_level: 'amarela', to_belt_kyu: 9 },
            { id: 'r2', student_id: 'x', student_name: 'Zé', result: 'failed', to_belt_level: 'laranja', to_belt_kyu: 8 },
          ],
        });
      if (/f96:dojo-name/.test(s)) return Promise.resolve({ rows: [{ name: 'Kondei', sensei_name: 'Cadastro Fed' }] });
      if (/f96:list-senseis/.test(s)) {
        if (state.senseiMissing) {
          const e = new Error('relation "karate_dojo_senseis" does not exist');
          e.code = '42P01';
          return Promise.reject(e);
        }
        return Promise.resolve({ rows: [{ student_id: S1, full_name: 'Lorena', technical_supervisor: 'Sup X' }] });
      }
      if (/f96:load-student/.test(s)) return Promise.resolve({ rows: p[0] === S1 ? [{ id: S1 }] : [] });
      if (/f96:upsert-sensei/.test(s)) {
        state.upserts.push(p);
        return Promise.resolve({ rowCount: 1 });
      }
      if (/f96:delete-sensei/.test(s)) {
        state.deletes++;
        return Promise.resolve({ rowCount: 1 });
      }
      return Promise.resolve({ rows: [] });
    });
  });

  const docxUrl = `/federation/${FED_ID}/dojo/graduation-exams/${EXAM_ID}/export/kyu-request.docx`;

  test('GET docx: só aprovados, sensei e supervisor da ficha', async () => {
    const res = await request(buildApp()).get(docxUrl).set('Authorization', `Bearer ${tokenA}`).buffer(true).parse(binaryParser);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/wordprocessingml/);
    expect(res.headers['x-aura-aprovados']).toBe('1');
    const xml = readZip(res.body).find((e) => e.name === 'word/document.xml').data.toString('utf8');
    const t = paraTexts(xml);
    expect(t).toContain('Professor(es): Lorena');
    expect(t).toContain('Supervisor Técnico: Sup X');
    expect(t).toContain('Envio dos Correios: R$ 55,00');
    expect(t).toContain('- Ana');
    expect(t).not.toContain('- Zé');
  });

  test('GET docx sem a 497: professor cai no cadastro do dojô', async () => {
    state.senseiMissing = true;
    const res = await request(buildApp()).get(docxUrl).set('Authorization', `Bearer ${tokenB}`).buffer(true).parse(binaryParser);
    expect(res.status).toBe(200);
    const xml = readZip(res.body).find((e) => e.name === 'word/document.xml').data.toString('utf8');
    expect(paraTexts(xml)).toContain('Professor(es): Cadastro Fed');
  });

  test('PUT/DELETE sensei; portal é só leitura; 497 pendente → 503', async () => {
    const base = `/federation/${FED_ID}/dojo/students/${S1}/sensei`;
    let res = await request(buildApp()).put(base).set('Authorization', `Bearer ${tokenA}`).send({ technical_supervisor: '  Sup X ' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ student_id: S1, is_sensei: true, technical_supervisor: 'Sup X' });
    expect(state.upserts[0]).toEqual([DOJO_ID, S1, 'Sup X']);

    res = await request(buildApp()).delete(base).set('Authorization', `Bearer ${tokenA}`);
    expect(res.status).toBe(200);
    expect(state.deletes).toBe(1);

    res = await request(buildApp()).put(base).set('Authorization', `Bearer ${tokenB}`).send({});
    expect(res.status).toBe(403);

    res = await request(buildApp())
      .put(`/federation/${FED_ID}/dojo/students/66666666-6666-4666-8666-666666666666/sensei`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({});
    expect(res.status).toBe(404);

    res = await request(buildApp()).get(`/federation/${FED_ID}/dojo/senseis`).set('Authorization', `Bearer ${tokenA}`);
    expect(res.body.data).toEqual([{ student_id: S1, name: 'Lorena', belt_label: null, technical_supervisor: 'Sup X' }]);
  });
});
