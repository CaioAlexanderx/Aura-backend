// ============================================================
// AURA. — hubWhatsapp.js
// WhatsApp da própria Aura no hub (Aurinha de plantão, fase 3).
//
// O webhook do WhatsApp (webhookWhatsapp.js) pergunta aqui, por
// phone_number_id, se o número é o do tenant Aura. Se for:
//  - mensagem recebida vira conversa no hub (canal 'whatsapp', identificada
//    pelo telefone do cliente) + hub_messages + evento 'mensagem_recebida';
//  - eco do app do celular (coexistência: o Caio respondeu na mão) vira
//    mensagem HUMANA — alimenta o relógio de plantão e cancela a resposta
//    da Aurinha que ainda estava na fila.
// Se não for, devolve null e o webhook segue o fluxo das lojas sem mudança.
//
// Trava dupla, DORMENTE por padrão: sem AURA_COMPANY_ID no ambiente nada
// aqui consulta o banco; e o número só roteia se hub_agent_settings da
// empresa Aura tiver exatamente aquele wa_phone_number_id (375). Esse
// campo não é editável pela API da loja — só por SQL/admin.
//
// Quem decide QUANDO a Aurinha fala é o plantao.js (relógio). O que ela
// diz é responderNoHub(): a persona de suporte com ferramentas e base de
// conhecimento (aurinhaSuporte.js, f3-05), com o texto fixo de reserva
// quando o modelo falha. O que não pode responder agora fica marcado em
// hub_conversations.aguardando_resposta_desde e o job por minuto
// (jobs/plantaoJob.js) reavalia.
//
// Guards 42P01/42703 em tudo (regra nº 1 do CLAUDE.md): o backend sobe
// antes da migration 375.
// ============================================================
'use strict';

const db = require('../config/database');
const waOutbox = require('./waOutbox');
const plantao = require('./plantao');
const waSaldoAurinha = require('./waSaldoAurinha');
const aurinhaLiberada = require('./aurinhaLiberada');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WINDOW_MS = 24 * 3600 * 1000;

// Texto fixo: o que sai quando a persona de suporte falha (modelo fora do
// ar, resposta vazia). Era a resposta única do stub até a f3-05.
const TEXTO_FIXO = 'Oi! Aqui é a Aurinha, da Aura. Anotei sua mensagem e o Caio te responde às 8h.';
const TEXTO_STUB = TEXTO_FIXO; // nome antigo, mantido para quem importa
// O aviso é fixo, então não se repete a cada mensagem de uma rajada.
const FIXO_INTERVALO_MIN = 6 * 60;
// Teto de respostas da Aurinha por conversa por hora.
const MAX_RESPOSTAS_POR_HORA = 8;

function isMissingSchema(e) { return e && (e.code === '42P01' || e.code === '42703'); }

function auraCompanyId() {
  const v = String(process.env.AURA_COMPANY_ID || '').trim();
  return UUID_RE.test(v) ? v : null;
}

// Tenant do número, ou null. Sem consulta alguma quando dormente.
async function resolveTenant(phoneNumberId) {
  const companyId = auraCompanyId();
  if (!companyId || !phoneNumberId) return null;
  try {
    const { rows } = await db.query(
      `-- hubwa:tenant
       SELECT company_id, enabled, approval_mode, plantao
         FROM hub_agent_settings
        WHERE company_id = $1 AND wa_phone_number_id = $2 LIMIT 1`,
      [companyId, String(phoneNumberId)]
    );
    if (!rows.length) return null;
    return {
      companyId: rows[0].company_id,
      enabled: !!rows[0].enabled,
      plantao: rows[0].plantao || null,
    };
  } catch (e) {
    if (isMissingSchema(e)) return null;
    throw e;
  }
}

async function logEvent(companyId, conversationId, type, detail, userId = null) {
  try {
    await db.query(
      `INSERT INTO hub_agent_events (company_id, conversation_id, type, detail, user_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [companyId, conversationId, type, detail ? JSON.stringify(detail) : null, userId]
    );
  } catch (e) {
    // Auditoria nunca derruba o fluxo (nem CHECK de tipo com a 375 pendente).
    if (!isMissingSchema(e) && e.code !== '23514') {
      console.error('[HUB-WA] evento não gravado:', e.message);
    }
  }
}

function dataDaMeta(ts, fallback) {
  const n = Number(ts);
  if (Number.isFinite(n) && n > 0) {
    const d = new Date(n * 1000);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return fallback;
}

function textoDaMensagem(msg) {
  return (msg.text && msg.text.body)
    || msg.caption
    // Cloud API: a legenda de foto, vídeo e documento mora dentro do objeto do tipo.
    || (msg.image && msg.image.caption)
    || (msg.video && msg.video.caption)
    || (msg.document && msg.document.caption)
    || (msg.button && msg.button.text)
    || (msg.interactive && msg.interactive.button_reply && msg.interactive.button_reply.title)
    || (msg.interactive && msg.interactive.list_reply && msg.interactive.list_reply.title)
    || `[${msg.type || 'mensagem'}]`;
}

async function jaGravada(companyId, wamid) {
  const { rows } = await db.query(
    `-- hubwa:msg-dup
     SELECT 1 FROM hub_messages
      WHERE company_id = $1 AND channel = 'whatsapp' AND external_message_id = $2 LIMIT 1`,
    [companyId, wamid]
  );
  return rows.length > 0;
}

// ── O que a Aurinha diz ──────────────────────────────────────
// Devolve o TEXTO que a Aurinha manda agora nesta conversa, ou null.
// Só quando o relógio de plantão libera. Quem fala é a persona de suporte
// (aurinhaAgent.responderSuporte: persona + ferramentas + base de
// conhecimento + as últimas 20 mensagens). Se o modelo falhar por qualquer
// motivo, cai no texto fixo — o cliente nunca fica sem um "anotei".
async function responderNoHub(conversa, { agora = new Date(), config = null } = {}) {
  const liberada = plantao.deveResponderAgora({
    agora,
    ultimaMensagemHumanaEm: conversa.ultima_mensagem_humana_em || null,
    ultimaMensagemClienteEm: conversa.last_inbound_at || null,
    config,
  });
  if (!liberada) return null;

  // Teto por conversa por hora: conversa em laço (ou alguém testando o
  // limite) para de ser respondida e fica para o humano.
  if (await respostasNaUltimaHora(conversa.id) >= MAX_RESPOSTAS_POR_HORA) {
    console.warn('[HUB-WA] conv=%s atingiu %d respostas/hora — fica para o humano', conversa.id, MAX_RESPOSTAS_POR_HORA);
    return null;
  }

  const companyId = conversa.company_id || auraCompanyId();

  // Conversa de LOJA (10/12/2026): a Aurinha atende a cliente da loja com a
  // persona de vendas (aurinhaAgent.responderLoja). Falhou: nada de texto
  // fixo (ele fala do Caio e das 8h); a conversa vai para a lojista.
  if (companyId && companyId !== auraCompanyId()) {
    try {
      const { responderLoja } = require('./aurinhaAgent');
      const r = await responderLoja({ companyId, conversa, agora });
      return r.texto || null;
    } catch (e) {
      console.error('[HUB-WA] Aurinha da loja falhou conv=%s: %s', conversa.id, e.message);
      await logEvent(companyId, conversa.id, 'erro', {
        origem: 'aurinha_loja', message: String(e.message || e).slice(0, 500),
      });
      await db.query(
        `-- hubwa:loja-falhou
         UPDATE hub_conversations
            SET status = 'precisa_humano', handoff_reason = 'A Aurinha não conseguiu responder: a conversa ficou com você.',
                updated_at = NOW()
          WHERE id = $1 AND status = 'ia'`,
        [conversa.id]
      ).catch(() => {});
      return null;
    }
  }

  try {
    const { responderSuporte } = require('./aurinhaAgent');
    const r = await responderSuporte({ companyId, conversa, agora });
    return r.texto || null;
  } catch (e) {
    console.error('[HUB-WA] persona de suporte falhou conv=%s: %s', conversa.id, e.message);
    await logEvent(companyId, conversa.id, 'erro', {
      origem: 'persona_suporte', message: String(e.message || e).slice(0, 500),
    });
    if (await jaAvisouRecentemente(conversa.id)) return null;
    return TEXTO_FIXO;
  }
}

async function respostasNaUltimaHora(conversationId) {
  try {
    const { rows } = await db.query(
      `-- hubwa:respostas-na-hora
       SELECT COUNT(*)::int AS n FROM wa_outbox
        WHERE hub_conversation_id = $1 AND source_type = 'aurinha'
          AND status <> 'skipped'
          AND created_at > NOW() - interval '1 hour'`,
      [conversationId]
    );
    return rows.length ? Number(rows[0].n) || 0 : 0;
  } catch (e) {
    if (isMissingSchema(e)) return 0;
    throw e;
  }
}

// O texto fixo não se repete a cada mensagem de uma rajada.
async function jaAvisouRecentemente(conversationId) {
  try {
    const { rows } = await db.query(
      `-- hubwa:stub-recente
       SELECT 1 FROM wa_outbox
        WHERE hub_conversation_id = $1 AND source_type = 'aurinha'
          AND status <> 'skipped'
          AND text_body = $3
          AND created_at > NOW() - ($2 || ' minutes')::interval
        LIMIT 1`,
      [conversationId, String(FIXO_INTERVALO_MIN), TEXTO_FIXO]
    );
    return rows.length > 0;
  } catch (e) {
    if (isMissingSchema(e)) return false;
    throw e;
  }
}

// Reavalia UMA conversa: responde agora ou deixa marcada para o job.
// conv: linha de hub_conversations (id, company_id, external_id, status,
// last_inbound_at, ultima_mensagem_humana_em, aguardando_resposta_desde).
async function avaliarConversa(conv, { companyId, plantao: config = null }, { agora = new Date(), registrarAgendamento = false } = {}) {
  // Trava da Aurinha (28/11/2026): fora da primeira versao. Nao responde, nao gasta
  // saldo e a conversa fica com a lojista (a mensagem ja esta na caixa). Limpa a
  // pendencia, senao o job reavaliaria a conversa todo minuto.
  if (!(await aurinhaLiberada.permitida(companyId))) {
    await db.query(
      `-- hubwa:aurinha-travada
       UPDATE hub_conversations
          SET aguardando_resposta_desde = NULL,
              status = CASE WHEN status = 'ia' THEN 'precisa_humano' ELSE status END,
              updated_at = NOW()
        WHERE id = $1`,
      [conv.id]
    );
    return { respondeu: false, motivo: aurinhaLiberada.MOTIVO };
  }

  const cfg = plantao.resolverConfig(config);
  const ctx = {
    agora,
    ultimaMensagemHumanaEm: conv.ultima_mensagem_humana_em || null,
    ultimaMensagemClienteEm: conv.last_inbound_at || null,
    config,
  };

  // Humano já falou depois do cliente: não há o que responder. Limpa a
  // pendência (senão o job pegaria a conversa de novo a cada minuto).
  const humano = conv.ultima_mensagem_humana_em ? new Date(conv.ultima_mensagem_humana_em) : null;
  const cliente = conv.last_inbound_at ? new Date(conv.last_inbound_at) : null;
  if (humano && cliente && humano.getTime() >= cliente.getTime()) {
    await db.query(
      `UPDATE hub_conversations SET aguardando_resposta_desde = NULL, updated_at = NOW()
        WHERE id = $1 AND aguardando_resposta_desde IS NOT NULL`,
      [conv.id]
    );
    return { respondeu: false, motivo: 'HUMANO_JA_RESPONDEU' };
  }

  if (!plantao.deveResponderAgora(ctx)) {
    if (registrarAgendamento) {
      const quando = plantao.proximaAvaliacaoEm(ctx);
      await logEvent(companyId, conv.id, 'resposta_agendada', {
        responder_a_partir_de: quando ? quando.toISOString() : null,
        motivo: cfg.ativo ? 'espera_do_humano' : 'plantao_desligado',
      });
    }
    return { respondeu: false, agendada: true };
  }

  // Claim atômico ANTES de responder: webhook e job nunca respondem a mesma
  // fala duas vezes — e, como a resposta agora roda ferramentas (pendência,
  // agendamento, trial), nunca as executam duas vezes.
  const { rows: claim } = await db.query(
    `-- hubwa:claim
     UPDATE hub_conversations
        SET aguardando_resposta_desde = NULL, updated_at = NOW()
      WHERE id = $1 AND aguardando_resposta_desde IS NOT NULL
      RETURNING id`,
    [conv.id]
  );
  if (!claim.length) return { respondeu: false, motivo: 'JA_RESPONDIDA' };

  // Saldo da Aurinha (472): cada conversa nova atendida gasta 1. Sem saldo
  // ela nao responde e a conversa fica com a lojista (a mensagem ja esta
  // gravada na caixa). A pendencia nao volta: nao ha o que reavaliar.
  const cobranca = await waSaldoAurinha.atender({ companyId, conversationId: conv.id, agora });
  if (!cobranca.ok) {
    await waSaldoAurinha.passarParaLojista(conv.id);
    return { respondeu: false, motivo: 'AURINHA_SEM_SALDO', codigo: cobranca.code };
  }

  let texto;
  try {
    texto = await responderNoHub(conv, { agora, config });
  } catch (e) {
    await waSaldoAurinha.devolver(companyId, cobranca);
    await restaurarPendencia(conv.id, conv.aguardando_resposta_desde);
    throw e;
  }
  if (texto == null) {
    await waSaldoAurinha.devolver(companyId, cobranca);
    return { respondeu: false, motivo: 'SEM_RESPOSTA' };
  }

  const base = conv.last_inbound_at ? new Date(conv.last_inbound_at).getTime() : 0;
  let enq;
  try {
    enq = await waOutbox.enqueueHub({
      companyId,
      conversationId: conv.id,
      toPhone: conv.external_id,
      textBody: texto,
      sourceType: 'aurinha',
      dedupeKey: `hub:aurinha:${conv.id}:${base}`,
      lastInboundAt: conv.last_inbound_at,
      template: cfg.template,
    });
  } catch (e) {
    await waSaldoAurinha.devolver(companyId, cobranca);
    await restaurarPendencia(conv.id, conv.aguardando_resposta_desde);
    throw e;
  }
  if (enq.reason === 'SCHEMA_PENDENTE') {
    await waSaldoAurinha.devolver(companyId, cobranca);
    await restaurarPendencia(conv.id, conv.aguardando_resposta_desde);
    return { respondeu: false, motivo: 'SCHEMA_PENDENTE' };
  }
  // A resposta nao entrou na fila (pulada: SALDO_ESGOTADO dos avisos no
  // template fora da janela, limite do dia, pausa...; ou duplicada): a
  // Aurinha nao atendeu esta conversa, entao a conversa cobrada volta.
  // Parada esperando template (held) segue cobrada: ainda pode sair.
  if (!enq.queued && !enq.held) {
    await waSaldoAurinha.devolver(companyId, cobranca);
  }
  await logEvent(companyId, conv.id, 'resposta_enfileirada', {
    outbox_id: enq.id || null, status: enq.status || null,
    motivo: enq.reason || null, parada: !!enq.held,
  });
  return { respondeu: !!enq.queued, enfileirada: !!enq.id, status: enq.status || null, motivo: enq.reason || null };
}

async function restaurarPendencia(conversationId, desde) {
  await db.query(
    `UPDATE hub_conversations
        SET aguardando_resposta_desde = COALESCE($2, NOW())
      WHERE id = $1 AND aguardando_resposta_desde IS NULL`,
    [conversationId, desde || null]
  ).catch(() => {});
}

// ── Mensagem do cliente (webhook) ────────────────────────────
// tenant: resultado de resolveTenant. Idempotente pelo id da Meta.
async function registrarInbound(tenant, msg, { nome = null, agora = new Date() } = {}) {
  const companyId = tenant.companyId;
  const phone = waOutbox.normalizePhone(msg && msg.from) || (msg && msg.from ? String(msg.from) : null);
  if (!msg || !msg.id || !phone) return { ok: false, reason: 'DADOS_INCOMPLETOS' };

  try {
    if (await jaGravada(companyId, msg.id)) return { ok: true, duplicate: true };

    const quando = dataDaMeta(msg.timestamp, agora);
    // Mensagem velha demais (webhook ficou fora do ar): grava, mas não
    // fica "aguardando" — responder a uma fala de dias atrás é pior que
    // deixar para o humano ver.
    const velha = agora.getTime() - quando.getTime() > WINDOW_MS;

    const { rows: convRows } = await db.query(
      `-- hubwa:conv-upsert
       INSERT INTO hub_conversations
         (company_id, channel, external_id, customer_name,
          last_inbound_at, last_message_at, aguardando_resposta_desde, status)
       VALUES ($1, 'whatsapp', $2, $3, $4, $4, $5, $6)
       ON CONFLICT (company_id, channel, external_id) DO UPDATE SET
         customer_name = COALESCE(EXCLUDED.customer_name, hub_conversations.customer_name),
         last_inbound_at = GREATEST(COALESCE(hub_conversations.last_inbound_at, EXCLUDED.last_inbound_at), EXCLUDED.last_inbound_at),
         last_message_at = GREATEST(COALESCE(hub_conversations.last_message_at, EXCLUDED.last_message_at), EXCLUDED.last_message_at),
         aguardando_resposta_desde = COALESCE(hub_conversations.aguardando_resposta_desde, EXCLUDED.aguardando_resposta_desde),
         -- conversa resolvida que recebe mensagem nova reabre (para a IA; nas
         -- lojas, sem Aurinha, para "precisa de você")
         status = CASE WHEN hub_conversations.status = 'resolvida'
                       THEN $6 ELSE hub_conversations.status END,
         updated_at = NOW()
       RETURNING id, company_id, external_id, customer_name, status,
                 last_inbound_at, ultima_mensagem_humana_em, aguardando_resposta_desde`,
      [companyId, phone, nome || null, quando, velha ? null : quando, tenant.statusAberto || 'ia']
    );
    const conv = convRows[0];
    if (!conv) return { ok: false, reason: 'SEM_CONVERSA' };

    const { rows: ins } = await db.query(
      `-- hubwa:msg-insert
       INSERT INTO hub_messages
         (company_id, conversation_id, channel, direction, author, external_message_id, content, metadata, created_at)
       VALUES ($1,$2,'whatsapp','inbound','cliente',$3,$4,$5,$6)
       ON CONFLICT (company_id, channel, external_message_id)
         WHERE external_message_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [companyId, conv.id, msg.id, textoDaMensagem(msg), JSON.stringify(msg), quando]
    );
    if (!ins.length) return { ok: true, duplicate: true, conversationId: conv.id };

    await logEvent(companyId, conv.id, 'mensagem_recebida', {
      canal: 'whatsapp', tipo: msg.type || null, external_message_id: msg.id,
    });

    // Foto e áudio: o webhook só traz o id da mídia. Baixa e guarda para a
    // thread mostrar (não espera: a Aurinha e o relógio não dependem disso).
    const hubMidia = require('./hubWhatsappMidia');
    if (hubMidia.midiaDaMensagem(msg)) {
      hubMidia.guardarRecebida({ companyId, conversationId: conv.id, msg }).catch(() => {});
    }

    // Resposta que ficou parada esperando template/janela perde o sentido
    // com fala nova: a avaliação abaixo decide o que dizer agora.
    await db.query(
      `-- hubwa:supersede
       UPDATE wa_outbox
          SET status = 'skipped', skip_reason = 'SUPERADA_POR_NOVA_MENSAGEM', updated_at = NOW()
        WHERE hub_conversation_id = $1 AND status = 'pending'
          AND next_attempt_at = 'infinity'::timestamptz`,
      [conv.id]
    ).catch((e) => { if (!isMissingSchema(e)) throw e; });

    if (!tenant.enabled) return { ok: true, conversationId: conv.id, avaliado: false, motivo: 'DESATIVADA' };
    if (conv.status !== 'ia') return { ok: true, conversationId: conv.id, avaliado: false, motivo: 'CONVERSA_NAO_IA' };
    if (velha) return { ok: true, conversationId: conv.id, avaliado: false, motivo: 'MENSAGEM_ANTIGA' };

    const r = await avaliarConversa(conv, tenant, { agora, registrarAgendamento: true });
    return { ok: true, conversationId: conv.id, avaliado: true, ...r };
  } catch (e) {
    if (isMissingSchema(e)) return { ok: false, reason: 'SCHEMA_PENDENTE' };
    throw e;
  }
}

// ── Aurinha nas conversas das LOJAS (10/12/2026) ─────────────
// O WhatsApp da loja grava a conversa pelo registrarInbound (sempre com
// enabled:false: só grava) e, depois que as Respostas da Aura e o toque de
// tamanho tiveram a vez, o webhook chama avaliarLoja. Assim as duas nunca
// respondem a mesma fala.
//
// tenantDaLoja diz se a Aurinha atende esta loja agora: o interruptor da
// loja (hub_agent_settings.enabled) E a trava (aurinhaLiberada: geral,
// lista do piloto ou sandbox). Conversa nova (ou resolvida que reabre)
// nasce 'ia' só quando atende; senão segue "precisa de você", como hoje.
async function tenantDaLoja(companyId) {
  const base = { companyId, enabled: false, plantao: null, statusAberto: 'precisa_humano', aurinha: false };
  if (!companyId) return base;
  let row = null;
  try {
    const { rows } = await db.query(
      `-- hubwa:loja-settings
       SELECT enabled, plantao FROM hub_agent_settings WHERE company_id = $1 LIMIT 1`,
      [companyId]
    );
    row = rows[0] || null;
  } catch (e) {
    if (isMissingSchema(e)) return base;
    throw e;
  }
  if (!row || !row.enabled) return base;
  if (!(await aurinhaLiberada.permitida(companyId))) return base;
  return { ...base, plantao: row.plantao || null, statusAberto: 'ia', aurinha: true };
}

async function avaliarLoja(tenant, conversationId, { agora = new Date() } = {}) {
  if (!tenant || !tenant.aurinha || !conversationId) return { avaliado: false, motivo: 'DESATIVADA' };
  const { rows } = await db.query(
    `-- hubwa:loja-conv
     SELECT id, company_id, external_id, customer_name, status, category,
            last_inbound_at, ultima_mensagem_humana_em, aguardando_resposta_desde
       FROM hub_conversations
      WHERE id = $1 AND company_id = $2 AND channel = 'whatsapp' LIMIT 1`,
    [conversationId, tenant.companyId]
  );
  const conv = rows[0];
  if (!conv) return { avaliado: false, motivo: 'SEM_CONVERSA' };
  if (conv.status !== 'ia') return { avaliado: false, motivo: 'CONVERSA_NAO_IA' };
  if (!conv.aguardando_resposta_desde) return { avaliado: false, motivo: 'NADA_AGUARDANDO' };
  const r = await avaliarConversa(conv, tenant, { agora, registrarAgendamento: true });
  return { avaliado: true, ...r };
}

// Alguém (as Respostas da Aura) já respondeu esta fala: a Aurinha não entra.
async function limparPendencia(conversationId) {
  await db.query(
    `-- hubwa:limpa-pendencia
     UPDATE hub_conversations SET aguardando_resposta_desde = NULL, updated_at = NOW()
      WHERE id = $1 AND aguardando_resposta_desde IS NOT NULL`,
    [conversationId]
  ).catch((e) => { if (!isMissingSchema(e)) throw e; });
}

// ── Eco do app do celular (coexistência) ─────────────────────
// echo: item de value.message_echoes (smb_message_echoes).
async function registrarEcho(tenant, echo, { agora = new Date() } = {}) {
  const companyId = tenant.companyId;
  const phone = waOutbox.normalizePhone(echo && echo.to) || (echo && echo.to ? String(echo.to) : null);
  if (!echo || !echo.id || !phone) return { ok: false, reason: 'DADOS_INCOMPLETOS' };

  try {
    // Envio da própria fila (API) pode voltar como eco: não é humano.
    const { rows: own } = await db.query(
      `-- hubwa:echo-proprio
       SELECT 1 FROM wa_outbox WHERE company_id = $1 AND wa_message_id = $2 LIMIT 1`,
      [companyId, echo.id]
    );
    if (own.length) return { ok: true, proprio: true };
    if (await jaGravada(companyId, echo.id)) return { ok: true, duplicate: true };

    const quando = dataDaMeta(echo.timestamp, agora);
    const { rows: convRows } = await db.query(
      `-- hubwa:echo-conv-upsert
       INSERT INTO hub_conversations
         (company_id, channel, external_id, last_message_at, ultima_mensagem_humana_em)
       VALUES ($1, 'whatsapp', $2, $3, $3)
       ON CONFLICT (company_id, channel, external_id) DO UPDATE SET
         ultima_mensagem_humana_em = GREATEST(COALESCE(hub_conversations.ultima_mensagem_humana_em, EXCLUDED.ultima_mensagem_humana_em), EXCLUDED.ultima_mensagem_humana_em),
         last_message_at = GREATEST(COALESCE(hub_conversations.last_message_at, EXCLUDED.last_message_at), EXCLUDED.last_message_at),
         -- o humano falou depois do cliente: não há mais nada aguardando
         aguardando_resposta_desde = CASE
           WHEN hub_conversations.last_inbound_at IS NULL
             OR hub_conversations.last_inbound_at <= EXCLUDED.ultima_mensagem_humana_em
           THEN NULL ELSE hub_conversations.aguardando_resposta_desde END,
         updated_at = NOW()
       RETURNING id`,
      [companyId, phone, quando]
    );
    const convId = convRows[0] && convRows[0].id;
    if (!convId) return { ok: false, reason: 'SEM_CONVERSA' };

    await db.query(
      `-- hubwa:echo-msg-insert
       INSERT INTO hub_messages
         (company_id, conversation_id, channel, direction, author, external_message_id, content, metadata, created_at)
       VALUES ($1,$2,'whatsapp','outbound','humano',$3,$4,$5,$6)
       ON CONFLICT (company_id, channel, external_message_id)
         WHERE external_message_id IS NOT NULL DO NOTHING`,
      [companyId, convId, echo.id, textoDaMensagem(echo), JSON.stringify({ source: 'smb_app' }), quando]
    );

    await cancelarRespostasDaAurinha(convId);
    await logEvent(companyId, convId, 'mensagem_humana', { canal: 'whatsapp', origem: 'app_do_celular' });
    return { ok: true, conversationId: convId };
  } catch (e) {
    if (isMissingSchema(e)) return { ok: false, reason: 'SCHEMA_PENDENTE' };
    throw e;
  }
}

// ── Histórico da coexistência (change.field 'history') ───────
// Ao ligar o número em Coexistência, a Meta manda até 6 meses de conversa
// do app do celular, em pedaços: value.history[] → { metadata, threads[] |
// errors[] }, e cada thread → { id: wa_id do contato, messages[] }. Cada
// mensagem tem from (o contato ou o próprio número da empresa), id
// (wamid), timestamp e o corpo no formato de sempre.
//
// Só GRAVA: nada de Aurinha, evento, aviso ou resposta. Não mexe em status
// nem em aguardando_resposta_desde — fala antiga nunca entra no relógio do
// plantão. Idempotente pelo wamid (índice único de hub_messages). Datas são
// as originais da Meta; mensagem sem data é ignorada (gravar com a hora de
// agora poria uma fala antiga no topo do inbox).
//
// Volume: um INSERT por lote (unnest) por conversa e um teto por chamada
// do webhook — que já respondeu 200 antes de chegar aqui.
const HISTORICO_LOTE = 200;
const HISTORICO_MAX_POR_CHAMADA = 5000;
const HISTORICO_TIPOS_IGNORADOS = new Set(['reaction']);

// Separa o pedaço do webhook em conversas prontas para gravar.
function conversasDoHistorico(value, { max = HISTORICO_MAX_POR_CHAMADA } = {}) {
  const out = { conversas: [], ignoradas: 0, cortadas: 0, erros: 0 };
  const vistos = new Set();
  let total = 0;
  const pedacos = Array.isArray(value && value.history) ? value.history : [];
  for (const pedaco of pedacos) {
    if (pedaco && Array.isArray(pedaco.errors)) out.erros += pedaco.errors.length;
    const threads = (pedaco && Array.isArray(pedaco.threads)) ? pedaco.threads : [];
    for (const thread of threads) {
      const contato = waOutbox.normalizePhone(thread && thread.id) || (thread && thread.id ? String(thread.id) : null);
      const msgs = (thread && Array.isArray(thread.messages)) ? thread.messages : [];
      if (!contato) { out.ignoradas += msgs.length; continue; }
      const linhas = [];
      for (const msg of msgs) {
        if (!msg || !msg.id || vistos.has(msg.id) || HISTORICO_TIPOS_IGNORADOS.has(msg.type)) { out.ignoradas++; continue; }
        const quando = dataDaMeta(msg.timestamp, null);
        if (!quando) { out.ignoradas++; continue; }
        // Do contato = cliente; de qualquer outro número (o da empresa) =
        // humano — foi alguém da Aura respondendo pelo celular.
        const de = waOutbox.normalizePhone(msg.from) || (msg.from ? String(msg.from) : null);
        const para = waOutbox.normalizePhone(msg.to);
        let author;
        if (de) author = de === contato ? 'cliente' : 'humano';
        else if (para === contato) author = 'humano';
        else { out.ignoradas++; continue; }
        if (total >= max) { out.cortadas++; continue; }
        total++;
        vistos.add(msg.id);
        linhas.push({
          wamid: String(msg.id),
          direction: author === 'cliente' ? 'inbound' : 'outbound',
          author,
          content: textoDaMensagem(msg),
          metadata: JSON.stringify({ source: 'history', type: msg.type || null, history_context: msg.history_context || null }),
          quando,
        });
      }
      if (linhas.length) out.conversas.push({ contato, linhas });
    }
  }
  return out;
}

const maisRecente = (ds) => ds.reduce((acc, d) => (!acc || d > acc ? d : acc), null);

async function registrarHistorico(tenant, value, { max = HISTORICO_MAX_POR_CHAMADA, lote = HISTORICO_LOTE } = {}) {
  const resumo = { conversas: 0, gravadas: 0, duplicadas: 0, ignoradas: 0, cortadas: 0, erros: 0 };
  const companyId = tenant && tenant.companyId;
  if (!companyId) return { ok: false, reason: 'SEM_TENANT', ...resumo };

  const { conversas, ignoradas, cortadas, erros } = conversasDoHistorico(value, { max });
  Object.assign(resumo, { ignoradas, cortadas, erros });

  try {
    for (const { contato, linhas } of conversas) {
      const datas = (autor) => linhas.filter((l) => !autor || l.author === autor).map((l) => l.quando);
      const { rows: convRows } = await db.query(
        `-- hubwa:hist-conv-upsert
         INSERT INTO hub_conversations
           (company_id, channel, external_id, last_inbound_at, last_message_at, ultima_mensagem_humana_em)
         VALUES ($1, 'whatsapp', $2, $3, $4, $5)
         ON CONFLICT (company_id, channel, external_id) DO UPDATE SET
           last_inbound_at = GREATEST(hub_conversations.last_inbound_at, EXCLUDED.last_inbound_at),
           last_message_at = GREATEST(hub_conversations.last_message_at, EXCLUDED.last_message_at),
           ultima_mensagem_humana_em = GREATEST(hub_conversations.ultima_mensagem_humana_em, EXCLUDED.ultima_mensagem_humana_em),
           updated_at = NOW()
         RETURNING id`,
        [companyId, contato, maisRecente(datas('cliente')), maisRecente(datas()), maisRecente(datas('humano'))]
      );
      const convId = convRows[0] && convRows[0].id;
      if (!convId) continue;
      resumo.conversas++;

      for (let i = 0; i < linhas.length; i += lote) {
        const parte = linhas.slice(i, i + lote);
        const { rows: ins } = await db.query(
          `-- hubwa:hist-msg-insert
           INSERT INTO hub_messages
             (company_id, conversation_id, channel, direction, author, external_message_id, content, metadata, created_at)
           SELECT $1, $2, 'whatsapp', d.direction, d.author, d.wamid, d.content, d.metadata::jsonb, d.created_at
             FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::timestamptz[])
                  AS d(direction, author, wamid, content, metadata, created_at)
           ON CONFLICT (company_id, channel, external_message_id)
             WHERE external_message_id IS NOT NULL DO NOTHING
           RETURNING id`,
          [companyId, convId,
           parte.map((l) => l.direction), parte.map((l) => l.author), parte.map((l) => l.wamid),
           parte.map((l) => l.content), parte.map((l) => l.metadata), parte.map((l) => l.quando.toISOString())]
        );
        resumo.gravadas += ins.length;
        resumo.duplicadas += parte.length - ins.length;
      }
    }
  } catch (e) {
    if (isMissingSchema(e)) return { ok: false, reason: 'SCHEMA_PENDENTE', ...resumo };
    throw e;
  }
  if (cortadas) {
    console.warn('[HUB-WA] histórico: %d mensagens acima do teto de %d por chamada ficaram de fora', cortadas, max);
  }
  return { ok: true, ...resumo };
}

// Humano falou pelo painel (POST /hub/.../reply): mesmo efeito do eco.
async function marcarRespostaHumana(companyId, conversationId, userId = null, { semDono = false } = {}) {
  try {
    await db.query(
      `UPDATE hub_conversations
          SET ultima_mensagem_humana_em = NOW(), aguardando_resposta_desde = NULL,
              last_message_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND company_id = $2`,
      [conversationId, companyId]
    );
    await cancelarRespostasDaAurinha(conversationId);
    await logEvent(companyId, conversationId, 'mensagem_humana', { canal: 'whatsapp', origem: 'painel' }, userId);
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
  }
  // E6: quem respondeu pela Aura fica com a conversa (e a anterior e avisada, uma vez). So aqui: o eco do celular
  // (registrarEcho), a resposta da Aura e a Aurinha nao passam por esta funcao e nunca mudam o dono.
  if (userId && !semDono) await require('./hubAtendentes').assumir({ companyId, conversationId, userId });
}

// O que a Aurinha tinha na fila para esta conversa e ainda não saiu.
// Resposta que reservou saldo (template fora da janela gasta 1 aviso, 472)
// e não vai sair: o aviso volta para a loja (idempotente; no-op sem reserva).
async function cancelarRespostasDaAurinha(conversationId) {
  let canceladas = [];
  try {
    const r = await db.query(
      `-- hubwa:cancela-aurinha
       UPDATE wa_outbox
          SET status = 'skipped', skip_reason = 'HUMANO_RESPONDEU', updated_at = NOW()
        WHERE hub_conversation_id = $1 AND status = 'pending' AND source_type = 'aurinha'
        RETURNING id`,
      [conversationId]
    );
    canceladas = (r && Array.isArray(r.rows)) ? r.rows : [];
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
  }
  for (const row of canceladas) {
    if (row && row.id) await require('./waSaldo').devolver({ outboxId: row.id });
  }
}

// ── Job por minuto: reavalia o que ficou esperando ───────────
// Lojas entram no job só com o hub das lojas ligado (WA_HUB_LOJAS_LIGADO=1).
// Conversa de loja só fica 'ia' e aguardando quando a Aurinha atende a loja
// (tenantDaLoja), então o job não acha nada nas outras.
function lojasDoJob() {
  return process.env.WA_HUB_LOJAS_LIGADO === '1';
}

// Pega a Aura (pelo número cadastrado) e as lojas com a Aurinha ligada; a
// trava de cada loja é conferida de novo em avaliarConversa (loja fora do
// piloto tem a pendência limpa e a conversa vai para a lojista).
async function processarPendentes({ agora = new Date(), limit = 50 } = {}) {
  const out = { picked: 0, respondidas: 0, aguardando: 0, outras: 0, erros: 0 };
  const companyId = auraCompanyId();
  const lojas = lojasDoJob();
  if (!companyId && !lojas) return { ...out, dormente: true };

  let rows;
  try {
    ({ rows } = await db.query(
      `-- hubwa:pendentes
       SELECT c.id, c.company_id, c.external_id, c.customer_name, c.status,
              c.last_inbound_at, c.ultima_mensagem_humana_em, c.aguardando_resposta_desde,
              s.plantao
         FROM hub_conversations c
         JOIN hub_agent_settings s ON s.company_id = c.company_id
        WHERE c.channel = 'whatsapp'
          AND c.status = 'ia'
          AND c.aguardando_resposta_desde IS NOT NULL
          AND s.enabled = true
          AND ((c.company_id = $1 AND s.wa_phone_number_id IS NOT NULL)
               OR ($3::boolean AND c.company_id IS DISTINCT FROM $1
                   -- fala velha de loja não é respondida (a janela de 24h já fechou ou vai fechar)
                   AND c.last_inbound_at > NOW() - interval '6 hours'))
        ORDER BY c.aguardando_resposta_desde ASC
        LIMIT $2`,
      [companyId, limit, !!lojas]
    ));
  } catch (e) {
    if (isMissingSchema(e)) return { ...out, dormente: true };
    throw e;
  }

  out.picked = rows.length;
  for (const conv of rows) {
    try {
      const r = await avaliarConversa(
        conv, { companyId: conv.company_id, plantao: conv.plantao }, { agora }
      );
      if (r.respondeu || r.enfileirada) out.respondidas++;
      else if (r.agendada) out.aguardando++;
      else out.outras++;
    } catch (e) {
      out.erros++;
      console.error('[HUB-WA] reavaliação falhou conv=%s: %s', conv.id, e.message);
      await logEvent(conv.company_id, conv.id, 'erro', { message: String(e.message).slice(0, 500) });
    }
  }
  return out;
}

module.exports = {
  auraCompanyId, resolveTenant,
  registrarInbound, registrarEcho, registrarHistorico, conversasDoHistorico, marcarRespostaHumana,
  responderNoHub, avaliarConversa, processarPendentes,
  tenantDaLoja, avaliarLoja, limparPendencia,
  TEXTO_FIXO, TEXTO_STUB, MAX_RESPOSTAS_POR_HORA,
};
