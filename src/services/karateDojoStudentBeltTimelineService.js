// ============================================================
// AURA DOJÔ — Histórico de exames de faixa do aluno (aura-app #1485)
//
// A linha do tempo junta DUAS fontes:
//   • exames do Aura  → karate_dojo_belt_exam_results (+ o exame), menos os
//     cancelados;
//   • exames antigos  → karate_dojo_student_past_exams (migration 493),
//     lançados à mão na ficha do aluno: exames feitos antes do Aura ou
//     fora dele (inclusive banca de faixa preta da federação).
//
// Exame antigo NUNCA mexe na faixa atual sozinho: só quando o corpo pede
// (update_current_belt: true) e o resultado é aprovado. Editável e
// deletável sempre (diretriz do Caio).
//
// Escala das notas: a MESMA do exame do Aura (QUESITO_VALUES em
// karateDojoBeltExamService.js) — nunca um mapa novo.
// ============================================================
"use strict";

const db = require("../config/database");
const scale = require("../utils/karateBeltScale");
const exams = require("./karateDojoBeltExamService");

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT = 200;
const MAX_NOTES = 1000;

function serviceError(status, code, message, extra) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

const isUuid = (v) => typeof v === "string" && UUID_RE.test(v.trim());

function isValidDateStr(s) {
  if (typeof s !== "string" || !DATE_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function trimOrNull(v, max) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return max ? s.slice(0, max) : s;
}

function intOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : NaN;
}

// 495: dan da preta de controle, lido do rótulo gravado ("Preta 2º dan").
function danFromName(level, name) {
  if (!name || !scale.isBlackBelt(scale.normalizeBeltLevel(level))) return null;
  const p = exams.parseBeltLabel(name);
  return p && p.dan != null ? p.dan : null;
}

function beltView(level, kyu, dan) {
  const l = scale.normalizeBeltLevel(level);
  if (!l) return null;
  return {
    level: l,
    kyu: kyu != null ? Number(kyu) : null,
    dan: dan != null ? Number(dan) : null,
    label: scale.beltLabel(l, {
      kyu: kyu != null ? Number(kyu) : null,
      dan: dan != null ? Number(dan) : null,
    }),
    order: scale.levelRankOf(l),
  };
}

// Faixa (cor + grau) vinda do corpo. Grau desconhecido é aceito (dado
// faltante é neutro: um exame de 2015 pode não ter o kyu anotado).
function parseBelt(prefix, b, required, errors) {
  const raw = b[`${prefix}_belt_level`];
  if (raw == null || String(raw).trim() === "") {
    if (required) errors.push(`${prefix}_belt_level é obrigatório`);
    return { level: null, kyu: null, dan: null };
  }
  const level = scale.normalizeBeltLevel(raw);
  const color = level && scale.colorOf(level);
  if (!level || (!color && !scale.isBlackBelt(level))) {
    errors.push(`${prefix}_belt_level fora da escala da FPKT`);
    return { level: null, kyu: null, dan: null };
  }
  let kyu = intOrNull(b[`${prefix}_belt_kyu`]);
  let dan = intOrNull(b[`${prefix}_belt_dan`]);
  if (Number.isNaN(kyu) || Number.isNaN(dan)) {
    errors.push(`${prefix}: grau inválido`);
    return { level: null, kyu: null, dan: null };
  }
  if (scale.isBlackBelt(level)) {
    kyu = null;
    if (dan != null && (dan < 1 || dan > scale.MAX_DAN))
      errors.push(`${prefix}_belt_dan deve ser de 1 a ${scale.MAX_DAN}`);
  } else {
    dan = null;
    if (kyu == null && color.kyus.length === 1) kyu = color.kyus[0];
    if (kyu != null && color.kyus.indexOf(kyu) === -1) {
      errors.push(
        `${prefix}_belt_kyu inválido para ${color.label}. Use: ${color.kyus.join(", ")}`,
      );
    }
  }
  return { level, kyu, dan };
}

function parseQuesitos(b, errors, partial) {
  const out = {};
  for (const f of exams.QUESITO_FIELDS) {
    if (b[f] === undefined) {
      if (!partial) out[f] = null;
      continue;
    }
    const v = exams.normalizeQuesito(b[f]);
    if (v !== null && exams.QUESITO_VALUES.indexOf(v) === -1) {
      errors.push(
        `${f}: use ${exams.QUESITO_VALUES.join(", ")} (ou deixe vazio)`,
      );
      continue;
    }
    out[f] = v;
  }
  return out;
}

async function loadStudent(dojoId, studentId) {
  if (!isUuid(studentId)) return null;
  const { rows } = await db.query(
    `-- f85:load-student
     SELECT id, full_name, belt_label, belt_order
       FROM karate_dojo_students
      WHERE id = $1 AND dojo_id = $2
      LIMIT 1`,
    [studentId, dojoId],
  );
  return (rows && rows[0]) || null;
}

function publicPast(r) {
  return {
    kind: "past",
    id: r.id,
    exam_id: null,
    result_id: null,
    date: r.exam_date,
    title: null,
    result: r.result,
    from_belt: beltView(r.from_belt_level, r.from_belt_kyu, r.from_belt_dan),
    to_belt: beltView(r.to_belt_level, r.to_belt_kyu, r.to_belt_dan),
    quesitos: {
      kihon: r.kihon || null,
      kata: r.kata || null,
      kumite: r.kumite || null,
    },
    examiner_name: r.examiner_name || null,
    location: r.location || null,
    registry_number: r.registry_number || null,
    notes: r.notes || null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

const PAST_COLS = `id, exam_date::text AS exam_date, result, from_belt_level, from_belt_kyu, from_belt_dan,
       to_belt_level, to_belt_kyu, to_belt_dan, kihon, kata, kumite, examiner_name, location,
       registry_number, notes, created_at, updated_at`;

// ── GET: linha do tempo ────────────────────────────────────
async function timeline({ dojoId, studentId }) {
  const student = await loadStudent(dojoId, studentId);
  if (!student)
    throw serviceError(
      404,
      "ALUNO_NAO_ENCONTRADO",
      "Aluno não encontrado neste dojô",
    );

  const items = [];
  let schemaPending = false;

  const resCols = await exams.resultCols();
  const q = (c) => (resCols[c] ? `r.${c}` : `NULL::text AS ${c}`);
  let hasLocation = true;
  const runExamQuery = (withLocation) =>
    db.query(
      `-- f85:timeline-exams
       SELECT r.id AS result_id, r.exam_id, r.result, r.notes,
              r.from_belt_level, r.from_belt_kyu, r.from_belt_dan,
              r.to_belt_level, r.to_belt_kyu, r.to_belt_name,
              ${q("kihon")}, ${q("kata")}, ${q("kumite")},
              e.exam_date::text AS exam_date, e.title, e.examiner_name,
              ${withLocation ? "e.location" : "NULL::text AS location"}, e.status, r.created_at
         FROM karate_dojo_belt_exam_results r
         JOIN karate_dojo_belt_exams e ON e.id = r.exam_id
        WHERE r.student_id = $1 AND r.dojo_id = $2 AND e.status <> 'cancelled'`,
      [studentId, dojoId],
    );
  try {
    let res;
    try {
      res = await runExamQuery(true);
    } catch (e) {
      if (!e || e.code !== "42703") throw e;
      hasLocation = false; // 493 pendente: sem e.location
      res = await runExamQuery(false);
    }
    for (const r of res.rows || []) {
      items.push({
        kind: "exam",
        id: r.result_id,
        exam_id: r.exam_id,
        result_id: r.result_id,
        exam_status: r.status,
        date: r.exam_date,
        title: r.title || null,
        result: r.result,
        from_belt: beltView(
          r.from_belt_level,
          r.from_belt_kyu,
          r.from_belt_dan,
        ),
        // 495: a preta de controle guarda o dan no rótulo (to_belt_name).
        to_belt: beltView(
          r.to_belt_level,
          r.to_belt_kyu,
          danFromName(r.to_belt_level, r.to_belt_name),
        ),
        quesitos: {
          kihon: r.kihon || null,
          kata: r.kata || null,
          kumite: r.kumite || null,
        },
            examiner_name: r.examiner_name || null,
        location: r.location || null,
        registry_number: null,
        notes: r.notes || null,
        created_at: r.created_at,
      });
    }
  } catch (e) {
    if (!e || e.code !== "42P01") throw e;
    schemaPending = true;
  }

  try {
    const { rows } = await db.query(
      `-- f85:timeline-past
       SELECT ${PAST_COLS}
         FROM karate_dojo_student_past_exams
        WHERE student_id = $1 AND dojo_id = $2`,
      [studentId, dojoId],
    );
    for (const r of rows || []) items.push(publicPast(r));
  } catch (e) {
    if (!e || e.code !== "42P01") throw e;
    schemaPending = true; // 493 pendente: só os exames do Aura
  }

  // Mais recente primeiro; empate na data → a faixa mais alta primeiro.
  items.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    const ra = a.to_belt
      ? scale.beltDisplayRank(a.to_belt.level, a.to_belt)
      : 0;
    const rb = b.to_belt
      ? scale.beltDisplayRank(b.to_belt.level, b.to_belt)
      : 0;
    return rb - ra;
  });

  const out = {
    student: {
      id: student.id,
      name: student.full_name,
      belt_label: student.belt_label || null,
    },
    data: items,
    count: items.length,
  };
  if (schemaPending || !hasLocation) out.schema_pending = true;
  return out;
}

// ── POST/PATCH: exame antigo ───────────────────────────────
function validatePast(body, partial) {
  const b = body || {};
  const errors = [];
  const v = {};

  if (!partial || b.exam_date !== undefined) {
    const d = trimOrNull(b.exam_date);
    if (!d || !isValidDateStr(d.slice(0, 10)))
      errors.push("exam_date é obrigatória (YYYY-MM-DD)");
    else v.exam_date = d.slice(0, 10);
  }
  if (!partial || b.result !== undefined) {
    const r =
      b.result == null || b.result === ""
        ? "approved"
        : String(b.result).trim().toLowerCase();
    if (r !== "approved" && r !== "failed")
      errors.push("result deve ser 'approved' ou 'failed'");
    else v.result = r;
  }
  if (
    !partial ||
    b.to_belt_level !== undefined ||
    b.to_belt_kyu !== undefined ||
    b.to_belt_dan !== undefined
  ) {
    const to = parseBelt("to", b, true, errors);
    v.to_belt_level = to.level;
    v.to_belt_kyu = to.kyu;
    v.to_belt_dan = to.dan;
  }
  if (
    !partial ||
    b.from_belt_level !== undefined ||
    b.from_belt_kyu !== undefined ||
    b.from_belt_dan !== undefined
  ) {
    const from = parseBelt("from", b, false, errors);
    v.from_belt_level = from.level;
    v.from_belt_kyu = from.kyu;
    v.from_belt_dan = from.dan;
  }
  Object.assign(v, parseQuesitos(b, errors, partial));
  for (const f of ["examiner_name", "location", "registry_number"]) {
    if (!partial || b[f] !== undefined) v[f] = trimOrNull(b[f], MAX_TEXT);
  }
  if (!partial || b.notes !== undefined)
    v.notes = trimOrNull(b.notes, MAX_NOTES);

  if (errors.length)
    throw serviceError(422, "VALIDATION_ERROR", errors[0], { errors });
  return v;
}

function schemaPending(e) {
  if (e && e.code === "42P01") {
    return serviceError(
      503,
      "SCHEMA_PENDING",
      "Histórico de exames antigos indisponível no momento (migration 493 pendente)",
    );
  }
  return e;
}

async function maybeUpdateCurrentBelt(dojoId, studentId, row, body) {
  const b = body || {};
  if (!(b.update_current_belt === true || b.update_current_belt === "true"))
    return false;
  if (row.result !== "approved" || !row.to_belt_level) return false;
  const deg = { kyu: row.to_belt_kyu, dan: row.to_belt_dan };
  await db.query(
    `-- f85:update-current-belt
     UPDATE karate_dojo_students
        SET belt_label = $1, belt_order = $2, updated_at = now()
      WHERE id = $3 AND dojo_id = $4`,
    [
      scale.beltLabel(row.to_belt_level, deg),
      scale.beltDisplayRank(row.to_belt_level, deg),
      studentId,
      dojoId,
    ],
  );
  return true;
}

async function createPast({ dojoId, studentId, body, createdBy }) {
  const student = await loadStudent(dojoId, studentId);
  if (!student)
    throw serviceError(
      404,
      "ALUNO_NAO_ENCONTRADO",
      "Aluno não encontrado neste dojô",
    );
  const v = validatePast(body, false);
  const cols = Object.keys(v);
  const vals = cols.map((c) => v[c]);
  cols.push("dojo_id", "student_id", "created_by");
  vals.push(dojoId, studentId, createdBy || null);
  let row;
  try {
    const { rows } = await db.query(
      `-- f85:insert-past
       INSERT INTO karate_dojo_student_past_exams (${cols.join(", ")})
       VALUES (${cols.map((c, i) => (c === "exam_date" ? `$${i + 1}::date` : `$${i + 1}`)).join(", ")})
       RETURNING ${PAST_COLS}`,
      vals,
    );
    row = rows[0];
  } catch (e) {
    throw schemaPending(e);
  }
  const beltUpdated = await maybeUpdateCurrentBelt(
    dojoId,
    studentId,
    row,
    body,
  );
  return { item: publicPast(row), current_belt_updated: beltUpdated };
}

async function updatePast({ dojoId, studentId, pastId, body }) {
  if (!isUuid(pastId))
    throw serviceError(
      404,
      "EXAME_ANTIGO_NAO_ENCONTRADO",
      "Registro não encontrado",
    );
  const student = await loadStudent(dojoId, studentId);
  if (!student)
    throw serviceError(
      404,
      "ALUNO_NAO_ENCONTRADO",
      "Aluno não encontrado neste dojô",
    );
  const v = validatePast(body, true);
  const cols = Object.keys(v);
  const sets = cols.map(
    (c, i) => `${c} = $${i + 1}${c === "exam_date" ? "::date" : ""}`,
  );
  const vals = cols.map((c) => v[c]);
  sets.push("updated_at = now()");
  vals.push(pastId, studentId, dojoId);
  let row;
  try {
    const { rows } = await db.query(
      `-- f85:update-past
       UPDATE karate_dojo_student_past_exams SET ${sets.join(", ")}
        WHERE id = $${vals.length - 2} AND student_id = $${vals.length - 1} AND dojo_id = $${vals.length}
       RETURNING ${PAST_COLS}`,
      vals,
    );
    row = rows && rows[0];
  } catch (e) {
    throw schemaPending(e);
  }
  if (!row)
    throw serviceError(
      404,
      "EXAME_ANTIGO_NAO_ENCONTRADO",
      "Registro não encontrado",
    );
  const beltUpdated = await maybeUpdateCurrentBelt(
    dojoId,
    studentId,
    row,
    body,
  );
  return { item: publicPast(row), current_belt_updated: beltUpdated };
}

async function deletePast({ dojoId, studentId, pastId }) {
  if (!isUuid(pastId) || !isUuid(studentId)) {
    throw serviceError(
      404,
      "EXAME_ANTIGO_NAO_ENCONTRADO",
      "Registro não encontrado",
    );
  }
  let n = 0;
  try {
    const r = await db.query(
      `-- f85:delete-past
       DELETE FROM karate_dojo_student_past_exams
        WHERE id = $1 AND student_id = $2 AND dojo_id = $3`,
      [pastId, studentId, dojoId],
    );
    n = (r && r.rowCount) || 0;
  } catch (e) {
    throw schemaPending(e);
  }
  if (!n)
    throw serviceError(
      404,
      "EXAME_ANTIGO_NAO_ENCONTRADO",
      "Registro não encontrado",
    );
  return { deleted: true, id: pastId };
}

module.exports = { timeline, createPast, updatePast, deletePast, validatePast };
