// ============================================================
// AURA. — Fechamento do mês do MEI (reforma 2027, entrega F1-5, 22/12/2026)
//
// Mês a mês, a loja MEI vê quanto vendeu com nota fiscal e sem nota. O
// servidor calcula; o app só desenha (Financeiro › Retirada, abaixo do
// quadro do MEI). Regras fechadas no mockup da Nina (f1-5-fechamento-mei):
//
// 1. Só empresa MEI (tax_regime 'mei', o mesmo e_mei de meiAnual). Fora do
//    MEI a resposta é { e_mei: false } e nenhum número. Uma empresa por vez:
//    o consolidado "Todas as lojas" não soma nada (o app nem chama).
//
// 2. O total do mês é o ponto do gráfico do Painel (F1-3): o total vem de
//    resultadoDoPeriodo.faturamentoPorMes, a MESMA função, com o mesmo
//    período (1º de janeiro até hoje no ano corrente, o ano inteiro nos
//    anteriores). As vendas da divisão saem da mesma seleção
//    (VENDAS_DO_PERIODO: venda concluída pela data da venda, fiado no dia da
//    venda, cancelada e troca fora, mês-calendário de São Paulo).
//
// 3. A conta fecha sempre, em centavos inteiros:
//      total      = com nota + sem nota
//      com nota   = mercadoria + serviço
//      sem nota   = para pessoa física (mercadoria + serviço) + para empresa
//    "Vendas para empresa" é um recorte à parte, já contado nas linhas de
//    cima (total, quantidade e quantas têm nota): nunca soma por cima.
//
// 4. "Com nota" = a venda ligada a pelo menos uma nota AUTORIZADA, não
//    cancelada e de produção:
//      - NFC-e e NF-e 55 de venda: nfce_emissions.sale_id = venda, tipo
//        'nfce', 'nfe' ou nulo (as antigas). A 'nfe_devolucao' não é nota de
//        venda e fica fora;
//      - NFS-e: nfse.source_type 'pdv_sale' + nfse.source_id = venda
//        (migration 438), ou o registro da emissão automática
//        (nfse_automatica origem 'venda' → nfse_id).
//    Status autorizado: o grupo "autorizada" de relatorioNotas.STATUS_GRUPOS
//    (autorizada, autorizado, authorized, emitida). Nota rejeitada,
//    cancelada, pendente ou de homologação: a venda fica em "Sem nota".
//    Produção pelo mesmo critério de services/limiteDeNotas.js (protocolo
//    'HOMOLOG-…' nunca; <tpAmb> do XML; sem XML, o ambiente da loja; NFS-e
//    de teste e série 49999 nunca).
//
// 5. "Para empresa" = CNPJ (14 dígitos) no cliente da venda, no tomador
//    gravado na venda (sales.nfse_tomador) ou no destinatário de uma nota
//    de venda ligada a ela. O resto é pessoa física.
//
// 6. Mercadoria × serviço: por item, pelo tipo do item (products.unit
//    'srv' é serviço; item sem produto é mercadoria). A venda mista reparte
//    o total da venda (já com o desconto) na proporção do bruto dos itens;
//    o serviço é arredondado ao centavo e a mercadoria fica com o resto, então
//    cada venda fecha no centavo.
//
// 7. Troca e devolução: o gráfico soma "Troca - Venda" e abate
//    "Troca - Devolucao"/"devolucao" (lançamentos sem venda ligada). Para o
//    total bater com o gráfico, a diferença líquida do mês (gráfico − vendas)
//    é repartida nas linhas na proporção do que cada uma vendeu no mês, pelo
//    maior resto (centavo a centavo). Mês sem venda e com troca: a diferença
//    vai para "Sem nota › Para pessoa física › Mercadoria". A quantidade de
//    vendas não muda com a troca.
//
// Duas consultas para o ano inteiro (faturamentoPorMes e a das vendas), em
// paralelo; a montagem é pura (montarFechamento) e testada sem banco.
// ============================================================
'use strict';

const db = require('../config/database');
const { STATUS_GRUPOS } = require('./relatorioNotas');
const { hojeEmSaoPaulo, empresaParaMei } = require('./meiAnual');

const FUSO = 'America/Sao_Paulo';
const STATUS_AUTORIZADA = [...STATUS_GRUPOS.autorizada];
const ANO_MINIMO = 2000;

const SO_DIGITOS = (col) => `regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g')`;
const E_CNPJ = (col) => `(length(${SO_DIGITOS(col)}) = 14)`;
const AUTORIZADA = (col) => `(lower(btrim(COALESCE(${col}, ''))) = ANY($4::text[]))`;

// Uma linha por venda do período: mês, total, bruto dos itens (todos e só
// serviço), se tem nota autorizada e se é para empresa.
// $1 empresa (uuid[] de um), $2 de, $3 até, $4 status autorizados.
// Montada na primeira chamada (resultadoDoPeriodo é lido na hora: os testes
// de outras rotas simulam aquele módulo inteiro).
let sqlMemo = null;
function sqlVendasDoAno() {
  if (sqlMemo) return sqlMemo;
  const { _sql, SQL_BRUTO_DA_LINHA } = require('./resultadoDoPeriodo');
  sqlMemo = `
  WITH v AS (${_sql.VENDAS_DO_PERIODO}),
  vs AS (
    SELECT v.id, v.total,
           to_char(s.created_at AT TIME ZONE '${FUSO}', 'YYYY-MM') AS mes,
           (${E_CNPJ('c.cpf_cnpj')} OR ${E_CNPJ("s.nfse_tomador->>'doc'")}) AS cnpj_venda
      FROM v
      JOIN sales s ON s.id = v.id
      LEFT JOIN customers c ON c.id = s.customer_id
  ),
  it AS (
    SELECT x.sale_id,
           SUM(x.bruto)                        AS bruto_itens,
           COALESCE(SUM(x.bruto) FILTER (WHERE x.servico), 0) AS bruto_servico
      FROM (
        SELECT si.sale_id,
               ${SQL_BRUTO_DA_LINHA} AS bruto,
               (lower(btrim(COALESCE(p.unit, ''))) = 'srv') AS servico
          FROM vs
          JOIN sale_items si ON si.sale_id = vs.id
          LEFT JOIN products p ON p.id = si.product_id
      ) x
     GROUP BY x.sale_id
  ),
  amb AS (
    SELECT (SELECT ambiente FROM nfce_config WHERE company_id = ($1::uuid[])[1]
             ORDER BY updated_at DESC NULLS LAST LIMIT 1) AS nfce,
           (SELECT ambiente FROM nfse_config WHERE company_id = ($1::uuid[])[1]
             ORDER BY updated_at DESC NULLS LAST LIMIT 1) AS nfse
  ),
  nf AS (
    SELECT e.sale_id,
           bool_or(${AUTORIZADA('e.status')}
                   AND e.cancelled_at IS NULL
                   AND COALESCE(e.protocolo, '') NOT LIKE 'HOMOLOG-%'
                   AND CASE
                         WHEN e.xml_signed LIKE '%<tpAmb>1</tpAmb>%' THEN true
                         WHEN e.xml_signed LIKE '%<tpAmb>2</tpAmb>%' THEN false
                         ELSE COALESCE(amb.nfce, '') = 'producao'
                       END) AS com_nota,
           bool_or(${E_CNPJ('e.customer_cpf')}) AS cnpj
      FROM nfce_emissions e, amb
     WHERE e.company_id = ANY($1::uuid[])
       AND e.sale_id IN (SELECT id FROM vs)
       AND (e.tipo IS NULL OR e.tipo IN ('nfce', 'nfe'))
     GROUP BY e.sale_id
  ),
  nsl AS (
    SELECT n.source_id AS sale_id, n.status, n.cancelled_at, n.ambiente, n.source_type,
           n.dps_serie, n.recipient_doc, n.recipient_type
      FROM nfse n
     WHERE n.company_id = ANY($1::uuid[])
       AND n.source_type = 'pdv_sale'
       AND n.source_id IN (SELECT id FROM vs)
    UNION ALL
    SELECT a.origem_id AS sale_id, n.status, n.cancelled_at, n.ambiente, n.source_type,
           n.dps_serie, n.recipient_doc, n.recipient_type
      FROM nfse_automatica a
      JOIN nfse n ON n.id = a.nfse_id
     WHERE a.company_id = ANY($1::uuid[])
       AND a.origem_tipo = 'venda'
       AND a.origem_id IN (SELECT id FROM vs)
  ),
  ns AS (
    SELECT nsl.sale_id,
           bool_or(${AUTORIZADA('nsl.status')}
                   AND nsl.cancelled_at IS NULL
                   AND nsl.source_type IS DISTINCT FROM 'teste'
                   AND COALESCE(btrim(nsl.dps_serie), '') <> '49999'
                   AND (nsl.ambiente = 'producao'
                        OR (nsl.ambiente IS NULL AND COALESCE(amb.nfse, '') = 'producao'))) AS com_nota,
           bool_or(${E_CNPJ('nsl.recipient_doc')} OR nsl.recipient_type = 'pj') AS cnpj
      FROM nsl, amb
     GROUP BY nsl.sale_id
  )
  SELECT vs.id, vs.mes, vs.total,
         COALESCE(it.bruto_itens, 0)   AS bruto_itens,
         COALESCE(it.bruto_servico, 0) AS bruto_servico,
         (COALESCE(nf.com_nota, false) OR COALESCE(ns.com_nota, false)) AS com_nota,
         (vs.cnpj_venda OR COALESCE(nf.cnpj, false) OR COALESCE(ns.cnpj, false)) AS para_empresa
    FROM vs
    LEFT JOIN it ON it.sale_id = vs.id
    LEFT JOIN nf ON nf.sale_id = vs.id
    LEFT JOIN ns ON ns.sale_id = vs.id`;
  return sqlMemo;
}

// ── Montagem (pura) ─────────────────────────────────────────────

function num(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

/** Reais (número ou texto numérico) → centavos inteiros. */
function emCentavos(v) {
  return Math.round(num(v) * 100);
}

/** Parte de serviço da venda, em centavos; a mercadoria fica com o resto. */
function servicoDaVenda(totalCent, brutoItens, brutoServico) {
  const bi = num(brutoItens);
  const bs = num(brutoServico);
  if (!(bi > 0) || !(bs > 0)) return 0;
  if (bs >= bi) return totalCent;
  const s = Math.round((totalCent * bs) / bi);
  // nunca passa do total nem fica do lado oposto do sinal
  if (totalCent >= 0) return Math.min(Math.max(s, 0), totalCent);
  return Math.max(Math.min(s, 0), totalCent);
}

/**
 * Reparte `valor` centavos (pode ser negativo) na proporção de `pesos`
 * (centavos ≥ 0), pelo maior resto. Soma exatamente `valor`. null se não
 * há peso.
 */
function repartir(valor, pesos) {
  const p = pesos.map((x) => (x > 0 ? x : 0));
  const soma = p.reduce((a, b) => a + b, 0);
  if (!soma) return null;
  const sinal = valor < 0 ? -1 : 1;
  const abs = Math.abs(valor);
  const exatos = p.map((x) => (abs * x) / soma);
  const base = exatos.map((x) => Math.floor(x));
  let resto = abs - base.reduce((a, b) => a + b, 0);
  const ordem = exatos
    .map((x, i) => ({ i, frac: x - Math.floor(x) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; resto > 0 && k < ordem.length; k += 1, resto -= 1) base[ordem[k].i] += 1;
  return base.map((x) => x * sinal);
}

// As 8 células do mês: nota (com/sem) × destino (pf/pj) × tipo (merc/serv).
const CELULAS = ['com_pf_m', 'com_pf_s', 'com_pj_m', 'com_pj_s', 'sem_pf_m', 'sem_pf_s', 'sem_pj_m', 'sem_pj_s'];

function mesVazio() {
  const c = {};
  for (const k of CELULAS) c[k] = 0;
  return { celulas: c, vendas: 0, com: 0, sem: 0, pj: 0, pj_com: 0, cent_vendas: 0 };
}

function ultimoDiaDoMes(ano, mes) {
  return new Date(Date.UTC(ano, mes, 0)).getUTCDate();
}

/**
 * Monta a resposta a partir das linhas de venda e do faturamento do gráfico.
 * @param {object} o
 * @param {number} o.ano
 * @param {string} o.hoje  'AAAA-MM-DD' de São Paulo
 * @param {Array}  o.vendas linhas de sqlVendasDoAno()
 *   ({ mes, total, bruto_itens, bruto_servico, com_nota, para_empresa })
 * @param {number[]} o.porMes  faturamentoPorMes(...).por_mes (12, em reais)
 */
function montarFechamento({ ano, hoje, vendas = [], porMes = [] }) {
  const anoHoje = parseInt(String(hoje).slice(0, 4), 10);
  const mesHoje = parseInt(String(hoje).slice(5, 7), 10);
  const ultimoMes = ano < anoHoje ? 12 : ano === anoHoje ? mesHoje : 0;

  const acc = Array.from({ length: 12 }, mesVazio);
  for (const r of vendas) {
    const mesTxt = String(r.mes || '');
    if (mesTxt.slice(0, 4) !== String(ano)) continue;
    const i = parseInt(mesTxt.slice(5, 7), 10) - 1;
    if (!(i >= 0 && i < 12)) continue;
    const m = acc[i];
    const total = emCentavos(r.total);
    const serv = servicoDaVenda(total, r.bruto_itens, r.bruto_servico);
    const merc = total - serv;
    const com = r.com_nota === true;
    const pj = r.para_empresa === true;
    const pre = `${com ? 'com' : 'sem'}_${pj ? 'pj' : 'pf'}_`;
    m.celulas[`${pre}m`] += merc;
    m.celulas[`${pre}s`] += serv;
    m.vendas += 1;
    m.cent_vendas += total;
    if (com) m.com += 1; else m.sem += 1;
    if (pj) {
      m.pj += 1;
      if (com) m.pj_com += 1;
    }
  }

  const meses = [];
  const noAno = { total: 0, vendas: 0, com_nota: 0, sem_nota: 0 };
  for (let i = 0; i < ultimoMes; i += 1) {
    const m = acc[i];
    const totalGrafico = Math.round(num(porMes[i]) * 100);
    // Troca/devolução do mês (lançamentos): o que o gráfico tem além das vendas.
    const trocas = totalGrafico - m.cent_vendas;
    const c = { ...m.celulas };
    if (trocas !== 0) {
      const partes = repartir(trocas, CELULAS.map((k) => c[k]));
      if (partes) CELULAS.forEach((k, j) => { c[k] += partes[j]; });
      else c.sem_pf_m += trocas;
    }

    const comM = c.com_pf_m + c.com_pj_m;
    const comS = c.com_pf_s + c.com_pj_s;
    const pfM = c.sem_pf_m;
    const pfS = c.sem_pf_s;
    const semPj = c.sem_pj_m + c.sem_pj_s;
    const comTotal = comM + comS;
    const semTotal = pfM + pfS + semPj;
    const total = comTotal + semTotal; // === totalGrafico

    const numMes = i + 1;
    const mm = String(numMes).padStart(2, '0');
    const fechado = !(ano === anoHoje && numMes === mesHoje);
    const ate = fechado ? `${ano}-${mm}-${String(ultimoDiaDoMes(ano, numMes)).padStart(2, '0')}` : hoje;

    meses.push({
      mes: `${ano}-${mm}`,
      fechado,
      ate,
      total,
      vendas: m.vendas,
      com_nota: { total: comTotal, vendas: m.com, mercadoria: comM, servico: comS },
      sem_nota: {
        total: semTotal,
        vendas: m.sem,
        pf: { total: pfM + pfS, mercadoria: pfM, servico: pfS },
        empresa: semPj,
      },
      para_empresa: {
        total: c.com_pj_m + c.com_pj_s + semPj,
        vendas: m.pj,
        com_nota: m.pj_com,
      },
      trocas,
    });
    noAno.total += total;
    noAno.vendas += m.vendas;
    noAno.com_nota += comTotal;
    noAno.sem_nota += semTotal;
  }

  return { e_mei: true, ano, hoje, unidade: 'centavos', meses, no_ano: noAno };
}

// ── Consulta ────────────────────────────────────────────────────

function anoPedido(raw, anoHoje) {
  if (raw == null || raw === '') return anoHoje;
  const s = String(raw).trim();
  const a = /^\d{4}$/.test(s) ? parseInt(s, 10) : NaN;
  if (!Number.isFinite(a) || a < ANO_MINIMO || a > anoHoje) {
    const e = new Error('Ano inválido: use um ano até o ano corrente, no formato AAAA');
    e.statusCode = 400;
    throw e;
  }
  return a;
}

/**
 * Fechamento do ano (mês a mês) de UMA empresa.
 * @returns {Promise<object|null>} null se a empresa não existe.
 */
async function fechamentoMei(companyId, { ano, agora = new Date(), client = db, company } = {}) {
  const c = company || await empresaParaMei(companyId, client);
  if (!c) return null;
  const hoje = hojeEmSaoPaulo(agora);
  const anoHoje = parseInt(hoje.slice(0, 4), 10);
  const a = anoPedido(ano, anoHoje);
  if (c.tax_regime !== 'mei') return { e_mei: false, ano: a, hoje };

  const de = `${a}-01-01`;
  const ate = a === anoHoje ? hoje : `${a}-12-31`;
  const { faturamentoPorMes } = require('./resultadoDoPeriodo');
  const [fat, vendas] = await Promise.all([
    faturamentoPorMes({ empresa: companyId, de, ate, client }),
    client.query(sqlVendasDoAno(), [[companyId], de, ate, STATUS_AUTORIZADA]),
  ]);
  return { company_id: c.id || companyId, ...montarFechamento({ ano: a, hoje, vendas: vendas.rows, porMes: fat.por_mes }) };
}

module.exports = {
  fechamentoMei,
  montarFechamento,
  servicoDaVenda,
  repartir,
  anoPedido,
  STATUS_AUTORIZADA,
  sqlVendasDoAno,
};
