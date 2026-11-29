// ============================================================
// AURA — WhatsApp no Essencial: 14 dias, fim "adormecido", e-mail e eventos
// (28/11/2026, estrategia de planos aprovada pelo Caio)
//
//   usou      ligou o numero e trocou ao menos 1 mensagem pela Aura, ainda
//             no TESTE (o job grava wa_essencial.usou_em enquanto a loja
//             esta em teste; mensagem de depois da assinatura nao conta).
//   14 dias   assinou o Essencial E usou: 50 avisos e 5 novidades por 14
//             dias (credito no livro-razao, grupo bonus14). Quem nao usou
//             nao ganha nada.
//   fim       nada mais sai pela Aura (sem saldo, as automaticas param), a
//             loja fica ADORMECIDA: as credenciais ficam guardadas, o
//             webhook nao grava mensagem nova e a fila nao envia. NAO se
//             chama o /whatsapp/disconnect (ele apaga o token). O numero
//             segue no celular da lojista (coexistencia).
//   e-mail    no dia do fim, com os numeros reais; nao sai com 0 clientes.
//             NAO promete "volta sem conectar de novo" (nao foi provado).
//   Negocio   a loja adormecida que sobe para o Negocio acorda: tira a
//             marca e chama subscribed_apps de novo.
//   eventos   audit_log, uma vez por loja e acao: wa.teste.liberou,
//             wa.teste.ligou, wa.teste.usou, wa.essencial.ganhou14dias,
//             wa.essencial.encerrou, wa.essencial.subiu_negocio (ate 30 dias
//             depois do fim).
//
// Tudo atras de WA_SALDO_ATIVO: desligado, nenhuma funcao daqui escreve.
// ============================================================
'use strict';

const L = require('./emailLayout');

const DIAS_BONUS = 14;
const DIAS_SUBIDA = 30;
const GRUPO = 'bonus14';
const BONUS = { avisos: 50, novidades: 5 };

function dbPadrao() { return require('../config/database'); }
function saldo() { return require('./waSaldo'); }
function ativo() { return saldo().ativo(); }

function schemaMissing(e) { return !!e && (e.code === '42P01' || e.code === '42703'); }

// ── Eventos (audit_log), uma vez por loja e acao ───────────────
async function registrarEvento(db, { companyId, action, detail, metadata = null }) {
  try {
    const r = await db.query(
      `INSERT INTO audit_log (user_id, company_id, action, detail, metadata)
       SELECT NULL::uuid, $1::uuid, $2::text, $3::text, $4::jsonb
        WHERE NOT EXISTS (SELECT 1 FROM audit_log WHERE company_id = $1::uuid AND action = $2::text)`,
      [companyId, action, detail, metadata ? JSON.stringify(metadata) : null]
    );
    return !!(r && r.rowCount);
  } catch (e) {
    console.error(`[waEssencial] evento ${action} falhou:`, e.code || '', e.message);
    return false;
  }
}

// Marcos do teste: liberou (1a venda), ligou (numero conectado), usou (1a
// mensagem). Lojas ainda em teste e sem assinatura.
const SQL_TESTE = `
  SELECT c.id,
         (c.trial_started_by_sale_at IS NOT NULL
          OR EXISTS (SELECT 1 FROM sales s WHERE s.company_id = c.id)) AS liberou,
         (c.wa_phone_number_id IS NOT NULL) AS ligou,
         (c.wa_phone_number_id IS NOT NULL
          AND (EXISTS (SELECT 1 FROM hub_messages m WHERE m.company_id = c.id AND m.channel = 'whatsapp')
               OR EXISTS (SELECT 1 FROM wa_messages w WHERE w.company_id = c.id))) AS usou
    FROM companies c
   WHERE c.trial_ends_at > NOW()
     AND c.asaas_subscription_id IS NULL
     AND COALESCE(c.billing_status, 'trial') <> 'active'
     AND c.is_active IS NOT FALSE
     AND COALESCE(c.is_sandbox, false) = false`;

async function marcosDoTeste(db) {
  const { rows } = await db.query(SQL_TESTE);
  let n = 0;
  for (const r of rows) {
    if (r.liberou && await registrarEvento(db, { companyId: r.id, action: 'wa.teste.liberou', detail: 'WhatsApp liberado no teste (1a venda)' })) n++;
    if (r.ligou && await registrarEvento(db, { companyId: r.id, action: 'wa.teste.ligou', detail: 'Ligou o numero no teste' })) n++;
    if (r.usou) {
      if (await registrarEvento(db, { companyId: r.id, action: 'wa.teste.usou', detail: 'Usou o WhatsApp no teste (trocou mensagem pela Aura)' })) n++;
      // O snapshot de "usou" e tirado AINDA no teste.
      await db.query(
        `INSERT INTO wa_essencial (company_id, usou_em) VALUES ($1, NOW())
         ON CONFLICT (company_id) DO UPDATE SET usou_em = COALESCE(wa_essencial.usou_em, EXCLUDED.usou_em), updated_at = NOW()`,
        [r.id]
      );
    }
  }
  return n;
}

// ── 14 dias: assinou o Essencial e usou ─────────────────────────
const SQL_ELEGIVEIS = `
  SELECT c.id
    FROM wa_essencial e
    JOIN companies c ON c.id = e.company_id
   WHERE e.usou_em IS NOT NULL
     AND e.bonus_inicio IS NULL
     AND LOWER(COALESCE(c.plan, 'essencial')) = 'essencial'
     AND (c.asaas_subscription_id IS NOT NULL OR c.billing_status = 'active')
     AND c.wa_phone_number_id IS NOT NULL
     AND c.is_active IS NOT FALSE`;

async function concederUma(db, companyId, agora = new Date()) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '3s'");
    const fim = new Date(agora.getTime() + DIAS_BONUS * 86400000);
    const up = await client.query(
      `UPDATE wa_essencial SET bonus_inicio = $2, bonus_fim = $3, updated_at = NOW()
        WHERE company_id = $1 AND bonus_inicio IS NULL AND usou_em IS NOT NULL
        RETURNING company_id`,
      [companyId, agora, fim]
    );
    if (!up.rows.length) { await client.query('ROLLBACK'); return false; }
    for (const bucket of Object.keys(BONUS)) {
      await client.query(
        `INSERT INTO wa_saldo_lancamentos (company_id, bucket, kind, fonte, qty, ref_key, grupo, meta)
         VALUES ($1, $2, 'boas_vindas', 'boas_vindas', $3, $4, $5, $6)
         ON CONFLICT (company_id, ref_key) DO NOTHING`,
        [companyId, bucket, BONUS[bucket], `bonus14:${bucket}`, GRUPO, JSON.stringify({ origem: 'essencial_14_dias' })]
      );
    }
    await client.query('COMMIT');
    return fim;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ja caiu */ }
    throw e;
  } finally {
    client.release();
  }
}

async function conceder(db, agora = new Date()) {
  const { rows } = await db.query(SQL_ELEGIVEIS);
  let n = 0;
  for (const r of rows) {
    try {
      const fim = await concederUma(db, r.id, agora);
      if (fim) {
        n++;
        await registrarEvento(db, { companyId: r.id, action: 'wa.essencial.ganhou14dias', detail: 'Ganhou 14 dias de WhatsApp (50 avisos e 5 novidades)', metadata: { ate: fim.toISOString() } });
      }
    } catch (e) {
      console.error('[waEssencial] conceder falhou:', r.id, e.code || '', e.message);
    }
  }
  return n;
}

// ── Fim: adormece, e-mail com os numeros ────────────────────────
async function numerosDoPeriodo(db, companyId, inicio, fim) {
  const c = await db.query(
    `SELECT COUNT(DISTINCT conversation_id)::int AS n FROM hub_messages
      WHERE company_id = $1 AND channel = 'whatsapp' AND created_at >= $2 AND created_at <= $3`,
    [companyId, inicio, fim]
  );
  const a = await db.query(
    `SELECT COALESCE(-SUM(qty), 0)::int AS n FROM wa_saldo_lancamentos
      WHERE company_id = $1 AND bucket = 'avisos' AND grupo = $2 AND kind IN ('consumo', 'estorno')`,
    [companyId, GRUPO]
  );
  return { clientes: c.rows[0].n, avisos: Math.max(0, a.rows[0].n) };
}

function plural(n, um, varios) { return `${n} ${n === 1 ? um : varios}`; }

/** Conteudo do e-mail do fim (puro). Sem promessa de "voltar sem conectar de novo". */
function emailDoFim({ nome, clientes, avisos }) {
  const assunto = 'Seus 14 dias de WhatsApp na Aura, em números';
  const l1 = `Nesses 14 dias você conversou com ${plural(clientes, 'cliente', 'clientes')} pela Aura e mandou ${plural(avisos, 'aviso', 'avisos')}.`;
  const l2 = 'A partir de hoje, o WhatsApp da loja fica só no seu celular, como era antes.';
  const l3 = 'Se quiser as conversas e as mensagens automáticas na Aura, o WhatsApp da loja faz parte do plano Negócio. A troca é na página de Planos.';
  const l4 = 'Qualquer dúvida, é só responder este e-mail.';
  const oi = `Oi, ${nome}.`;
  return {
    assunto,
    html: L.montarEmail({
      variante: 'aura-carta',
      assunto,
      previa: `${plural(clientes, 'cliente', 'clientes')} e ${plural(avisos, 'aviso', 'avisos')}`,
      corpo: [oi, l1, l2, l3, l4, 'Caio, da Aura'].map((t) => L.p(t)).join('\n'),
      whatsapp: false,
      assinatura: false,
    }),
    text: [oi, l1, l2, l3, l4, 'Caio, da Aura'].join('\n\n'),
  };
}

async function encerrar(db, { agora = new Date(), enviar } = {}) {
  const { rows } = await db.query(
    `UPDATE wa_essencial SET adormecida_em = $1, updated_at = NOW()
      WHERE bonus_fim IS NOT NULL AND bonus_fim <= $1 AND adormecida_em IS NULL
      RETURNING company_id, bonus_inicio, bonus_fim`,
    [agora]
  );
  const out = { encerradas: 0, emails: 0, semEmail: 0 };
  for (const r of rows) {
    out.encerradas++;
    cache.delete(r.company_id);
    let status = 'nao_enviado';
    try {
      const n = await numerosDoPeriodo(db, r.company_id, r.bonus_inicio, r.bonus_fim);
      await registrarEvento(db, { companyId: r.company_id, action: 'wa.essencial.encerrou', detail: 'Fim dos 14 dias: loja adormecida', metadata: n });
      if (n.clientes === 0) {
        status = 'sem_clientes';
        out.semEmail++;
      } else {
        const C = require('./cobrancaAssinatura');
        const { enviarEmailRegistrado } = require('./emailLog');
        const destino = await C.destinatarioDaEmpresa(db, r.company_id, { tipo: 'wa_essencial_fim' });
        if (!destino || !destino.email) {
          status = 'sem_destino';
        } else {
          const c = emailDoFim({ nome: destino.nome, clientes: n.clientes, avisos: n.avisos });
          const env = await enviarEmailRegistrado({
            db, enviar, chave: `wa-essencial-fim:${r.company_id}`, tipo: 'wa_essencial_fim',
            companyId: r.company_id, userId: destino.userId, metadata: n,
            to: destino.email, subject: c.assunto, html: c.html, text: c.text,
          });
          status = env.status;
          if (env.status === 'sent') out.emails++;
        }
      }
    } catch (e) {
      status = 'erro';
      console.error('[waEssencial] fim falhou:', r.company_id, e.code || '', e.message);
    }
    await db.query(
      `UPDATE wa_essencial SET email_fim_em = CASE WHEN $2 = 'sent' THEN NOW() ELSE email_fim_em END,
              email_fim_status = $2, updated_at = NOW() WHERE company_id = $1`,
      [r.company_id, status]
    ).catch(() => {});
  }
  return out;
}

// ── Subiu para o Negocio: acorda e conta ────────────────────────
async function acordar(db, { agora = new Date() } = {}) {
  const { rows } = await db.query(
    `SELECT e.company_id, e.bonus_fim, e.adormecida_em, c.wa_waba_id
       FROM wa_essencial e JOIN companies c ON c.id = e.company_id
      WHERE e.bonus_inicio IS NOT NULL
        AND LOWER(COALESCE(c.plan, '')) IN ('negocio', 'expansao')
        AND (c.asaas_subscription_id IS NOT NULL OR c.billing_status = 'active')`
  );
  let n = 0;
  for (const r of rows) {
    const diasDepois = r.bonus_fim ? (agora.getTime() - new Date(r.bonus_fim).getTime()) / 86400000 : 0;
    if (diasDepois <= DIAS_SUBIDA) {
      await registrarEvento(db, { companyId: r.company_id, action: 'wa.essencial.subiu_negocio', detail: 'Subiu para o Negocio ate 30 dias depois do fim dos 14 dias', metadata: { dias_depois_do_fim: Math.round(diasDepois) } });
    }
    if (!r.adormecida_em) continue;
    await db.query('UPDATE wa_essencial SET adormecida_em = NULL, updated_at = NOW() WHERE company_id = $1', [r.company_id]);
    cache.delete(r.company_id);
    n++;
    // subscribed_apps de novo (idempotente na Meta); sem novo Embedded Signup.
    try {
      if (r.wa_waba_id) {
        const wa = require('./whatsapp');
        const waOutbox = require('./waOutbox');
        const { rows: tok } = await db.query('SELECT wa_access_token FROM companies WHERE id = $1', [r.company_id]);
        const stored = tok[0] && tok[0].wa_access_token;
        if (stored) await wa.subscribeApp(r.wa_waba_id, waOutbox.decryptToken(stored));
      }
    } catch (e) {
      console.error('[waEssencial] subscribed_apps ao acordar falhou:', r.company_id, e.message);
    }
  }
  return n;
}

// ── Adormecida? (webhook e fila ignoram) ────────────────────────
const cache = new Map(); // companyId -> { v, ate }
const TTL_MS = 60 * 1000;

async function estaAdormecida(companyId, { db = dbPadrao(), agora = Date.now() } = {}) {
  if (!companyId) return false;
  const c = cache.get(companyId);
  if (c && c.ate > agora) return c.v;
  let v = false;
  try {
    const { rows } = await db.query('SELECT adormecida_em FROM wa_essencial WHERE company_id = $1 LIMIT 1', [companyId]);
    v = !!(rows && rows[0] && rows[0].adormecida_em);
  } catch (e) {
    if (!schemaMissing(e)) console.error('[waEssencial] estaAdormecida falhou:', e.code || '', e.message);
    v = false;
  }
  cache.set(companyId, { v, ate: agora + TTL_MS });
  return v;
}

async function tick({ db = dbPadrao(), agora = new Date(), enviar } = {}) {
  if (!ativo()) return { desligado: true };
  const r = {};
  r.marcos = await marcosDoTeste(db);
  r.concedidas = await conceder(db, agora);
  Object.assign(r, await encerrar(db, { agora, enviar }));
  r.acordadas = await acordar(db, { agora });
  return r;
}

function _limparCache() { cache.clear(); }

module.exports = {
  DIAS_BONUS, DIAS_SUBIDA, BONUS, GRUPO,
  registrarEvento, marcosDoTeste, conceder, concederUma, encerrar, acordar, numerosDoPeriodo,
  emailDoFim, estaAdormecida, tick, _limparCache,
};
