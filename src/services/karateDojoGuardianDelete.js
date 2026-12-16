// ============================================================
// AURA DOJÔ — #1505: EXCLUIR RESPONSÁVEL (karate_dojo_guardians)
//
// Achado no QA do #1487 (08/12/2026): responsável só tinha criar/editar.
// Cadastro errado ou de teste ficava para sempre no "Escolher responsável",
// contra a diretriz do Caio ("todo dado do Aura Dojô é editável e
// deletável").
//
// MESMO PADRÃO DO #1207 (excluir aluno): vínculo/histórico NÃO bloqueia a
// exclusão, exige CONFIRMAÇÃO mostrando o que acontece.
//   1) GET    .../dojo/guardians/:gid/delete-impact → `impact`.
//   2) DELETE .../dojo/guardians/:gid sem confirmação e com impacto
//      → 409 HAS_LINKS + `impact`.
//   3) DELETE ?confirm=true → apaga.
// Responsável sem aluno, sem plano e sem cobrança apaga direto (a UI ainda
// pede um "tem certeza?" simples).
//
// O QUE ACONTECE AO APAGAR (tudo numa transação):
//   • os vínculos aluno↔responsável somem (FK ON DELETE CASCADE, mig. 280);
//   • aluno que tinha ELE como FINANCEIRO (principal) passa a ter o
//     PRÓXIMO responsável como financeiro — mesma ordem da ficha
//     (principal primeiro, depois nome) — ou fica sem responsável;
//   • o pagador do plano ativo e das cobranças PENDENTES acompanha o novo
//     financeiro (syncSubscriptionPayer, mesma regra do #1487); sem
//     ninguém, o pagador volta a ser o aluno;
//   • o que sobrar apontando para ele (cobrança paga/cancelada, assinatura
//     com pagador divergente) cai em NULL pelas FKs ON DELETE SET NULL
//     (mig. 242/243) — histórico fica, só perde o nome de quem pagou.
//
// MENOR QUE FICA SEM RESPONSÁVEL: não bloqueia (a Sensei decide), mas o
// impacto avisa — e a ficha desse aluno vai pedir um responsável novo no
// próximo salvar (regra MENOR_SEM_RESPONSAVEL do updateStudent).
//
// ESCOPO: tudo por dojo_id (o responsável é do dojô; o aluno também).
// ============================================================
'use strict';

const db = require('../config/database');
const guardianLinks = require('./karateDojoStudentGuardians');

function svcError(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

function isTruthyFlag(v) {
  return v === true || v === 'true' || v === '1' || v === 1;
}

function isSchemaMissing(e) {
  return !!e && (e.code === '42P01' || e.code === '42703');
}

async function loadGuardianOrThrow(exec, dojoId, guardianId) {
  const r = await exec.query(
    `-- tag:guardian_delete_load
     SELECT id, full_name FROM karate_dojo_guardians
      WHERE id = $1 AND dojo_id = $2 LIMIT 1`,
    [guardianId, dojoId]
  );
  if (!r.rows.length) {
    throw svcError(404, 'NOT_FOUND', 'Responsável não encontrado neste dojô');
  }
  return r.rows[0];
}

// Alunos ligados a ele: pelo vínculo N:N OU pela coluna legada guardian_id.
// `legacy_*` é o responsável da coluna (quando é OUTRO), para não perder um
// financeiro que só exista em guardian_id.
async function loadLinkedStudents(exec, dojoId, guardianId) {
  const hasLinks = guardianLinks.hasLinkTable();
  const linkExists = hasLinks
    ? `OR EXISTS (SELECT 1 FROM karate_dojo_student_guardians sg
                   WHERE sg.student_id = s.id AND sg.guardian_id = $1)`
    : '';
  const linkPrimary = hasLinks
    ? `OR EXISTS (SELECT 1 FROM karate_dojo_student_guardians sg
                   WHERE sg.student_id = s.id AND sg.guardian_id = $1 AND sg.is_primary)`
    : '';
  const r = await exec.query(
    `-- tag:guardian_delete_students
     SELECT s.id, s.full_name, s.status,
            (s.birth_date IS NOT NULL
               AND s.birth_date > (current_date - interval '18 years')) AS is_minor,
            (s.guardian_id = $1 ${linkPrimary}) AS was_financial,
            CASE WHEN s.guardian_id <> $1 THEN lg.id END        AS legacy_id,
            CASE WHEN s.guardian_id <> $1 THEN lg.full_name END AS legacy_name
       FROM karate_dojo_students s
       LEFT JOIN karate_dojo_guardians lg
              ON lg.id = s.guardian_id AND lg.dojo_id = s.dojo_id
      WHERE s.dojo_id = $2
        AND (s.guardian_id = $1 ${linkExists})
      ORDER BY s.full_name ASC`,
    [guardianId, dojoId]
  );
  return r.rows;
}

// Os OUTROS responsáveis de cada aluno, já na ordem da ficha.
async function loadRemainingGuardians(exec, dojoId, guardianId, studentIds) {
  const byStudent = new Map();
  if (!studentIds.length || !guardianLinks.hasLinkTable()) return byStudent;
  const r = await exec.query(
    `-- tag:guardian_delete_remaining
     SELECT sg.student_id, g.id, g.full_name, sg.is_primary
       FROM karate_dojo_student_guardians sg
       JOIN karate_dojo_guardians g ON g.id = sg.guardian_id AND g.dojo_id = $3
      WHERE sg.student_id = ANY($1::uuid[]) AND sg.guardian_id <> $2
      ORDER BY sg.student_id, sg.is_primary DESC, g.full_name ASC`,
    [studentIds, guardianId, dojoId]
  );
  for (const row of r.rows) {
    if (!byStudent.has(row.student_id)) byStudent.set(row.student_id, []);
    byStudent.get(row.student_id).push({ id: row.id, full_name: row.full_name, is_primary: row.is_primary === true });
  }
  return byStudent;
}

// Plano/cobranças que ELE paga. Billing ausente (mig. 243) conta 0.
// Dentro de transação (inTx) o 42P01 envenenaria o BEGIN: SAVEPOINT.
async function loadBilling(exec, dojoId, guardianId, { inTx = false } = {}) {
  const out = { subscriptions_active: 0, charges_pending: 0, charges_pending_total: 0, charges_paid: 0 };
  if (inTx) await exec.query('SAVEPOINT sp_guardian_delete_billing');
  try {
    const s = await exec.query(
      `-- tag:guardian_delete_subs
       SELECT COUNT(*)::int AS n FROM karate_dojo_subscriptions
        WHERE dojo_id = $1 AND payer_guardian_id = $2 AND canceled_at IS NULL`,
      [dojoId, guardianId]
    );
    out.subscriptions_active = Number((s.rows[0] || {}).n) || 0;
    const c = await exec.query(
      `-- tag:guardian_delete_charges
       SELECT COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
              COALESCE(SUM(amount) FILTER (WHERE status = 'pending'), 0)::numeric(12,2) AS pending_total,
              COUNT(*) FILTER (WHERE status = 'paid')::int AS paid
         FROM karate_dojo_charges
        WHERE dojo_id = $1 AND guardian_id = $2`,
      [dojoId, guardianId]
    );
    const row = c.rows[0] || {};
    out.charges_pending = Number(row.pending) || 0;
    out.charges_pending_total = Number(row.pending_total) || 0;
    out.charges_paid = Number(row.paid) || 0;
    if (inTx) await exec.query('RELEASE SAVEPOINT sp_guardian_delete_billing');
  } catch (e) {
    if (inTx) await exec.query('ROLLBACK TO SAVEPOINT sp_guardian_delete_billing');
    if (!isSchemaMissing(e)) throw e;
    Object.assign(out, { subscriptions_active: 0, charges_pending: 0, charges_pending_total: 0, charges_paid: 0 });
  }
  return out;
}

// Monta o impacto. `plan` (por aluno) é o que a exclusão vai executar —
// a mesma decisão que a UI mostra, nunca recalculada de outro jeito.
async function computeImpact(exec, dojoId, guardianId, { inTx = false } = {}) {
  const guardian = await loadGuardianOrThrow(exec, dojoId, guardianId);
  const rows = await loadLinkedStudents(exec, dojoId, guardianId);
  const remaining = await loadRemainingGuardians(exec, dojoId, guardianId, rows.map((r) => r.id));

  const students = rows.map((r) => {
    const others = (remaining.get(r.id) || []).slice();
    if (r.legacy_id && !others.some((g) => g.id === r.legacy_id)) {
      // Financeiro que só existe na coluna legada: é ele o principal.
      others.unshift({ id: r.legacy_id, full_name: r.legacy_name, is_primary: true });
    }
    const wasFinancial = r.was_financial === true;
    let financialAfter = null;
    if (wasFinancial) {
      financialAfter = others[0] || null;
    } else {
      financialAfter = others.find((g) => g.is_primary) || null; // não muda
    }
    return {
      id: r.id,
      full_name: r.full_name,
      status: r.status || null,
      is_minor: r.is_minor === true,
      was_financial: wasFinancial,
      financial_after: financialAfter ? { id: financialAfter.id, full_name: financialAfter.full_name } : null,
      remaining_guardians: others.length,
      left_without_guardian: others.length === 0,
    };
  });

  const billing = await loadBilling(exec, dojoId, guardianId, { inTx });
  const impact = {
    guardian: { id: guardian.id, full_name: guardian.full_name },
    students,
    students_count: students.length,
    financial_changes: students.filter((s) => s.was_financial).length,
    left_without_guardian: students.filter((s) => s.left_without_guardian).length,
    minors_left_without_guardian: students.filter((s) => s.left_without_guardian && s.is_minor).length,
    ...billing,
  };
  impact.has_impact = students.length > 0
    || billing.subscriptions_active > 0
    || billing.charges_pending > 0
    || billing.charges_paid > 0;
  return impact;
}

async function getGuardianDeleteImpact(dojoId, guardianId) {
  return computeImpact(db, dojoId, guardianId);
}

// syncSubscriptionPayer engole 42P01/42703 do billing, mas DENTRO de uma
// transação o erro já envenenou tudo — por isso o SAVEPOINT.
async function syncPayerInTx(client, dojoId, studentId, newPayerId) {
  await client.query('SAVEPOINT sp_guardian_delete_payer');
  try {
    const r = await guardianLinks.syncSubscriptionPayer(client, dojoId, studentId, newPayerId);
    if (r === null) {
      await client.query('ROLLBACK TO SAVEPOINT sp_guardian_delete_payer');
    } else {
      await client.query('RELEASE SAVEPOINT sp_guardian_delete_payer');
    }
    return r;
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT sp_guardian_delete_payer');
    throw e;
  }
}

async function deleteGuardian(dojoId, guardianId, opts = {}) {
  const confirmed = isTruthyFlag(opts.confirm);

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const impact = await computeImpact(client, dojoId, guardianId, { inTx: true });

    if (!confirmed && impact.has_impact) {
      await client.query('ROLLBACK');
      const err = svcError(
        409, 'HAS_LINKS',
        'Este responsável está vinculado a alunos ou a cobranças. Confirme a exclusão para continuar.'
      );
      err.impact = impact;
      throw err;
    }

    let payer = { subscriptions: 0, charges: 0 };
    for (const s of impact.students) {
      if (!s.was_financial) continue;
      const nextId = s.financial_after ? s.financial_after.id : null;
      if (guardianLinks.hasLinkTable()) {
        await guardianLinks.demotePrimary(client, s.id);
        if (nextId) {
          await guardianLinks.upsertLinks(client, s.id, [{ guardian_id: nextId, relationship: null, is_primary: true }]);
        }
      }
      await guardianLinks.syncPrimaryColumn(client, dojoId, s.id, nextId);
      const r = await syncPayerInTx(client, dojoId, s.id, nextId);
      if (r) {
        payer.subscriptions += r.subscriptions;
        payer.charges += r.charges;
      }
    }

    const del = await client.query(
      `-- tag:guardian_delete
       DELETE FROM karate_dojo_guardians WHERE id = $1 AND dojo_id = $2 RETURNING id`,
      [guardianId, dojoId]
    );
    if (!del.rows.length) {
      throw svcError(404, 'NOT_FOUND', 'Responsável não encontrado neste dojô');
    }
    await client.query('COMMIT');
    return { deleted: true, id: guardianId, impact, payer_moved: payer };
  } catch (e) {
    if (!(e && e.code === 'HAS_LINKS')) {
      try { await client.query('ROLLBACK'); } catch (_) { /* conexão pode ter caído */ }
    }
    throw e;
  } finally {
    client.release();
  }
}

module.exports = {
  computeImpact,
  getGuardianDeleteImpact,
  deleteGuardian,
};
