// ============================================================
// AURA. — hubAtendentes.js (E6, 29/11/2026)
//
// Atendentes do WhatsApp da loja: quem responde fica com a conversa.
//
//  - Quem tem acesso ao hub: o dono, o membro ativo sem restricao de permissao (permissions NULL) e o membro
//    com a permissao `clientes` ou `agentes` ligada (o que o app liga em PERM_TO_MODULES: o modulo hub_social
//    vem dessas duas). Mesma leitura de permissions de destinatariosDoAviso/myPermissions.
//  - `assumir`: a pessoa mandou algo pela Aura (texto, produto, Pix, foto, documento...) ou tocou em "Passar
//    para mim": a conversa fica com ela. assigned_em so muda quando o dono muda. Duas pessoas ao mesmo tempo:
//    a trava de linha serializa e fica com a ultima; ninguem perde mensagem (o dono e so um rotulo).
//  - Aviso a quem estava com a conversa: UMA vez por troca (so quem muda o dono avisa), nunca a si mesmo e so se
//    a pessoa ainda tem acesso. Nao existe sino por usuario: vai como push so para ela (lojaEvents, opts.apenas).
//
// Eco do celular, resposta da Aura e Aurinha nao passam por aqui. Nunca derruba o envio: quem chama ja mandou.
// 42P01/42703 em tudo (a 486 pode nao ter subido): sem a coluna nada muda.
// ============================================================
'use strict';

const db = require('../config/database');

function isMissingSchema(e) { return e && (e.code === '42P01' || e.code === '42703'); }

// Quem da loja chega ao hub. Sempre por companyId (multi-CNPJ: cada loja tem a sua equipe).
const SQL_ACESSO = `
  SELECT u.id AS user_id, split_part(COALESCE(u.full_name, ''), ' ', 1) AS nome
    FROM users u
   WHERE u.id IN (
     SELECT owner_id FROM companies WHERE id = $1 AND owner_id IS NOT NULL
     UNION
     SELECT cm.user_id
       FROM company_members cm
      WHERE cm.company_id = $1 AND cm.user_id IS NOT NULL
        AND cm.status = 'active' AND cm.is_active = true
        AND (
          cm.permissions IS NULL
          OR cm.role_label = 'owner'
          OR EXISTS (
            SELECT 1 FROM jsonb_each_text(cm.permissions) kv
             WHERE kv.key IN ('clientes', 'agentes') AND kv.value = 'true'
          )
        )
   )`;

/** Quem tem acesso ao hub da loja: [{ user_id, nome }]. Erro de leitura: lista vazia (a tela fica como hoje). */
async function atendentesDaLoja(companyId) {
  try {
    const { rows } = await db.query(`-- hubatend:lista${SQL_ACESSO}`, [companyId]);
    return rows.map((r) => ({ user_id: String(r.user_id), nome: r.nome || '' }));
  } catch (e) {
    if (!isMissingSchema(e)) console.error('[HUB-ATEND] lista falhou:', e.message);
    return [];
  }
}

/** Quantos atendentes a loja tem. Menos de 2 = a tela nao mostra nada de atendente. */
async function quantos(companyId) {
  return (await atendentesDaLoja(companyId)).length;
}

async function temAcesso(companyId, userId) {
  userId = uuidOuNull(userId);
  if (!userId) return false;
  try {
    const { rows } = await db.query(`-- hubatend:acesso${SQL_ACESSO} AND u.id = $2`, [companyId, userId]);
    return rows.length > 0;
  } catch (e) {
    if (!isMissingSchema(e)) console.error('[HUB-ATEND] acesso falhou:', e.message);
    return false;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** O id vira coluna uuid: lixo (teste, integracao) vira null em vez de derrubar o INSERT. */
function uuidOuNull(v) { return v && UUID_RE.test(String(v)) ? String(v) : null; }

function primeiroNome(nome) {
  return String(nome || '').trim().split(/\s+/)[0] || '';
}

/**
 * A pessoa fica com a conversa do WhatsApp. Devolve { ok, mudou, anterior } (nunca lanca).
 * `avisar`: manda o aviso a quem estava com ela (padrao sim; "passar-para-mim" tambem avisa).
 */
async function assumir({ companyId, conversationId, userId, avisar = true }) {
  userId = uuidOuNull(userId);
  if (!companyId || !conversationId || !userId) return { ok: false, mudou: false, anterior: null };
  let r;
  try {
    ({ rows: [r] } = await db.query(
      `-- hubatend:assumir
       UPDATE hub_conversations c
          SET assigned_user_id = $3::uuid,
              assigned_em = CASE WHEN a.anterior IS DISTINCT FROM $3::uuid THEN NOW() ELSE c.assigned_em END,
              updated_at = NOW()
         FROM (SELECT id, assigned_user_id AS anterior FROM hub_conversations
                WHERE id = $1 AND company_id = $2 AND channel = 'whatsapp' FOR UPDATE) a
        WHERE c.id = a.id
        RETURNING a.anterior, c.customer_id, c.customer_name`,
      [conversationId, companyId, userId]
    ));
  } catch (e) {
    if (!isMissingSchema(e)) console.error('[HUB-ATEND] assumir falhou:', e.message);
    return { ok: false, mudou: false, anterior: null };
  }
  if (!r) return { ok: false, mudou: false, anterior: null };
  const anterior = r.anterior ? String(r.anterior) : null;
  const mudou = anterior !== String(userId);
  if (mudou && anterior && avisar) {
    await avisarAnterior({ companyId, conversationId, anterior, novoId: userId, r }).catch((e) => {
      console.error('[HUB-ATEND] aviso falhou:', String((e && e.message) || e).slice(0, 120));
    });
  }
  return { ok: true, mudou, anterior };
}

async function avisarAnterior({ companyId, conversationId, anterior, novoId, r }) {
  if (String(anterior) === String(novoId)) return; // nunca a si mesmo
  if (!(await temAcesso(companyId, anterior))) return; // saiu da loja ou perdeu a permissao
  const { rows: [q] } = await db.query(
    `-- hubatend:aviso-dados
     SELECT (SELECT split_part(COALESCE(full_name, ''), ' ', 1) FROM users WHERE id = $2) AS quem,
            COALESCE((SELECT name FROM customers WHERE id = $3::uuid AND company_id = $1), $4::text) AS cliente`,
    [companyId, novoId, r.customer_id || null, r.customer_name || null]
  );
  const nome = primeiroNome(q && q.quem) || 'Alguém da loja';
  const cliente = (q && q.cliente) || 'uma cliente';
  const p = require('./lojaEvents').emitLojaEvent(
    'loja_wa_conversa_passou',
    { company_id: companyId, nome, cliente, conversa: conversationId },
    { dedupeSuffix: `${conversationId}:${anterior}:${Date.now()}`, apenas: [anterior] }
  );
  if (p && typeof p.catch === 'function') await p.catch(() => {});
}

module.exports = { atendentesDaLoja, quantos, temAcesso, assumir, primeiroNome, uuidOuNull };
