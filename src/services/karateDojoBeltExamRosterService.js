// ============================================================
// AURA DOJÔ — Convocados do exame (migration 494)
//
// Pedido do Caio (08/12/2026): a lista de alunos de um exame tem que ficar
// salva ANTES do resultado ("convocamos pra exame e só depois que o
// fazemos"). Antes, a lista vivia só na tela e sumia ao trocar de aba.
//
//   GET  → convocados do exame, na ordem, com o rascunho de cada linha.
//   PUT  → substitui a lista inteira (o app salva sozinho, com debounce):
//          quem saiu da lista é apagado, quem entrou é criado, o resto é
//          atualizado. Nunca gradua: isso continua só no POST .../results.
//   clearStudents → depois de lançar o resultado, a convocação daquele
//          aluno vira resultado de verdade e o rascunho sai (best-effort).
//
// 494 pendente (42P01) → leitura volta vazia com schema_pending; escrita
// responde 503 SCHEMA_PENDING. Exame cancelado não aceita convocação.
// ============================================================
'use strict';

const db = require('../config/database');
const exams = require('./karateDojoBeltExamService');

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v.trim());
const MAX_ROSTER = 200;
const MAX_NOTES = 1000;
const RESULTS = ['approved', 'failed'];

function serviceError(status, code, message, extra) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

function schemaPending() {
  return serviceError(503, 'SCHEMA_PENDING', 'Convocação de exame indisponível no momento (migration 494 pendente)');
}

/** Rascunho só com campos conhecidos e valores válidos (nada de lixo no jsonb). */
function cleanDraft(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const f of exams.QUESITO_FIELDS) {
    if (d[f] != null && exams.QUESITO_VALUES.includes(d[f])) out[f] = d[f];
  }
  if (RESULTS.includes(d.result)) out.result = d.result;
  if (d.to_belt_level && typeof d.to_belt_level === 'string') {
    out.to_belt_level = String(d.to_belt_level).slice(0, 40);
    const kyu = Number(d.to_belt_kyu);
    if (Number.isInteger(kyu) && kyu >= 1 && kyu <= 10) out.to_belt_kyu = kyu;
    const dan = Number(d.to_belt_dan);
    if (Number.isInteger(dan) && dan >= 1 && dan <= 10) out.to_belt_dan = dan; // 495: preta de controle
  }
  if (d.request_certificate === true) out.request_certificate = true;
  if (typeof d.notes === 'string' && d.notes.trim()) out.notes = d.notes.trim().slice(0, MAX_NOTES);
  return out;
}

async function requireExam(dojoId, examId) {
  const exam = await exams.loadExam(dojoId, examId);
  if (!exam) throw serviceError(404, 'EXAME_NAO_ENCONTRADO', 'Exame não encontrado neste dojô');
  return exam;
}

async function getRoster({ dojoId, examId }) {
  await requireExam(dojoId, examId);
  try {
    const { rows } = await db.query(
      `-- f94:list-roster
       SELECT r.student_id, r.position, r.draft, s.full_name, s.belt_label
         FROM karate_dojo_belt_exam_roster r
         JOIN karate_dojo_students s ON s.id = r.student_id
        WHERE r.exam_id = $1 AND r.dojo_id = $2
        ORDER BY r.position ASC, s.full_name ASC`,
      [examId, dojoId]
    );
    return {
      data: (rows || []).map((r) => ({
        student_id: r.student_id,
        name: r.full_name || null,
        belt_label: r.belt_label || null,
        draft: cleanDraft(r.draft),
      })),
      schema_pending: false,
    };
  } catch (e) {
    if (e && e.code === '42P01') return { data: [], schema_pending: true };
    throw e;
  }
}

async function saveRoster({ dojoId, examId, body }) {
  const exam = await requireExam(dojoId, examId);
  if (exam.status === 'cancelled') {
    throw serviceError(409, 'EXAME_CANCELADO', 'Este exame foi cancelado — não é possível convocar alunos');
  }
  const items = body && Array.isArray(body.items) ? body.items : null;
  if (!items) throw serviceError(400, 'ITEMS_REQUIRED', 'Envie a lista de convocados (items)');
  if (items.length > MAX_ROSTER) {
    throw serviceError(400, 'MUITOS_ALUNOS', `No máximo ${MAX_ROSTER} alunos por exame`);
  }
  const seen = new Set();
  const clean = [];
  for (const it of items) {
    const sid = it && typeof it.student_id === 'string' ? it.student_id.trim() : '';
    if (!isUuid(sid)) throw serviceError(400, 'ALUNO_INVALIDO', 'Aluno inválido na lista');
    if (seen.has(sid)) continue;
    seen.add(sid);
    clean.push({ student_id: sid, draft: cleanDraft(it.draft) });
  }
  const ids = clean.map((c) => c.student_id);

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (ids.length) {
      const { rows } = await client.query(
        `-- f94:check-students
         SELECT id FROM karate_dojo_students WHERE dojo_id = $1 AND id = ANY($2::uuid[])`,
        [dojoId, ids]
      );
      const ok = new Set((rows || []).map((r) => r.id));
      const missing = ids.filter((id) => !ok.has(id));
      if (missing.length) {
        throw serviceError(404, 'ALUNO_NAO_ENCONTRADO', 'Aluno não encontrado neste dojô', { student_ids: missing });
      }
    }
    await client.query(
      `-- f94:prune-roster
       DELETE FROM karate_dojo_belt_exam_roster
        WHERE exam_id = $1 AND dojo_id = $2 AND NOT (student_id = ANY($3::uuid[]))`,
      [examId, dojoId, ids]
    );
    for (let i = 0; i < clean.length; i++) {
      await client.query(
        `-- f94:upsert-roster
         INSERT INTO karate_dojo_belt_exam_roster (dojo_id, exam_id, student_id, position, draft)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (exam_id, student_id)
         DO UPDATE SET position = EXCLUDED.position, draft = EXCLUDED.draft, updated_at = now()`,
        [dojoId, examId, clean[i].student_id, i, JSON.stringify(clean[i].draft)]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e && e.code === '42P01') throw schemaPending();
    throw e;
  } finally {
    client.release();
  }
  return { saved: clean.length };
}

/** Depois do resultado lançado, a convocação desses alunos sai (best-effort). */
async function clearStudents({ dojoId, examId, studentIds }) {
  const ids = (studentIds || []).filter(isUuid);
  if (!ids.length) return 0;
  try {
    const r = await db.query(
      `-- f94:clear-roster
       DELETE FROM karate_dojo_belt_exam_roster
        WHERE exam_id = $1 AND dojo_id = $2 AND student_id = ANY($3::uuid[])`,
      [examId, dojoId, ids]
    );
    return r.rowCount || 0;
  } catch (e) {
    if (e && e.code === '42P01') return 0;
    throw e;
  }
}

module.exports = { getRoster, saveRoster, clearStudents, cleanDraft, MAX_ROSTER };
