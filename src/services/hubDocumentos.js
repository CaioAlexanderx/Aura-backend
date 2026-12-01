// ============================================================
// AURA. — hubDocumentos.js (E6, 29/11/2026)
//
// A gaveta da conversa aberta do WhatsApp manda tres DOCUMENTOS em imagem: comprovante da compra, carne (parcelas
// em aberto) e vale-troca (QR). So com a conversa ligada a uma cliente do cadastro (hub_conversations.customer_id,
// o "E ela" — nunca o telefone) e so com a venda da LOJA e da CLIENTE ligada: id de outra loja ou de outra cliente
// e 404, igual a inexistente. Multi-CNPJ: tudo por company_id da conversa.
//
//   listar(companyId, conversationId)  -> { cliente, vendas[<=10, 180 dias], carne }   (so le)
//   enviar({ ..., tipo, dados })       -> mesma esteira da conversa aberta: prepararEnvio (janela, pausa, telefone
//                                         recusado, credenciais, freio 980) ANTES de gerar ou gravar qualquer coisa;
//                                         1 resposta do mes por documento (comVaga); thread com a imagem e a legenda;
//                                         quem mandou fica com a conversa (gravarNaThread -> marcarRespostaHumana).
//
// Sem CPF, sem endereco, sem nome da cliente nas imagens; carne sem Pix. Recusa = nada gravado e nada enviado.
// 42P01/42703 em tudo que toca tabela opcional (regra n 1 do CLAUDE.md).
// ============================================================
'use strict';

const db = require('../config/database');
const wa = require('./whatsapp');
const waRespostas = require('./waRespostas');
const envio = require('./hubWhatsappEnvio');
const midia = require('./hubWhatsappMidia');
const aura = require('./waRespostasAura');
const comprovante = require('./waComprovanteImagem');
const carneImagem = require('./waCarneImagem');
const valeImagem = require('./waValeTrocaImagem');
const R = require('./waFilaRegras');
const { nomeNaFrase } = require('../utils/nomeDaLoja');
const G = require('./waRespostasAuraRegras');
const datas = require('../utils/valeTrocaDatas');

const TIPOS = ['comprovante', 'carne', 'vale_troca'];
const DIAS_VENDAS = 180;
const MAX_VENDAS = 10;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEM_CLIENTE = 'Ligue a conversa a uma cliente para mandar comprovante, carnê ou vale-troca.';
const SEM_PARCELAS = 'Nenhuma parcela em aberto';

function isMissingSchema(e) { return e && (e.code === '42P01' || e.code === '42703'); }

// ── Conversa, cliente, loja ──────────────────────────────────
async function conversa(companyId, conversationId) {
  if (!UUID_RE.test(String(conversationId || ''))) return null;
  const { rows } = await db.query(
    `-- hubdoc:conv
     SELECT id, channel, customer_id FROM hub_conversations WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [conversationId, companyId]
  );
  return rows[0] || null;
}

/** O cadastro ligado a conversa, se existir NESTA loja e estiver ativo. Apagada ou inativa = null. */
async function clienteLigado(companyId, conv) {
  if (!conv || !conv.customer_id) return null;
  const { rows } = await db.query(
    `-- hubdoc:cliente
     SELECT id FROM customers WHERE id = $1 AND company_id = $2 AND COALESCE(is_active, true) = true LIMIT 1`,
    [conv.customer_id, companyId]
  );
  return rows[0] ? rows[0].id : null;
}

async function configDaLoja(companyId) {
  const { rows } = await db.query(`-- hubdoc:config
     SELECT pdv_settings FROM companies WHERE id = $1 LIMIT 1`, [companyId]);
  let cfg = rows[0] && rows[0].pdv_settings;
  if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg); } catch (_) { cfg = null; } }
  return cfg && typeof cfg === 'object' ? cfg : {};
}

// ── Vendas da cliente ────────────────────────────────────────
const SQL_VENDAS = `
  FROM sales s
 WHERE s.company_id = $1 AND s.customer_id = $2
   AND COALESCE(s.status, 'completed') <> 'cancelled' AND s.hidden_at IS NULL
   AND s.created_at >= NOW() - ($3::int * INTERVAL '1 day')`;

async function vendaDaCliente(companyId, customerId, saleId) {
  if (!UUID_RE.test(String(saleId || ''))) return null;
  const { rows } = await db.query(
    `-- hubdoc:venda
     SELECT s.id, s.created_at, s.total_amount ${SQL_VENDAS} AND s.id = $4 LIMIT 1`,
    [companyId, customerId, DIAS_VENDAS, saleId]
  );
  return rows[0] || null;
}

function resumoDaVenda(nomes, n) {
  const itens = `${n} ${n === 1 ? 'item' : 'itens'}`;
  const lista = nomes.filter(Boolean).slice(0, 2).join(', ');
  const mais = n - Math.min(nomes.filter(Boolean).length, 2);
  const txt = lista ? `${itens}: ${lista}${mais > 0 ? ` e mais ${mais}` : ''}` : itens;
  return txt.length > 90 ? `${txt.slice(0, 87)}...` : txt;
}

async function listarVendas(companyId, customerId, config) {
  const { rows } = await db.query(
    `-- hubdoc:vendas
     SELECT s.id, s.created_at, s.total_amount,
            (SELECT COUNT(*)::int FROM sale_items si WHERE si.sale_id = s.id) AS n_itens,
            (SELECT array_agg(nome) FROM (
               SELECT COALESCE(p.name, si.product_name_snapshot, 'Item') AS nome
                 FROM sale_items si LEFT JOIN products p ON p.id = si.product_id
                WHERE si.sale_id = s.id ORDER BY 1 LIMIT 2) x) AS nomes
     ${SQL_VENDAS}
     ORDER BY s.created_at DESC, s.id DESC LIMIT ${MAX_VENDAS}`,
    [companyId, customerId, DIAS_VENDAS]
  );
  const agora = new Date();
  return rows.map((v) => ({
    id: v.id,
    quando: new Date(v.created_at).toISOString(),
    total: Number(v.total_amount) || 0,
    resumo: resumoDaVenda(v.nomes || [], Number(v.n_itens) || 0),
    vale: (() => {
      const x = datas.valeDaVenda({ vendaEm: v.created_at, config, hoje: agora });
      return { disponivel: x.disponivel, motivo: x.motivo, ate: x.ate, codigo: x.codigo };
    })(),
  }));
}

// ── Carne ────────────────────────────────────────────────────
async function parcelas(companyId, customerId) {
  const rows = await aura.parcelasEmAberto(companyId, customerId);
  return rows.map((p) => ({
    numero: Number(p.installment_number), total: Number(p.total_installments), vencimento: String(p.due_iso).slice(0, 10), valor: Number(p.saldo),
  }));
}

function resumoDoCarne(lista) {
  const total = lista.reduce((a, p) => a + p.valor, 0);
  return {
    disponivel: lista.length > 0, motivo: lista.length ? null : SEM_PARCELAS,
    abertas: lista.length, total: Math.round(total * 100) / 100,
  };
}

// ── GET /documentos ──────────────────────────────────────────
async function listar(companyId, conversationId) {
  const conv = await conversa(companyId, conversationId);
  if (!conv) throw envio.erro('CONVERSA_NAO_ENCONTRADA', 'Conversa não encontrada', 404);
  const cliente = conv.channel === 'whatsapp' ? await clienteLigado(companyId, conv) : null;
  if (!cliente) {
    return { cliente: false, vendas: [], carne: { disponivel: false, motivo: SEM_CLIENTE, abertas: 0, total: 0 } };
  }
  const config = await configDaLoja(companyId);
  const [vendas, lista] = await Promise.all([listarVendas(companyId, cliente, config), parcelas(companyId, cliente)]);
  return { cliente: true, vendas, carne: resumoDoCarne(lista) };
}

// ── POST /send (comprovante | carne | vale_troca) ────────────
async function montarDocumento(tipo, { companyId, customerId, dados, lojaNome }) {
  if (tipo === 'carne') {
    const lista = await parcelas(companyId, customerId);
    if (!lista.length) throw envio.erro('SEM_PARCELAS', SEM_PARCELAS, 422);
    const img = await carneImagem.gerar({ loja: lojaNome, quando: new Date(), parcelas: lista });
    return { buffer: img.buffer, legenda: `Suas parcelas em aberto na ${nomeNaFrase(lojaNome)}.`, metadata: { tipo: 'carne', parcelas: lista.length } };
  }
  const venda = await vendaDaCliente(companyId, customerId, dados.sale_id);
  if (!venda) throw envio.erro('VENDA_NAO_ENCONTRADA', 'Venda não encontrada', 404);
  const quandoCurto = R.dataCurta(R.dataBRT(venda.created_at) || '');
  if (tipo === 'comprovante') {
    const dv = await aura.dadosDaVenda(companyId, venda.id);
    if (!dv) throw envio.erro('VENDA_NAO_ENCONTRADA', 'Venda não encontrada', 404);
    const img = await comprovante.gerar({ loja: lojaNome, ...dv });
    return {
      buffer: img.buffer, legenda: G.legendaComprovante({ quando: venda.created_at, loja: lojaNome }),
      metadata: { tipo: 'comprovante', sale_id: venda.id },
    };
  }
  // vale_troca
  const vale = datas.valeDaVenda({ vendaEm: venda.created_at, config: await configDaLoja(companyId) });
  if (!vale.disponivel) throw envio.erro('VALE_INDISPONIVEL', vale.motivo, 422);
  const img = await valeImagem.gerar({ loja: lojaNome, saleId: venda.id, vendaEm: venda.created_at, ate: vale.ate });
  return {
    buffer: img.buffer,
    legenda: `Vale-troca da sua compra de ${quandoCurto} na ${nomeNaFrase(lojaNome)}: troque até ${datas.formatarDiaCurto(vale.ate)}.`,
    metadata: { tipo: 'vale_troca', sale_id: venda.id },
  };
}

/**
 * Devolve { ok, wamid, respostas }. Joga Error com .code/.status (a rota responde): janela fechada, pausa, telefone
 * recusado, sem credenciais, freio 980 (409 LIMITE_RESPOSTAS), sem cliente (422), venda de outra cliente (404),
 * vale desligado/vencido (422), sem parcelas (422).
 */
async function enviar({ companyId, conversationId, userId, tipo, dados = {} }) {
  if (!TIPOS.includes(tipo)) throw envio.erro('TIPO_INVALIDO', `tipo inválido (${TIPOS.join(', ')})`, 400);
  // As mesmas guardas da conversa aberta, ANTES de qualquer leitura da venda ou gravacao: recusa = nada gravado.
  const { creds, phone } = await envio.prepararEnvio(companyId, conversationId);
  const conv = await conversa(companyId, conversationId);
  const customerId = await clienteLigado(companyId, conv);
  if (!customerId) throw envio.erro('SEM_CLIENTE', SEM_CLIENTE, 422);
  const loja = await aura.dadosDaLoja(companyId);
  const doc = await montarDocumento(tipo, { companyId, customerId, dados, lojaNome: loja.nome });

  const mediaId = await midia.subirParaMeta(creds, doc.buffer, 'image/png');
  // Contador de respostas: a vaga e reservada ANTES da Meta; sem vaga, 409 LIMITE_RESPOSTAS e nada sai.
  const resp = await waRespostas.comVaga({ companyId }, () => wa.graphPost(`/${creds.phoneNumberId}/messages`, creds.accessToken, {
    messaging_product: 'whatsapp', to: phone, type: 'image', image: { id: mediaId, caption: doc.legenda },
  }));
  const wamid = envio.wamidDe(resp);
  const key = await midia.guardar({ companyId, conversationId, buffer: doc.buffer, mime: 'image/png' }).catch(() => null);
  await envio.gravarNaThread({
    companyId, conversationId, userId, wamid, content: doc.legenda,
    metadata: { ...doc.metadata, media: { kind: 'image', mime: 'image/png', key, bytes: doc.buffer.length, media_id: mediaId } },
  });
  return { ok: true, wamid, respostas: await waRespostas.resumo(companyId) };
}

module.exports = { TIPOS, listar, enviar, SEM_CLIENTE, SEM_PARCELAS, DIAS_VENDAS, MAX_VENDAS, isMissingSchema };
