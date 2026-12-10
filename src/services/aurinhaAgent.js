// ============================================================
// AURA. — aurinhaAgent.js
// Loop da Aurinha: recebe uma conversa com inbound novo, monta o
// contexto da loja, roda tool-use com o Claude e enfileira a resposta
// no ig_outbox (pending_approval no modo aprovação; pending direto
// quando a loja já liberou envio automático).
//
// Regras estruturais (não dependem do modelo se comportar):
//  - Só roda se hub_agent_settings.enabled e status da conversa = 'ia'
//    (status humano/precisa_humano → a equipe está no comando).
//  - "escalar" marca a conversa precisa_humano ANTES de enfileirar a
//    mensagem de acolhimento — nunca fica IA respondendo em paralelo.
//  - Toda ação vira hub_agent_events (auditoria).
//  - Erro nunca sobe para o webhook: loga, marca evento 'erro' e sai.
//
// Duas personas, um loop (runToolLoop):
//  - handleInbound      atendimento ao consumidor da LOJA (aurinhaPrompt.js)
//  - responderSuporte   suporte da própria Aura, no plantão do WhatsApp
//                       (aurinhaSuporte.js + aurinhaBase/)
// ============================================================
'use strict';

const db = require('../config/database');
const { callClaude } = require('./claudeClient');
// p-85 (08/11/2026, migration 427): a Aurinha diz o preco que vale agora
// (De/Por). Em promocao: preco = o de promocao, preco_de = o normal e
// promocao_ate = o fim. Sem promocao, a resposta e a de antes.
const {
  camposDoProduto, camposDaVariante, colunasPromo, colunasPromoNulas, comColunasPromo,
} = require('./precoEfetivo');

function precoDaAurinha(row, campos) {
  if (row.price == null && !campos.em_promocao) return { preco: null };
  if (!campos.em_promocao) return { preco: Number(row.price) };
  return { preco: campos.preco_efetivo, preco_de: Number(row.price), promocao_ate: campos.promo_ends_at };
}
const { buildSystemPrompt, CATEGORIES } = require('./aurinhaPrompt');
const igOutbox = require('./igOutbox');
const waSaldoAurinha = require('./waSaldoAurinha');
const aurinhaLiberada = require('./aurinhaLiberada');

// Modelo da Aurinha — override por env ou por hub_agent_settings.model.
// Piloto roda Sonnet 5 (decisão 30/08: se apertar em algum caso, o teste
// pega e a argumentação pelo Opus como upsell fica mais forte). A taxa
// de edição/rejeição em hub_agent_events é a métrica da comparação.
const AURINHA_MODEL = process.env.AURINHA_MODEL || 'claude-sonnet-5';
const MAX_TOOL_ROUNDS = 6;
const HISTORY_LIMIT = 20;

// ── Ferramentas (formato Anthropic) ─────────────────────────
const TOOLS = [
  {
    name: 'buscar_produtos',
    description: 'Busca produtos da loja pelo nome (busca parcial, sem acento estrito). Retorna nome, preço, estoque total e id. Use antes de afirmar qualquer coisa sobre produto, preço ou estoque.',
    input_schema: {
      type: 'object',
      properties: { termo: { type: 'string', description: 'termo de busca, ex.: "blusa canelada"' } },
      required: ['termo'],
    },
  },
  {
    name: 'detalhe_produto',
    description: 'Detalha um produto pelo id retornado por buscar_produtos: preço, estoque e variações (tamanho/cor) com estoque por variação quando existirem.',
    input_schema: {
      type: 'object',
      properties: { produto_id: { type: 'string', description: 'id (uuid) do produto' } },
      required: ['produto_id'],
    },
  },
  {
    name: 'info_loja',
    description: 'Retorna informações da loja: horário de funcionamento, endereço, política de troca, desconto Pix, opções de entrega e retirada, link da loja virtual.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'link_do_produto',
    description: 'Gera o link da loja virtual com o produto já aberto para o cliente finalizar a compra (com atribuição da conversa). Use quando o cliente demonstrar intenção de compra — junto com o link, cite o desconto Pix se houver.',
    input_schema: {
      type: 'object',
      properties: {
        produto_id: { type: 'string', description: 'id (uuid) do produto, de buscar_produtos' },
        variante:   { type: 'string', description: 'sku_suffix da variação escolhida (opcional), de detalhe_produto' },
      },
      required: ['produto_id'],
    },
  },
  {
    name: 'escalar',
    description: 'Escala a conversa para a equipe humana da loja. Use para: reclamação/defeito, pedido de desconto além do Pix cadastrado, promessa de prazo, ou qualquer pergunta que você não consegue responder com segurança.',
    input_schema: {
      type: 'object',
      properties: {
        motivo:    { type: 'string', description: 'explicação interna curta para a equipe' },
        categoria: { type: 'string', enum: CATEGORIES },
      },
      required: ['motivo'],
    },
  },
];

// ── Execução das ferramentas (SQL direto, escopo por company) ─
// ctx: { conversationId } — atribuição do link de checkout.
async function execTool(companyId, channelConfig, name, input, ctx = {}) {
  if (name === 'buscar_produtos') {
    const termo = `%${String(input.termo || '').trim()}%`;
    const { rows } = await comColunasPromo((com) => db.query(
      `-- aurinha:buscar-produtos
       SELECT id, name, price, stock_qty, ${com ? colunasPromo() : colunasPromoNulas()} FROM products
        WHERE company_id = $1 AND name ILIKE $2
          -- 24/10/2026: produto excluido e arquivado (is_active=false) nao e oferecido.
          AND is_active IS NOT FALSE
        ORDER BY stock_qty DESC, name ASC LIMIT 8`,
      [companyId, termo]
    ));
    if (!rows.length) return { encontrados: 0, produtos: [] };
    return {
      encontrados: rows.length,
      produtos: rows.map(r => ({
        id: r.id, nome: r.name,
        ...precoDaAurinha(r, camposDoProduto(r)),
        estoque_total: r.stock_qty != null ? Number(r.stock_qty) : null,
      })),
    };
  }

  if (name === 'detalhe_produto') {
    const { rows } = await comColunasPromo((com) => db.query(
      `SELECT id, name, price, stock_qty, ${com ? colunasPromo() : colunasPromoNulas()} FROM products
        WHERE company_id = $1 AND id = $2 AND is_active IS NOT FALSE LIMIT 1`,
      [companyId, input.produto_id]
    ));
    if (!rows.length) return { erro: 'produto não encontrado' };
    const p = rows[0];
    let variacoes = [];
    try {
      const { rows: vars } = await comColunasPromo((com) => db.query(
        `SELECT sku_suffix, price_override, stock_qty, ${com ? colunasPromo() : colunasPromoNulas()} FROM product_variants
          WHERE product_id = $1 AND is_active IS NOT FALSE ORDER BY sku_suffix ASC LIMIT 40`,
        [p.id]
      ));
      variacoes = vars.map(v => {
        const base = v.price_override != null ? v.price_override : p.price;
        return {
          variacao: v.sku_suffix,
          ...precoDaAurinha({ price: base }, camposDaVariante(v, p)),
          estoque: v.stock_qty != null ? Number(v.stock_qty) : null,
        };
      });
    } catch (e) {
      if (e.code !== '42P01') throw e; // tabela pode não existir em ambiente parcial
    }
    return {
      id: p.id, nome: p.name,
      ...precoDaAurinha(p, camposDoProduto(p)),
      estoque_total: p.stock_qty != null ? Number(p.stock_qty) : null,
      variacoes,
    };
  }

  if (name === 'info_loja') {
    const cfg = channelConfig || {};
    return {
      horario: cfg.always_open ? 'aberta 24 horas' : (cfg.business_hours || 'não informado'),
      endereco: cfg.address || cfg.pickup_address || 'não informado',
      politica_troca: cfg.politica_troca || 'não informada — escale se o cliente insistir em detalhes',
      desconto_pix_pct: Number(cfg.pix_discount_pct || 0),
      retirada: !!cfg.pickup_enabled,
      retirada_detalhe: cfg.pickup_eta_text || null,
      entrega: !!cfg.delivery_enabled,
      entrega_detalhe: cfg.delivery_eta_text || null,
      loja_virtual: cfg.slug ? `https://loja.getaura.com.br/${cfg.slug}` : null,
    };
  }

  if (name === 'link_do_produto') {
    const cfg = channelConfig || {};
    if (!cfg.slug) {
      return { erro: 'loja virtual não configurada — informe que a compra pode ser feita na loja física e escale se o cliente quiser link' };
    }
    const { rows } = await db.query(
      `SELECT id, name FROM products WHERE company_id = $1 AND id = $2 LIMIT 1`,
      [companyId, input.produto_id]
    );
    if (!rows.length) return { erro: 'produto não encontrado' };
    // Contrato: docs/aurinha-checkout-contract.md — a loja repaginada abre
    // o produto e propaga origem/conversa no POST /order (atribuição).
    const qs = new URLSearchParams({ produto: rows[0].id, origem: 'aurinha' });
    if (input.variante) qs.set('variante', String(input.variante).slice(0, 40));
    if (ctx.conversationId) qs.set('conversa', ctx.conversationId);
    return {
      produto: rows[0].name,
      link: `https://loja.getaura.com.br/${cfg.slug}?${qs.toString()}`,
      desconto_pix_pct: Number(cfg.pix_discount_pct || 0),
    };
  }

  if (name === 'escalar') {
    // Executada de verdade FORA do loop (handleInbound) — aqui só ecoa
    // para o modelo saber que foi registrada.
    return { escalada_registrada: true };
  }

  return { erro: `ferramenta desconhecida: ${name}` };
}

async function logEvent(companyId, conversationId, type, detail, userId = null) {
  await db.query(
    `INSERT INTO hub_agent_events (company_id, conversation_id, type, detail, user_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [companyId, conversationId, type, detail ? JSON.stringify(detail) : null, userId]
  ).catch(() => {});
}

async function loadSettings(companyId) {
  try {
    const { rows } = await db.query(
      `SELECT enabled, approval_mode, model, extra_instructions
         FROM hub_agent_settings WHERE company_id = $1 LIMIT 1`,
      [companyId]
    );
    return rows[0] || null;
  } catch (e) {
    if (e.code === '42P01') return null; // migration 312 pendente
    throw e;
  }
}

async function loadChannelConfig(companyId) {
  try {
    const { rows } = await db.query(
      `SELECT * FROM digital_channel_config WHERE company_id = $1 LIMIT 1`,
      [companyId]
    );
    return rows[0] || null;
  } catch (e) {
    if (e.code === '42P01') return null;
    throw e;
  }
}

// Histórico da conversa em turns Anthropic (inbound = user, outbound = assistant).
async function loadHistory(conversationId) {
  const { rows } = await db.query(
    `SELECT direction, content FROM ig_messages
      WHERE conversation_id = $1
      ORDER BY created_at DESC LIMIT $2`,
    [conversationId, HISTORY_LIMIT]
  );
  const turns = [];
  for (const r of rows.reverse()) {
    const role = r.direction === 'inbound' ? 'user' : 'assistant';
    const content = String(r.content || '').slice(0, 2000);
    if (!content) continue;
    // Anthropic aceita turns consecutivos do mesmo role (são combinados).
    turns.push({ role, content });
  }
  // Primeiro turn precisa ser 'user'
  while (turns.length && turns[0].role !== 'user') turns.shift();
  return turns;
}

function parseFinalJson(text) {
  let s = String(text || '').trim();
  const fence = s.match(/^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) s = s.slice(start, end + 1);
  const parsed = JSON.parse(s);
  if (!parsed || typeof parsed.resposta !== 'string' || !parsed.resposta.trim()) {
    throw new Error('resposta ausente no JSON da Aurinha');
  }
  return parsed;
}

// ── Loop de tool use (compartilhado pelas duas personas) ────
// Chama o modelo, executa as ferramentas pedidas e devolve os resultados
// até ele parar de pedir (ou MAX_TOOL_ROUNDS). `messages` é alterado no
// lugar. Ferramenta que lança vira { erro } para o modelo — nunca derruba
// a rodada. Devolve a última resposta do modelo.
async function runToolLoop({ system, messages, model, tools, exec, maxTokens = 1024, maxRounds = MAX_TOOL_ROUNDS }) {
  let result = null;
  for (let round = 0; round <= maxRounds; round++) {
    result = await callClaude({ messages, system, model, maxTokens, tools });
    if (result.stopReason !== 'tool_use') break;

    messages.push({ role: 'assistant', content: result.content });
    const toolResults = [];
    for (const tu of result.toolUses) {
      let output;
      try {
        output = await exec(tu.name, tu.input || {});
      } catch (e) {
        output = { erro: String(e.message || e).slice(0, 300) };
      }
      toolResults.push({
        type: 'tool_result',
        tool_use_id: tu.id,
        content: JSON.stringify(output),
      });
    }
    messages.push({ role: 'user', content: toolResults });
  }
  return result;
}

// ── Persona de SUPORTE (Aurinha de plantão, WhatsApp da Aura) ─
// Histórico da conversa do hub em turns Anthropic. hub_messages (375):
// cliente = user; aurinha e humano (o Caio) = assistant. Turns seguidos do
// mesmo lado são unidos; a assinatura das falas antigas sai.
async function loadHubHistory(conversationId) {
  const suporte = require('./aurinhaSuporte');
  const { rows } = await db.query(
    `-- suporte:historico
     SELECT direction, author, content FROM hub_messages
      WHERE conversation_id = $1
      ORDER BY created_at DESC LIMIT $2`,
    [conversationId, HISTORY_LIMIT]
  );
  const turns = [];
  for (const r of (rows || []).slice().reverse()) {
    const role = r.author === 'cliente' || r.direction === 'inbound' ? 'user' : 'assistant';
    const bruto = String(r.content || '').slice(0, 2000);
    const content = role === 'assistant' ? suporte.semAssinatura(bruto) : bruto;
    if (!content) continue;
    const ultimo = turns[turns.length - 1];
    if (ultimo && ultimo.role === role) ultimo.content += `\n${content}`;
    else turns.push({ role, content });
  }
  while (turns.length && turns[0].role !== 'user') turns.shift();
  return turns;
}

// Texto que a Aurinha de plantão manda AGORA nesta conversa.
//   companyId  tenant do hub (a Aura)
//   conversa   linha de hub_conversations (id, external_id = telefone, customer_name)
// Devolve { texto } — texto null quando não há fala do cliente a responder.
// LANÇA em qualquer falha (modelo fora do ar, resposta vazia, histórico
// ilegível): quem chama (hubWhatsapp.responderNoHub) cai no texto fixo.
async function responderSuporte({ companyId, conversa, agora = new Date() }) {
  const suporte = require('./aurinhaSuporte');
  const base = require('./aurinhaBase');

  const messages = await loadHubHistory(conversa.id);
  if (!messages.length) throw new Error('conversa sem histórico em hub_messages');
  if (messages[messages.length - 1].role !== 'user') return { texto: null, motivo: 'SEM_FALA_DO_CLIENTE' };

  // Relevância pela fala recente do cliente (as 3 últimas), não pela conversa toda.
  const falas = messages.filter((m) => m.role === 'user').slice(-3).map((m) => m.content).join('\n');
  const temas = base.selecionarTemas(falas);
  const system = suporte.buildSuportePrompt({ temas, agora, nome: conversa.customer_name || null });
  const ctx = await suporte.criarContexto({ hubCompanyId: companyId, conversa, agora });

  const result = await runToolLoop({
    system, messages, tools: suporte.TOOLS,
    model: process.env.AURINHA_SUPORTE_MODEL || AURINHA_MODEL,
    maxTokens: 700,
    exec: (name, input) => suporte.executarFerramenta(ctx, name, input),
  });
  if (result.stopReason === 'tool_use') throw new Error('Aurinha de suporte não concluiu a resposta');

  return {
    texto: suporte.finalizarResposta(result.text),
    temas: temas.map((t) => t.id),
    ferramentas: ctx.usadas,
    tokens_in: result.inputTokens, tokens_out: result.outputTokens, model: result.model,
  };
}

// ── Persona da LOJA no WhatsApp (hub das lojas, 10/12/2026) ───
// A mesma Aurinha do Instagram (prompt, ferramentas, JSON de saída e
// escalada), com o histórico do hub (hub_messages) e a resposta indo pela
// fila do WhatsApp (quem enfileira é hubWhatsapp.avaliarConversa, igual ao
// plantão). Quem decide QUANDO ela fala é o mesmo relógio (plantao.js).
//
//   companyId  a loja
//   conversa   linha de hub_conversations (id, category, customer_name)
// Devolve { texto, escalada, categoria }. texto null = nada a mandar.
// Escalar marca precisa_humano e toca o sino ANTES de a resposta (o
// acolhimento) entrar na fila: a IA nunca segue falando em paralelo.
// LANÇA em falha do modelo/banco: quem chama passa a conversa para a lojista.
async function responderLoja({ companyId, conversa }) {
  const settings = await loadSettings(companyId);
  if (!settings || !settings.enabled) return { texto: null, motivo: 'DESATIVADA' };

  const messages = await loadHubHistory(conversa.id);
  if (!messages.length) return { texto: null, motivo: 'SEM_INBOUND' };
  if (messages[messages.length - 1].role !== 'user') return { texto: null, motivo: 'SEM_FALA_DO_CLIENTE' };

  const { rows: compRows } = await db.query(
    `SELECT trade_name, legal_name FROM companies WHERE id = $1 LIMIT 1`,
    [companyId]
  );
  const company = compRows[0] || {};
  const channelConfig = await loadChannelConfig(companyId);
  const system = buildSystemPrompt({ company, channelConfig, settings, canal: 'whatsapp' });
  const model = settings.model || AURINHA_MODEL;

  let escalada = null;
  const result = await runToolLoop({
    system, messages, model, tools: TOOLS,
    exec: (name, input) => {
      if (name === 'escalar') escalada = escaladaDaFerramenta(input);
      return execTool(companyId, channelConfig, name, input, { conversationId: conversa.id });
    },
  });

  let parsed;
  try {
    parsed = parseFinalJson(result.text);
  } catch (e) {
    escalada = escalada || { motivo: `Aurinha não produziu resposta válida (${String(e.message).slice(0, 120)})`, categoria: null };
    parsed = { resposta: null, categoria: null, escalar: escalada };
  }

  const categoria = await registrarCategoria(companyId, conversa, parsed, escalada);
  const querEscalar = escaladaFinal(escalada, parsed, categoria);
  if (querEscalar) await escalarParaLoja(companyId, conversa.id, querEscalar);

  const texto = parsed.resposta && parsed.resposta.trim() ? parsed.resposta.trim() : null;
  await logEvent(companyId, conversa.id, 'resposta_sugerida', {
    canal: 'whatsapp', escalada: !!querEscalar, tem_texto: !!texto,
    tokens_in: result.inputTokens, tokens_out: result.outputTokens, model: result.model,
  });
  return { texto, escalada: !!querEscalar, categoria };
}

function escaladaDaFerramenta(input) {
  return {
    motivo: String(input?.motivo || 'sem motivo informado').slice(0, 500),
    categoria: CATEGORIES.includes(input?.categoria) ? input.categoria : null,
  };
}

async function registrarCategoria(companyId, conv, parsed, escalada) {
  const categoria = CATEGORIES.includes(parsed.categoria) ? parsed.categoria : (escalada?.categoria || null);
  if (categoria && categoria !== conv.category) {
    await db.query(
      `UPDATE hub_conversations SET category = $1, updated_at = NOW() WHERE id = $2`,
      [categoria, conv.id]
    ).catch(() => {});
    await logEvent(companyId, conv.id, 'categorizada', { categoria });
  }
  return categoria;
}

function escaladaFinal(escalada, parsed, categoria) {
  return escalada || (parsed.escalar && parsed.escalar !== false ? {
    motivo: String(parsed.escalar.motivo || 'escalada pela Aurinha').slice(0, 500),
    categoria,
  } : null);
}

// precisa_humano ANTES de enfileirar o acolhimento — trava novas respostas da IA.
async function escalarParaLoja(companyId, conversationId, querEscalar) {
  await db.query(
    `UPDATE hub_conversations
        SET status = 'precisa_humano', handoff_reason = $1, updated_at = NOW()
      WHERE id = $2 AND status = 'ia'`,
    [querEscalar.motivo, conversationId]
  );
  await logEvent(companyId, conversationId, 'handoff', querEscalar);
  // Sino do app (nunca derruba o fluxo — appNotifications engole falha).
  // Dedupe por conversa+dia: handoff repetido no mesmo dia não spamma.
  const { notifyCompany } = require('./appNotifications');
  const dia = new Date().toISOString().slice(0, 10);
  notifyCompany(companyId, {
    type: 'hub_handoff',
    title: 'Uma conversa precisa de você',
    body: `Aurinha escalou: ${querEscalar.motivo}`.slice(0, 200),
    ctaLabel: 'Abrir atendimento',
    ctaRoute: '/agentes',
    dedupeKey: `hub_handoff:${conversationId}:${dia}`,
  });
}

// ── Entrada principal — chamada pelo webhook após persistir o inbound ─
// Nunca lança: falha vira evento 'erro' + log.
async function handleInbound(companyId, conversationId) {
  let cobranca = null;
  try {
    const settings = await loadSettings(companyId);
    if (!settings || !settings.enabled) return { handled: false, reason: 'DESATIVADA' };

    // Trava da Aurinha (28/11/2026): fora da primeira versao. Nao responde, nao gasta
    // saldo e a conversa fica com a lojista.
    if (!(await aurinhaLiberada.permitida(companyId))) {
      await db.query(
        `UPDATE hub_conversations SET status = 'precisa_humano', updated_at = NOW()
          WHERE id = $1 AND company_id = $2 AND status = 'ia'`,
        [conversationId, companyId]
      ).catch(() => {});
      return { handled: false, reason: aurinhaLiberada.MOTIVO };
    }

    const { rows: convRows } = await db.query(
      `SELECT id, external_id, status, category, customer_name
         FROM hub_conversations WHERE id = $1 AND company_id = $2 LIMIT 1`,
      [conversationId, companyId]
    );
    const conv = convRows[0];
    if (!conv) return { handled: false, reason: 'CONVERSA_INEXISTENTE' };
    if (conv.status !== 'ia') return { handled: false, reason: 'CONVERSA_NAO_IA' };

    // Saldo da Aurinha (472): cada conversa nova atendida gasta 1. Sem saldo
    // ela nao responde; a mensagem ja esta na caixa e a conversa fica com a lojista.
    cobranca = await waSaldoAurinha.atender({ companyId, conversationId });
    if (!cobranca.ok) {
      await waSaldoAurinha.passarParaLojista(conversationId);
      return { handled: false, reason: 'AURINHA_SEM_SALDO', code: cobranca.code };
    }

    const { rows: compRows } = await db.query(
      `SELECT trade_name, legal_name FROM companies WHERE id = $1 LIMIT 1`,
      [companyId]
    );
    const company = compRows[0] || {};
    const channelConfig = await loadChannelConfig(companyId);
    const system = buildSystemPrompt({ company, channelConfig, settings });
    const messages = await loadHistory(conversationId);
    if (!messages.length) {
      await waSaldoAurinha.devolver(companyId, cobranca);
      return { handled: false, reason: 'SEM_INBOUND' };
    }

    const model = settings.model || AURINHA_MODEL;
    let escalada = null;
    let result = null;

    result = await runToolLoop({
      system, messages, model, tools: TOOLS,
      exec: (name, input) => {
        if (name === 'escalar') escalada = escaladaDaFerramenta(input);
        return execTool(companyId, channelConfig, name, input, { conversationId });
      },
    });

    let parsed;
    try {
      parsed = parseFinalJson(result.text);
    } catch (e) {
      // Modelo fugiu do contrato: escala em vez de mandar texto cru para o cliente.
      escalada = escalada || { motivo: `Aurinha não produziu resposta válida (${String(e.message).slice(0, 120)})`, categoria: null };
      parsed = { resposta: null, categoria: null, escalar: escalada };
    }

    const categoria = await registrarCategoria(companyId, conv, parsed, escalada);
    const querEscalar = escaladaFinal(escalada, parsed, categoria);
    if (querEscalar) await escalarParaLoja(companyId, conversationId, querEscalar);

    if (parsed.resposta && parsed.resposta.trim()) {
      const enq = await igOutbox.enqueue({
        companyId,
        conversationId,
        toIgId: conv.external_id,
        textBody: parsed.resposta.trim(),
        sourceType: 'aurinha',
        needsApproval: !!settings.approval_mode,
      });
      await logEvent(companyId, conversationId, 'resposta_sugerida', {
        outbox_id: enq.id || null, status: enq.status || null,
        aprovacao: !!settings.approval_mode, escalada: !!querEscalar,
        tokens_in: result.inputTokens, tokens_out: result.outputTokens, model: result.model,
      });
    }

    // Atendeu sem dizer nada (so escalou/anotou): nao cobra a conversa.
    if (!(parsed.resposta && parsed.resposta.trim())) await waSaldoAurinha.devolver(companyId, cobranca);

    return { handled: true, escalada: !!querEscalar, categoria };
  } catch (err) {
    await waSaldoAurinha.devolver(companyId, cobranca);
    console.error('[AURINHA] handleInbound error:', err.message);
    await logEvent(companyId, conversationId, 'erro', { message: String(err.message).slice(0, 500) });
    return { handled: false, reason: 'ERRO', error: err.message };
  }
}

module.exports = { handleInbound, responderSuporte, responderLoja, runToolLoop, loadHubHistory, TOOLS, AURINHA_MODEL, execTool };
