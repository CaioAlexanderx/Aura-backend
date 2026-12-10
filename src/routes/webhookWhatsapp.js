// ============================================================
// AURA. — WhatsApp Webhook Handler
// Receives: message status updates, incoming messages
// Mounted at: /webhooks/whatsapp (PUBLIC, no auth)
// ============================================================

const express = require('express');
const router = express.Router();
const db = require('../config/database');
const { validateWebhookSignature } = require('../utils/webhook');
const waOutbox = require('../services/waOutbox');
const customerConsent = require('../services/customerConsent');
const hubWhatsapp = require('../services/hubWhatsapp');
const waEssencial = require('../services/waEssencial');
const queroPix = require('../services/credit/queroPix');
const produtoGrade = require('../services/hubProdutoGrade');
const filaDoDia = require('../services/waFilaDoDia');
const respostasAura = require('../services/waRespostasAura');

// Sem fallback hardcoded: o verify token PRECISA vir do ambiente; sem ele, a
// verificação da Meta falha (403).
// App Secret da Meta — usado para validar X-Hub-Signature-256 no POST; sem ele
// o POST é recusado (401). Lidos a cada requisição (INC-2026-10-21-03, tq-101).
const verifyToken = () => process.env.WA_VERIFY_TOKEN || null;
const appSecret   = () => process.env.WA_APP_SECRET || null;
// Tela de Conversas das LOJAS: mensagem recebida (e o eco do celular) também
// vira conversa no hub, sem Aurinha. Desligado por padrão — só com
// WA_HUB_LOJAS_LIGADO=1 no ambiente (a tela segue atrás da trava
// WHATSAPP_OFICIAL_LIBERADO do app; ligar aqui é decisão do Caio).
const hubLojasLigado = () => process.env.WA_HUB_LOJAS_LIGADO === '1';

// GET /webhooks/whatsapp — Meta webhook verification
// Meta envia: ?hub.mode=subscribe&hub.verify_token=TOKEN&hub.challenge=XXXX
// Servidor deve responder com hub.challenge em plain text, status 200.
router.get('/', (req, res) => {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const VERIFY_TOKEN = verifyToken();

  // Log de diagnóstico SEM vazar os valores dos tokens (só o resultado).
  console.log('[WA-WEBHOOK] Verification attempt:', {
    mode,
    token_match:    !!VERIFY_TOKEN && token === VERIFY_TOKEN,
    verify_token_configured: !!VERIFY_TOKEN,
    host:           req.headers.host,
    user_agent:     req.headers['user-agent'],
  });

  if (mode === 'subscribe' && VERIFY_TOKEN && token === VERIFY_TOKEN) {
    console.log('[WA-WEBHOOK] Verification OK — returning challenge:', challenge);
    // Resposta deve ser EXATAMENTE o hub.challenge, sem JSON, sem newlines
    res.setHeader('Content-Type', 'text/plain');
    return res.status(200).end(String(challenge));
  }

  console.warn('[WA-WEBHOOK] Verification FAILED — token mismatch ou mode incorreto');
  res.sendStatus(403);
});

// GET /webhooks/whatsapp/ping — diagnóstico sem autenticação.
// NÃO expõe o valor do verify token (era um vazamento) — só se está setado.
router.get('/ping', (_req, res) => {
  res.json({
    status: 'ok',
    verify_token_set: !!process.env.WA_VERIFY_TOKEN,
    app_secret_set:   !!process.env.WA_APP_SECRET,
    timestamp: new Date().toISOString(),
  });
});

// POST /webhooks/whatsapp — Receive events
router.post('/', async (req, res) => {
  // A7 — valida a assinatura X-Hub-Signature-256 (HMAC-SHA256 do App Secret
  // sobre os BYTES crus do corpo). Sem isso, qualquer um que descubra a URL
  // injeta status/mensagens falsos em wa_messages. Constant-time no helper.
  // tq-101: sem segredo não dá pra validar → recusa 401 e loga o motivo
  // (antes respondia 200 e descartava em silêncio; agora a falha de
  // configuração aparece no log e no painel de webhooks da Meta).
  const APP_SECRET = appSecret();
  if (!APP_SECRET) {
    console.error('[WA-WEBHOOK] Evento RECUSADO (401): WA_APP_SECRET não configurado — impossível validar X-Hub-Signature-256.');
    return res.sendStatus(401);
  }
  const sig = req.headers['x-hub-signature-256'];
  const raw = req.rawBody || Buffer.from(JSON.stringify(req.body || {}), 'utf8');
  if (!sig || !validateWebhookSignature(raw, sig, APP_SECRET, 'sha256=')) {
    // 401 sem efeito: não é uma requisição legítima da Meta.
    console.warn('[WA-WEBHOOK] Evento RECUSADO (401): assinatura ausente ou inválida.');
    return res.sendStatus(401);
  }

  // Assinatura ok → 200 rápido e processa async.
  res.sendStatus(200);

  try {
    const body = req.body;
    if (!body?.object || body.object !== 'whatsapp_business_account') return;

    const entries = body.entry || [];
    for (const entry of entries) {
      const changes = entry.changes || [];
      for (const change of changes) {
        const value = change.value || {};
        const phoneNumberId = value.metadata?.phone_number_id;

        // Find company by phone_number_id
        // companies.wa_phone_number_id vem da src/migrations/039, fora do
        // diretório oficial: num banco sem ela (CI) o 42703 abortava o
        // webhook inteiro antes do hub da Aura, que não depende dessa coluna.
        let companyId = null;
        if (phoneNumberId) {
          try {
            const { rows } = await db.query(
              'SELECT id FROM companies WHERE wa_phone_number_id=$1 LIMIT 1',
              [phoneNumberId]
            );
            if (rows.length) companyId = rows[0].id;
          } catch (e) {
            if (e.code !== '42703' && e.code !== '42P01') throw e;
          }
        }

        // ── Aurinha de plantão (375): o número da própria Aura cai no hub.
        // Dormente sem AURA_COMPANY_ID (resolveTenant nem consulta o banco);
        // as lojas seguem o fluxo de sempre. Com tenant, companyId passa a
        // ser o da Aura mesmo que companies.wa_phone_number_id não esteja
        // preenchido — status e qualidade do número seguem no fluxo comum.
        let hubTenant = null;
        try {
          hubTenant = await hubWhatsapp.resolveTenant(phoneNumberId);
        } catch (e) {
          console.error('[WA-WEBHOOK] hub tenant error:', e.message);
        }
        if (hubTenant) companyId = hubTenant.companyId;

        // Loja ADORMECIDA (fim dos 15 dias do Essencial, services/waEssencial):
        // a Aura nao guarda mensagem nova nem eco. O numero segue no celular
        // da lojista; status de envio e de modelo continuam sendo tratados.
        const adormecida = !!companyId && !hubTenant && await waEssencial.estaAdormecida(companyId);

        // ── ONDA 5b: aprovação/rejeição de template (o campo
        // message_template_status_update já está assinado na Meta).
        // O evento vem no nível do WABA — companyId pode ser null;
        // resolvemos pela company dona do waba_id quando preciso.
        if (change.field === 'message_template_status_update') {
          let tplCompanyId = companyId;
          if (!tplCompanyId && entry.id) {
            const r = await db.query(
              'SELECT id FROM companies WHERE wa_waba_id=$1 LIMIT 1', [entry.id]
            ).catch(() => ({ rows: [] }));
            if (r.rows.length) tplCompanyId = r.rows[0].id;
          }
          if (tplCompanyId) {
            await waOutbox.applyTemplateStatus(tplCompanyId, {
              name: value.message_template_name,
              language: value.message_template_language,
              status: value.event,                 // APPROVED | REJECTED | PAUSED...
              metaTemplateId: value.message_template_id != null ? String(value.message_template_id) : null,
              reason: value.reason || null,
            }).catch((e) => console.error('[WA-WEBHOOK] template status error:', e.message));
          }
          continue;
        }

        // ── Fase 2: qualidade do número (phone_number_quality_update) ──
        // A Meta manda o campo quality_rating quando presente; nos anos
        // em que não manda, o SINAL é o event FLAGGED/UNFLAGGED. FLAGGED
        // já pausa a fila (QUALIDADE_BAIXA) — não faz sentido esperar o
        // próximo envio falhar para descobrir que a qualidade caiu.
        if (change.field === 'phone_number_quality_update') {
          let qCompanyId = companyId;
          if (!qCompanyId && entry.id) {
            const r = await db.query(
              'SELECT id FROM companies WHERE wa_waba_id=$1 LIMIT 1', [entry.id]
            ).catch(() => ({ rows: [] }));
            if (r.rows.length) qCompanyId = r.rows[0].id;
          }
          if (qCompanyId) {
            const quality = value.quality_rating
              || (value.event === 'FLAGGED' ? 'RED' : value.event === 'UNFLAGGED' ? 'GREEN' : null);
            try {
              if (quality) {
                await db.query('UPDATE companies SET wa_quality_rating=$2 WHERE id=$1', [qCompanyId, quality]);
              }
              if (value.event === 'FLAGGED') {
                await db.query(
                  'UPDATE companies SET wa_paused_reason=$2, wa_paused_at=NOW() WHERE id=$1',
                  [qCompanyId, 'QUALIDADE_BAIXA']
                );
              } else if (value.event === 'UNFLAGGED') {
                // Só destrava se a pausa ATUAL for de qualidade — uma
                // pausa manual ou de conta restrita não pode ser
                // destravada por um evento de qualidade voltando ao normal.
                await db.query(
                  `UPDATE companies SET wa_paused_reason=NULL, wa_paused_at=NULL
                    WHERE id=$1 AND wa_paused_reason='QUALIDADE_BAIXA'`,
                  [qCompanyId]
                );
              }
            } catch (e) {
              if (e.code !== '42703' && e.code !== '42P01') {
                console.error('[WA-WEBHOOK] quality update error:', e.message);
              }
            }
          }
          continue;
        }

        // ── Fase 2: conta restrita/desabilitada (account_update) ──
        if (change.field === 'account_update') {
          const RESTRICT_EVENTS = ['DISABLED_UPDATE', 'ACCOUNT_RESTRICTION', 'ACCOUNT_VIOLATION'];
          if (RESTRICT_EVENTS.includes(value.event)) {
            let aCompanyId = companyId;
            if (!aCompanyId && entry.id) {
              const r = await db.query(
                'SELECT id FROM companies WHERE wa_waba_id=$1 LIMIT 1', [entry.id]
              ).catch(() => ({ rows: [] }));
              if (r.rows.length) aCompanyId = r.rows[0].id;
            }
            if (aCompanyId) {
              await db.query(
                'UPDATE companies SET wa_paused_reason=$2, wa_paused_at=NOW() WHERE id=$1',
                [aCompanyId, 'CONTA_RESTRITA']
              ).catch((e) => {
                if (e.code !== '42703' && e.code !== '42P01') {
                  console.error('[WA-WEBHOOK] account update error:', e.message);
                }
              });
            }
          }
          continue;
        }

        // ── Coexistence (331): eventos do app WhatsApp Business do celular ──
        // Com o número em Coexistence, a Meta também manda change.field:
        //  - smb_message_echoes: mensagem que a PRÓPRIA empresa mandou pelo
        //    app do celular (não pela Cloud API). Grava em wa_messages como
        //    outbound (source: smb_app) só para o histórico da tela mostrar
        //    a conversa completa — NÃO abre a janela de 24h de atendimento
        //    (isso só acontece quando o CLIENTE manda mensagem) e por isso
        //    usa touchOutboundHuman, nunca touchInbound.
        //  - history: sincronização do histórico de mensagens do app (até 6
        //    meses). No número da Aura (hub) vira conversa e mensagens do
        //    hub, sem Aurinha nem resposta; nas lojas, só log da contagem.
        //  - smb_app_state_sync: estado do app (contatos, etc). Só log.
        if (change.field === 'smb_message_echoes') {
          try {
            const echoes = value.message_echoes || [];
            for (const echo of echoes) {
              if (!companyId || adormecida) continue;
              // Fila do dia: a lojista mandou pelo celular o que tocou na fila. Antes de gravar o eco na conversa
              // (a gravacao poe o wamid em hub_messages) e sem depender de WA_HUB_LOJAS_LIGADO. Nunca lanca.
              await filaDoDia.marcarPorEco(companyId, echo.to, filaDoDia.dataDoEco(echo.timestamp), echo.id);
              // Hub (375): o Caio respondeu pelo celular — mensagem humana.
              if (hubTenant) {
                await hubWhatsapp.registrarEcho(hubTenant, echo)
                  .catch((e) => console.error('[WA-WEBHOOK] hub echo error:', e.message));
              } else if (hubLojasLigado()) {
                await hubWhatsapp.registrarEcho({ companyId }, echo)
                  .catch((e) => console.error('[WA-WEBHOOK] hub echo (loja) error:', e.message));
              }
              const toPhone = waOutbox.normalizePhone(echo.to) || echo.to;
              const content = echo.text?.body || echo.caption || `[${echo.type || 'mensagem'}]`;
              try {
                // Envio da própria fila (waOutbox) volta como eco e já tem a
                // sua linha em wa_messages: não grava de novo nem conta como humano.
                const { rows: own } = await db.query(
                  `SELECT 1 FROM wa_outbox WHERE company_id = $1 AND wa_message_id = $2 LIMIT 1`,
                  [companyId, echo.id]
                );
                if (own.length) continue;
                // Eco reentregue: o índice único (477) + WHERE NOT EXISTS evitam a linha repetida.
                await db.query(
                  `INSERT INTO wa_messages (company_id, direction, wa_message_id, to_phone, content, status, metadata)
                   SELECT $1::uuid,'outbound',$2::varchar,$3::varchar,$4::text,'sent',$5::jsonb
                   WHERE NOT EXISTS (SELECT 1 FROM wa_messages WHERE company_id = $1::uuid AND wa_message_id = $2::varchar)
                   ON CONFLICT DO NOTHING`,
                  [companyId, echo.id, toPhone, content, JSON.stringify({ source: 'smb_app' })]
                );
              } catch (e) {
                if (e.code !== '42703' && e.code !== '42P01') {
                  console.error('[WA-WEBHOOK] smb_message_echoes wa_messages error:', e.message);
                }
              }
              await waOutbox.touchOutboundHuman(companyId, toPhone)
                .catch((e) => console.error('[WA-WEBHOOK] touchOutboundHuman error:', e.message));
            }
          } catch (e) {
            console.error('[WA-WEBHOOK] smb_message_echoes error:', e.message);
          }
          continue;
        }

        if (change.field === 'history') {
          const count = Array.isArray(value.history) ? value.history.length : 0;
          console.log(`[wa webhook] history sync: ${count} itens`);
          // Hub: grava a conversa antiga como estava (cliente × humano), sem
          // disparar nada. Já respondemos 200; o teto por chamada está lá.
          if (hubTenant) {
            await hubWhatsapp.registrarHistorico(hubTenant, value)
              .then((r) => console.log('[wa webhook] history hub: %d conversas, %d gravadas, %d repetidas, %d ignoradas, %d fora do teto, %d erros da Meta',
                r.conversas, r.gravadas, r.duplicadas, r.ignoradas, r.cortadas, r.erros))
              .catch((e) => console.error('[WA-WEBHOOK] hub history error:', e.message));
          }
          continue;
        }

        if (change.field === 'smb_app_state_sync') {
          const count = Array.isArray(value.state_sync) ? value.state_sync.length : 0;
          console.log(`[wa webhook] smb_app_state_sync: ${count} itens`);
          continue;
        }

        // Handle message status updates (sent → delivered → read)
        const statuses = value.statuses || [];
        for (const status of statuses) {
          if (!companyId) continue;
          await db.query(
            `UPDATE wa_messages SET status=$1, updated_at=NOW()
             WHERE wa_message_id=$2 AND company_id=$3`,
            [status.status, status.id, companyId]
          ).catch((e) => console.error('[WA-WEBHOOK] wa_messages write error:', e.message));
          // ONDA 5b: espelha na fila (delivered/read/failed por wamid).
          await waOutbox.applyStatusUpdate(
            companyId, status.id, status.status,
            status.errors && status.errors[0] && status.errors[0].title || null
          ).catch((e) => console.error('[WA-WEBHOOK] outbox status error:', e.message));
          // Fase 2: telefone que a Meta recusou de vez (131026, não é
          // WhatsApp) nunca mais entra na fila automática — sem isto o
          // dojô paga chamada todo dia no mesmo número morto.
          //
          // Fase 7: 131049 é o limite de MARKETING por usuário e não diz
          // nada sobre o número — bloqueia só marketing, por 30 dias, e a
          // cobrança do mesmo cliente continua saindo.
          if (status.status === 'failed') {
            const errCode = status.errors && status.errors[0] && Number(status.errors[0].code);
            const recipient = waOutbox.normalizePhone(status.recipient_id) || status.recipient_id;
            if (errCode === 131026) {
              await waOutbox.markContactInvalid(companyId, recipient, status.errors[0].title || null)
                .catch((e) => console.error('[WA-WEBHOOK] contact invalid error:', e.message));
            } else if (errCode === 131049) {
              await waOutbox.markContactMarketingBlocked(companyId, recipient, waOutbox.MARKETING_BLOCK_DAYS)
                .catch((e) => console.error('[WA-WEBHOOK] marketing block error:', e.message));
            }
          }
        }

        // Handle incoming messages
        const messages = value.messages || [];
        for (const msg of messages) {
          if (!companyId) continue;
          // Loja adormecida: so o opt-out ("parar"/"sair") ainda vale; o resto e descartado.
          if (adormecida) {
            const tocado = await waOutbox.registrarOptOutSomente(companyId, msg.from, msg.text?.body)
              .catch((e) => { console.error('[WA-WEBHOOK] opt-out (adormecida) error:', e.message); return null; });
            // A revogacao tambem entra no historico de consentimento (como na loja desperta).
            if (tocado) {
              await customerConsent.handleInboundReply({ companyId, phone: msg.from, text: msg.text?.body, touched: tocado })
                .catch((e) => console.error('[WA-WEBHOOK] consent (adormecida) error:', e.message));
            }
            continue;
          }
          // Hub (375): mensagem para o número da Aura vira conversa do hub.
          // Fica FORA de wa_contacts/consentimento de propósito: "cancelar"
          // e "parar" em atendimento são assunto de suporte, não opt-out.
          if (hubTenant) {
            const contato = (value.contacts || []).find((c) => c && c.wa_id === msg.from);
            await hubWhatsapp.registrarInbound(hubTenant, msg, {
              nome: (contato && contato.profile && contato.profile.name) || null,
            }).catch((e) => console.error('[WA-WEBHOOK] hub inbound error:', e.message));
            continue;
          }
          const content = msg.text?.body || msg.caption || `[${msg.type}]`;
          await db.query(
            `INSERT INTO wa_messages (company_id, direction, wa_message_id, from_phone, content, status, metadata)
             VALUES ($1::uuid,'inbound',$2::varchar,$3::varchar,$4::text,'received',$5::jsonb)
             ON CONFLICT DO NOTHING`,
            [companyId, msg.id, msg.from, content, JSON.stringify(msg)]
          ).catch((e) => console.error('[WA-WEBHOOK] wa_messages write error:', e.message));
          // ONDA 5b: abre a janela de 24h e processa SAIR/PARAR (opt-out)
          // e VOLTAR (opt-in) — opt-out sempre vence na fila.
          const touched = await waOutbox.touchInbound(companyId, msg.from, msg.text?.body)
            .catch((e) => { console.error('[WA-WEBHOOK] contact touch error:', e.message); return null; });
          // Botão "Quero o Pix" dos avisos de parcela (26/11/2026): a conversa acabou
          // de abrir; a Aura responde com o Pix daquela parcela. Não é resposta de
          // consentimento: segue direto para a próxima mensagem.
          const pix = await queroPix.tratarToque({ companyId, msg })
            .catch((e) => { console.error('[WA-WEBHOOK] quero-pix error:', e.message); return { handled: false }; });
          if (pix.handled) continue;
          // CRM Fase 1 (340): SAIR/VOLTAR viram EVENTO de consentimento, e
          // "SIM"/"QUERO"/"ACEITO" em resposta a uma mensagem da loja
          // grava o opt-in individual. Clique em botão de template também
          // é resposta (o texto vem em button.text / button_reply.title).
          const replyText = msg.text?.body || msg.button?.text
            || msg.interactive?.button_reply?.title || null;
          await customerConsent.handleInboundReply({
            companyId,
            phone: msg.from,
            text: replyText,
            touched,
            isReply: !!(msg.context && msg.context.id) || msg.type === 'button' || msg.type === 'interactive',
          }).catch((e) => console.error('[WA-WEBHOOK] consent error:', e.message));
          // Tela de Conversas das lojas: grava a conversa e a mensagem (e baixa
          // a foto/áudio). Sem Aurinha na loja, a conversa fica "precisa de você".
          // Com a Aurinha ligada E liberada (10/12/2026), a conversa nasce 'ia' e,
          // depois das Respostas da Aura, a Aurinha avalia (relógio do plantão).
          if (hubLojasLigado()) {
            const contato = (value.contacts || []).find((c) => c && c.wa_id === msg.from);
            const lojaTenant = await hubWhatsapp.tenantDaLoja(companyId)
              .catch((e) => { console.error('[WA-WEBHOOK] aurinha da loja (settings) error:', e.message); return null; });
            const statusAberto = (lojaTenant && lojaTenant.statusAberto) || 'precisa_humano';
            const gravada = await hubWhatsapp.registrarInbound({ companyId, enabled: false, plantao: null, statusAberto }, msg, {
              nome: (contato && contato.profile && contato.profile.name) || null,
            }).catch((e) => { console.error('[WA-WEBHOOK] hub inbound (loja) error:', e.message); return null; });
            // Toque no tamanho do "Qual tamanho?" (payload TAM:...): etiqueta + sugestão de reservar.
            // Payload que não é nosso segue o fluxo normal (a mensagem já está gravada).
            if (gravada && gravada.ok && !gravada.duplicate && gravada.conversationId) {
              const grade = await produtoGrade.tratarResposta({ companyId, msg, conversationId: gravada.conversationId })
                .catch((e) => { console.error('[WA-WEBHOOK] produto-grade error:', e.message); return null; });
              // Respostas da Aura (E4): so texto da cliente que nada acima tratou. Sem await (nao atrasa o webhook);
              // tratar() nunca lanca e nao faz nada com a loja desligada, adormecida ou sem opcao ligada.
              const convId = gravada.conversationId;
              if (lojaTenant && lojaTenant.aurinha) {
                // Com a Aurinha: espera as Respostas da Aura decidirem (nunca as duas na mesma fala).
                // Sem await no conjunto: o webhook ja respondeu 200 e nao atrasa a proxima mensagem.
                (async () => {
                  let ra = null;
                  if (grade && grade.handled) ra = { resultado: 'TAMANHO' };
                  else ra = await respostasAura.tratar({ companyId, msg, conversationId: convId });
                  if (ra && ['RESPONDEU', 'DUPLICADA', 'TAMANHO'].includes(ra.resultado)) {
                    await hubWhatsapp.limparPendencia(convId);
                    return;
                  }
                  await hubWhatsapp.avaliarLoja(lojaTenant, convId);
                })().catch((e) => console.error('[WA-WEBHOOK] aurinha da loja error:', e.message));
              } else if (!(grade && grade.handled)) {
                respostasAura.tratar({ companyId, msg, conversationId: convId })
                  .catch((e) => console.error('[WA-WEBHOOK] respostas-aura error:', e.message));
              }
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('[WA-WEBHOOK] Error:', err.message);
  }
});

module.exports = router;
