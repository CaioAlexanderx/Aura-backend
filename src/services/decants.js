// ============================================================
// AURA. — Decants (Perfumaria fase 3, migration 519, 18/12/2026)
//
// NAO LIBERAR ANTES DE 01/01/2027 (parecer da Celia, item 6: ate 31/12/2026
// a Receita trata o fracionamento como industria). Por isso ha DOIS freios
// alem do aceite: a chave pdv_settings.decants AUSENTE = DESLIGADO
// (diferente de kits) e o servidor recusa ligar e fracionar antes de
// LIBERADO_EM (horario de Brasilia).
//
// O QUE E (parecer, itens 1 e 2):
//   - decant = um produto da loja (preco digitado pela lojista, unidade UN,
//     SEM codigo de barras: na nota vai "SEM GTIN") ligado ao frasco de
//     origem (produto ou apresentacao) e aos ml. NCM, CEST, origem, perfil
//     fiscal e "imposto ja pago" sao COPIADOS do frasco ao salvar.
//   - frasco aberto (decant_frascos) = 1 unidade que saiu do estoque da
//     apresentacao, de UM lote. Lote e validade sao obrigatorios: o decant
//     herda os dois (RDC 108, 5.4). Lote vencido nao abre (RDC 108, 7.4).
//   - FRACIONAR NO ATO DA VENDA (parecer 1.6; CP 1.380/2026 art. 48): a
//     venda do decant tira os ml de um frasco aberto e grava o
//     fracionamento. O decant nao tem estoque proprio: "da para fazer N" =
//     soma de floor(ml que resta / ml do decant) dos frascos no prazo.
//   - UM FRASCO POR DECANT: cada unidade sai inteira de um frasco (um lote).
//     Ordem: validade mais proxima, depois o aberto primeiro (FEFO).
//   - custo do decant = custo do frasco / ml aproveitaveis (ml_total - perda
//     prevista) x ml + custo da embalagem (o frasco vazio e insumo: sai do
//     estoque e entra no custo, nunca na nota).
//   - registro (decant_fracionamentos) sem rota de apagar.
//
// Preco e SEMPRE da lojista: nada aqui sugere preco.
// Nenhum gatilho em products/product_variants (regra da 502).
// ============================================================
'use strict';

const { hojeNoBrasil } = require('./modoDaLoja');
const lotes = require('./lotes');
const { rotuloDaVariante } = require('./nomeDaCor');
const { getVisibleModules } = require('./modules');

const CHAVE = 'decants';
const MODULO = 'decants';
const LIBERADO_EM = '2027-01-01';
const ML_MAX = 1000;
const VALOR_MAXIMO = 99999999.99;
const NOME_MAX = 120;
const OBSERVACAO_MAX = 200;
const MOTIVOS_ENCERRAR = { vazio: 'Acabou', quebrou: 'Quebrou ou derramou', vencido: 'Venceu', outro: 'Outro' };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ehUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const num = (v) => {
  if (v === null || v === undefined || v === '') return 0;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
};

// Relogio trocavel so nos testes (a data de liberacao depende dele).
let relogio = () => new Date();
function _definirRelogio(fn) { relogio = typeof fn === 'function' ? fn : () => new Date(); }
function hoje() { return hojeNoBrasil(relogio()); }
function liberadoEm(data) { return String(data || '') >= LIBERADO_EM; }

// ─── texto do aceite (parecer da Celia, item 1) ───────────────
// Versao nova = a loja aceita de novo. Mudar o texto = mudar a versao.
const ACEITE = Object.freeze({
  versao: '2026-12',
  titulo: 'Antes de fracionar',
  blocos: [
    { tipo: 'p', texto: 'A Aura cuida do estoque e do custo dos seus decants. A permissão para fracionar é da sua loja, com a vigilância sanitária da sua cidade.' },
    { tipo: 'p', texto: 'O que a regra da Anvisa pede hoje (RDC 108/2005):' },
    {
      tipo: 'lista',
      itens: [
        'licença sanitária da loja para fracionar e a comunicação de fracionamento à vigilância;',
        'contrato com o fabricante ou o importador do produto;',
        'área só para o fracionamento;',
        'no frasco entregue ao cliente: o rótulo fornecido pelo fabricante, o lote e a validade do frasco original, a data do fracionamento, e a razão social e o CNPJ da sua loja.',
      ],
    },
    { tipo: 'p', texto: 'Só podem ser fracionados perfumes, sabonetes, sais de banho, xampus e condicionadores, de uso adulto.' },
    { tipo: 'p', texto: 'A Anvisa estuda mudar essa regra. Confira com a vigilância da sua cidade. (Texto de dezembro de 2026.)' },
  ],
  caixa: 'Entendi. A responsabilidade por fracionar é da minha loja.',
  botao: 'Começar',
});

const RODAPE = Object.freeze({
  texto: 'Fracionar pede licença sanitária e contrato com o fabricante ou importador.',
  link: 'Ver o que a regra pede',
});

const LEMBRETE_TESTER = 'Cole a etiqueta "Venda Proibida" no frasco.';

// ─── erros ───────────────────────────────────────────────────
class ErroDoDecant extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.body = { error: message, code, ...(extra || {}) };
  }
}
const erro = (status, code, message, extra) => new ErroDoDecant(status, code, message, extra);

// ─── configuracao ────────────────────────────────────────────
function objeto(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try { const o = JSON.parse(raw); return o && typeof o === 'object' ? o : {}; } catch (_) { return {}; }
  }
  return {};
}

/** Ligado so com `true` gravado. Ausente = DESLIGADO. */
function decantsLigados(pdvSettings) {
  return objeto(pdvSettings)[CHAVE] === true;
}

/** A loja ja mexeu na chave (true ou false)? So entao a venda consulta decants. */
function temAChave(pdvSettings) {
  return Object.prototype.hasOwnProperty.call(objeto(pdvSettings), CHAVE);
}

/**
 * Estado da loja a partir da linha de companies (+ aceite vigente).
 *   { liberado, plano, frente, ligado, aceite_vigente, pode_fracionar, motivo }
 * `motivo` = o primeiro freio que segura (null quando pode).
 */
function avaliarEstado({ plan, module_overrides, segment, pdv_settings, aceiteVigente, dataDeHoje }) {
  const overrides = objeto(module_overrides);
  const plano = getVisibleModules(plan || 'essencial', overrides).includes(MODULO);
  const frente = segment === 'perfumaria' || overrides[MODULO] === true;
  const liberado = liberadoEm(dataDeHoje);
  const ligado = decantsLigados(pdv_settings);
  const vigente = !!aceiteVigente;
  let motivo = null;
  if (!plano) motivo = 'DECANTS_PLANO';
  else if (!frente) motivo = 'DECANTS_SO_PERFUMARIA';
  else if (!liberado) motivo = 'DECANTS_ANTES_DE_2027';
  else if (!vigente) motivo = 'DECANTS_SEM_ACEITE';
  else if (!ligado) motivo = 'DECANTS_DESLIGADO';
  return { liberado, plano, frente, ligado, aceite_vigente: vigente, pode_fracionar: motivo === null, motivo };
}

const MENSAGENS_DO_GATE = {
  DECANTS_PLANO: [403, 'Decants fazem parte do plano Negócio.'],
  DECANTS_SO_PERFUMARIA: [403, 'Decants são da frente Perfumaria.'],
  DECANTS_ANTES_DE_2027: [409, 'Decants ficam disponíveis a partir de 01/01/2027.'],
  DECANTS_SEM_ACEITE: [409, 'Antes de fracionar, o dono da loja precisa ler e aceitar o texto de Decants.'],
  DECANTS_DESLIGADO: [409, 'Decants estão desligados nesta loja. O dono liga em Configurações.'],
};

function erroDoGate(motivo) {
  const [status, msg] = MENSAGENS_DO_GATE[motivo] || [409, 'Decants indisponíveis nesta loja.'];
  return erro(status, motivo, msg);
}

// ─── contas puras ────────────────────────────────────────────
/** ml que o frasco rende (total - perda prevista). */
function mlAproveitavel(frasco) {
  return Math.max(num(frasco.ml_total) - num(frasco.perda_ml), 0);
}

/** Custo de 1 ml aproveitavel do frasco (R$ 420 / 95 ml = 4,4210...). */
function custoPorMl(frasco) {
  const ml = mlAproveitavel(frasco);
  return ml > 0 ? num(frasco.custo) / ml : 0;
}

/** Custo de um decant: ml x custo por ml + embalagem, em centavos. */
function custoDoDecant({ custoMl, ml, custoEmbalagem = 0 }) {
  return r2(num(custoMl) * num(ml) + num(custoEmbalagem));
}

/** (preco - custo) / preco, 4 casas; null sem preco. */
function margem(preco, custo) {
  const p = num(preco);
  if (!(p > 0)) return null;
  return Math.round(((p - num(custo)) / p) * 10000) / 10000;
}

function vencido(frasco, dataDeHoje) {
  return !!frasco.validade && String(frasco.validade) < String(dataDeHoje);
}

const chaveDaOrigem = (productId, variantId) => `${productId}:${variantId || ''}`;

/** Frascos na ordem de uso: validade mais proxima, aberto primeiro, id. */
function ordemDeUso(frascos) {
  const txt = (v) => (v instanceof Date ? v.toISOString() : String(v == null ? '' : v));
  return (frascos || []).slice().sort((a, b) => {
    const va = txt(a.validade); const vb = txt(b.validade);
    if (va !== vb) return va < vb ? -1 : 1;
    const aa = txt(a.aberto_em); const ab = txt(b.aberto_em);
    if (aa !== ab) return aa < ab ? -1 : 1;
    const ia = txt(a.id); const ib = txt(b.id);
    if (ia === ib) return 0;
    return ia < ib ? -1 : 1;
  });
}

/** Quantos decants de `ml` da para fazer com os frascos no prazo. */
function daParaFazer(frascos, ml, dataDeHoje) {
  const m = num(ml);
  if (!(m > 0)) return 0;
  return (frascos || []).reduce((s, f) => {
    if (f.encerrado_em || vencido(f, dataDeHoje)) return s;
    return s + Math.floor((num(f.ml_restante) + 1e-9) / m);
  }, 0);
}

/**
 * Plano da venda: de qual frasco sai cada decant (um frasco por unidade).
 * @param frascos  frascos abertos das origens (com ml_restante, custo...)
 * @param pedidos  [{ idx, config: { product_id, origem_product_id,
 *                  origem_variant_id, ml, custo_embalagem, nome }, quantidade }]
 * @returns { porIdx: Map(idx -> { partes: [{ frasco, quantidade }],
 *            semFrasco, custoUnitario }), falta: { idx, config } | null }
 * Nao muda os frascos recebidos (trabalha numa copia dos ml).
 */
function planejar(frascos, pedidos, dataDeHoje) {
  const restante = new Map();
  const porOrigem = new Map();
  for (const f of ordemDeUso(frascos)) {
    if (f.encerrado_em || vencido(f, dataDeHoje)) continue;
    restante.set(f.id, num(f.ml_restante));
    const k = chaveDaOrigem(f.product_id, f.variant_id);
    if (!porOrigem.has(k)) porOrigem.set(k, []);
    porOrigem.get(k).push(f);
  }
  const porIdx = new Map();
  let falta = null;
  for (const p of pedidos || []) {
    if (!p || !p.config) continue;
    const ml = num(p.config.ml);
    const lista = porOrigem.get(chaveDaOrigem(p.config.origem_product_id, p.config.origem_variant_id)) || [];
    const partes = [];
    let semFrasco = 0;
    for (let u = 0; u < p.quantidade; u += 1) {
      const f = lista.find((x) => restante.get(x.id) + 1e-9 >= ml);
      if (!f) { semFrasco += 1; continue; }
      restante.set(f.id, Math.round((restante.get(f.id) - ml) * 100) / 100);
      const ultima = partes[partes.length - 1];
      if (ultima && ultima.frasco.id === f.id) ultima.quantidade += 1;
      else partes.push({ frasco: f, quantidade: 1 });
    }
    if (semFrasco && !falta) falta = { idx: p.idx, config: p.config };
    // Custo da linha: media dos frascos usados (sem frasco: o do primeiro
    // frasco da origem, ou so a embalagem).
    const ref = partes.length ? null : lista[0];
    const usadas = partes.reduce((s, x) => s + x.quantidade, 0);
    const soma = partes.reduce((s, x) => s + x.quantidade * custoPorMl(x.frasco) * ml, 0)
      + (ref ? semFrasco * custoPorMl(ref) * ml : 0);
    const base = usadas + (ref ? semFrasco : 0);
    const custoUnitario = r2((base > 0 ? soma / base : 0) + num(p.config.custo_embalagem));
    porIdx.set(p.idx, { partes, semFrasco, custoUnitario, config: p.config, quantidade: p.quantidade });
  }
  return { porIdx, falta };
}

/** 'AAAA-MM-DD' (ou Date) -> 'DD/MM/AAAA'. */
function dataBr(v) {
  if (!v) return '';
  const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : s;
}

/** CNPJ com mascara quando tem 14 digitos. */
function cnpjFormatado(v) {
  const d = String(v || '').replace(/\D/g, '');
  if (d.length !== 14) return v ? String(v) : null;
  return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
}

/**
 * Dados da etiqueta do decant (parecer 1.4; RDC 108, 5.3 e 5.4): nome e
 * concentracao, volume, lote, validade, "Fracionado em", razao social e
 * CNPJ da loja. NAO substitui o rotulo do fabricante.
 */
function etiqueta({ nome, ml, lote, validade, feitoEm, razaoSocial, cnpj }) {
  const quando = feitoEm ? hojeNoBrasil(feitoEm instanceof Date ? feitoEm : new Date(feitoEm)) : hoje();
  return {
    nome: nome || '',
    volume: `${String(num(ml)).replace('.', ',')} ml`,
    lote: lote || null,
    validade: validade ? dataBr(validade) : null,
    fracionado_em: `Fracionado em ${dataBr(quando)}`,
    razao_social: razaoSocial || null,
    cnpj: cnpjFormatado(cnpj),
  };
}

// ─── leitura dos corpos ──────────────────────────────────────
function lerPreco(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = num(v);
  return n > 0 && n <= VALOR_MAXIMO ? r2(n) : null;
}

function lerMl(v) {
  const n = num(v);
  return n > 0 && n <= ML_MAX ? Math.round(n * 100) / 100 : null;
}

/** Corpo do POST/PUT do decant. */
function lerPedidoDoDecant(body, { editar = false } = {}) {
  const b = body || {};
  const preco = lerPreco(b.preco);
  if (preco === null) throw erro(400, 'DECANT_SEM_PRECO', 'Digite o preço do decant.');
  const ml = lerMl(b.ml);
  if (ml === null) throw erro(400, 'DECANT_ML_INVALIDO', `Informe os ml do decant (até ${ML_MAX}).`);
  const nome = typeof b.nome === 'string' ? b.nome.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, NOME_MAX) : '';
  const origemProduto = b.origem_product_id;
  const origemVariante = b.origem_variant_id || null;
  if (!editar && !ehUuid(origemProduto)) throw erro(400, 'DECANT_SEM_ORIGEM', 'Escolha o frasco de origem.');
  if (origemVariante !== null && !ehUuid(origemVariante)) throw erro(400, 'DECANT_SEM_ORIGEM', 'Escolha o frasco de origem.');
  const embProduto = b.embalagem_product_id || null;
  const embVariante = b.embalagem_variant_id || null;
  if ((embProduto !== null && !ehUuid(embProduto)) || (embVariante !== null && !ehUuid(embVariante))) {
    throw erro(400, 'DECANT_EMBALAGEM_INVALIDA', 'Embalagem inválida.');
  }
  return {
    nome, preco, ml,
    origem_product_id: origemProduto || null,
    origem_variant_id: origemVariante,
    embalagem_product_id: embProduto,
    embalagem_variant_id: embProduto ? embVariante : null,
  };
}

/** Corpo do POST /frascos. */
function lerAbertura(body) {
  const b = body || {};
  if (!ehUuid(b.product_id)) throw erro(400, 'FRASCO_SEM_PRODUTO', 'Escolha o frasco.');
  if (b.variant_id != null && b.variant_id !== '' && !ehUuid(b.variant_id)) throw erro(400, 'FRASCO_SEM_PRODUTO', 'Escolha o frasco.');
  if (b.lote_id != null && b.lote_id !== '' && !ehUuid(b.lote_id)) throw erro(400, 'FRASCO_LOTE_INVALIDO', 'Lote inválido.');
  const mlTotal = lerMl(b.ml_total);
  if (mlTotal === null) throw erro(400, 'FRASCO_ML_INVALIDO', `Informe os ml do frasco (até ${ML_MAX}).`);
  const perda = b.perda_ml === undefined || b.perda_ml === null || b.perda_ml === '' ? 0 : num(b.perda_ml);
  if (!(perda >= 0) || perda >= mlTotal) throw erro(400, 'FRASCO_PERDA_INVALIDA', 'A perda precisa ser menor que o frasco.');
  const l = lotes.parseLote(b.lote);
  if (l.erro) throw erro(400, 'FRASCO_LOTE_INVALIDO', l.erro);
  const v = lotes.parseValidade(b.validade);
  if (v.erro) throw erro(400, 'FRASCO_VALIDADE_INVALIDA', v.erro);
  return {
    product_id: b.product_id,
    variant_id: b.variant_id || null,
    lote_id: b.lote_id || null,
    lote: l.valor,
    validade: v.valor,
    ml_total: mlTotal,
    perda_ml: Math.round(perda * 100) / 100,
  };
}

function lerEncerramento(body) {
  const b = body || {};
  const motivo = b.motivo === undefined || b.motivo === null || b.motivo === '' ? 'vazio' : String(b.motivo);
  if (!MOTIVOS_ENCERRAR[motivo]) throw erro(400, 'FRASCO_MOTIVO_INVALIDO', 'Motivo inválido.');
  const observacao = typeof b.observacao === 'string'
    ? b.observacao.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, OBSERVACAO_MAX) || null
    : null;
  return { motivo, observacao };
}

// ─── banco: estado, aceite e liga/desliga ────────────────────
async function lerLoja(conn, companyId) {
  const { rows } = await conn.query(
    `SELECT c.plan::text AS plan, to_jsonb(c)->'module_overrides' AS module_overrides, c.segment,
            c.pdv_settings, c.owner_id, c.legal_name, c.trade_name, c.cnpj
       FROM companies c WHERE c.id = $1`,
    [companyId]
  );
  return rows[0] || null;
}

async function lerAceite(conn, companyId, versao = ACEITE.versao) {
  const { rows } = await conn.query(
    `SELECT a.versao, a.aceito_em, a.aceito_por, u.full_name AS aceito_por_nome
       FROM decant_aceites a LEFT JOIN users u ON u.id = a.aceito_por
      WHERE a.company_id = $1 AND a.versao = $2`,
    [companyId, versao]
  );
  return rows[0] || null;
}

async function ultimoAceite(conn, companyId) {
  const { rows } = await conn.query(
    `SELECT a.versao, a.aceito_em, u.full_name AS aceito_por_nome
       FROM decant_aceites a LEFT JOIN users u ON u.id = a.aceito_por
      WHERE a.company_id = $1 ORDER BY a.aceito_em DESC LIMIT 1`,
    [companyId]
  );
  return rows[0] || null;
}

/** Estado completo (GET /decants e o gate das escritas). */
async function estadoDaLoja(conn, companyId) {
  const loja = await lerLoja(conn, companyId);
  if (!loja) return null;
  const vigente = await lerAceite(conn, companyId);
  const ultimo = vigente || await ultimoAceite(conn, companyId);
  const estado = avaliarEstado({ ...loja, aceiteVigente: vigente, dataDeHoje: hoje() });
  return {
    ...estado,
    liberado_em: LIBERADO_EM,
    aceite: ultimo ? {
      versao: ultimo.versao,
      aceito_em: ultimo.aceito_em,
      aceito_por_nome: ultimo.aceito_por_nome || null,
    } : null,
    loja,
  };
}

async function exigirUso(conn, companyId) {
  const estado = await estadoDaLoja(conn, companyId);
  if (!estado) throw erro(404, 'EMPRESA_NAO_ENCONTRADA', 'Empresa não encontrada.');
  if (!estado.pode_fracionar) throw erroDoGate(estado.motivo);
  return estado;
}

/** So o dono da loja (companies.owner_id) aceita e liga. */
async function exigirDono(conn, { companyId, userId }) {
  const loja = await lerLoja(conn, companyId);
  if (!loja) throw erro(404, 'EMPRESA_NAO_ENCONTRADA', 'Empresa não encontrada.');
  if (!userId || String(loja.owner_id) !== String(userId)) {
    throw erro(403, 'DECANTS_SO_DONO', 'Só o dono da loja aceita o texto e liga Decants.');
  }
  return loja;
}

async function aceitar(conn, { companyId, userId, versao, entendi }) {
  if (versao !== ACEITE.versao) {
    throw erro(409, 'DECANTS_ACEITE_DESATUALIZADO', 'O texto mudou. Leia de novo antes de aceitar.', { versao_atual: ACEITE.versao });
  }
  if (entendi !== true) throw erro(400, 'DECANTS_ACEITE_SEM_CONFIRMAR', 'Marque que entendeu antes de começar.');
  await exigirDono(conn, { companyId, userId });
  await conn.query(
    `INSERT INTO decant_aceites (company_id, versao, aceito_por) VALUES ($1, $2, $3)
     ON CONFLICT (company_id, versao) DO NOTHING`,
    [companyId, versao, userId]
  );
  return lerAceite(conn, companyId);
}

async function ligar(conn, { companyId, userId, ligado }) {
  if (typeof ligado !== 'boolean') throw erro(400, 'DECANTS_LIGADO_INVALIDO', 'ligado deve ser true ou false.');
  await exigirDono(conn, { companyId, userId });
  if (ligado) {
    const estado = await estadoDaLoja(conn, companyId);
    // Ligar: todos os freios menos o proprio "ligado".
    if (estado.motivo && estado.motivo !== 'DECANTS_DESLIGADO') throw erroDoGate(estado.motivo);
  }
  await conn.query(
    `UPDATE companies SET pdv_settings = COALESCE(pdv_settings, '{}'::jsonb) || jsonb_build_object('decants', $2::boolean),
            updated_at = NOW()
      WHERE id = $1`,
    [companyId, ligado]
  );
  return estadoDaLoja(conn, companyId);
}

// ─── banco: decants ──────────────────────────────────────────
const SQL_DECANTS = `
  SELECT d.product_id, d.origem_product_id, d.origem_variant_id, d.ml, d.loja_online,
         d.embalagem_product_id, d.embalagem_variant_id,
         p.name AS nome, p.price AS preco, p.is_active,
         op.name AS origem_nome, ov.sku_suffix AS origem_sku_suffix,
         ep.name AS embalagem_nome, ev.sku_suffix AS embalagem_sku_suffix,
         COALESCE(ev.cost_override, ep.cost_price) AS custo_embalagem
    FROM decants d
    JOIN products p ON p.id = d.product_id
    JOIN products op ON op.id = d.origem_product_id
    LEFT JOIN product_variants ov ON ov.id = d.origem_variant_id
    LEFT JOIN products ep ON ep.id = d.embalagem_product_id
    LEFT JOIN product_variants ev ON ev.id = d.embalagem_variant_id`;

const SQL_FRASCOS = `
  SELECT f.id, f.product_id, f.variant_id, f.stock_lot_id, f.lote, to_char(f.validade, 'YYYY-MM-DD') AS validade,
         f.ml_total, f.perda_ml, f.ml_restante, f.custo, f.aberto_em, f.encerrado_em,
         p.name AS origem_nome, v.sku_suffix AS origem_sku_suffix,
         u.full_name AS aberto_por_nome
    FROM decant_frascos f
    JOIN products p ON p.id = f.product_id
    LEFT JOIN product_variants v ON v.id = f.variant_id
    LEFT JOIN users u ON u.id = f.aberto_por`;

function rotuloDaOrigem(nome, r, prefixo = 'origem_') {
  const ap = r[`${prefixo}sku_suffix`] !== undefined
    ? rotuloDaVariante({ sku_suffix: r[`${prefixo}sku_suffix`] })
    : null;
  return ap ? `${nome} · ${ap}` : nome;
}

function frascoOut(r, dataDeHoje) {
  return {
    id: r.id,
    product_id: r.product_id,
    variant_id: r.variant_id || null,
    origem: rotuloDaOrigem(r.origem_nome, r),
    lote: r.lote,
    validade: r.validade,
    vencido: vencido(r, dataDeHoje),
    ml_total: num(r.ml_total),
    perda_ml: num(r.perda_ml),
    ml_restante: num(r.ml_restante),
    custo: num(r.custo),
    custo_por_ml: Math.round(custoPorMl(r) * 10000) / 10000,
    aberto_em: r.aberto_em,
    aberto_por_nome: r.aberto_por_nome || null,
  };
}

function decantOut(r, frascos, dataDeHoje) {
  const daOrigem = frascos.filter((f) => String(f.product_id) === String(r.origem_product_id)
    && String(f.variant_id || '') === String(r.origem_variant_id || ''));
  const proximo = ordemDeUso(daOrigem).find((f) => !vencido(f, dataDeHoje) && num(f.ml_restante) + 1e-9 >= num(r.ml));
  const custoEstimado = proximo
    ? custoDoDecant({ custoMl: custoPorMl(proximo), ml: r.ml, custoEmbalagem: r.custo_embalagem })
    : null;
  return {
    product_id: r.product_id,
    nome: r.nome,
    preco: num(r.preco),
    ml: num(r.ml),
    origem: {
      product_id: r.origem_product_id,
      variant_id: r.origem_variant_id || null,
      nome: rotuloDaOrigem(r.origem_nome, r),
    },
    embalagem: r.embalagem_product_id ? {
      product_id: r.embalagem_product_id,
      variant_id: r.embalagem_variant_id || null,
      nome: r.embalagem_sku_suffix ? `${r.embalagem_nome} · ${r.embalagem_sku_suffix}` : r.embalagem_nome,
      custo: num(r.custo_embalagem),
    } : null,
    custo: custoEstimado,
    margem: custoEstimado === null ? null : margem(r.preco, custoEstimado),
    da_para_fazer: daParaFazer(daOrigem, r.ml, dataDeHoje),
    loja_online: r.loja_online === true,
    ativo: r.is_active !== false,
  };
}

/** Decants e frascos abertos da loja. GET: so le. */
async function listar(conn, companyId) {
  const dataDeHoje = hoje();
  const { rows: fr } = await conn.query(
    `${SQL_FRASCOS} WHERE f.company_id = $1 AND f.encerrado_em IS NULL ORDER BY f.validade, f.aberto_em, f.id`,
    [companyId]
  );
  const { rows: ds } = await conn.query(
    `${SQL_DECANTS} WHERE d.company_id = $1 AND p.is_active IS NOT FALSE ORDER BY p.name, d.product_id`,
    [companyId]
  );
  return {
    decants: ds.map((r) => decantOut(r, fr, dataDeHoje)),
    frascos: fr.map((r) => frascoOut(r, dataDeHoje)),
  };
}

/** O que o Caixa precisa: por decant, quantos da para fazer agora. */
async function doCaixa(conn, companyId) {
  const { decants } = await listar(conn, companyId);
  return decants.map((d) => ({ product_id: d.product_id, ml: d.ml, da_para_fazer: d.da_para_fazer }));
}

async function lerUmDecant(conn, { companyId, productId }) {
  const { rows } = await conn.query(`${SQL_DECANTS} WHERE d.company_id = $1 AND d.product_id = $2`, [companyId, productId]);
  return rows[0] || null;
}

async function abrirDecant(conn, { companyId, productId }) {
  const r = await lerUmDecant(conn, { companyId, productId });
  if (!r) return null;
  const { rows: fr } = await conn.query(
    `${SQL_FRASCOS} WHERE f.company_id = $1 AND f.encerrado_em IS NULL AND f.product_id = $2
       AND f.variant_id IS NOT DISTINCT FROM $3 ORDER BY f.validade, f.aberto_em, f.id`,
    [companyId, r.origem_product_id, r.origem_variant_id]
  );
  return decantOut(r, fr, hoje());
}

/** Confere a origem (da loja, apresentacao certa, nao tester) e a embalagem. */
async function conferirOrigem(conn, { companyId, pedido }) {
  const { rows: [o] } = await conn.query(
    `SELECT p.id, p.company_id, p.kit_modo,
            EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id AND v.is_active = true) AS tem_apresentacao,
            EXISTS (SELECT 1 FROM decants d WHERE d.product_id = p.id) AS e_decant
       FROM products p WHERE p.id = $1`,
    [pedido.origem_product_id]
  );
  if (!o || String(o.company_id) !== String(companyId)) {
    throw erro(400, 'DECANT_ORIGEM_DE_OUTRA_LOJA', 'O frasco de origem precisa ser um produto desta loja.');
  }
  if (o.kit_modo || o.e_decant) throw erro(400, 'DECANT_ORIGEM_INVALIDA', 'O frasco de origem não pode ser kit nem decant.');
  if (o.tem_apresentacao && !pedido.origem_variant_id) {
    throw erro(400, 'DECANT_ESCOLHA_APRESENTACAO', 'Escolha a apresentação do frasco de origem.');
  }
  if (pedido.origem_variant_id) {
    const { rows: [v] } = await conn.query(
      'SELECT id, nao_vende FROM product_variants WHERE id = $1 AND product_id = $2',
      [pedido.origem_variant_id, pedido.origem_product_id]
    );
    if (!v) throw erro(400, 'DECANT_ESCOLHA_APRESENTACAO', 'Escolha a apresentação do frasco de origem.');
    if (v.nao_vende) throw erro(400, 'DECANT_ORIGEM_TESTER', 'Tester não vira decant.');
  }
  if (pedido.embalagem_product_id) {
    const { rows: [e] } = await conn.query('SELECT id, company_id FROM products WHERE id = $1', [pedido.embalagem_product_id]);
    if (!e || String(e.company_id) !== String(companyId)) {
      throw erro(400, 'DECANT_EMBALAGEM_INVALIDA', 'A embalagem precisa ser um produto desta loja.');
    }
    if (pedido.embalagem_variant_id) {
      const { rows: [ev] } = await conn.query(
        'SELECT id FROM product_variants WHERE id = $1 AND product_id = $2',
        [pedido.embalagem_variant_id, pedido.embalagem_product_id]
      );
      if (!ev) throw erro(400, 'DECANT_EMBALAGEM_INVALIDA', 'Embalagem inválida.');
    }
  }
}

/** Nome padrao: "<frasco> · decant 10 ml". */
async function nomePadrao(conn, pedido) {
  const { rows: [r] } = await conn.query(
    `SELECT p.name AS origem_nome, v.sku_suffix AS origem_sku_suffix
       FROM products p LEFT JOIN product_variants v ON v.id = $2 WHERE p.id = $1`,
    [pedido.origem_product_id, pedido.origem_variant_id]
  );
  const base = r ? rotuloDaOrigem(r.origem_nome, r) : 'Decant';
  return `${base} · decant ${String(pedido.ml).replace('.', ',')} ml`.slice(0, NOME_MAX);
}

// Perfil fiscal herdado do frasco (parecer, item 2): NCM, CEST, origem,
// perfil (CSOSN/CFOP) e "imposto ja veio pago". Sem codigo de barras.
const SQL_HERDA_FISCAL = `
  UPDATE products d
     SET ncm = o.ncm, cest = o.cest, origem = o.origem, tax_profile = o.tax_profile,
         icms_st_paid = o.icms_st_paid, barcode = NULL, unit = 'un', updated_at = NOW()
    FROM products o
   WHERE d.id = $1 AND o.id = $2`;

async function criar(client, { companyId, userId, pedido }) {
  await conferirOrigem(client, { companyId, pedido });
  const nome = pedido.nome || await nomePadrao(client, pedido);
  const { rows: [p] } = await client.query(
    `INSERT INTO products (company_id, name, price, cost_price, stock_qty, unit, is_active, category, brand)
     SELECT $1, $2, $3, 0, 0, 'un', true, o.category, o.brand FROM products o WHERE o.id = $4
     RETURNING id`,
    [companyId, nome, pedido.preco, pedido.origem_product_id]
  );
  await client.query(SQL_HERDA_FISCAL, [p.id, pedido.origem_product_id]);
  await client.query(
    `INSERT INTO decants (product_id, company_id, origem_product_id, origem_variant_id, ml,
                          embalagem_product_id, embalagem_variant_id, criado_por)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [p.id, companyId, pedido.origem_product_id, pedido.origem_variant_id, pedido.ml,
      pedido.embalagem_product_id, pedido.embalagem_variant_id, userId || null]
  );
  return p.id;
}

async function editar(client, { companyId, productId, pedido }) {
  const atual = await lerUmDecant(client, { companyId, productId });
  if (!atual) throw erro(404, 'DECANT_NAO_ENCONTRADO', 'Decant não encontrado.');
  const comOrigem = { ...pedido, origem_product_id: atual.origem_product_id, origem_variant_id: atual.origem_variant_id };
  await conferirOrigem(client, { companyId, pedido: comOrigem });
  const nome = pedido.nome || atual.nome;
  await client.query(
    'UPDATE products SET name = $1, price = $2, updated_at = NOW() WHERE id = $3 AND company_id = $4',
    [nome, pedido.preco, productId, companyId]
  );
  await client.query(SQL_HERDA_FISCAL, [productId, atual.origem_product_id]);
  await client.query(
    `UPDATE decants SET ml = $2, embalagem_product_id = $3, embalagem_variant_id = $4, atualizado_em = NOW()
      WHERE product_id = $1`,
    [productId, pedido.ml, pedido.embalagem_product_id, pedido.embalagem_variant_id]
  );
}

// ─── banco: frascos ──────────────────────────────────────────
/**
 * Abre um frasco (transacao de quem chama). Lote: o escolhido (lote_id) ou,
 * sem ele, o "sem lote" com lote e validade digitados da embalagem. Um
 * frasco, um lote. Vencido: 409 FRASCO_VENCIDO. Tira 1 do saldo (e do lote)
 * e grava o movimento 'decant_frasco' com o custo do dia.
 */
// Os lotes de onde um frasco pode sair (GET /decants/lotes). Só leitura:
// sem acertarLotes (GET nunca grava); o "sem lote" é o saldo menos a soma
// dos lotes, como na tela Validades. Lote vencido vem marcado e não abre.
async function lotesDoFrasco(db, { companyId, productId, variantId }) {
  const dataDeHoje = hoje();
  const { rows: [prod] } = await db.query(
    'SELECT id, company_id, stock_qty FROM products WHERE id = $1',
    [productId]
  );
  if (!prod || String(prod.company_id) !== String(companyId)) {
    throw erro(404, 'FRASCO_SEM_PRODUTO', 'Produto não encontrado nesta loja.');
  }
  let saldo = num(prod.stock_qty);
  if (variantId) {
    const { rows: [v] } = await db.query(
      'SELECT stock_qty FROM product_variants WHERE id = $1 AND product_id = $2',
      [variantId, productId]
    );
    if (!v) throw erro(400, 'DECANT_ESCOLHA_APRESENTACAO', 'Escolha a apresentação do frasco.');
    saldo = num(v.stock_qty);
  }
  const { rows } = await db.query(
    `SELECT id, lote, to_char(validade, 'YYYY-MM-DD') AS validade, quantidade
       FROM stock_lots WHERE company_id = $1 AND product_id = $2 AND variant_id IS NOT DISTINCT FROM $3 AND quantidade > 0
      ORDER BY validade NULLS LAST, id`,
    [companyId, productId, variantId || null]
  );
  const soma = rows.reduce((s, l) => s + num(l.quantidade), 0);
  return {
    saldo,
    lotes: rows.map((l) => ({
      id: l.id, lote: l.lote, validade: l.validade, quantidade: num(l.quantidade),
      vencido: !!(l.validade && l.validade < dataDeHoje),
    })),
    sem_lote: Math.max(0, Math.max(saldo, 0) - soma),
  };
}

async function abrirFrasco(client, { companyId, userId, pedido }) {
  const dataDeHoje = hoje();
  const { rows: [prod] } = await client.query(
    `SELECT p.id, p.company_id, p.cost_price, p.stock_qty,
            EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id AND v.is_active = true) AS tem_apresentacao
       FROM products p WHERE p.id = $1 FOR UPDATE`,
    [pedido.product_id]
  );
  if (!prod || String(prod.company_id) !== String(companyId)) {
    throw erro(404, 'FRASCO_SEM_PRODUTO', 'Produto não encontrado nesta loja.');
  }
  if (prod.tem_apresentacao && !pedido.variant_id) throw erro(400, 'DECANT_ESCOLHA_APRESENTACAO', 'Escolha a apresentação do frasco.');
  let saldo = num(prod.stock_qty);
  let custo = num(prod.cost_price);
  if (pedido.variant_id) {
    const { rows: [v] } = await client.query(
      'SELECT id, stock_qty, cost_override, nao_vende FROM product_variants WHERE id = $1 AND product_id = $2 FOR UPDATE',
      [pedido.variant_id, pedido.product_id]
    );
    if (!v) throw erro(400, 'DECANT_ESCOLHA_APRESENTACAO', 'Escolha a apresentação do frasco.');
    if (v.nao_vende) throw erro(400, 'DECANT_ORIGEM_TESTER', 'Tester não vira decant.');
    saldo = num(v.stock_qty);
    if (v.cost_override !== null && v.cost_override !== undefined) custo = num(v.cost_override);
  }
  await lotes.acertarLotes(client, { productIds: [pedido.product_id] });
  const { rows: doFrasco } = await client.query(
    `SELECT id, lote, to_char(validade, 'YYYY-MM-DD') AS validade, quantidade
       FROM stock_lots WHERE product_id = $1 AND variant_id IS NOT DISTINCT FROM $2 AND quantidade > 0
      FOR UPDATE`,
    [pedido.product_id, pedido.variant_id]
  );
  const somaLotes = doFrasco.reduce((s, l) => s + num(l.quantidade), 0);
  const semLote = Math.max(saldo, 0) - somaLotes;
  let lote = pedido.lote;
  let validade = pedido.validade;
  let loteId = null;
  if (pedido.lote_id) {
    const l = doFrasco.find((x) => String(x.id) === String(pedido.lote_id));
    if (!l || num(l.quantidade) < 1) throw erro(409, 'FRASCO_LOTE_SEM_QUANTIDADE', 'Este lote não tem frasco no estoque.');
    loteId = l.id;
    lote = l.lote || lote;
    validade = l.validade || validade;
  } else if (semLote < 1) {
    throw erro(409, 'FRASCO_SEM_ESTOQUE', doFrasco.length
      ? 'Escolha de qual lote sai o frasco.'
      : 'Não há frasco desta apresentação no estoque.');
  }
  if (!lote || !validade) {
    throw erro(400, 'FRASCO_SEM_LOTE', 'Informe o lote e a validade da embalagem. O decant leva os dois.');
  }
  if (validade < dataDeHoje) throw erro(409, 'FRASCO_VENCIDO', 'Este frasco está vencido e não pode ser fracionado.');
  if (loteId) {
    await client.query(
      `UPDATE stock_lots SET quantidade = quantidade - 1,
              zerado_em = CASE WHEN quantidade - 1 = 0 THEN NOW() ELSE zerado_em END
        WHERE id = $1`,
      [loteId]
    );
  }
  if (pedido.variant_id) {
    await client.query('UPDATE product_variants SET stock_qty = stock_qty - 1, updated_at = NOW() WHERE id = $1', [pedido.variant_id]);
  } else {
    await client.query('UPDATE products SET stock_qty = stock_qty - 1, updated_at = NOW() WHERE id = $1', [pedido.product_id]);
  }
  const { rows: [f] } = await client.query(
    `INSERT INTO decant_frascos (company_id, product_id, variant_id, stock_lot_id, lote, validade,
                                 ml_total, perda_ml, ml_restante, custo, aberto_por)
     VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, $8::numeric, $7::numeric - $8::numeric, $9, $10) RETURNING id`,
    [companyId, pedido.product_id, pedido.variant_id, loteId, lote, validade,
      pedido.ml_total, pedido.perda_ml, r2(custo), userId || null]
  );
  await client.query(
    `INSERT INTO stock_movements (product_id, company_id, type, quantity, variant_id, reference_id, reference_type, notes, unit_cost)
     VALUES ($1, $2, 'out', 1, $3, $4, 'decant_frasco', $5, $6)`,
    [pedido.product_id, companyId, pedido.variant_id, f.id, `Frasco aberto para decant · lote ${lote}`, r2(custo)]
  );
  const { rows: [out] } = await client.query(`${SQL_FRASCOS} WHERE f.id = $1`, [f.id]);
  return frascoOut(out, dataDeHoje);
}

async function encerrarFrasco(client, { companyId, userId, frascoId, motivo, observacao }) {
  const { rows: [f] } = await client.query(
    'SELECT id, ml_restante, encerrado_em FROM decant_frascos WHERE id = $1 AND company_id = $2 FOR UPDATE',
    [frascoId, companyId]
  );
  if (!f) throw erro(404, 'FRASCO_NAO_ENCONTRADO', 'Frasco não encontrado.');
  if (f.encerrado_em) throw erro(409, 'FRASCO_JA_ENCERRADO', 'Este frasco já foi encerrado.');
  await client.query(
    `UPDATE decant_frascos SET encerrado_em = NOW(), encerrado_por = $2, motivo = $3, observacao = $4,
            perda_final_ml = ml_restante, ml_restante = 0
      WHERE id = $1`,
    [frascoId, userId || null, motivo, observacao]
  );
  return { id: frascoId, perda_final_ml: num(f.ml_restante), motivo };
}

// ─── banco: registro ─────────────────────────────────────────
async function registro(conn, { companyId, limite = 200 }) {
  const lim = Math.min(Math.max(parseInt(limite, 10) || 200, 1), 500);
  const loja = await lerLoja(conn, companyId);
  const { rows } = await conn.query(
    `SELECT r.id, r.decant_product_id, r.decant_nome, r.frasco_id, r.origem_nome, r.lote,
            to_char(r.validade, 'YYYY-MM-DD') AS validade, r.ml, r.quantidade, r.custo_unitario,
            r.sale_id, r.situacao, r.feito_em, r.venda_cancelada_em, u.full_name AS feito_por_nome
       FROM decant_fracionamentos r LEFT JOIN users u ON u.id = r.feito_por
      WHERE r.company_id = $1
      ORDER BY r.feito_em DESC, r.id
      LIMIT $2`,
    [companyId, lim]
  );
  return rows.map((r) => ({
    id: r.id,
    decant_product_id: r.decant_product_id,
    decant: r.decant_nome,
    origem: r.origem_nome,
    frasco_id: r.frasco_id,
    lote: r.lote,
    validade: r.validade,
    ml: num(r.ml),
    quantidade: Number(r.quantidade),
    custo_unitario: r.custo_unitario === null ? null : num(r.custo_unitario),
    sale_id: r.sale_id,
    situacao: r.situacao,
    feito_em: r.feito_em,
    feito_por_nome: r.feito_por_nome || null,
    venda_cancelada: !!r.venda_cancelada_em,
    etiqueta: etiqueta({
      nome: r.decant_nome, ml: r.ml, lote: r.lote, validade: r.validade, feitoEm: r.feito_em,
      razaoSocial: loja && (loja.legal_name || loja.trade_name), cnpj: loja && loja.cnpj,
    }),
  }));
}

// ─── venda ───────────────────────────────────────────────────
/**
 * Antes do laco de itens da venda. Sem a chave `decants` no pdv_settings:
 * null, sem ir ao banco (loja que nunca ligou). `pdvSettings` undefined (a
 * venda nao leu): uma leitura de companies.
 * @returns null | { erro: { status, body } } | { porIdx, estado }
 */
async function prepararVenda(client, { companyId, pdvSettings, itens, offline = false }) {
  let settings = pdvSettings;
  if (settings === undefined || settings === null) {
    const { rows } = await client.query('SELECT pdv_settings FROM companies WHERE id = $1', [companyId]);
    settings = rows[0] ? rows[0].pdv_settings : {};
  }
  if (!temAChave(settings)) return null;
  const ids = [...new Set((itens || []).filter((i) => i && i.product_id && !i.variant_id && ehUuid(String(i.product_id)))
    .map((i) => String(i.product_id)))];
  if (!ids.length) return null;
  // A chave so e gravada pela rota de decants (tabelas da 519 no ar): aqui
  // nao ha 42P01 possivel, e um erro dentro da transacao da venda a abortaria.
  const { rows: configs } = await client.query(
    `${SQL_DECANTS} WHERE d.company_id = $1 AND d.product_id = ANY($2::uuid[])`,
    [companyId, ids]
  );
  if (!configs.length) return null;
  const estado = await estadoDaLoja(client, companyId);
  if (!offline && !estado.pode_fracionar) {
    const g = erroDoGate(estado.motivo);
    return { erro: { status: g.status, body: g.body } };
  }
  const porProduto = new Map(configs.map((c) => [String(c.product_id), c]));
  const pedidos = [];
  for (const [idx, it] of (itens || []).entries()) {
    const c = it && !it.variant_id ? porProduto.get(String(it.product_id)) : null;
    if (!c) continue;
    const q = num(it.quantity);
    if (!offline && (!Number.isInteger(q) || q <= 0)) {
      return { erro: { status: 409, body: { error: `"${c.nome}" vende por unidade.`, code: 'DECANT_POR_UNIDADE', product_id: c.product_id } } };
    }
    pedidos.push({
      idx,
      quantidade: Math.max(Math.ceil(q), 0),
      config: { ...c, custo_embalagem: num(c.custo_embalagem), ml: num(c.ml) },
    });
  }
  if (!pedidos.length) return null;
  const pids = [...new Set(pedidos.map((p) => String(p.config.origem_product_id)))];
  const { rows: frascos } = await client.query(
    `SELECT f.id, f.product_id, f.variant_id, f.lote, to_char(f.validade, 'YYYY-MM-DD') AS validade,
            f.ml_total, f.perda_ml, f.ml_restante, f.custo, f.aberto_em, f.encerrado_em, p.name AS origem_nome,
            v.sku_suffix AS origem_sku_suffix
       FROM decant_frascos f
       JOIN products p ON p.id = f.product_id
       LEFT JOIN product_variants v ON v.id = f.variant_id
      WHERE f.company_id = $1 AND f.encerrado_em IS NULL AND f.product_id = ANY($2::uuid[])
      ORDER BY f.validade, f.aberto_em, f.id
      FOR UPDATE OF f`,
    [companyId, pids]
  );
  const plano = planejar(frascos, pedidos, hoje());
  if (plano.falta && !offline) {
    return {
      erro: {
        status: 409,
        body: {
          error: `Não há frasco aberto no prazo para fazer "${plano.falta.config.nome}". Abra um frasco em Decants.`,
          code: 'DECANT_SEM_FRASCO',
          product_id: plano.falta.config.product_id,
        },
      },
    };
  }
  return { porIdx: plano.porIdx, estado };
}

/**
 * Depois de gravar os itens da venda: tira os ml dos frascos, grava o
 * registro (um por item e frasco; 'sem_frasco' so na venda offline) e tira
 * as embalagens do estoque. Devolve as etiquetas para a resposta da venda.
 */
async function registrarNaVenda(client, { preparo, itens, saleId, userId, companyId }) {
  if (!preparo || !preparo.porIdx || !preparo.porIdx.size) return [];
  const comDecant = [];
  for (const [idx, it] of (itens || []).entries()) {
    const pl = preparo.porIdx.get(idx);
    if (pl) comDecant.push({ it, pl });
  }
  if (!comDecant.length) return [];
  const { rows: gravadas } = await client.query(
    `SELECT id, product_id FROM sale_items WHERE sale_id = $1 AND product_id = ANY($2::uuid[]) ORDER BY ctid`,
    [saleId, [...new Set(comDecant.map((x) => String(x.it.product_id)))]]
  );
  const livres = new Map();
  for (const g of gravadas) {
    const k = String(g.product_id);
    if (!livres.has(k)) livres.set(k, []);
    livres.get(k).push(g.id);
  }
  const loja = preparo.estado && preparo.estado.loja;
  const etiquetas = [];
  const usoDoFrasco = new Map();
  const reg = { decant: [], nome: [], frasco: [], opid: [], ovid: [], onome: [], lote: [], val: [], ml: [], q: [], custo: [], item: [], sit: [] };
  for (const { it, pl } of comDecant) {
    const fila = livres.get(String(it.product_id));
    const itemId = (fila && fila.shift()) || null;
    const c = pl.config;
    const nome = it.product_name_snapshot || c.nome;
    for (const parte of pl.partes) {
      const f = parte.frasco;
      usoDoFrasco.set(f.id, (usoDoFrasco.get(f.id) || 0) + parte.quantidade * c.ml);
      reg.decant.push(c.product_id); reg.nome.push(nome); reg.frasco.push(f.id);
      reg.opid.push(f.product_id); reg.ovid.push(f.variant_id || null); reg.onome.push(rotuloDaOrigem(f.origem_nome, f));
      reg.lote.push(f.lote); reg.val.push(f.validade); reg.ml.push(c.ml); reg.q.push(parte.quantidade);
      reg.custo.push(r2(custoPorMl(f) * c.ml + num(c.custo_embalagem))); reg.item.push(itemId); reg.sit.push('feito');
      etiquetas.push({
        sale_item_id: itemId, product_id: c.product_id, quantidade: parte.quantidade,
        ...etiqueta({ nome, ml: c.ml, lote: f.lote, validade: f.validade, razaoSocial: loja && (loja.legal_name || loja.trade_name), cnpj: loja && loja.cnpj }),
      });
    }
    if (pl.semFrasco > 0) {
      reg.decant.push(c.product_id); reg.nome.push(nome); reg.frasco.push(null);
      reg.opid.push(c.origem_product_id); reg.ovid.push(c.origem_variant_id || null); reg.onome.push(rotuloDaOrigem(c.origem_nome, c));
      reg.lote.push(null); reg.val.push(null); reg.ml.push(c.ml); reg.q.push(pl.semFrasco);
      reg.custo.push(pl.custoUnitario); reg.item.push(itemId); reg.sit.push('sem_frasco');
    }
  }
  if (usoDoFrasco.size) {
    await client.query(
      `UPDATE decant_frascos f SET ml_restante = GREATEST(f.ml_restante - u.ml, 0)
         FROM unnest($1::uuid[], $2::numeric[]) AS u(id, ml)
        WHERE f.id = u.id`,
      [[...usoDoFrasco.keys()], [...usoDoFrasco.values()]]
    );
  }
  if (reg.decant.length) {
    await client.query(
      `INSERT INTO decant_fracionamentos (company_id, decant_product_id, decant_nome, frasco_id, origem_product_id,
                                          origem_variant_id, origem_nome, lote, validade, ml, quantidade,
                                          custo_unitario, sale_id, sale_item_id, situacao, feito_por)
       SELECT $1, t.decant, t.nome, t.frasco, t.opid, t.ovid, t.onome, t.lote, t.val, t.ml, t.q, t.custo,
              $2, t.item, t.sit, $3
         FROM unnest($4::uuid[], $5::text[], $6::uuid[], $7::uuid[], $8::uuid[], $9::text[], $10::text[],
                     $11::date[], $12::numeric[], $13::int[], $14::numeric[], $15::uuid[], $16::text[])
              AS t(decant, nome, frasco, opid, ovid, onome, lote, val, ml, q, custo, item, sit)`,
      [companyId, saleId, userId || null, reg.decant, reg.nome, reg.frasco, reg.opid, reg.ovid, reg.onome,
        reg.lote, reg.val, reg.ml, reg.q, reg.custo, reg.item, reg.sit]
    );
  }
  // Embalagem (frasco vazio): insumo que sai do estoque, uma por decant.
  const emb = new Map();
  for (const { pl } of comDecant) {
    const c = pl.config;
    if (!c.embalagem_product_id) continue;
    const k = chaveDaOrigem(c.embalagem_product_id, c.embalagem_variant_id);
    const atual = emb.get(k) || { pid: c.embalagem_product_id, vid: c.embalagem_variant_id || null, q: 0, custo: num(c.custo_embalagem) };
    atual.q += pl.quantidade;
    emb.set(k, atual);
  }
  for (const e of emb.values()) {
    if (e.vid) {
      await client.query('UPDATE product_variants SET stock_qty = stock_qty - $1, updated_at = NOW() WHERE id = $2', [e.q, e.vid]);
    } else {
      await client.query('UPDATE products SET stock_qty = stock_qty - $1, updated_at = NOW() WHERE id = $2', [e.q, e.pid]);
    }
    await client.query(
      `INSERT INTO stock_movements (product_id, company_id, type, quantity, variant_id, reference_id, reference_type, notes, unit_cost)
       VALUES ($1, $2, 'out', $3, $4, $5, 'decant_embalagem', 'Embalagem de decant', $6)`,
      [e.pid, companyId, e.q, e.vid, saleId, e.custo]
    );
  }
  return etiquetas;
}

/**
 * Cancelamento da venda: o fracionamento aconteceu (o liquido saiu do
 * frasco), entao o registro fica e so ganha venda_cancelada_em; os ml nao
 * voltam e o decant nao ganha saldo proprio. Devolve o Set dos produtos
 * decant da venda (quem chama nao devolve saldo a eles).
 */
// A tabela existe? (cacheado so quando sim). to_regclass nao falha dentro
// da transacao do cancelamento; um 42P01 a abortaria.
let tabelaNoAr = false;
async function registroNoAr(client) {
  if (tabelaNoAr) return true;
  const { rows } = await client.query(`SELECT to_regclass('public.decant_fracionamentos') IS NOT NULL AS ok`);
  tabelaNoAr = !!(rows[0] && rows[0].ok);
  return tabelaNoAr;
}

async function aoCancelarVenda(client, { saleId }) {
  if (!(await registroNoAr(client))) return new Set();
  const { rows } = await client.query(
    `UPDATE decant_fracionamentos SET venda_cancelada_em = COALESCE(venda_cancelada_em, NOW())
      WHERE sale_id = $1 RETURNING decant_product_id`,
    [saleId]
  );
  return new Set(rows.filter((r) => r.decant_product_id).map((r) => String(r.decant_product_id)));
}

// ─── tester (parecer, item 4b) ───────────────────────────────
/**
 * "Abrir como tester": sai 1 da apresentacao de venda (custo do dia,
 * motivo Tester) e entra 1 na apresentacao tester (nao_vende), custo zero.
 */
async function abrirComoTester(client, { companyId, body }) {
  const b = body || {};
  if (!ehUuid(b.product_id) || !ehUuid(b.variant_id) || !ehUuid(b.tester_variant_id) || b.variant_id === b.tester_variant_id) {
    throw erro(400, 'TESTER_INVALIDO', 'Escolha a apresentação que vira tester.');
  }
  const { rows: [p] } = await client.query('SELECT id, company_id, cost_price FROM products WHERE id = $1 FOR UPDATE', [b.product_id]);
  if (!p || String(p.company_id) !== String(companyId)) throw erro(404, 'TESTER_INVALIDO', 'Produto não encontrado nesta loja.');
  const { rows: vs } = await client.query(
    'SELECT id, stock_qty, cost_override, nao_vende FROM product_variants WHERE product_id = $1 AND id = ANY($2::uuid[]) FOR UPDATE',
    [b.product_id, [b.variant_id, b.tester_variant_id]]
  );
  const venda = vs.find((v) => String(v.id) === String(b.variant_id));
  const tester = vs.find((v) => String(v.id) === String(b.tester_variant_id));
  if (!venda || venda.nao_vende) throw erro(400, 'TESTER_INVALIDO', 'Escolha a apresentação de venda que vai virar tester.');
  if (!tester || !tester.nao_vende) throw erro(400, 'TESTER_SEM_APRESENTACAO', 'Crie a apresentação "Tester · não vende" antes.');
  if (num(venda.stock_qty) < 1) throw erro(409, 'TESTER_SEM_ESTOQUE', 'Não há frasco desta apresentação no estoque.');
  const custo = venda.cost_override !== null && venda.cost_override !== undefined ? num(venda.cost_override) : num(p.cost_price);
  const { rows: [sv] } = await client.query(
    'UPDATE product_variants SET stock_qty = stock_qty - 1, updated_at = NOW() WHERE id = $1 RETURNING stock_qty', [venda.id]
  );
  const { rows: [st] } = await client.query(
    'UPDATE product_variants SET stock_qty = stock_qty + 1, updated_at = NOW() WHERE id = $1 RETURNING stock_qty', [tester.id]
  );
  await client.query(
    `INSERT INTO stock_movements (product_id, company_id, type, quantity, variant_id, reference_id, reference_type, notes, unit_cost)
     VALUES ($1, $2, 'out', 1, $3, $4, 'tester_aberto', 'Baixa: Tester', $5),
            ($1, $2, 'in', 1, $4, $3, 'tester_aberto', 'Tester aberto', 0)`,
    [b.product_id, companyId, venda.id, tester.id, r2(custo)]
  );
  return {
    lembrete: LEMBRETE_TESTER,
    custo: r2(custo),
    venda: { variant_id: venda.id, estoque: num(sv.stock_qty) },
    tester: { variant_id: tester.id, estoque: num(st.stock_qty) },
  };
}

module.exports = {
  CHAVE,
  MODULO,
  LIBERADO_EM,
  ACEITE,
  RODAPE,
  LEMBRETE_TESTER,
  MOTIVOS_ENCERRAR,
  ErroDoDecant,
  _definirRelogio,
  hoje,
  liberadoEm,
  // puras
  decantsLigados,
  temAChave,
  avaliarEstado,
  mlAproveitavel,
  custoPorMl,
  custoDoDecant,
  margem,
  ordemDeUso,
  daParaFazer,
  planejar,
  etiqueta,
  cnpjFormatado,
  lerPedidoDoDecant,
  lerAbertura,
  lerEncerramento,
  // banco
  estadoDaLoja,
  exigirUso,
  aceitar,
  ligar,
  listar,
  doCaixa,
  abrirDecant,
  criar,
  editar,
  lotesDoFrasco,
  abrirFrasco,
  encerrarFrasco,
  registro,
  prepararVenda,
  registrarNaVenda,
  aoCancelarVenda,
  abrirComoTester,
};
