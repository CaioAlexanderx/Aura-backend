// ============================================================
// AURA DOJÔ — Senseis do dojô (migration 497)
//
// Pedido da Sensei (08/12/2026): a "Solicitação de Diplomas (Kyu)" da
// JKA-SP pede Professor(es) e Supervisor Técnico. O professor é uma
// pessoa que JÁ tem ficha no dojô (karate_dojo_students) marcada como
// sensei; o supervisor técnico é um campo dessa marcação.
//
//   listSenseis  → [{ student_id, name, belt_label, technical_supervisor }]
//   setSensei    → marca (ou atualiza o supervisor) — upsert
//   unsetSensei  → desmarca (a ficha do aluno continua intacta)
//
// Editável e deletável (diretriz do Caio). 497 pendente (42P01): leitura
// volta vazia com schema_pending; escrita responde 503 SCHEMA_PENDING.
// ============================================================
'use strict';

const db = require('../config/database');

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MAX_SUPERVISOR = 120;

function serviceError(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

const schemaPending = () =>
  serviceError(503, 'SCHEMA_PENDING', 'Ficha de sensei indisponível no momento (migration 497 pendente)');

async function listSenseis({ dojoId }) {
  try {
    const { rows } = await db.query(
      `-- f96:list-senseis
       SELECT k.student_id, k.technical_supervisor, s.full_name, s.belt_label
         FROM karate_dojo_senseis k
         JOIN karate_dojo_students s ON s.id = k.student_id
        WHERE k.dojo_id = $1
        ORDER BY s.full_name ASC`,
      [dojoId]
    );
    return {
      data: (rows || []).map((r) => ({
        student_id: r.student_id,
        name: r.full_name || null,
        belt_label: r.belt_label || null,
        technical_supervisor: r.technical_supervisor || null,
      })),
      schema_pending: false,
    };
  } catch (e) {
    if (e && e.code === '42P01') return { data: [], schema_pending: true };
    throw e;
  }
}

async function requireStudent(dojoId, studentId) {
  if (!UUID_RE.test(String(studentId || ''))) throw serviceError(404, 'ALUNO_NAO_ENCONTRADO', 'Aluno não encontrado neste dojô');
  const { rows } = await db.query(
    `-- f96:load-student
     SELECT id FROM karate_dojo_students WHERE id = $1 AND dojo_id = $2 LIMIT 1`,
    [studentId, dojoId]
  );
  if (!rows || !rows[0]) throw serviceError(404, 'ALUNO_NAO_ENCONTRADO', 'Aluno não encontrado neste dojô');
}

async function setSensei({ dojoId, studentId, body }) {
  const b = body || {};
  let supervisor = null;
  if (b.technical_supervisor != null) {
    supervisor = String(b.technical_supervisor).trim();
    if (supervisor.length > MAX_SUPERVISOR) {
      throw serviceError(422, 'VALIDATION_ERROR', `Supervisor técnico deve ter no máximo ${MAX_SUPERVISOR} caracteres`);
    }
    supervisor = supervisor || null;
  }
  await requireStudent(dojoId, studentId);
  try {
    await db.query(
      `-- f96:upsert-sensei
       INSERT INTO karate_dojo_senseis (dojo_id, student_id, technical_supervisor)
       VALUES ($1, $2, $3)
       ON CONFLICT (dojo_id, student_id)
       DO UPDATE SET technical_supervisor = EXCLUDED.technical_supervisor, updated_at = now()`,
      [dojoId, studentId, supervisor]
    );
  } catch (e) {
    if (e && e.code === '42P01') throw schemaPending();
    throw e;
  }
  return { student_id: studentId, is_sensei: true, technical_supervisor: supervisor };
}

async function unsetSensei({ dojoId, studentId }) {
  await requireStudent(dojoId, studentId);
  try {
    await db.query(
      `-- f96:delete-sensei
       DELETE FROM karate_dojo_senseis WHERE dojo_id = $1 AND student_id = $2`,
      [dojoId, studentId]
    );
  } catch (e) {
    if (e && e.code === '42P01') throw schemaPending();
    throw e;
  }
  return { student_id: studentId, is_sensei: false, technical_supervisor: null };
}

module.exports = { listSenseis, setSensei, unsetSensei, MAX_SUPERVISOR };
