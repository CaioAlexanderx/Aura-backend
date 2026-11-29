// ============================================================
// AURA. — hubSocial.js
// Hub social (aba Agentes do app): inbox unificado multicanal +
// controles da Aurinha. MVP: canal Instagram; o schema já é
// multicanal (channel em hub_conversations).
//
// Montado em private.js como /companies/:id/hub — herda requireAuth +
// requireCompanyAccess. SEM requirePlan de propósito: seguindo a
// decisão do WhatsApp Cloud (whatsappCloud.js), o gate comercial é o
// addon/billing, não o plano — hub_agent_settings.enabled controla.
//
// Guard 42P01 em tudo: migration 312 pode não estar aplicada ainda
// (regra nº 1 do CLAUDE.md — schema antes da migration).
// ============================================================
'use strict';

const express = require('express');
const router = express.Router({ mergeParams: true });
const db = require('../config/database');
const igOutbox = require('../services/igOutbox');
const waOutbox = require('../services/waOutbox');
const waRespostas = require('../services/waRespostas');
const hubWhatsapp = require('../services/hubWhatsapp');
const aurinhaLiberada = require('../services/aurinhaLiberada');
const hubMidia = require('../services/hubWhatsappMidia');
const { anexarEtiquetas, UUID_RE } = require('../services/hubEtiquetas');
const hubAtendentes = require('../services/hubAtendentes');

const CATEGORIES = ['produto', 'troca', 'entrega', 'pagamento', 'novidades'];
const STATUSES = ['ia', 'precisa_humano', 'humano', 'resolvida'];

function isMissingSchema(e) { return e && (e.code === '42P01' || e.code === '42703'); }

// hub_messages nasce na 375 (WhatsApp da Aura). Enquanto a migration não
// subiu, a lista de conversas cai no SQL de antes (cache module-level).
let _hubMessagesOk = true;

async function logEvent(companyId, conversationId, type, detail, userId) {
  await db.query(
    `INSERT INTO hub_agent_events (company_id, conversation_id, type, detail, user_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [companyId, conversationId, type, detail ? JSON.stringify(detail) : null, userId || null]
  ).catch(() => {});
}

// ── GET /hub/conversations ──────────────────────────────────
// Filtros: ?channel= &status= &category= &label= &limit=
router.get('/conversations', async (req, res) => {
  const cid = req.params.id;
  const { channel, status, category } = req.query;
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
  try {
    const where = ['c.company_id = $1'];
    const vals = [cid];
    if (channel) { vals.push(channel); where.push(`c.channel = $${vals.length}`); }
    if (status && STATUSES.includes(status)) { vals.push(status); where.push(`c.status = $${vals.length}`); }
    if (category && CATEGORIES.includes(category)) { vals.push(category); where.push(`c.category = $${vals.length}`); }
    // Etiqueta (migration 474): só conversas que a têm. A etiqueta tem de ser desta loja.
    const label = req.query.label;
    if (label && UUID_RE.test(String(label))) {
      vals.push(label);
      where.push(`EXISTS (SELECT 1 FROM hub_conversation_labels cl JOIN hub_labels l ON l.id = cl.label_id
                           WHERE cl.conversation_id = c.id AND cl.label_id = $${vals.length} AND l.company_id = c.company_id)`);
    }
    // Atendentes (E6): com menos de 2 pessoas com acesso ao hub a loja fica como antes (sem filtro de dono, donos null).
    const listaAtend = await hubAtendentes.atendentesDaLoja(cid);
    const atendentes = listaAtend.length;
    const idsAtend = listaAtend.map((a) => a.user_id);
    const dono = atendentes >= 2 ? String(req.query.dono || '') : '';
    if (dono === 'minhas' || dono === 'sem_ninguem') {
      where.push(`c.channel = 'whatsapp'`, `c.status <> 'resolvida'`);
      if (dono === 'sem_ninguem') {
        // dono que perdeu o acesso conta como sem dono
        vals.push(idsAtend);
        where.push(`(c.assigned_user_id IS NULL OR NOT (c.assigned_user_id = ANY($${vals.length}::uuid[])))`);
      } else {
        const eu = hubAtendentes.uuidOuNull(req.user && req.user.id);
        if (eu) { vals.push(eu); where.push(`c.assigned_user_id = $${vals.length}::uuid`); } else where.push('false');
      }
    }
    vals.push(limit);

    // para_responder (E4): aguardando a loja e nao resolvida. A coluna vem da 375, junto com hub_messages:
    // quando a 375 nao subiu (fallback abaixo) a coluna nao existe e o campo some.
    const listSql = (preview, paraResponder = true) => `-- hub:conversations
       SELECT c.id, c.channel, c.external_id, c.customer_id,
              -- "É ela": o nome do cadastro vale no lugar do nome do perfil.
              COALESCE(cu.name, c.customer_name) AS customer_name,
              c.status, c.category, c.handoff_reason, c.last_inbound_at, c.last_message_at,
              -- quem está no comando: o app mostra "Com <nome>" quando não é o usuário logado
              c.assigned_user_id,
              (SELECT split_part(COALESCE(u.full_name, ''), ' ', 1) FROM users u WHERE u.id = c.assigned_user_id) AS assigned_user_name,
              ${preview} AS last_message_preview,
              ${paraResponder ? "(c.channel = 'whatsapp' AND c.aguardando_resposta_desde IS NOT NULL AND c.status <> 'resolvida')" : 'false'} AS para_responder,
              -- desde quando a cliente espera (o app mostra "sem ninguém · 12 min"); só WhatsApp
              ${paraResponder ? "CASE WHEN c.channel = 'whatsapp' THEN c.aguardando_resposta_desde END" : 'NULL::timestamptz'} AS aguardando_resposta_desde,
              (SELECT COUNT(*)::int FROM ig_outbox o
                WHERE o.conversation_id = c.id AND o.status = 'pending_approval') AS pending_approvals
         FROM hub_conversations c
         LEFT JOIN customers cu ON cu.id = c.customer_id AND cu.company_id = c.company_id
        WHERE ${where.join(' AND ')}
        ORDER BY c.last_message_at DESC NULLS LAST
        LIMIT $${vals.length}`;
    const igPreview = `(SELECT content FROM ig_messages m
                WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1)`;
    const waPreview = `(SELECT content FROM hub_messages hm
                WHERE hm.conversation_id = c.id ORDER BY hm.created_at DESC LIMIT 1)`;
    let rows;
    if (_hubMessagesOk) {
      try {
        ({ rows } = await db.query(listSql(`COALESCE(${igPreview}, ${waPreview})`), vals));
      } catch (e) {
        // 375 pendente: hub_messages ainda não existe — volta ao SQL de antes
        // em vez de zerar a lista de todas as lojas.
        if (!isMissingSchema(e)) throw e;
        _hubMessagesOk = false;
      }
    }
    if (!rows) ({ rows } = await db.query(listSql(igPreview, false), vals));

    // Contadores para os chips do app (sempre do conjunto todo, sem filtro)
    const { rows: counts } = await db.query(
      `SELECT channel, status, COUNT(*)::int AS n
         FROM hub_conversations WHERE company_id = $1
        GROUP BY channel, status`,
      [cid]
    );
    await anexarEtiquetas(rows);
    await anexarAssignedEm(rows);
    if (atendentes >= 2) hubAtendentes.semDonoSemAcesso(rows, listaAtend);
    // Contagens dos filtros de dono (E6): só conversas do WhatsApp não resolvidas; sem atendentes suficientes, null.
    let donos = null;
    if (atendentes >= 2) {
      const eu = hubAtendentes.uuidOuNull(req.user && req.user.id);
      const { rows: [d] } = await db.query(
        `-- hub:donos
         SELECT COUNT(*)::int AS todas,
                COUNT(*) FILTER (WHERE c.assigned_user_id = $2::uuid)::int AS minhas,
                COUNT(*) FILTER (WHERE c.assigned_user_id IS NULL OR NOT (c.assigned_user_id = ANY($3::uuid[])))::int AS sem_ninguem
           FROM hub_conversations c
          WHERE c.company_id = $1 AND c.channel = 'whatsapp' AND c.status <> 'resolvida'`,
        [cid, eu, idsAtend]
      );
      donos = { todas: d.todas, minhas: d.minhas, sem_ninguem: d.sem_ninguem };
    }
    res.json({ conversations: rows, counts, atendentes, donos });
  } catch (e) {
    if (isMissingSchema(e)) return res.json({ conversations: [], counts: [], schema_pending: true });
    console.error('[HUB] conversations error:', e.message);
    res.status(500).json({ error: 'Erro ao listar conversas' });
  }
});

// assigned_em nasce na 486: lido à parte para a lista nunca cair se a migration atrasar (42703 = campo null).
async function anexarAssignedEm(rows) {
  for (const r of rows) r.assigned_em = null;
  if (!rows.length) return;
  try {
    const { rows: em } = await db.query(
      `-- hub:assigned-em
       SELECT id, assigned_em FROM hub_conversations WHERE id = ANY($1::uuid[]) AND assigned_user_id IS NOT NULL`,
      [rows.map((r) => r.id)]
    );
    const mapa = new Map(em.map((e) => [String(e.id), e.assigned_em]));
    for (const r of rows) r.assigned_em = mapa.get(String(r.id)) || null;
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
  }
}

// ── GET /hub/conversations/:convId/messages ─────────────────
router.get('/conversations/:convId/messages', async (req, res) => {
  const cid = req.params.id;
  const { convId } = req.params;
  try {
    const { rows: conv } = await db.query(
      `SELECT c.id, c.channel, c.external_id, c.customer_id,
              COALESCE(cu.name, c.customer_name) AS customer_name,
              c.status, c.category, c.handoff_reason, c.last_inbound_at,
              c.assigned_user_id,
              (SELECT split_part(COALESCE(u.full_name, ''), ' ', 1) FROM users u WHERE u.id = c.assigned_user_id) AS assigned_user_name
         FROM hub_conversations c
         LEFT JOIN customers cu ON cu.id = c.customer_id AND cu.company_id = c.company_id
        WHERE c.id = $1 AND c.company_id = $2 LIMIT 1`,
      [convId, cid]
    );
    if (!conv.length) return res.status(404).json({ error: 'Conversa não encontrada' });
    await anexarEtiquetas(conv);
    await anexarAssignedEm(conv);
    {
      const listaAtend = await hubAtendentes.atendentesDaLoja(cid);
      if (listaAtend.length >= 2) hubAtendentes.semDonoSemAcesso(conv, listaAtend);
    }

    const { rows: messages } = conv[0].channel === 'whatsapp'
      ? await db.query(
        `-- hub:thread-whatsapp
         SELECT * FROM (
           SELECT id, direction, content, author, created_at, metadata->>'source_type' AS source_type,
                  metadata->>'tipo' AS tipo, metadata->>'image_url' AS image_url, metadata->'cartao' AS cartao,
                  -- lista permitida: o resto do metadata (ids da Meta, telefone) não sai
                  jsonb_strip_nulls(jsonb_build_object('sugestao', metadata->'sugestao', 'opcoes', metadata->'opcoes',
                    'produto_grade', metadata->'produto_grade', 'cartao', metadata->'cartao',
                    'pergunta', metadata->'pergunta', 'formato', metadata->'formato')) AS metadata,
                  metadata->'media' AS media,
                  -- origem da mensagem de saída (E6): celular da loja, resposta da Aura; 'painel' vem do autor (abaixo)
                  CASE WHEN direction <> 'outbound' THEN NULL
                       WHEN metadata->>'source' = 'smb_app' THEN 'celular'
                       WHEN metadata->>'resposta_aura' = 'true' THEN 'aura' END AS autor_origem,
                  NULL::text AS autor_nome
             FROM hub_messages
            WHERE conversation_id = $1
            ORDER BY created_at DESC LIMIT 200
         ) t ORDER BY created_at ASC`,
        [convId]
      )
      : await db.query(
        `SELECT id, direction, content, status, created_at, metadata->>'source_type' AS source_type
           FROM ig_messages
          WHERE conversation_id = $1
          ORDER BY created_at ASC LIMIT 200`,
        [convId]
      );
    if (conv[0].channel === 'whatsapp') await anexarAutores(convId, messages, req.user && req.user.id);
    // Sugestões da Aurinha aguardando aprovação aparecem no fim da thread
    const { rows: pending } = await db.query(
      `SELECT id, text_body, edited_body, status, source_type, created_at
         FROM ig_outbox
        WHERE conversation_id = $1 AND status = 'pending_approval'
        ORDER BY created_at ASC`,
      [convId]
    );
    // Foto e áudio guardados no R2 privado: URL assinada de vida curta (1 h).
    // A chave nunca sai do servidor.
    for (const m of messages) {
      if (!Object.prototype.hasOwnProperty.call(m, 'media')) continue;
      const media = m.media;
      m.media = media && media.key
        ? { kind: media.kind, mime: media.mime, url: await hubMidia.urlDaMidia(media.key) }
        : null;
    }
    res.json({ conversation: conv[0], messages, pending_approvals: pending });
  } catch (e) {
    if (isMissingSchema(e)) return res.status(409).json({ error: 'Hub ainda não disponível (migration pendente)' });
    console.error('[HUB] messages error:', e.message);
    res.status(500).json({ error: 'Erro ao carregar conversa' });
  }
});

// Quem mandou cada mensagem de saída pela Aura (E6): primeiro nome e origem 'painel'. Mensagem antiga (sem
// sent_by_user_id) e eco do celular ficam como hoje. Leitura à parte: sem a 486 (42703) a thread sai igual a antes.
async function anexarAutores(convId, messages, userId) {
  const eu = hubAtendentes.uuidOuNull(userId);
  for (const m of messages) m.autor_voce = false;
  try {
    const { rows } = await db.query(
      `-- hub:thread-autores
       SELECT m.id, m.sent_by_user_id, NULLIF(split_part(COALESCE(u.full_name, ''), ' ', 1), '') AS nome
         FROM hub_messages m LEFT JOIN users u ON u.id = m.sent_by_user_id
        WHERE m.id = ANY($1::uuid[]) AND m.sent_by_user_id IS NOT NULL`,
      [messages.map((m) => m.id)]
    );
    const mapa = new Map(rows.map((r) => [String(r.id), r]));
    for (const m of messages) {
      if (!mapa.has(String(m.id))) continue;
      m.autor_origem = 'painel';
      m.autor_nome = mapa.get(String(m.id)).nome;
      m.autor_voce = !!eu && String(mapa.get(String(m.id)).sent_by_user_id) === eu;
    }
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
  }
}

// ── Transições de estado da conversa ────────────────────────
async function setStatus(req, res, newStatus, eventType) {
  const cid = req.params.id;
  const { convId } = req.params;
  try {
    const { rows } = await db.query(
      `UPDATE hub_conversations
          SET status = $1,
              assigned_user_id = CASE WHEN $1 = 'humano' THEN $4 ELSE assigned_user_id END,
              updated_at = NOW()
        WHERE id = $2 AND company_id = $3
        RETURNING id, status`,
      [newStatus, convId, cid, req.user?.id || null]
    );
    if (!rows.length) return res.status(404).json({ error: 'Conversa não encontrada' });
    await logEvent(cid, convId, eventType, null, req.user?.id);
    res.json({ ok: true, status: rows[0].status });
  } catch (e) {
    if (isMissingSchema(e)) return res.status(409).json({ error: 'Hub ainda não disponível (migration pendente)' });
    console.error('[HUB] setStatus error:', e.message);
    res.status(500).json({ error: 'Erro ao atualizar conversa' });
  }
}

router.post('/conversations/:convId/assume', (req, res) => setStatus(req, res, 'humano', 'assumida'));
router.post('/conversations/:convId/resolve', (req, res) => setStatus(req, res, 'resolvida', 'resolvida'));
// Devolve a conversa para a Aurinha (ex.: depois de resolver a exceção)
router.post('/conversations/:convId/return-to-ai', (req, res) => setStatus(req, res, 'ia', 'reaberta'));

// ── POST passar-para-mim (E6) ───────────────────────────────
// A pessoa que toca fica com a conversa do WhatsApp; a anterior é avisada UMA vez. Idempotente: repetir não muda
// nada, não avisa ninguém e devolve o mesmo dono. O campo de escrever continua livre (responder também passa a conversa).
router.post('/conversations/:convId/passar-para-mim', async (req, res) => {
  const cid = req.params.id;
  const { convId } = req.params;
  const userId = hubAtendentes.uuidOuNull(req.user && req.user.id);
  if (!userId) return res.status(400).json({ error: 'Usuário inválido' });
  try {
    const { rows: conv } = UUID_RE.test(String(convId))
      ? await db.query(`SELECT channel FROM hub_conversations WHERE id = $1 AND company_id = $2 LIMIT 1`, [convId, cid])
      : { rows: [] };
    if (!conv.length) return res.status(404).json({ error: 'Conversa não encontrada' });
    if (conv[0].channel !== 'whatsapp') return res.status(400).json({ error: 'Só conversas do WhatsApp têm atendente' });
    const r = await hubAtendentes.assumir({ companyId: cid, conversationId: convId, userId });
    if (!r.ok) return res.status(409).json({ error: 'Hub ainda não disponível (migration pendente)' });
    const { rows: [c] } = await db.query(
      `SELECT c.assigned_user_id,
              (SELECT split_part(COALESCE(u.full_name, ''), ' ', 1) FROM users u WHERE u.id = c.assigned_user_id) AS assigned_user_name
         FROM hub_conversations c WHERE c.id = $1`,
      [convId]
    );
    const alvo = { id: convId };
    await anexarAssignedEm([alvo]);
    res.json({ ok: true, mudou: r.mudou, assigned_user_id: c.assigned_user_id, assigned_user_name: c.assigned_user_name, assigned_em: alvo.assigned_em });
  } catch (e) {
    if (isMissingSchema(e)) return res.status(409).json({ error: 'Hub ainda não disponível (migration pendente)' });
    console.error('[HUB] passar-para-mim error:', e.message);
    res.status(500).json({ error: 'Erro ao passar a conversa' });
  }
});

// ── PATCH categoria (correção manual da triagem) ────────────
router.patch('/conversations/:convId/category', async (req, res) => {
  const cid = req.params.id;
  const { convId } = req.params;
  const { category } = req.body || {};
  if (category !== null && !CATEGORIES.includes(category)) {
    return res.status(400).json({ error: `categoria inválida (${CATEGORIES.join(', ')})` });
  }
  try {
    const { rows } = await db.query(
      `UPDATE hub_conversations SET category = $1, updated_at = NOW()
        WHERE id = $2 AND company_id = $3 RETURNING id`,
      [category, convId, cid]
    );
    if (!rows.length) return res.status(404).json({ error: 'Conversa não encontrada' });
    await logEvent(cid, convId, 'categorizada', { categoria: category, manual: true }, req.user?.id);
    res.json({ ok: true });
  } catch (e) {
    if (isMissingSchema(e)) return res.status(409).json({ error: 'Hub ainda não disponível (migration pendente)' });
    res.status(500).json({ error: 'Erro ao atualizar categoria' });
  }
});

// ── POST resposta humana ────────────────────────────────────
router.post('/conversations/:convId/reply', async (req, res) => {
  const cid = req.params.id;
  const { convId } = req.params;
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'text obrigatório' });
  try {
    const { rows } = await db.query(
      `SELECT external_id, last_inbound_at, channel FROM hub_conversations
        WHERE id = $1 AND company_id = $2 LIMIT 1`,
      [convId, cid]
    );
    if (!rows.length) return res.status(404).json({ error: 'Conversa não encontrada' });
    const conv = rows[0];
    if (conv.channel !== 'instagram' && conv.channel !== 'whatsapp') {
      return res.status(400).json({ error: 'Canal ainda não suportado para envio' });
    }
    if (!igOutbox.windowOpen(conv.last_inbound_at)) {
      return res.status(422).json({
        error: 'Janela de 24h fechada — a Meta só aceita resposta até 24h após a última mensagem do cliente.',
        code: 'JANELA_FECHADA',
      });
    }
    if (conv.channel === 'whatsapp') {
      // Contador de respostas (E1a): sem folga (contando as pendentes na fila), recusa AQUI, antes de
      // enfileirar e antes de marcar a conversa como respondida.
      const lim = await waRespostas.recusaSincrona(cid);
      if (lim) return res.status(409).json({ error: lim.error, code: lim.code, respostas: lim.respostas });
      // Origem hub (375): vai pela wa_outbox com a janela da conversa.
      const enq = await waOutbox.enqueueHub({
        companyId: cid, conversationId: convId, toPhone: conv.external_id,
        textBody: text, sourceType: 'humano', sourceId: req.user?.id || null,
        lastInboundAt: conv.last_inbound_at, hubUserId: req.user?.id || null,
      });
      if (enq.reason === 'SCHEMA_PENDENTE') {
        return res.status(409).json({ error: 'Hub ainda não disponível (migration pendente)' });
      }
      if (enq.reason === 'LIMITE_RESPOSTAS') {
        const r = await waRespostas.resumo(cid);
        return res.status(409).json({ error: waRespostas.mensagemLimite(r.mes), code: 'LIMITE_RESPOSTAS', respostas: r });
      }
      // O humano falou: a Aurinha não entra por cima nem repete.
      await hubWhatsapp.marcarRespostaHumana(cid, convId, req.user?.id || null);
      return res.json({ ok: true, outbox_id: enq.id || null, status: enq.status || null, respostas: await waRespostas.resumo(cid) });
    }
    const enq = await igOutbox.enqueue({
      companyId: cid, conversationId: convId, toIgId: conv.external_id,
      textBody: text, sourceType: 'humano', sourceId: req.user?.id || null,
    });
    res.json({ ok: true, outbox_id: enq.id || null, status: enq.status || null });
  } catch (e) {
    if (isMissingSchema(e)) return res.status(409).json({ error: 'Hub ainda não disponível (migration pendente)' });
    console.error('[HUB] reply error:', e.message);
    res.status(500).json({ error: 'Erro ao enviar resposta' });
  }
});

// Conversa fechada do WhatsApp: convites prontos que gastam 1 aviso.
router.use(require('./hubSocialConvites'));

// Etiquetas das conversas e "É ela" (cadastro de Clientes da conversa).
router.use(require('./hubSocialEtiquetas'));

// Documentos da conversa aberta (E6): comprovante, carnê e vale-troca (lista; o envio sai pelo /send do Rico).
router.use(require('./hubSocialDocumentos'));

// Conversa aberta do WhatsApp: produto, orçamento, Pix e link da loja
// (mensagens de sessão, sem custo).
router.use(require('./hubSocialRico'));
// Foto e áudio da conversa aberta (WebM/Opus do Chrome vira OGG/Opus).
router.use(require('./hubSocialMidia'));

// ── Modo aprovação ──────────────────────────────────────────
router.post('/outbox/:outboxId/approve', async (req, res) => {
  const cid = req.params.id;
  const edited = req.body?.text != null ? String(req.body.text).trim() : null;
  try {
    const row = await igOutbox.approve(cid, req.params.outboxId, req.user?.id || null, edited || null);
    if (!row) return res.status(404).json({ error: 'Sugestão não encontrada ou já processada' });
    await logEvent(cid, row.conversation_id, edited ? 'editada' : 'aprovada', { outbox_id: row.id }, req.user?.id);
    res.json({ ok: true });
  } catch (e) {
    if (isMissingSchema(e)) return res.status(409).json({ error: 'Hub ainda não disponível (migration pendente)' });
    res.status(500).json({ error: 'Erro ao aprovar' });
  }
});

router.post('/outbox/:outboxId/reject', async (req, res) => {
  const cid = req.params.id;
  try {
    const row = await igOutbox.reject(cid, req.params.outboxId, req.user?.id || null);
    if (!row) return res.status(404).json({ error: 'Sugestão não encontrada ou já processada' });
    await logEvent(cid, row.conversation_id, 'rejeitada', { outbox_id: row.id }, req.user?.id);
    res.json({ ok: true });
  } catch (e) {
    if (isMissingSchema(e)) return res.status(409).json({ error: 'Hub ainda não disponível (migration pendente)' });
    res.status(500).json({ error: 'Erro ao rejeitar' });
  }
});

// ── Settings da Aurinha ─────────────────────────────────────
router.get('/settings', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT enabled, approval_mode, model, extra_instructions
         FROM hub_agent_settings WHERE company_id = $1 LIMIT 1`,
      [req.params.id]
    );
    res.json(rows[0] || { enabled: false, approval_mode: true, model: null, extra_instructions: null });
  } catch (e) {
    if (isMissingSchema(e)) return res.json({ enabled: false, approval_mode: true, schema_pending: true });
    res.status(500).json({ error: 'Erro ao carregar configurações' });
  }
});

// Ligar/desligar a Aurinha e mudar o modo de atendimento é do dono ou do
// admin da empresa. Membro lê e responde conversas, mas não muda isso.
// companyRole vem do requireCompanyAccess (private.js); equipe Aura
// (user.role 'admin') chega como 'admin'.
function soDonoOuAdmin(req, res, next) {
  if (req.companyRole !== 'owner' && req.companyRole !== 'admin') {
    return res.status(403).json({
      error: 'Só o dono ou um admin da empresa pode mudar as configurações da Aurinha',
      your_role: req.companyRole || null,
    });
  }
  next();
}

router.put('/settings', soDonoOuAdmin, async (req, res) => {
  const cid = req.params.id;
  const { enabled, approval_mode, extra_instructions } = req.body || {};
  try {
    // Trava da Aurinha (28/11/2026): fora da primeira versao. Desligar sempre pode;
    // ligar so a equipe Aura e a empresa sandbox (ou com AURINHA_WA_LIBERADA ligada).
    if (enabled === true && !(await aurinhaLiberada.podeLigar(cid, req.user))) {
      return res.status(403).json({ error: 'A Aurinha ainda não está disponível para a sua loja.', code: 'AURINHA_NAO_LIBERADA' });
    }
    const { rows } = await db.query(
      `INSERT INTO hub_agent_settings (company_id, enabled, approval_mode, extra_instructions)
       VALUES ($1, COALESCE($2, false), COALESCE($3, true), $4)
       ON CONFLICT (company_id) DO UPDATE SET
         enabled = COALESCE($2, hub_agent_settings.enabled),
         approval_mode = COALESCE($3, hub_agent_settings.approval_mode),
         extra_instructions = COALESCE($4, hub_agent_settings.extra_instructions),
         updated_at = NOW()
       RETURNING enabled, approval_mode, model, extra_instructions`,
      [cid,
       typeof enabled === 'boolean' ? enabled : null,
       typeof approval_mode === 'boolean' ? approval_mode : null,
       extra_instructions != null ? String(extra_instructions).slice(0, 2000) : null]
    );
    res.json(rows[0]);
  } catch (e) {
    if (isMissingSchema(e)) return res.status(409).json({ error: 'Hub ainda não disponível (migration pendente)' });
    res.status(500).json({ error: 'Erro ao salvar configurações' });
  }
});

module.exports = router;
