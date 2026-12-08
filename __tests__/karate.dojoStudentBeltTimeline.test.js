// ============================================================
// AURA DOJÔ — #1485: histórico de exames de faixa do aluno
//   • linha do tempo junta exames do Aura + exames antigos, mais recente 1º
//   • exame antigo: incluir, editar, excluir (diretriz: tudo editável)
//   • exame antigo só muda a faixa atual quando pedido
//   • 493 pendente degrada (lista só os exames do Aura) em vez de 500
// Mesmo estilo do karate.dojoBeltExam.test.js: mock por âncora SQL.
// ============================================================
"use strict";

jest.mock("../src/services/karateCertificateService");
jest.mock("../src/services/karateDojoLinkStatus");
jest.mock("../src/utils/r2Storage");

const express = require("express");
const request = require("supertest");
const jwt = require("jsonwebtoken");

const db = require("../src/config/database");
const examSvc = require("../src/services/karateDojoBeltExamService");
const examRouter = require("../src/routes/karateDojoBeltExams");

const FED_ID = "11111111-1111-4111-8111-111111111111";
const DOJO_ID = "22222222-2222-4222-8222-222222222222";
const STUDENT = "44444444-4444-4444-8444-444444444444";
const PAST_ID = "99999999-9999-4999-8999-999999999999";
const SECRET = "aura-test-secret-2026";

const tokenA = jwt.sign(
  {
    type: "access",
    id: "user-sensei-1",
    name: "Sensei",
    dojo_id: DOJO_ID,
    federation_id: FED_ID,
  },
  SECRET,
  { expiresIn: "1h" },
);
const tokenB = jwt.sign(
  {
    type: "portal",
    scope: "dojo_portal",
    dojo_id: DOJO_ID,
    federation_id: FED_ID,
  },
  SECRET,
  { expiresIn: "1h" },
);

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/federation/:id", examRouter);
  return app;
}

let state;
const tagOf = (sql) => {
  const m = String(sql).match(/--\s*f8[15]:([a-z-]+)/i);
  return m ? m[1] : null;
};

function pastRow(extra) {
  return Object.assign(
    {
      id: PAST_ID,
      exam_date: "2019-06-10",
      result: "approved",
      from_belt_level: "amarela",
      from_belt_kyu: 9,
      from_belt_dan: null,
      to_belt_level: "laranja",
      to_belt_kyu: 8,
      to_belt_dan: null,
      kihon: null,
      kata: null,
      kumite: null,
      examiner_name: "Sensei Tanaka",
      location: "Ginásio",
      registry_number: "FPKT 2019-1",
      notes: null,
      created_at: "2026-12-08T10:00:00Z",
      updated_at: "2026-12-08T10:00:00Z",
    },
    extra || {},
  );
}

beforeEach(() => {
  examSvc.__resetColumnCache();
  state = {
    student: {
      id: STUDENT,
      full_name: "Marina Sato",
      belt_label: "Roxa",
      belt_order: 60,
    },
    examRows: [
      {
        result_id: "r-1",
        exam_id: "e-1",
        result: "approved",
        from_belt_level: "azul_claro",
        from_belt_kyu: 6,
        from_belt_dan: null,
        to_belt_level: "roxo",
        to_belt_kyu: 5,
        kihon: "circulo",
        kata: "circulo_duplo",
        kumite: "circulo",
        exam_date: "2026-06-21",
        title: "Exame de junho",
        examiner_name: "Sensei Lorena",
        location: "Dojô Kondei",
        status: "completed",
        created_at: "2026-06-21T12:00:00Z",
      },
    ],
    pastRows: [pastRow()],
    pastMissing: false,
    calls: { inserts: [], updates: [], deletes: [], beltUpdates: [] },
    deleteCount: 1,
  };
  db.query.mockReset();
  db.query.mockImplementation((sql, params) => {
    const p = params || [];
    switch (tagOf(sql)) {
      case "probe-result-cols":
        return Promise.resolve({
          rows: [
            { column_name: "kihon" },
            { column_name: "kata" },
            { column_name: "kumite" },
          ],
        });
      case "load-student":
        return Promise.resolve({
          rows: p[0] === STUDENT && p[1] === DOJO_ID ? [state.student] : [],
        });
      case "timeline-exams":
        return Promise.resolve({ rows: state.examRows });
      case "timeline-past":
        if (state.pastMissing)
          return Promise.reject(
            Object.assign(new Error("relation does not exist"), {
              code: "42P01",
            }),
          );
        return Promise.resolve({ rows: state.pastRows });
      case "insert-past":
        if (state.pastMissing)
          return Promise.reject(
            Object.assign(new Error("relation does not exist"), {
              code: "42P01",
            }),
          );
        state.calls.inserts.push({ sql, params: p });
        return Promise.resolve({
          rows: [
            pastRow({
              to_belt_level: "preta",
              to_belt_kyu: null,
              to_belt_dan: 1,
              from_belt_level: "marrom",
              from_belt_kyu: 1,
            }),
          ],
        });
      case "update-past":
        state.calls.updates.push({ sql, params: p });
        return Promise.resolve({
          rows:
            p[p.length - 3] === PAST_ID
              ? [pastRow({ notes: "corrigido" })]
              : [],
        });
      case "delete-past":
        state.calls.deletes.push(p);
        return Promise.resolve({ rows: [], rowCount: state.deleteCount });
      case "update-current-belt":
        state.calls.beltUpdates.push(p);
        return Promise.resolve({ rows: [], rowCount: 1 });
      default:
        return Promise.resolve({ rows: [] });
    }
  });
});

const url = (suffix) =>
  `/federation/${FED_ID}/dojo/students/${STUDENT}${suffix}`;

describe("#1485 — linha do tempo", () => {
  test("junta exames do Aura e exames antigos, do mais recente para o mais antigo", async () => {
    const res = await request(buildApp())
      .get(url("/belt-exams"))
      .set("Authorization", "Bearer " + tokenA);
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(2);
    expect(res.body.data.map((d) => d.kind)).toEqual(["exam", "past"]);
    expect(res.body.data[0]).toMatchObject({
      exam_id: "e-1",
      date: "2026-06-21",
      suggested_result: "approved",
      to_belt: { label: "Roxa" },
      location: "Dojô Kondei",
    });
    expect(res.body.data[1]).toMatchObject({
      kind: "past",
      registry_number: "FPKT 2019-1",
      from_belt: { label: "Amarela" },
    });
  });

  test("portal (Canal B) pode LER a linha do tempo", async () => {
    const res = await request(buildApp())
      .get(url("/belt-exams"))
      .set("Authorization", "Bearer " + tokenB);
    expect(res.status).toBe(200);
  });

  test("sem a migration 493: devolve só os exames do Aura e avisa schema_pending", async () => {
    state.pastMissing = true;
    const res = await request(buildApp())
      .get(url("/belt-exams"))
      .set("Authorization", "Bearer " + tokenA);
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.schema_pending).toBe(true);
  });

  test("aluno de outro dojô → 404", async () => {
    state.student = null;
    const res = await request(buildApp())
      .get(url("/belt-exams"))
      .set("Authorization", "Bearer " + tokenA);
    expect(res.status).toBe(404);
  });
});

describe("#1485 — exame antigo (incluir, editar, excluir)", () => {
  test("incluir aceita banca de faixa preta (dan) e NÃO mexe na faixa atual por padrão", async () => {
    const res = await request(buildApp())
      .post(url("/past-exams"))
      .set("Authorization", "Bearer " + tokenA)
      .send({
        exam_date: "2024-11-10",
        from_belt_level: "marrom",
        from_belt_kyu: 1,
        to_belt_level: "preta",
        to_belt_dan: 1,
      });
    expect(res.status).toBe(201);
    expect(res.body.item.to_belt.label).toBe("Preta 1º dan");
    expect(res.body.current_belt_updated).toBe(false);
    expect(state.calls.beltUpdates).toHaveLength(0);
  });

  test("update_current_belt: true atualiza a faixa atual do aluno", async () => {
    const res = await request(buildApp())
      .post(url("/past-exams"))
      .set("Authorization", "Bearer " + tokenA)
      .send({
        exam_date: "2024-11-10",
        to_belt_level: "preta",
        to_belt_dan: 1,
        update_current_belt: true,
      });
    expect(res.status).toBe(201);
    expect(res.body.current_belt_updated).toBe(true);
    expect(state.calls.beltUpdates[0][0]).toBe("Preta 1º dan");
  });

  test("validação: faixa nova obrigatória, nota fora da escala e kyu inválido", async () => {
    const a = await request(buildApp())
      .post(url("/past-exams"))
      .set("Authorization", "Bearer " + tokenA)
      .send({ exam_date: "2024-01-01" });
    expect(a.status).toBe(422);
    const b = await request(buildApp())
      .post(url("/past-exams"))
      .set("Authorization", "Bearer " + tokenA)
      .send({
        exam_date: "2024-01-01",
        to_belt_level: "verde",
        kata: "quadrado",
      });
    expect(b.status).toBe(422);
    const c = await request(buildApp())
      .post(url("/past-exams"))
      .set("Authorization", "Bearer " + tokenA)
      .send({
        exam_date: "2024-01-01",
        to_belt_level: "marrom",
        to_belt_kyu: 5,
      });
    expect(c.status).toBe(422);
    expect(state.calls.inserts).toHaveLength(0);
  });

  test("Marrom sem kyu é aceito (exame antigo pode não ter o grau anotado)", async () => {
    const res = await request(buildApp())
      .post(url("/past-exams"))
      .set("Authorization", "Bearer " + tokenA)
      .send({ exam_date: "2020-01-01", to_belt_level: "marrom" });
    expect(res.status).toBe(201);
  });

  test("sem a migration 493, incluir responde 503 SCHEMA_PENDING", async () => {
    state.pastMissing = true;
    const res = await request(buildApp())
      .post(url("/past-exams"))
      .set("Authorization", "Bearer " + tokenA)
      .send({ exam_date: "2020-01-01", to_belt_level: "verde" });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("SCHEMA_PENDING");
  });

  test("editar só os campos enviados", async () => {
    const res = await request(buildApp())
      .patch(url(`/past-exams/${PAST_ID}`))
      .set("Authorization", "Bearer " + tokenA)
      .send({ notes: "corrigido" });
    expect(res.status).toBe(200);
    expect(state.calls.updates[0].sql).toMatch(/notes = \$1/);
    expect(state.calls.updates[0].sql.split("WHERE")[0]).not.toMatch(
      /to_belt_level/,
    );
  });

  test("excluir; inexistente → 404", async () => {
    const ok = await request(buildApp())
      .delete(url(`/past-exams/${PAST_ID}`))
      .set("Authorization", "Bearer " + tokenA);
    expect(ok.status).toBe(200);
    state.deleteCount = 0;
    const nf = await request(buildApp())
      .delete(url(`/past-exams/${PAST_ID}`))
      .set("Authorization", "Bearer " + tokenA);
    expect(nf.status).toBe(404);
  });

  test("portal (Canal B) não escreve", async () => {
    const res = await request(buildApp())
      .post(url("/past-exams"))
      .set("Authorization", "Bearer " + tokenB)
      .send({ exam_date: "2020-01-01", to_belt_level: "verde" });
    expect(res.status).toBe(403);
  });
});
