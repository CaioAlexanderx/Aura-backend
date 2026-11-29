// ============================================================
// AURA — FREIO DE RESPOSTAS (30/11/2026)
//
// A Meta cobra a resposta SEM template dentro da janela acima de 1.000 por mes por numero.
// Conta aqui as mensagens sem template mandadas PELA AURA (texto, midia, produto, Pix, respostas
// automaticas em texto): nao conta eco do celular, nao conta o que a cliente mandou, nao conta template.
//
//   Teste (qualquer fase) com numero de hoje (wa_coexistence = true): ao chegar em
//   WA_LIMITE_RESPOSTAS_TESTE (padrao 800) por numero e mes de Sao Paulo, recusa as novas com
//   LIMITE_RESPOSTAS_TESTE. A contagem e atomica com o envio: o INSERT ... ON CONFLICT DO UPDATE
//   ... WHERE qtd < limite trava a linha, entao duas respostas na borda nunca passam juntas.
//   Numero novo (so API) no teste: nao bloqueia (nao tem celular para responder), so alerta.
//   Fora do teste: nada muda; so mede e alerta uma vez por numero e mes ao passar do limite.
//
// Erro de leitura/gravacao da contagem NUNCA derruba o envio: deixa passar e loga.
// ============================================================
'use strict';

const LIMITE_PADRAO = 800;
const CODE = 'LIMITE_RESPOSTAS_TESTE';
const MSG = 'Você chegou ao limite de respostas pela Aura no teste. As próximas, responda pelo WhatsApp do celular; a conversa continua aparecendo aqui.';

function dbPadrao() { return require('../config/database'); }
function saldo() { return require('./waSaldo'); }

function limite(env = process.env) {
  const n = Number(String(env.WA_LIMITE_RESPOSTAS_TESTE || '').trim());
  return Number.isInteger(n) && n > 0 ? n : LIMITE_PADRAO;
}

// Primeiro dia do mes em Sao Paulo (UTC-3, sem horario de verao).
function periodoDe(agora = new Date()) {
  const d = new Date(agora.getTime() - 3 * 3600000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

async function lerNumero(db, companyId) {
  const { rows } = await db.query(
    `-- wa:respostas-numero
     SELECT wa_phone_number_id, COALESCE(wa_coexistence, false) AS coexistencia FROM companies WHERE id = $1 LIMIT 1`,
    [companyId]
  );
  return rows[0] || null;
}

// Leitura sem gravar: o teste de coexistencia ja bateu no limite? (recusa antecipada no enqueue)
async function noLimite(companyId, { db = dbPadrao(), agora = new Date(), env = process.env } = {}) {
  try {
    const n = await lerNumero(db, companyId);
    if (!n || !n.wa_phone_number_id || n.coexistencia !== true) return false;
    if (!(await saldo().estaEmTeste(companyId, { agora }))) return false;
    const { rows } = await db.query(
      'SELECT qtd FROM wa_respostas_mes WHERE phone_number_id = $1 AND periodo = $2::date', [n.wa_phone_number_id, periodoDe(agora)]
    );
    return !!rows[0] && Number(rows[0].qtd) >= limite(env);
  } catch (e) {
    console.error('[waRespostas] leitura do limite falhou (deixa passar):', e.code || '', e.message);
    return false;
  }
}

// Conta UMA resposta, de forma atomica com o envio.
// Devolve { ok:true, contou, qtd, phone, periodo } ou { ok:false, code, error }.
async function consumir(companyId, { db = dbPadrao(), agora = new Date(), env = process.env } = {}) {
  try {
    const n = await lerNumero(db, companyId);
    if (!n || !n.wa_phone_number_id) return { ok: true, contou: false };
    const phone = n.wa_phone_number_id;
    const periodo = periodoDe(agora);
    const max = limite(env);
    const emTeste = await saldo().estaEmTeste(companyId, { agora });
    if (emTeste && n.coexistencia === true) {
      const r = await db.query(
        `-- wa:respostas-consumir-teste
         INSERT INTO wa_respostas_mes (phone_number_id, periodo, company_id, qtd) VALUES ($1, $2::date, $3, 1)
         ON CONFLICT (phone_number_id, periodo) DO UPDATE
            SET qtd = wa_respostas_mes.qtd + 1, company_id = EXCLUDED.company_id, updated_at = NOW()
          WHERE wa_respostas_mes.qtd < $4
         RETURNING qtd`,
        [phone, periodo, companyId, max]
      );
      if (!r.rows.length) return { ok: false, code: CODE, error: MSG };
      return { ok: true, contou: true, qtd: Number(r.rows[0].qtd), phone, periodo };
    }
    const r = await db.query(
      `-- wa:respostas-consumir-medir
       INSERT INTO wa_respostas_mes (phone_number_id, periodo, company_id, qtd) VALUES ($1, $2::date, $3, 1)
       ON CONFLICT (phone_number_id, periodo) DO UPDATE
          SET qtd = wa_respostas_mes.qtd + 1, company_id = EXCLUDED.company_id, updated_at = NOW()
       RETURNING qtd`,
      [phone, periodo, companyId]
    );
    const qtd = Number(r.rows[0].qtd);
    if (qtd > max) await alertarUmaVez(db, { phone, periodo, companyId, qtd, emTeste, coexistencia: n.coexistencia, max });
    return { ok: true, contou: true, qtd, phone, periodo };
  } catch (e) {
    console.error('[waRespostas] contagem falhou (deixa passar):', e.code || '', e.message);
    return { ok: true, contou: false, erro: e.code || 'ERRO' };
  }
}

// Alerta interno uma vez por numero e mes: log estruturado (nada em alert_history, que a lojista le).
async function alertarUmaVez(db, { phone, periodo, companyId, qtd, emTeste, coexistencia, max }) {
  try {
    const r = await db.query(
      `-- wa:respostas-alerta
       UPDATE wa_respostas_mes SET alertado_em = NOW()
        WHERE phone_number_id = $1 AND periodo = $2::date AND alertado_em IS NULL RETURNING 1`,
      [phone, periodo]
    );
    if (r.rows.length) {
      console.warn(JSON.stringify({
        evt: 'wa_respostas_acima_do_limite', company_id: companyId, phone_number_id: phone, periodo, qtd, limite: max,
        em_teste: !!emTeste, coexistencia: !!coexistencia,
        nota: 'A Meta cobra resposta sem template acima de 1.000 por mes por numero',
      }));
    }
  } catch (e) {
    console.error('[waRespostas] alerta falhou:', e.code || '', e.message);
  }
}

// O envio falhou depois de contar: devolve a contagem.
async function devolver(contagem, { db = dbPadrao() } = {}) {
  if (!contagem || !contagem.contou || !contagem.phone) return;
  try {
    await db.query(
      `-- wa:respostas-devolver
       UPDATE wa_respostas_mes SET qtd = GREATEST(qtd - 1, 0), updated_at = NOW()
        WHERE phone_number_id = $1 AND periodo = $2::date`,
      [contagem.phone, contagem.periodo]
    );
  } catch (e) {
    console.error('[waRespostas] devolver falhou:', e.code || '', e.message);
  }
}

// Medicao consultavel: respostas do mes por numero.
async function doMes(phoneNumberId, { db = dbPadrao(), agora = new Date() } = {}) {
  const { rows } = await db.query(
    'SELECT qtd, alertado_em FROM wa_respostas_mes WHERE phone_number_id = $1 AND periodo = $2::date', [phoneNumberId, periodoDe(agora)]
  );
  return rows[0] ? { qtd: Number(rows[0].qtd), alertado_em: rows[0].alertado_em } : { qtd: 0, alertado_em: null };
}

module.exports = { LIMITE_PADRAO, CODE, MSG, limite, periodoDe, noLimite, consumir, devolver, doMes };
