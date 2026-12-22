// ============================================================
// AURA. — Números do MEI por ano (reforma 2027, entrega F1-1, 19/12/2026)
//
// Fonte única do limite de faturamento e do boleto (DAS-MEI) do MEI. Antes
// os números estavam fixos em cinco pontos do backend (R$ 81.000 e
// R$ 75,90, o INSS de 2025) e no app. Regra fechada pela Célia (PLANO da
// reforma, F1-1):
//
//   Ano   Limite    INSS                     ICMS   ISS    CBS + IBS
//   2026   81.000   81,05 (5% de 1.621)      1,00   5,00   não há
//   2027  110.000   5% do salário mínimo     1,00   5,00   1,00
//   2028  140.000   5% do salário mínimo     1,00   5,00   1,00
//
// - Salário mínimo de 2027 e 2028: ainda não confirmado. Enquanto for null,
//   o INSS do ano sai null e o boleto sai com `boleto_confirmado: false`
//   (nunca um valor chutado). Quando a Célia informar, é UMA linha na TABELA.
// - Ano depois do último da tabela: usa o último ano conhecido. Ano antes do
//   primeiro: usa o primeiro.
// - O ano é sempre o de São Paulo (America/Sao_Paulo), nunca o UTC: às
//   23h30 de 31/12 em São Paulo ainda é o ano que está acabando.
//
// Limite (LC 238/2026; Res. CGSN 190, art. 115, § 8º):
// - Comparado com as vendas do ANO-CALENDÁRIO (1º de janeiro até hoje, dia
//   de São Paulo), pelo mesmo Faturamento da aba Receitas do Financeiro
//   (services/resultadoDoPeriodo.js: vendas concluídas não canceladas +
//   trocas). Nada de companies.annual_revenue (campo parado) nem de janela
//   móvel de 12 meses.
// - Tolerância de 20%: até limite × 1,2 a loja paga a diferença em janeiro
//   e deixa o MEI no ano seguinte; acima disso sai do MEI desde o início do
//   ano (no ano da abertura, desde a abertura).
// - MEI aberto no ano: limite proporcional, o valor do mês em centavos vezes
//   os meses de atividade (levantamento da Célia, seção 8: R$ 9.166,67 por
//   mês em 2027). O mês da abertura conta inteiro e a margem de 20% vale
//   sobre o limite proporcional (confirmado pela Célia em 19/12/2026).
//
// Boleto pela atividade da loja: comércio paga ICMS, serviço paga ISS, os
// dois pagam os dois. A atividade vem do CNAE gravado (companies.
// cnae_principal, migration 366, e companies.cnaes, migration 015). Sem CNAE
// que a Aura saiba classificar, fica o comportamento de antes: serviço.
// ============================================================
'use strict';

const { todayInTimeZone } = require('../utils/birthdayCalc');

const FUSO = 'America/Sao_Paulo';

// Salário mínimo null = ainda não confirmado (a Célia informa).
// 2026: R$ 1.621,00 (Decreto 12.797/2025); INSS 81,05 e boleto de 82,05
// (comércio), 86,05 (serviço) ou 87,05 (os dois).
const TABELA = Object.freeze({
  2026: Object.freeze({ limite: 81000, salario_minimo: 1621, cbs_ibs: 0 }),
  2027: Object.freeze({ limite: 110000, salario_minimo: null, cbs_ibs: 1 }),
  2028: Object.freeze({ limite: 140000, salario_minimo: null, cbs_ibs: 1 }),
});

const INSS_PCT = 0.05;
const ICMS = 1.0;
const ISS = 5.0;
const TOLERANCIA = 0.2;
const ALERTAS_PCT = Object.freeze([60, 80, 100]);

// Declaração anual (DASN-SIMEI): prazo 31 de maio, lembrete no mês do prazo.
const DASN_SIMEI = Object.freeze({ mes: 5, dia: 31 });

// Documento fiscal em toda venda do MEI (Res. CGSN 190/2026, art. 106):
// desde 01/01/2027. Antes, só a venda para empresa (CNPJ).
const NOTA_EM_TODA_VENDA_DESDE = 2027;

const ATIVIDADES = ['comercio', 'servico', 'ambos'];
// Códigos antigos do backend (calculateMEIDAS, ?activity= do PDF).
const DE_LEGADO = { commerce: 'comercio', services: 'servico', both: 'ambos' };
const PARA_LEGADO = { comercio: 'commerce', servico: 'services', ambos: 'both' };

function centavos(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

// ── Data em São Paulo ──────────────────────────────────────────

/** 'AAAA-MM-DD' de hoje em São Paulo. */
function hojeEmSaoPaulo(agora = new Date()) {
  return todayInTimeZone(FUSO, agora);
}

/** Ano corrente em São Paulo. */
function anoEmSaoPaulo(agora = new Date()) {
  return parseInt(hojeEmSaoPaulo(agora).slice(0, 4), 10);
}

// ── Competência do boleto ──────────────────────────────────────
// O ano do boleto segue a COMPETÊNCIA, não o dia de hoje (Célia, D1). O
// boleto que vence em 20/01/2027 é da competência dez/2026: salário mínimo
// de 2026 e sem CBS + IBS. Os números de 2027 entram na competência
// jan/2027, que vence em 20/02/2027. O limite de faturamento NÃO muda: segue
// as vendas do ano-calendário.

/** Competência do boleto que vence em (ano, mês): o mês anterior. */
function competenciaDoVencimento(ano, mes) {
  const a = parseInt(ano, 10);
  const m = parseInt(mes, 10);
  return m === 1 ? { ano: a - 1, mes: 12 } : { ano: a, mes: m - 1 };
}

/**
 * Boleto do mês corrente (São Paulo): vence no dia 20 deste mês e é da
 * competência do mês anterior.
 */
function competenciaDoBoleto(agora = new Date()) {
  const hoje = hojeEmSaoPaulo(agora);
  const ano = parseInt(hoje.slice(0, 4), 10);
  const mes = parseInt(hoje.slice(5, 7), 10);
  const c = competenciaDoVencimento(ano, mes);
  return { ano: c.ano, mes: c.mes, vencimento: `${hoje.slice(0, 7)}-20` };
}

// ── Tabela por ano ─────────────────────────────────────────────

const ANOS = Object.keys(TABELA).map(Number).sort((a, b) => a - b);

/** Ano da tabela que vale para `ano` (último conhecido depois da tabela). */
function anoDaTabela(ano) {
  const a = parseInt(ano, 10);
  if (!Number.isFinite(a) || a <= ANOS[0]) return ANOS[0];
  let escolhido = ANOS[0];
  for (const x of ANOS) if (x <= a) escolhido = x;
  return escolhido;
}

/** Números do ano: limite, salário mínimo, INSS e as partes fixas do boleto. */
function numerosDoAno(ano) {
  const pedido = parseInt(ano, 10);
  const base = anoDaTabela(pedido);
  const t = TABELA[base];
  const inss = t.salario_minimo == null ? null : centavos(t.salario_minimo * INSS_PCT);
  return {
    ano: Number.isFinite(pedido) ? pedido : base,
    ano_da_tabela: base,
    limite: t.limite,
    limite_tolerancia: centavos(t.limite * (1 + TOLERANCIA)),
    tolerancia_pct: Math.round(TOLERANCIA * 100),
    salario_minimo: t.salario_minimo,
    inss,
    inss_confirmado: inss !== null,
    icms: ICMS,
    iss: ISS,
    cbs_ibs: t.cbs_ibs,
  };
}

/**
 * Salário mínimo do ano (piso do pró-labore e prévia da guia GPS), da mesma
 * TABELA. O ano escolhe a linha como em anoDaTabela. Linha com o salário
 * ainda não confirmado (null): o último confirmado antes dela, marcado com
 * `confirmado: false`. Nunca um número inventado.
 * @returns {{ valor: number|null, ano_da_tabela: number, confirmado: boolean }}
 */
function salarioMinimoDoAno(ano, tabela = TABELA) {
  const anos = Object.keys(tabela).map(Number).sort((a, b) => a - b);
  const a = parseInt(ano, 10);
  let i = 0;
  if (Number.isFinite(a)) anos.forEach((x, k) => { if (x <= a) i = k; });
  for (let k = i; k >= 0; k--) {
    const valor = tabela[anos[k]].salario_minimo;
    if (valor != null) return { valor, ano_da_tabela: anos[k], confirmado: k === i };
  }
  return { valor: null, ano_da_tabela: anos[i], confirmado: false };
}

// ── Atividade da loja ──────────────────────────────────────────

/** 'comercio' | 'servico' | 'ambos' a partir do código novo ou do antigo. */
function normalizarAtividade(v) {
  const s = String(v || '').trim().toLowerCase();
  if (ATIVIDADES.includes(s)) return s;
  if (DE_LEGADO[s]) return DE_LEGADO[s];
  return null;
}

function atividadeLegado(atividade) {
  return PARA_LEGADO[normalizarAtividade(atividade)] || 'services';
}

// Divisões do CNAE que a Aura não classifica sozinha (indústria, veículos,
// transporte e alimentação têm ocupação de ICMS e de ISS na mesma divisão:
// a tabela oficial, Anexo XI, é por CNAE completo). Ficam como "desconhecida",
// caem no padrão e a atividade sai `confirmada: false`. A Célia vai entregar
// o Anexo XI como dado (fora da F1-1).
function divisaoIncerta(div) {
  return (div >= 10 && div <= 33) || div === 45 || div === 49 || div === 56;
}

/** Classifica um CNAE: 'comercio' | 'servico' | null (não sei). */
function classificarCnae(cnae) {
  const d = String(cnae || '').replace(/\D/g, '');
  if (d.length < 2) return null;
  const div = parseInt(d.slice(0, 2), 10);
  // Comércio atacadista e varejista: a mesma regra de obligationsCalendar e
  // cnpjAnalysis (prefixo 46/47 = ICMS).
  if (div === 46 || div === 47) return 'comercio';
  if (divisaoIncerta(div)) return null;
  return 'servico';
}

function cnaesDaLoja(company) {
  const out = [];
  if (!company) return out;
  if (company.cnae_principal) out.push(company.cnae_principal);
  let j = company.cnaes;
  if (typeof j === 'string') {
    try { j = JSON.parse(j); } catch (_) { j = null; }
  }
  if (j && typeof j === 'object') {
    const p = j.principal;
    if (p) out.push(typeof p === 'object' ? (p.code || p.codigo) : p);
    for (const s of Array.isArray(j.secundarios) ? j.secundarios : []) {
      if (s) out.push(typeof s === 'object' ? (s.code || s.codigo) : s);
    }
  }
  return out.filter(Boolean);
}

/**
 * Atividade da loja para o boleto. Sem CNAE classificável, o padrão de
 * antes (serviço), com `origem: 'padrao'`. `confirmada` é false quando a
 * loja não tem CNAE classificável ou tem algum CNAE incerto (a divisão
 * entre ICMS e ISS do boleto pode mudar): o app mostra o boleto com aviso.
 */
function atividadeDaLoja(company) {
  const lidas = cnaesDaLoja(company).map(classificarCnae);
  const algumIncerto = lidas.some((c) => c === null);
  const classes = new Set(lidas.filter(Boolean));
  let atividade = null;
  if (classes.has('comercio') && classes.has('servico')) atividade = 'ambos';
  else if (classes.has('comercio')) atividade = 'comercio';
  else if (classes.has('servico')) atividade = 'servico';
  return atividade
    ? { atividade, origem: 'cnae', confirmada: !algumIncerto }
    : { atividade: 'servico', origem: 'padrao', confirmada: false };
}

// Aviso quando a atividade não está confirmada (texto curto, igual no app).
const AVISO_ATIVIDADE = 'O valor de ICMS ou ISS depende da atividade da loja. Confira no portal do MEI antes de pagar.';

/**
 * Atividade de um pedido: a que o app manda (?activity=) vale como
 * confirmada; senão a da loja pelo CNAE.
 */
function atividadeDoPedido(pedida, company) {
  const a = normalizarAtividade(pedida);
  if (a) return { atividade: a, confirmada: true };
  const l = atividadeDaLoja(company);
  return { atividade: l.atividade, confirmada: l.confirmada };
}

/** Marca o boleto (DAS) com o sinal da atividade e o aviso quando falta. */
function marcarAtividade(das, confirmada) {
  const out = { ...das, atividade_confirmada: confirmada === true };
  if (!out.atividade_confirmada) out.aviso_atividade = AVISO_ATIVIDADE;
  return out;
}

// ── Boleto do mês ──────────────────────────────────────────────

/**
 * Partes do boleto do ano para a atividade. Com o INSS desconhecido, `inss`
 * e `total` saem null e `boleto_confirmado` false; `parte_conhecida` soma o
 * que já se sabe (ICMS, ISS, CBS + IBS).
 */
function boletoDoMes(ano, atividade) {
  const n = numerosDoAno(ano);
  const a = normalizarAtividade(atividade) || 'servico';
  const icms = a === 'comercio' || a === 'ambos' ? n.icms : 0;
  const iss = a === 'servico' || a === 'ambos' ? n.iss : 0;
  const parte = centavos(icms + iss + n.cbs_ibs);
  return {
    ano: n.ano,
    atividade: a,
    inss: n.inss,
    icms,
    iss,
    cbs_ibs: n.cbs_ibs,
    parte_conhecida: parte,
    total: n.inss === null ? null : centavos(n.inss + parte),
    boleto_confirmado: n.inss !== null,
  };
}

// ── Limite ─────────────────────────────────────────────────────

const p2 = (n) => String(n).padStart(2, '0');

/**
 * 'AAAA-MM-DD' de uma data de calendário. companies.opening_date é DATE e o
 * pg a entrega como meia-noite no fuso do SERVIDOR (UTC no Railway; o
 * config/database só tem parser de NUMERIC). Converter essa meia-noite para
 * São Paulo recuava um dia (01/02 virava 31/01). Meia-noite UTC: os campos
 * UTC; meia-noite local: os campos locais; outro horário (timestamp de
 * verdade): o dia em São Paulo.
 */
function dataIso(v) {
  if (!v) return null;
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    if (v.getUTCHours() === 0 && v.getUTCMinutes() === 0 && v.getUTCSeconds() === 0 && v.getUTCMilliseconds() === 0) {
      return `${v.getUTCFullYear()}-${p2(v.getUTCMonth() + 1)}-${p2(v.getUTCDate())}`;
    }
    if (v.getHours() === 0 && v.getMinutes() === 0 && v.getSeconds() === 0 && v.getMilliseconds() === 0) {
      return `${v.getFullYear()}-${p2(v.getMonth() + 1)}-${p2(v.getDate())}`;
    }
    return hojeEmSaoPaulo(v);
  }
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/**
 * Limite do ano. MEI aberto no próprio ano: o valor do mês arredondado em
 * centavos (R$ 9.166,67 em 2027) × meses de atividade; o mês da abertura
 * conta inteiro (Célia, portão fiscal de 19/12/2026). Nunca passa do limite
 * do ano (12 × 9.166,67 = 110.000,04 fica em 110.000).
 */
function limiteDoAno(ano, abertura) {
  const n = numerosDoAno(ano);
  const iso = dataIso(abertura);
  if (iso && parseInt(iso.slice(0, 4), 10) === n.ano) {
    const mes = parseInt(iso.slice(5, 7), 10);
    const meses = 12 - mes + 1;
    const mensal = centavos(n.limite / 12);
    const limite = Math.min(centavos(mensal * meses), n.limite);
    return { limite, mensal, anual: n.limite, proporcional: true, meses_de_atividade: meses };
  }
  return { limite: n.limite, anual: n.limite, proporcional: false, meses_de_atividade: 12 };
}

function fmtBRL(v) {
  return 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** "R$ 132.000" (sem centavos quando redondo) ou "R$ 66.000,02". */
function fmtBRLCurto(v) {
  const n = Number(v || 0);
  const inteiro = Number.isInteger(centavos(n));
  return 'R$ ' + n.toLocaleString('pt-BR', { minimumFractionDigits: inteiro ? 0 : 2, maximumFractionDigits: 2 });
}

// Frases da margem de 20% (texto da Célia, portão fiscal de 19/12/2026). A
// mesma frase no app, no PDF e nos relatórios: todos leem `mensagem` daqui.
const SAIDA_NO_PORTAL = 'A saída é comunicada no Portal do Simples até o fim do mês seguinte. Fale com o seu contador.';
function mensagemAte20(teto) {
  return `Passou do limite. Até ${fmtBRLCurto(teto)} (20% a mais), a regra é pagar a diferença de imposto em janeiro, sem multa, e deixar o MEI no ano seguinte. ${SAIDA_NO_PORTAL}`;
}
function mensagemAcima20(proporcional) {
  const desde = proporcional ? 'desde a abertura da empresa' : 'desde 1º de janeiro deste ano';
  return `Passou de 20% do limite. A regra é deixar o MEI ${desde}, com o imposto do ano recalculado. ${SAIDA_NO_PORTAL}`;
}

/**
 * Situação do faturamento contra o limite. Alertas em 60, 80 e 100%.
 * faixa: dentro_do_limite | paga_diferenca_em_janeiro | sai_do_mei
 */
function situacaoDoLimite(faturamento, limite, { proporcional = false } = {}) {
  const fat = centavos(faturamento || 0);
  const lim = Number(limite) || 0;
  const tolerancia = centavos(lim * (1 + TOLERANCIA));
  // Comparações em centavos inteiros e percentual truncado (nunca para
  // cima): 99,96% mostra 99,9% com o nível de 80%, não "100%" com aviso de
  // 80%. O texto, o número e o nível dizem a mesma coisa.
  const fatC = Math.round(fat * 100);
  const limC = Math.round(lim * 100);
  const atinge = (p) => limC > 0 && fatC * 100 >= limC * p;
  const pct = limC > 0 ? (fatC / limC) * 100 : 0;
  const pctExibido = Math.floor(pct * 10 + 1e-9) / 10;
  let faixa = 'dentro_do_limite';
  if (fatC > limC) faixa = fatC <= Math.round(tolerancia * 100) ? 'paga_diferenca_em_janeiro' : 'sai_do_mei';

  const pctTxt = String(Math.floor(pctExibido));
  let mensagem = null;
  if (faixa === 'sai_do_mei') {
    mensagem = mensagemAcima20(proporcional);
  } else if (faixa === 'paga_diferenca_em_janeiro') {
    mensagem = mensagemAte20(tolerancia);
  } else if (atinge(100)) {
    mensagem = 'Você chegou ao limite do MEI deste ano. Fale com seu contador.';
  } else if (atinge(80)) {
    mensagem = `Você já usou ${pctTxt}% do limite do MEI deste ano. Vale conversar com seu contador.`;
  } else if (atinge(60)) {
    mensagem = `Você já usou ${pctTxt}% do limite do MEI deste ano.`;
  }

  return {
    faturamento: fat,
    limite: lim,
    limite_tolerancia: tolerancia,
    used_pct: pctExibido,
    remaining: centavos(Math.max(lim - fat, 0)),
    alert_level: atinge(100) ? 'critical' : atinge(80) ? 'warning' : atinge(60) ? 'info' : null,
    faixa,
    mensagem,
  };
}

// ── Faturamento do ano (banco) ─────────────────────────────────

/**
 * Faturamento do ano-calendário da loja: 1º de janeiro até hoje (ou até 31/12
 * para ano passado), dia de São Paulo. Mesmo número da aba Receitas.
 *
 * F1-3 (Painel do MEI, 21/12/2026): sai também `por_mes`, o total de cada mês
 * (jan..dez; meses que ainda não chegaram = 0), da mesma consulta do
 * Faturamento agrupada por mês (resultadoDoPeriodo.faturamentoPorMes). O
 * `faturamento` é a soma dos 12 em centavos inteiros: o gráfico do ano fecha
 * exatamente com o número do limite.
 */
async function faturamentoDoAno(companyId, { ano, agora = new Date(), client } = {}) {
  const { faturamentoPorMes } = require('./resultadoDoPeriodo');
  const hoje = hojeEmSaoPaulo(agora);
  const a = parseInt(ano, 10) || parseInt(hoje.slice(0, 4), 10);
  const anoAtual = parseInt(hoje.slice(0, 4), 10);
  const de = `${a}-01-01`;
  const ate = a === anoAtual ? hoje : `${a}-12-31`;
  if (a > anoAtual) return { ano: a, de, ate: de, faturamento: 0, por_mes: new Array(12).fill(0) };
  const opts = { empresa: companyId, de, ate };
  if (client) opts.client = client;
  const r = await faturamentoPorMes(opts);
  return { ano: a, de, ate, faturamento: centavos(r.faturamento || 0), por_mes: r.por_mes };
}

/** Linha da empresa com o que os números precisam. */
async function empresaParaMei(companyId, client) {
  const db = client || require('../config/database');
  const { rows } = await db.query(
    `SELECT id, tax_regime, cnae_principal, cnaes, opening_date
       FROM companies WHERE id = $1`,
    [companyId]
  );
  return rows[0] || null;
}

/**
 * Tudo que o app mostra do MEI de UMA empresa (multi-CNPJ: cada empresa tem
 * o seu limite e o seu boleto; o app chama por empresa).
 */
async function meiDaEmpresa(companyId, { agora = new Date(), client, company } = {}) {
  const c = company || await empresaParaMei(companyId, client);
  if (!c) return null;
  const hoje = hojeEmSaoPaulo(agora);
  const ano = parseInt(hoje.slice(0, 4), 10);
  const numeros = numerosDoAno(ano);
  const competencia = competenciaDoBoleto(agora);
  const { atividade, origem, confirmada } = atividadeDaLoja(c);
  const lim = limiteDoAno(ano, c.opening_date);
  const eMei = c.tax_regime === 'mei';

  let faturamento = null;
  let porMes = null;
  let situacao = null;
  if (eMei) {
    const f = await faturamentoDoAno(companyId, { ano, agora, client });
    faturamento = f.faturamento;
    porMes = f.por_mes;
    situacao = situacaoDoLimite(faturamento, lim.limite, { proporcional: lim.proporcional });
  }

  return {
    company_id: c.id || companyId,
    regime: c.tax_regime || null,
    e_mei: eMei,
    ano,
    hoje,
    numeros,
    atividade,
    atividade_origem: origem,
    atividade_confirmada: confirmada,
    // Boleto do mês: ano da competência (vence em 20 deste mês).
    competencia,
    boleto: marcarAtividade(boletoDoMes(competencia.ano, atividade), confirmada),
    limite: {
      valor: lim.limite,
      anual: lim.anual,
      tolerancia: centavos(lim.limite * (1 + TOLERANCIA)),
      proporcional: lim.proporcional,
      meses_de_atividade: lim.meses_de_atividade,
      alertas_pct: ALERTAS_PCT,
    },
    faturamento_do_ano: faturamento,
    // F1-3: 12 números (jan..dez do ano corrente; meses futuros 0) que somam
    // exatamente faturamento_do_ano. null fora do MEI, como o faturamento.
    faturamento_por_mes: porMes,
    situacao,
    declaracao_anual: { prazo: `${ano}-${String(DASN_SIMEI.mes).padStart(2, '0')}-${DASN_SIMEI.dia}` },
    fonte: 'Vendas concluídas do ano, de 1º de janeiro até hoje (horário de Brasília), sem as canceladas.',
  };
}

module.exports = {
  TABELA,
  INSS_PCT,
  TOLERANCIA,
  ALERTAS_PCT,
  DASN_SIMEI,
  NOTA_EM_TODA_VENDA_DESDE,
  hojeEmSaoPaulo,
  anoEmSaoPaulo,
  competenciaDoBoleto,
  competenciaDoVencimento,
  anoDaTabela,
  numerosDoAno,
  salarioMinimoDoAno,
  normalizarAtividade,
  atividadeLegado,
  classificarCnae,
  atividadeDaLoja,
  atividadeDoPedido,
  marcarAtividade,
  AVISO_ATIVIDADE,
  boletoDoMes,
  limiteDoAno,
  situacaoDoLimite,
  faturamentoDoAno,
  empresaParaMei,
  meiDaEmpresa,
  fmtBRL,
  fmtBRLCurto,
};
