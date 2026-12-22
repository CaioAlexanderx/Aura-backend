// ============================================================
// AURA — RESPOSTAS DA AURA no WhatsApp da loja (E4, 29/11/2026)
// Contrato: contrato-e4-e5.md ("E4 · Servidor" + "Ajustes da Nina"). Regras puras em waRespostasAuraRegras.js.
//
// Sem IA e sem nada pago: texto livre dentro da janela de 24 h (conta nas 1.000 respostas do mes, freio 980).
// Quatro respostas, todas desligadas ate a lojista ligar: parcelas em aberto, Pix da parcela, comprovante
// da ultima compra (imagem) e horario. Duvida = nao responde: a conversa fica em "Para responder".
//
// Entrada: webhook, caminho da LOJA (WA_HUB_LOJAS_LIGADO), depois de registrarInbound gravar a mensagem e de
// produtoGrade.tratarResposta nao ter tratado. Dispara sem await; `tratar` nunca lanca.
//
// Ordem de decisao (a primeira que bate encerra; cada passo deixa o motivo em wa_respostas_aura):
//   0. nao roda: nao e texto, tudo desligado, mensagem com mais de 15 min, loja sem WhatsApp, dojo/federacao,
//      numero com "precisa reconectar", contato em opt-out ou telefone recusado, conversa resolvida
//   1. idempotencia pelo id da mensagem (UNIQUE company_id + message_id)
//   2. a lojista falou nesta conversa nos ultimos 10 min (pela Aura ou pelo celular)
//   3. ja foram 5 respostas da Aura nesta conversa hoje (Sao Paulo)
//   4. sem folga nas 980
//   5. codigo de QR (E5, waRespostasAuraCodigo)
//   6. aceite da oferta do Pix ("sim" curto, a mensagem INTEIRA)
//   7. intencao por palavras
//   8. nao reconheceu: nao responde
//
// Trava por conversa: a decisao e a folga saem ANTES (pelo pool); sob pg_advisory_xact_lock da conversa ficam so claim, 10 min,
// limite do dia, oferta e repetida (tudo no client); duas mensagens seguidas
// da cliente nunca respondem duas vezes a mesma coisa (a segunda ve a "processando" da primeira).
//
// Envio: texto pela fila do hub (source_type 'resposta_aura', source_id = a linha de wa_respostas_aura; o despacho
// reconfere os 10 min, opt-out e a janela e, se recusar, a conversa volta para "Para responder"); imagem direto
// pela Meta. hub_messages.author = 'aurinha' (o CHECK so aceita cliente|aurinha|humano) com
// metadata.resposta_aura = true. ultima_mensagem_humana_em NAO muda (nao e a lojista falando).
// ============================================================
'use strict';

const db = require('../config/database');
const wa = require('./whatsapp');
const waOutbox = require('./waOutbox');
const waSaldo = require('./waSaldo');
const waRespostas = require('./waRespostas');
const envio = require('./hubWhatsappEnvio');
const midia = require('./hubWhatsappMidia');
const overdueRule = require('./credit/overdue');
const collectionNotice = require('./credit/collectionNotice');
const { rotuloDaVariante } = require('./nomeDaCor');
const { nomeDaLoja } = require('../utils/nomeDaLoja');
const R = require('./waFilaRegras');
const G = require('./waRespostasAuraRegras');
const comprovante = require('./waComprovanteImagem');
const codigoQr = require('./waRespostasAuraCodigo');
const trava = require('./waRespostasAuraTrava');

const SOURCE = 'resposta_aura';
const ESPERA_LOJISTA_MIN = 10;
const LIMITE_POR_DIA = 5;
const IDADE_MAX_MIN = 15;
const OFERTA_MIN = 30;
const REPETICAO_MIN = 10;
const VENDA_DIAS = 60;
const OPCOES = Object.freeze(['parcelas', 'pix', 'comprovante', 'horario']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const schemaMissing = (e) => !!e && (e.code === '42P01' || e.code === '42703');
const MIN = 60000;

class ErroRespostas extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// ── configuracao e porta ─────────────────────────────────────
const TUDO_DESLIGADO = () => ({ parcelas: false, pix: false, comprovante: false, horario: false });

async function lerConfig(companyId) {
  try {
    const { rows } = await db.query(
      `-- waaura:config
       SELECT parcelas, pix, comprovante, horario FROM wa_respostas_aura_config WHERE company_id = $1`,
      [companyId]
    );
    const r = rows[0];
    return r ? { parcelas: r.parcelas === true, pix: r.pix === true, comprovante: r.comprovante === true, horario: r.horario === true } : TUDO_DESLIGADO();
  } catch (e) {
    if (schemaMissing(e)) return TUDO_DESLIGADO();
    throw e;
  }
}

/**
 * A loja pode ter as respostas? null = sim; senao o motivo (codigo curto).
 * Sem WhatsApp no plano (WA_SALDO_ATIVO) e dojo/federacao (conta da equipe fica de dentro) nao tem.
 */
async function motivoSemRespostas(companyId, agora = new Date()) {
  if (await waSaldo.indisponivel(companyId, { agora })) return 'SEM_WHATSAPP';
  try {
    const e = await waSaldo.lerEmpresa(db, companyId, agora);
    if (e.pagoLiberadoPorConta && !e.equipe) return 'DOJO';
  } catch (err) {
    if (err && err.code === 'EMPRESA_AUSENTE') return 'SEM_EMPRESA';
    if (!schemaMissing(err)) throw err;
  }
  return null;
}

async function exigirRespostas(companyId, agora = new Date()) {
  const motivo = await motivoSemRespostas(companyId, agora);
  if (motivo === 'SEM_WHATSAPP') throw new ErroRespostas(403, waSaldo.CODE_INDISPONIVEL, waSaldo.MSG_INDISPONIVEL);
  if (motivo === 'DOJO') throw new ErroRespostas(403, 'RESPOSTAS_INDISPONIVEL', 'As respostas da Aura não estão disponíveis para esta conta.');
  if (motivo === 'SEM_EMPRESA') throw new ErroRespostas(404, 'EMPRESA_NAO_ENCONTRADA', 'Loja não encontrada.');
}

async function dadosDaLoja(companyId) {
  try {
    const { rows } = await db.query(
      `-- waaura:loja
       SELECT c.trade_name, c.legal_name, d.business_hours, d.address
         FROM companies c LEFT JOIN digital_channel_config d ON d.company_id = c.id
        WHERE c.id = $1 LIMIT 1`,
      [companyId]
    );
    const r = rows[0] || {};
    return { nome: nomeDaLoja(r, 'nossa loja'), horarios: r.business_hours || null, endereco: r.address || null };
  } catch (e) {
    if (schemaMissing(e)) return { nome: 'nossa loja', horarios: null, endereco: null };
    throw e;
  }
}

async function temPix(companyId) {
  try { return !!(await collectionNotice.resolvePixSetup(companyId)); } catch (_) { return false; }
}

/** O que a lojista ve na aba: ligada/disponivel/motivo de cada opcao (+ o texto exato do horario). */
async function estado(companyId) {
  const [cfg, loja, pix] = await Promise.all([lerConfig(companyId), dadosDaLoja(companyId), temPix(companyId)]);
  const horario = G.textoHorario({ loja: loja.nome, horarios: loja.horarios, endereco: loja.endereco });
  const opcao = (chave, disponivel, motivo, extra = {}) => ({
    ligada: cfg[chave] && disponivel, disponivel, motivo: disponivel ? null : motivo, ...extra,
  });
  return {
    opcoes: {
      parcelas: opcao('parcelas', true, null),
      pix: opcao('pix', pix, 'Cadastre a chave Pix em Canal digital.'),
      comprovante: opcao('comprovante', true, null),
      horario: opcao('horario', !!horario, 'Cadastre o horário de funcionamento em Canal digital.', { detalhe: horario }),
    },
  };
}

/** PUT { parcelas?, pix?, comprovante?, horario? }: ligar o que nao esta disponivel e 422. Desligar sempre pode. */
async function salvar(companyId, corpo) {
  // E10: trava desligada = nada gravado (a linha da loja fica como esta)
  if (!trava.ligada()) throw new ErroRespostas(404, trava.CODIGO_404, 'Esta função não está disponível.');
  const b = corpo && typeof corpo === 'object' ? corpo : {};
  const pedido = {};
  for (const k of OPCOES) {
    if (b[k] === undefined) continue;
    if (typeof b[k] !== 'boolean') throw new ErroRespostas(400, 'DADOS_INVALIDOS', `"${k}" precisa ser verdadeiro ou falso.`);
    pedido[k] = b[k];
  }
  if (!Object.keys(pedido).length) throw new ErroRespostas(400, 'DADOS_INVALIDOS', 'Diga quais respostas ligar ou desligar.');
  const atual = await estado(companyId);
  for (const [k, v] of Object.entries(pedido)) {
    if (v && !atual.opcoes[k].disponivel) throw new ErroRespostas(422, 'OPCAO_INDISPONIVEL', atual.opcoes[k].motivo);
  }
  const cfg = { ...(await lerConfig(companyId)), ...pedido };
  await db.query(
    `-- waaura:salva
     INSERT INTO wa_respostas_aura_config (company_id, parcelas, pix, comprovante, horario)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (company_id) DO UPDATE
        SET parcelas = EXCLUDED.parcelas, pix = EXCLUDED.pix, comprovante = EXCLUDED.comprovante,
            horario = EXCLUDED.horario, updated_at = NOW()`,
    [companyId, cfg.parcelas, cfg.pix, cfg.comprovante, cfg.horario]
  );
  return estado(companyId);
}

// ── leituras de apoio ────────────────────────────────────────
const dataDaMeta = (ts, padrao) => {
  const n = Number(ts);
  if (Number.isFinite(n) && n > 0) { const d = new Date(n * 1000); if (!Number.isNaN(d.getTime())) return d; }
  return padrao;
};

// A lojista falou ha menos de 10 min? (pela Aura/painel, pelo celular, ou convite). Resposta da Aura nao conta:
// ela entra como 'aurinha' e nunca mexe em ultima_mensagem_humana_em.
async function lojistaFalouRecente(conversationId, agora = new Date(), runner = db) {
  const corte = new Date(agora.getTime() - ESPERA_LOJISTA_MIN * MIN).toISOString();
  const { rows } = await runner.query(
    `-- waaura:lojista-falou
     SELECT (c.ultima_mensagem_humana_em IS NOT NULL AND c.ultima_mensagem_humana_em > $2::timestamptz)
            OR EXISTS (SELECT 1 FROM hub_messages hm
                        WHERE hm.conversation_id = c.id AND hm.direction = 'outbound' AND hm.author = 'humano'
                          AND hm.created_at > $2::timestamptz) AS falou
       FROM hub_conversations c WHERE c.id = $1`,
    [conversationId, corte]
  );
  return !!(rows[0] && rows[0].falou);
}

async function contatoBloqueado(companyId, fone) {
  const chave = R.chaveFone(fone);
  if (!chave) return true;
  try {
    const { rows } = await db.query(
      `-- waaura:contato-bloqueado
       SELECT 1 FROM wa_contacts
        WHERE company_id = $1 AND (opted_out_at IS NOT NULL OR invalid_at IS NOT NULL)
          AND ${R.sqlChaveFone('phone')} = $2 LIMIT 1`,
      [companyId, chave]
    );
    return rows.length > 0;
  } catch (e) {
    if (schemaMissing(e)) return false;
    throw e;
  }
}

async function precisaReconectar(companyId) {
  try {
    const { rows } = await db.query(`-- waaura:token
       SELECT wa_token_invalid_at FROM companies WHERE id = $1`, [companyId]);
    return !!(rows[0] && rows[0].wa_token_invalid_at);
  } catch (e) {
    if (schemaMissing(e)) return false;
    throw e;
  }
}

/** Um telefone, um cadastro ATIVO, da MESMA loja (DDD + 8 digitos). */
async function clientePorTelefone(companyId, fone) {
  const chave = R.chaveFone(fone);
  if (!chave) return { ok: false, motivo: 'SEM_CADASTRO' };
  const { rows } = await db.query(
    `-- waaura:cliente
     SELECT id, name FROM customers
      WHERE company_id = $1 AND is_active = true AND ${R.sqlChaveFone('phone')} = $2
      LIMIT 2`,
    [companyId, chave]
  );
  if (!rows.length) return { ok: false, motivo: 'SEM_CADASTRO' };
  if (rows.length > 1) return { ok: false, motivo: 'VARIOS_CADASTROS' };
  return { ok: true, id: rows[0].id, nome: rows[0].name };
}

// Parcelas em aberto, da mais antiga para a mais nova. Mesmo filtro do ledger da fila do dia e do queroPix.
async function parcelasEmAberto(companyId, customerId) {
  const { rows } = await db.query(
    `-- waaura:parcelas
     SELECT ci.id, ci.installment_number, ci.total_installments, ci.due_date::text AS due_iso,
            (ci.amount_due - COALESCE(ci.covered_amount, 0)) AS saldo
       FROM credit_installments ci
      WHERE ci.company_id = $1 AND ci.customer_id = $2 AND ci.status IN ('pending', 'overdue')
        AND (ci.amount_due - COALESCE(ci.covered_amount, 0)) > 0.005
        AND ${overdueRule.ledgerDebtSql({ alias: 'ci', companyParam: '$1' })}
      ORDER BY ci.due_date ASC, ci.installment_number ASC, ci.id ASC`,
    [companyId, customerId]
  );
  return rows;
}

async function ultimaVenda(companyId, customerId, agora) {
  const desde = new Date(agora.getTime() - VENDA_DIAS * 86400000).toISOString();
  const { rows } = await db.query(
    `-- waaura:ultima-venda
     SELECT s.id, s.created_at FROM sales s
      WHERE s.company_id = $1 AND s.customer_id = $2 AND COALESCE(s.status, 'completed') <> 'cancelled'
        AND s.hidden_at IS NULL AND s.created_at >= $3::timestamptz
      ORDER BY s.created_at DESC, s.id DESC LIMIT 1`,
    [companyId, customerId, desde]
  );
  return rows[0] || null;
}

const ROTULO_FORMA = {
  pix: 'Pix', dinheiro: 'Dinheiro', cartao: 'Cartão', debito: 'Cartão de débito', credito: 'Cartão de crédito',
  fiado: 'Crediário', crediario: 'Crediário', credito_cliente: 'Crédito da cliente', vale_presente: 'Vale-presente', outro: 'Outro',
};
const ehCrediario = (m) => ['crediario', 'fiado'].includes(String(m || '').toLowerCase());

/**
 * A venda como o renderer espera: itens com desconto, subtotal/desconto/total e as formas (crediario so como
 * "Crediário", sem parcelas). anonimo (papel com QR): sem crediario nenhum. Sem CPF, sem endereco, sem nome da cliente.
 */
async function dadosDaVenda(companyId, saleId, { anonimo = false } = {}) {
  const { rows: [s] } = await db.query(
    `-- waaura:venda
     SELECT id, customer_id, created_at, total_amount, discount_amount, payment_method, COALESCE(type, 'sale') AS tipo
       FROM sales WHERE id = $1 AND company_id = $2 AND COALESCE(status, 'completed') <> 'cancelled' LIMIT 1`,
    [saleId, companyId]
  );
  if (!s) return null;
  const [it, pg] = await Promise.all([
    db.query(
      `-- waaura:venda-itens
       SELECT si.quantity, si.unit_price, si.total_price, COALESCE(si.discount, 0) AS desconto,
              COALESCE(p.name, si.product_name_snapshot, 'Item') AS nome,
              pv.sku_suffix, pv.color_name,
              (SELECT json_agg(json_build_object('attribute', pvv.attribute_name, 'value', pvv.value) ORDER BY pvv.attribute_name)
                 FROM product_variant_values pvv WHERE pvv.variant_id = pv.id) AS attrs
         FROM sale_items si
         LEFT JOIN products p ON p.id = si.product_id
         LEFT JOIN product_variants pv ON pv.id = si.variant_id
        WHERE si.sale_id = $1
        ORDER BY COALESCE(p.name, si.product_name_snapshot), si.id`,
      [saleId]
    ),
    db.query(`-- waaura:venda-pagamentos
       SELECT method, amount FROM sale_payments WHERE sale_id = $1 ORDER BY created_at, id`, [saleId]),
  ]);
  const itens = it.rows.map((r) => {
    let detalhe = null;
    try { detalhe = rotuloDaVariante({ color_name: r.color_name, sku_suffix: r.sku_suffix, attributes: r.attrs || [] }); } catch (_) { detalhe = null; }
    return { nome: r.nome, detalhe, qtd: Number(r.quantity), unit: Number(r.unit_price), total: Number(r.total_price), desconto: Number(r.desconto) };
  });
  const total = Number(s.total_amount) || 0;
  const desconto = Number(s.discount_amount) || 0;
  let pagos = pg.rows.map((r) => ({ metodo: r.method, valor: Number(r.amount) }));
  if (!pagos.length) pagos = [{ metodo: s.payment_method || 'outro', valor: total }];
  // Credito da cliente usado na venda nao entra em sale_payments (mesma conta do cupom).
  const soma = pagos.reduce((a, p) => a + p.valor, 0);
  if (s.customer_id && (String(s.payment_method || '') === 'credito_cliente' || (pg.rows.length && soma + 0.005 < total))) {
    try {
      const usado = await require('./creditoDaCliente').usadoNaVenda(db, { companyId, saleId });
      if (usado > 0 && !pagos.some((p) => p.metodo === 'credito_cliente')) pagos.push({ metodo: 'credito_cliente', valor: usado });
    } catch (_) { /* sem a linha do credito */ }
  }
  // 532: a parte paga com vale-presente tambem fica fora de sale_payments.
  if (!pg.rows.length || soma + 0.005 < total) {
    try {
      const vale = await require('./valePresente').usadoNaVenda(db, { saleId });
      if (vale > 0) {
        pagos = pagos.filter((p) => pg.rows.length || p.metodo === 'credito_cliente' || ehCrediario(p.metodo));
        if (!pg.rows.length) pagos = pagos.map((p) => (ehCrediario(p.metodo) ? { ...p, valor: Math.round((total - vale) * 100) / 100 } : p));
        pagos.push({ metodo: 'vale_presente', valor: vale });
      }
    } catch (_) { /* sem a linha do vale */ }
  }
  const formas = [];
  for (const p of pagos) {
    if (anonimo && ehCrediario(p.metodo)) continue;
    const rotulo = ROTULO_FORMA[String(p.metodo || '').toLowerCase()] || 'Outro';
    const ja = formas.find((f) => f.rotulo === rotulo);
    if (ja) ja.valor += p.valor; else formas.push({ rotulo, valor: p.valor });
  }
  let devolvidos = [];
  if (s.tipo === 'troca') {
    try {
      const { rows } = await db.query(
        `-- waaura:venda-devolvidos
         SELECT t.quantity, t.unit_price, COALESCE(p.name, t.product_name_snapshot, 'Item') AS nome
           FROM troca_returned_items t LEFT JOIN products p ON p.id = t.product_id
          WHERE t.troca_sale_id = $1 ORDER BY t.created_at, t.id`,
        [saleId]
      );
      devolvidos = rows.map((r) => ({ nome: r.nome, qtd: Number(r.quantity), valor: Number(r.quantity) * Number(r.unit_price) }));
    } catch (e) { if (!schemaMissing(e)) throw e; }
  }
  return {
    quando: s.created_at, troca: s.tipo === 'troca', itens, devolvidos,
    subtotal: Math.round((total + desconto) * 100) / 100, desconto, total, formas,
  };
}

// O Pix da parcela: o MESMO valor e codigo do botao "Quero o Pix" (queroPix), com encargos quando houver.
async function pixDaParcela(companyId, parcelaId) {
  const inst = await collectionNotice.loadInstallment(db, companyId, parcelaId);
  if (!inst) return null;
  const aviso = await collectionNotice.composeNotice({ companyId, template: 'lembrete', row: inst });
  const codigo = (aviso && aviso.pix_copia_cola) || null;
  const valor = aviso && aviso.total_due > 0 ? aviso.total_due : (aviso ? aviso.remaining : null);
  if (!codigo || !(valor > 0)) return null;
  return { inst, codigo, valor, comEncargos: aviso.remaining != null && valor > aviso.remaining + 0.005 };
}

// ── decisao (passos 5 a 8) ───────────────────────────────────
// Devolve { ignorar: MOTIVO } ou o plano { tipo, ref, ofertaRef, clienteId, anonimo, dados }.
async function decidir({ companyId, msg, texto, conv, cfg, agora, ultimaResposta }) {
  // 5. codigo de QR (E5)
  let porCodigo = null;
  try { porCodigo = await codigoQr.reconhecer({ companyId, texto, msg, conversa: conv }); } catch (_) { porCodigo = null; }
  if (porCodigo && porCodigo.ref && (porCodigo.tipo === 'comprovante' || porCodigo.tipo === 'pix')) {
    return planoPorCodigo({ companyId, conv, cfg, codigo: porCodigo });
  }

  // 6. aceite da oferta do Pix
  let intencao = null; let ofertaRef = null; let viaAceite = false;
  if (G.ehAceite(texto) && ultimaResposta && ultimaResposta.oferta_ref_id
      && agora.getTime() - new Date(ultimaResposta.created_at).getTime() <= OFERTA_MIN * MIN) {
    intencao = 'pix'; ofertaRef = ultimaResposta.oferta_ref_id; viaAceite = true;
  }
  // 7. palavras
  if (!intencao) {
    const r = G.reconhecer(texto);
    intencao = r.intencao;
    // 8. nao reconheceu
    if (!intencao) return { ignorar: `NAO_RECONHECEU_${r.motivo}` };
  }
  if (!cfg[intencao]) return { ignorar: 'OPCAO_DESLIGADA' };

  if (intencao === 'horario') {
    const loja = await dadosDaLoja(companyId);
    const textoHorario = G.textoHorario({ loja: loja.nome, horarios: loja.horarios, endereco: loja.endereco });
    if (!textoHorario) return { ignorar: 'SEM_HORARIO' };
    return { tipo: 'horario', dados: { texto: textoHorario } };
  }

  // parcelas, pix e comprovante so para quem o telefone identifica
  const cli = await clientePorTelefone(companyId, conv.external_id);
  if (!cli.ok) return { ignorar: cli.motivo };

  if (intencao === 'comprovante') {
    const v = await ultimaVenda(companyId, cli.id, agora);
    if (!v) return { ignorar: 'SEM_VENDA' };
    return { tipo: 'comprovante', ref: v.id, clienteId: cli.id, anonimo: false };
  }

  const parcelas = await parcelasEmAberto(companyId, cli.id);
  if (!parcelas.length) return { ignorar: 'SEM_PARCELA' };

  if (intencao === 'parcelas') {
    const oferecePix = cfg.pix && await temPix(companyId);
    const loja = await dadosDaLoja(companyId);
    return {
      tipo: 'parcelas', clienteId: cli.id, ofertaRef: oferecePix ? parcelas[0].id : null,
      dados: { texto: G.textoParcelas({ nome: cli.nome, loja: loja.nome, parcelas, hoje: R.hojeBRT(agora), oferecePix }) },
    };
  }

  // pix: a mais antiga, ou a que a Aura ofereceu (se ainda esta em aberto)
  const alvo = ofertaRef ? parcelas.find((p) => p.id === ofertaRef) : parcelas[0];
  if (!alvo) return { ignorar: 'OFERTA_SEM_PARCELA' };
  return { tipo: 'pix', ref: alvo.id, clienteId: cli.id, viaAceite };
}

async function planoPorCodigo({ companyId, conv, cfg, codigo }) {
  if (!UUID_RE.test(String(codigo.ref))) return { ignorar: 'CODIGO_REF_INVALIDA' };
  if (codigo.tipo === 'comprovante') {
    if (!cfg.comprovante) return { ignorar: 'OPCAO_DESLIGADA' };
    const { rows } = await db.query(
      `-- waaura:codigo-venda
       SELECT id FROM sales WHERE id = $1 AND company_id = $2 AND COALESCE(status, 'completed') <> 'cancelled' AND hidden_at IS NULL`,
      [codigo.ref, companyId]
    );
    if (!rows.length) return { ignorar: 'CODIGO_SEM_VENDA' };
    // Quem manda o codigo tem o papel: a imagem sai sem nome e sem crediario.
    return { tipo: 'comprovante', ref: rows[0].id, clienteId: null, anonimo: true };
  }
  if (!cfg.pix) return { ignorar: 'OPCAO_DESLIGADA' };
  const { rows } = await db.query(
    `-- waaura:codigo-parcela
     SELECT ci.id, ci.customer_id, cu.phone FROM credit_installments ci
       JOIN customers cu ON cu.id = ci.customer_id AND cu.company_id = ci.company_id
      WHERE ci.id = $1 AND ci.company_id = $2 AND cu.is_active = true`,
    [codigo.ref, companyId]
  );
  if (!rows.length) return { ignorar: 'CODIGO_SEM_PARCELA' };
  const a = R.chaveFone(rows[0].phone); const b = R.chaveFone(conv.external_id);
  if (!a || a !== b) return { ignorar: 'TELEFONE_DIFERENTE' };
  const aberta = (await parcelasEmAberto(companyId, rows[0].customer_id)).find((p) => p.id === rows[0].id);
  if (!aberta) return { ignorar: 'PARCELA_PAGA' };
  return { tipo: 'pix', ref: aberta.id, clienteId: rows[0].customer_id };
}

// ── entrada ──────────────────────────────────────────────────
/**
 * Trata uma mensagem recebida. Nunca lanca. Devolve { resultado, motivo? } (os testes leem; o webhook ignora).
 * resultado: IGNORADA (nao roda/nao respondeu) | RESPONDEU | RECUSADA | FALHOU | DUPLICADA | ERRO
 */
async function tratar({ companyId, msg, conversationId, agora = new Date() }) {
  // E10: trava desligada = sai no comeco, sem ler nem gravar nada; a conversa segue "Para responder"
  if (!trava.ligada()) return { resultado: 'IGNORADA', motivo: trava.MOTIVO };
  try {
    return await tratarInterno({ companyId, msg, conversationId, agora });
  } catch (e) {
    console.error('[waRespostasAura] erro:', e && e.code || '', e && e.message);
    return { resultado: 'ERRO', motivo: e && e.code ? String(e.code) : 'EXCECAO' };
  }
}

async function tratarInterno({ companyId, msg, conversationId, agora }) {
  const texto = msg && msg.type === 'text' && msg.text && typeof msg.text.body === 'string' ? msg.text.body : null;
  if (!texto || !msg.id || !conversationId) return { resultado: 'IGNORADA', motivo: 'NAO_TEXTO' };

  const cfg = await lerConfig(companyId);
  if (!OPCOES.some((k) => cfg[k])) return { resultado: 'IGNORADA', motivo: 'DESLIGADA' };

  const quando = dataDaMeta(msg.timestamp, agora);
  if (agora.getTime() - quando.getTime() > IDADE_MAX_MIN * MIN) return { resultado: 'IGNORADA', motivo: 'MENSAGEM_ANTIGA' };

  const sem = await motivoSemRespostas(companyId, agora);
  if (sem) return { resultado: 'IGNORADA', motivo: sem };
  if (await precisaReconectar(companyId)) return { resultado: 'IGNORADA', motivo: 'PRECISA_RECONECTAR' };

  const { rows: [conv0] } = await db.query(
    `-- waaura:conversa
     SELECT id, external_id, status FROM hub_conversations WHERE id = $1 AND company_id = $2 AND channel = 'whatsapp'`,
    [conversationId, companyId]
  );
  if (!conv0) return { resultado: 'IGNORADA', motivo: 'SEM_CONVERSA' };
  if (conv0.status === 'resolvida') return { resultado: 'IGNORADA', motivo: 'RESOLVIDA' };
  if (await contatoBloqueado(companyId, conv0.external_id)) return { resultado: 'IGNORADA', motivo: 'OPT_OUT' };

  // ── Antes da trava: a decisao (le o banco pelo pool) e a folga. Nada disso segura um client em transacao:
  // o webhook dispara sem await e uma rajada nao pode esgotar o pool. ──
  const { rows: [conv] } = await db.query(
    `-- waaura:conversa-decisao
     SELECT id, external_id, status, last_inbound_at, aguardando_resposta_desde FROM hub_conversations WHERE id = $1`,
    [conversationId]
  );
  const ultimaDe = async (runner) => (await runner.query(
    `-- waaura:ultima-resposta
     SELECT id, oferta_ref_id, created_at FROM wa_respostas_aura
      WHERE conversation_id = $1 AND tipo IS NOT NULL AND resultado IN ('processando', 'respondeu')
      ORDER BY created_at DESC LIMIT 1`,
    [conversationId]
  )).rows[0] || null;
  let plano = null; let motivo = null;
  const ultimaAntes = await ultimaDe(db);
  if (await waRespostas.recusaSincrona(companyId, { agora, extra: 1 })) {
    motivo = 'SEM_FOLGA';
  } else {
    const r = await decidir({ companyId, msg, texto, conv, cfg, agora, ultimaResposta: ultimaAntes });
    if (r.ignorar) motivo = r.ignorar; else plano = { ...r, aceiteDe: r.viaAceite ? (ultimaAntes && ultimaAntes.id) : null };
  }

  // ── Fase A: so claim, 10 min, limite do dia, repetida e a releitura da oferta, tudo no client, sob a trava ──
  const client = await db.connect();
  let respostaId = null;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '15s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`wa_resposta_aura:${conversationId}`]);

    // 1. idempotencia
    const claim = await client.query(
      `-- waaura:claim
       INSERT INTO wa_respostas_aura (company_id, conversation_id, message_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (company_id, message_id) DO NOTHING
       RETURNING id`,
      [companyId, conversationId, msg.id]
    );
    if (!claim.rows.length) { await client.query('COMMIT'); return { resultado: 'DUPLICADA' }; }
    respostaId = claim.rows[0].id;

    if (plano) {
      // 2. a lojista falou ha menos de 10 min
      if (await lojistaFalouRecente(conversationId, agora, client)) { motivo = 'LOJISTA_FALOU'; plano = null; }
    }
    if (plano) {
      // 3. cinco respostas hoje
      const inicio = new Date(`${R.hojeBRT(agora)}T00:00:00-03:00`).toISOString();
      const { rows: [n] } = await client.query(
        `-- waaura:conta-dia
         SELECT COUNT(*)::int AS n FROM wa_respostas_aura
          WHERE conversation_id = $1 AND tipo IS NOT NULL AND resultado IN ('processando', 'respondeu')
            AND created_at >= $2::timestamptz`,
        [conversationId, inicio]
      );
      if (n.n >= LIMITE_POR_DIA) { motivo = 'LIMITE_DIA'; plano = null; }
    }
    if (plano && plano.aceiteDe) {
      // o aceite vale para a ultima oferta que o decidir viu: se outra resposta entrou no meio, ignora
      const agoraUltima = await ultimaDe(client);
      if (!agoraUltima || agoraUltima.id !== plano.aceiteDe) { motivo = 'OFERTA_MUDOU'; plano = null; }
    }
    // a mesma coisa nao se responde duas vezes seguidas (duas mensagens em 1 s, ou a cliente repetindo)
    if (plano) {
      const corte = new Date(agora.getTime() - REPETICAO_MIN * MIN).toISOString();
      const { rows: rep } = await client.query(
        `-- waaura:repetida
         SELECT 1 FROM wa_respostas_aura
          WHERE conversation_id = $1 AND tipo = $2 AND resultado IN ('processando', 'respondeu')
            AND created_at > $3::timestamptz AND ($2 <> 'pix' OR ref_id = $4::uuid) LIMIT 1`,
        [conversationId, plano.tipo, corte, plano.tipo === 'pix' ? plano.ref : null]
      );
      if (rep.length) { motivo = 'REPETIDA'; plano = null; }
    }

    if (plano) {
      await client.query(
        `-- waaura:decidiu
         UPDATE wa_respostas_aura SET tipo = $2, ref_id = $3, oferta_ref_id = $4, cliente_id = $5, aguardando_antes = $6, updated_at = NOW()
          WHERE id = $1`,
        [respostaId, plano.tipo, plano.ref || null, plano.ofertaRef || null, plano.clienteId || null, conv.aguardando_resposta_desde || null]
      );
    } else {
      await client.query(
        `-- waaura:ignorou
         UPDATE wa_respostas_aura SET resultado = 'ignorada', motivo = $2, updated_at = NOW() WHERE id = $1`,
        [respostaId, motivo]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* conexao ja caiu */ }
    throw e;
  } finally {
    client.release();
  }
  if (!plano) return { resultado: 'IGNORADA', motivo };

  // ── Fase B: monta, marca, envia ──
  return enviar({ companyId, msg, conv, plano, respostaId, quando, agora });
}

// ── envio ────────────────────────────────────────────────────
async function marcarRespondeu(respostaId, conv, quando) {
  await db.query(`-- waaura:respondeu
       UPDATE wa_respostas_aura SET resultado = 'respondeu', updated_at = NOW() WHERE id = $1`, [respostaId]);
  // A conversa sai de "Para responder": so se nao chegou mensagem mais nova que esta.
  await db.query(
    `-- waaura:limpa-aguardando
     UPDATE hub_conversations SET aguardando_resposta_desde = NULL, updated_at = NOW()
      WHERE id = $1 AND last_inbound_at <= $2::timestamptz`,
    [conv.id, quando.toISOString()]
  );
}

async function restaurarAguardando(conversationId, antes) {
  if (!antes) return;
  await db.query(
    `-- waaura:restaura-aguardando
     UPDATE hub_conversations
        SET aguardando_resposta_desde = COALESCE(aguardando_resposta_desde, $2::timestamptz), updated_at = NOW()
      WHERE id = $1
        AND (ultima_mensagem_humana_em IS NULL OR last_inbound_at IS NULL OR ultima_mensagem_humana_em < last_inbound_at)`,
    [conversationId, antes]
  );
}

async function encerrar(respostaId, conv, antes, resultado, motivo) {
  await db.query(
    `-- waaura:encerra
       UPDATE wa_respostas_aura SET resultado = $2, motivo = $3, updated_at = NOW() WHERE id = $1`,
    [respostaId, resultado, motivo ? String(motivo).slice(0, 120) : null]
  );
  await restaurarAguardando(conv.id, antes);
}

async function enfileirar({ companyId, conv, texto, respostaId, msgId, sufixo }) {
  const enq = await waOutbox.enqueueHub({
    companyId, conversationId: conv.id, toPhone: conv.external_id, textBody: texto,
    sourceType: SOURCE, sourceId: respostaId, dedupeKey: `resp-aura:${msgId}:${sufixo}`, lastInboundAt: conv.last_inbound_at,
  });
  // Parada esperando janela/template: a Aura nunca fala fora da janela. Nao fica na fila.
  if (enq.held && enq.id) {
    await db.query(`UPDATE wa_outbox SET status = 'skipped', skip_reason = 'JANELA_FECHADA', updated_at = NOW() WHERE id = $1`, [enq.id]);
  }
  if (enq.reason === 'DUPLICADO') return { ok: true, duplicado: true };
  return { ok: !!enq.queued, motivo: enq.reason || (enq.held ? 'JANELA_FECHADA' : null) };
}

async function enviar({ companyId, msg, conv, plano, respostaId, quando, agora }) {
  const antes = conv.aguardando_resposta_desde || null;
  try {
    // Fresco: o texto e a imagem saem para a janela e o telefone de agora.
    const { rows: [fresca] } = await db.query(
      `-- waaura:conversa-envio
       SELECT id, external_id, last_inbound_at FROM hub_conversations WHERE id = $1`, [conv.id]);
    const c = { ...conv, ...fresca };

    if (plano.tipo === 'parcelas' || plano.tipo === 'horario') {
      await marcarRespondeu(respostaId, c, quando);
      const r = await enfileirar({ companyId, conv: c, texto: plano.dados.texto, respostaId, msgId: msg.id, sufixo: 'a' });
      if (!r.ok) { await encerrar(respostaId, c, antes, 'recusada', r.motivo); return { resultado: 'RECUSADA', motivo: r.motivo }; }
      return { resultado: 'RESPONDEU', tipo: plano.tipo };
    }

    if (plano.tipo === 'pix') {
      const pix = await pixDaParcela(companyId, plano.ref);
      if (!pix) { await encerrar(respostaId, c, antes, 'ignorada', 'SEM_PIX'); return { resultado: 'IGNORADA', motivo: 'SEM_PIX' }; }
      await marcarRespondeu(respostaId, c, quando);
      const a = await enfileirar({
        companyId, conv: c, respostaId, msgId: msg.id, sufixo: 'a',
        texto: G.textoPix({ numero: pix.inst.installment_number, total: pix.inst.total_installments, valor: pix.valor, comEncargos: pix.comEncargos, codigo: pix.codigo }),
      });
      if (!a.ok) { await encerrar(respostaId, c, antes, 'recusada', a.motivo); return { resultado: 'RECUSADA', motivo: a.motivo }; }
      return { resultado: 'RESPONDEU', tipo: 'pix' };
    }

    // comprovante: imagem direto pela Meta
    const venda = await dadosDaVenda(companyId, plano.ref, { anonimo: plano.anonimo });
    if (!venda) { await encerrar(respostaId, c, antes, 'ignorada', 'SEM_VENDA'); return { resultado: 'IGNORADA', motivo: 'SEM_VENDA' }; }
    const loja = await dadosDaLoja(companyId);
    const img = await comprovante.gerar({ loja: loja.nome, ...venda });
    const legenda = G.legendaComprovante({ quando: venda.quando, loja: loja.nome });
    await marcarRespondeu(respostaId, c, quando);
    try {
      await enviarImagem({ companyId, conv: c, buffer: img.buffer, legenda, respostaId, agora: new Date() });
    } catch (e) {
      await encerrar(respostaId, c, antes, e && e.code === 'LIMITE_RESPOSTAS' ? 'recusada' : 'falhou', e && (e.code || e.message));
      return { resultado: e && e.code === 'LIMITE_RESPOSTAS' ? 'RECUSADA' : 'FALHOU', motivo: e && e.code ? String(e.code) : 'ERRO' };
    }
    return { resultado: 'RESPONDEU', tipo: 'comprovante' };
  } catch (e) {
    console.error('[waRespostasAura] envio falhou:', e && e.code || '', e && e.message);
    try { await encerrar(respostaId, conv, antes, 'falhou', e && (e.code || e.message)); } catch (_) { /* melhor esforco */ }
    return { resultado: 'FALHOU', motivo: e && e.code ? String(e.code) : 'ERRO' };
  }
}

async function enviarImagem({ companyId, conv, buffer, legenda, respostaId, agora }) {
  // E10: defesa extra, a imagem do comprovante nunca sai com a trava desligada
  if (!trava.ligada()) throw Object.assign(new Error('Respostas da Aura desligadas.'), { code: trava.MOTIVO });
  // janela de 24 h, telefone recusado, pausa, credenciais e folga nas 980 (as mesmas guardas da conversa)
  const { creds, phone } = await envio.prepararEnvio(companyId, conv.id);
  // reconfere os 10 min na hora de falar com a Meta
  if (await lojistaFalouRecente(conv.id, agora)) throw Object.assign(new Error('A lojista falou nesta conversa.'), { code: 'HUMANO_RESPONDEU' });
  const mediaId = await midia.subirParaMeta(creds, buffer, 'image/png');
  const resp = await waRespostas.comVaga({ companyId }, () => wa.graphPost(`/${creds.phoneNumberId}/messages`, creds.accessToken, {
    messaging_product: 'whatsapp', to: phone, type: 'image', image: { id: mediaId, caption: legenda },
  }));
  const wamid = envio.wamidDe(resp);
  // O wamid entra em hub_messages JA: e o que faz o eco do proprio envio nao virar "a lojista falou".
  const key = await midia.guardar({ companyId, conversationId: conv.id, buffer, mime: 'image/png' }).catch(() => null);
  try {
    await db.query(
      `-- waaura:grava-imagem
       INSERT INTO hub_messages (company_id, conversation_id, channel, direction, author, external_message_id, content, metadata)
       VALUES ($1, $2, 'whatsapp', 'outbound', 'aurinha', $3, $4, $5)
       ON CONFLICT (company_id, channel, external_message_id) WHERE external_message_id IS NOT NULL DO NOTHING`,
      [companyId, conv.id, wamid, legenda, JSON.stringify({
        resposta_aura: true, resposta_aura_tipo: 'comprovante', source_type: SOURCE, resposta_id: respostaId, tipo: 'comprovante',
        media: { kind: 'image', mime: 'image/png', key, bytes: buffer.length },
      })]
    );
    await db.query(`UPDATE hub_conversations SET last_message_at = NOW(), updated_at = NOW() WHERE id = $1`, [conv.id]);
  } catch (e) {
    console.error('[waRespostasAura] imagem enviada, thread nao gravada:', e && e.message);
  }
}

// ── ganchos do despacho da fila (waOutbox.processBatch / markRow) ──
/**
 * Antes de mandar uma resposta da Aura que esperou na fila: motivo para NAO mandar, ou null.
 * Reconfere os 10 min (a lojista pode ter falado depois do enqueue), opt-out e conversa resolvida; a janela de 24 h
 * o despacho ja confere para todo texto do hub.
 */
async function motivoDeNaoEnviar({ row, hubConv, contact, agora = new Date() }) {
  if (!trava.ligada()) return trava.MOTIVO;
  if (contact && contact.opted_out_at) return 'OPT_OUT';
  if (hubConv && hubConv.status === 'resolvida') return 'CONVERSA_NAO_IA';
  if (row.hub_conversation_id && await lojistaFalouRecente(row.hub_conversation_id, agora)) return 'HUMANO_RESPONDEU';
  return null;
}

/** metadata extra da linha que o despacho grava em hub_messages. */
async function metadadosDoEnvio(row) {
  const base = { resposta_aura: true };
  try {
    if (row.source_id && UUID_RE.test(String(row.source_id))) {
      const { rows } = await db.query(`-- waaura:tipo
       SELECT tipo FROM wa_respostas_aura WHERE id = $1`, [row.source_id]);
      if (rows[0] && rows[0].tipo) { base.resposta_aura_tipo = rows[0].tipo; base.tipo = rows[0].tipo; }
    }
  } catch (_) { /* so o marcador */ }
  return base;
}

/**
 * Uma linha da fila nao saiu (pulada ou falhou de vez). Se era resposta da Aura, a resposta vira "recusada" e a conversa
 * volta para "Para responder". Chamado por markRow; barato para as outras linhas (uma leitura por chave primaria).
 */
async function aoNaoSair(outboxId) {
  try {
    const { rows } = await db.query(
      `-- waaura:nao-saiu
       SELECT source_id, skip_reason, last_error FROM wa_outbox WHERE id = $1 AND source_type = $2`,
      [outboxId, SOURCE]
    );
    if (!rows.length || !UUID_RE.test(String(rows[0].source_id))) return;
    const r = await db.query(
      `-- waaura:recusada
       UPDATE wa_respostas_aura SET resultado = 'recusada', motivo = $2, updated_at = NOW()
        WHERE id = $1 AND resultado IN ('processando', 'respondeu')
        RETURNING conversation_id, aguardando_antes`,
      [rows[0].source_id, String(rows[0].skip_reason || rows[0].last_error || 'NAO_ENVIADA').slice(0, 120)]
    );
    if (r.rows.length) await restaurarAguardando(r.rows[0].conversation_id, r.rows[0].aguardando_antes);
  } catch (e) {
    if (!schemaMissing(e)) console.error('[waRespostasAura] aoNaoSair:', e && e.message);
  }
}

module.exports = {
  SOURCE, OPCOES, ESPERA_LOJISTA_MIN, LIMITE_POR_DIA, IDADE_MAX_MIN, OFERTA_MIN, REPETICAO_MIN, VENDA_DIAS,
  ErroRespostas, lerConfig, estado, salvar, exigirRespostas, motivoSemRespostas,
  trava, tratar, enviarImagem, lojistaFalouRecente, motivoDeNaoEnviar, metadadosDoEnvio, aoNaoSair,
  clientePorTelefone, parcelasEmAberto, ultimaVenda, dadosDaVenda, pixDaParcela, dadosDaLoja,
};
