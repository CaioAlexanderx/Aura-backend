// ============================================================
// AURA. — Em que carro a peca serve (Mecanica e Autopecas, fase 2,
// migrations 523 e 524)
//
// Contrato: mecanica-autopecas-16-12/mecanica-fase2-contrato.md. Mockup:
// index.html, telas 4 e 5.
//
// Duas partes:
//   1. REGRAS PURAS (sem banco), espelhadas no app em utils/aplicacoes.ts
//      com a MESMA tabela de casos nos testes: chaveDoNome, chaveDoCodigo,
//      normalizarMotor, serveNoCarro, faixasDeAno, separarBuscaDoCarro.
//   2. LEITURA E ESCRITA (recebem `db`): catalogo, indice, ficha da peca,
//      "pecas para este carro", "serve neste carro?", planilha e desfazer.
//
// Escopo:
//   - a aplicacao segue a PECA: company_id = products.company_id e a
//     visibilidade e productVisibilityWhere (o compartilhado do grupo leva
//     as aplicacoes junto, como o PATCH do produto);
//   - montadoras da Aura (company_id NULL) valem para todos; montadoras e
//     modelos digitados valem para o grupo (companyGroupWhere);
//   - MODELO E (montadora_id, chave), nunca o id: duas filiais podem criar
//     "Gol" ao mesmo tempo (a UNIQUE e por empresa). Leitura e comparacao
//     agrupam por (montadora_id, chave).
//
// GET nunca grava: modelo novo so nasce no PUT, no POST /montadoras e na
// planilha. Aviso, nao trava: "serve" devolve um resultado e um texto.
// ============================================================
'use strict';

const { productVisibilityWhere, companyGroupWhere } = require('../utils/companyGroup');

// ─── limites ────────────────────────────────────────────────
const MAX_APLICACOES_POR_PECA = 300;
const MAX_CODIGOS_POR_PECA = 30;
const MAX_MOTORES = 8;
const MAX_CODIGO = 40;
const MAX_OBSERVACAO = 120;
const MAX_NOME = 60;
const MAX_LINHAS_IMPORTACAO = 5000;
const MAX_PECAS_DO_CARRO = 200;
const ANO_MIN = 1900;
const ANO_MAX = 2100;
// Ano que a BUSCA entende como ano do carro (4 digitos, plausivel).
const ANO_BUSCA_MIN = 1950;
// Teto do indice inteiro (medido em 18/12/2026, ver o PR): acima disso o
// indice vem por montadora (GET /indice?montadora_id=), e o app pede a
// montadora que a pessoa escolheu ou digitou.
const TETO_APLICACOES_NO_INDICE = 250000;

class ErroAplicacao extends Error {
  constructor(status, code, error, extra) {
    super(error);
    this.status = status;
    this.body = { error, code, ...(extra || {}) };
  }
}
const invalido = (error) => new ErroAplicacao(400, 'APLICACAO_INVALIDA', error);

// ─── 1. regras puras ────────────────────────────────────────

function limparTexto(raw) {
  return String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Nome sem acento, minusculo, espaco unico: "Citroën  C3" -> "citroen c3". */
function chaveDoNome(raw) {
  return limparTexto(raw).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

/** Codigo so com letras e digitos, maiusculo: "5U0 698-151" -> "5U0698151". */
function chaveDoCodigo(raw) {
  return limparTexto(raw).normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** "1,6", "1.6L", "1.6 16v" -> "1.6"; "2" -> "2.0"; o resto -> null. */
function normalizarMotor(raw) {
  const s = limparTexto(raw).toLowerCase();
  let m = s.match(/^(\d)[.,](\d)(?:\s*l)?(?:\b.*)?$/);
  if (m) return `${m[1]}.${m[2]}`;
  m = s.match(/^(\d)(?:\s*l)?$/);
  if (m) return `${m[1]}.0`;
  return null;
}

/** Lista de motores: normaliza, tira repetido, ordena. Invalido -> erro. */
function lerMotores(raw) {
  // Texto da planilha: "1.0 · 1.6", "1.0/1.6", "1.0, 1.6", "1.6 16v". A
  // virgula sem espaco e decimal ("1,6"); "16v" e "8v" (valvulas) sao ignorados.
  const lista = Array.isArray(raw) ? raw : (raw == null || raw === '' ? [] : String(raw).split(/[;/|·]+|,\s+|\s+/));
  const saida = [];
  for (const item of lista) {
    if (limparTexto(item) === '' || /^\d{1,2}v$/i.test(limparTexto(item))) continue;
    const m = normalizarMotor(item);
    if (!m) throw invalido(`Motor "${limparTexto(item)}" não reconhecido. Use, por exemplo, 1.0 ou 1.6.`);
    if (!saida.includes(m)) saida.push(m);
  }
  if (saida.length > MAX_MOTORES) throw invalido(`No máximo ${MAX_MOTORES} motores por veículo.`);
  return saida.sort();
}

/** Ano: inteiro 1900..2100, vazio = null. */
function lerAno(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < ANO_MIN || n > ANO_MAX) throw invalido('Ano inválido.');
  return n;
}

/**
 * Uma aplicacao casa com um carro?
 *   aplicacao = { montadora_id, modelo_chave, ano_de, ano_ate, motores }
 *   carro     = { montadora_id, modelo_chave?, ano?, motor? }
 * Montadora igual; modelo nulo ou igual; ano nao informado ou dentro da
 * faixa (lado nulo = aberto); motor nao informado, lista vazia ou contem.
 */
function aplicacaoCasa(a, carro) {
  if (!a || !a.montadora_id || !carro || !carro.montadora_id) return false;
  if (String(a.montadora_id) !== String(carro.montadora_id)) return false;
  if (a.modelo_chave && carro.modelo_chave && a.modelo_chave !== carro.modelo_chave) return false;
  if (a.modelo_chave && !carro.modelo_chave) return false;
  const ano = carro.ano == null ? null : Number(carro.ano);
  if (ano != null) {
    if (a.ano_de != null && ano < a.ano_de) return false;
    if (a.ano_ate != null && ano > a.ano_ate) return false;
  }
  const motor = carro.motor ? normalizarMotor(carro.motor) : null;
  if (motor && Array.isArray(a.motores) && a.motores.length > 0 && !a.motores.includes(motor)) return false;
  return true;
}

/**
 * 'serve' | 'qualquer_carro' | 'nao_marcada' | 'sem_marcacao'.
 * Uma linha com montadora_id nulo = "Serve em qualquer carro".
 */
function serveNoCarro(aplicacoes, carro) {
  const lista = Array.isArray(aplicacoes) ? aplicacoes : [];
  if (lista.length === 0) return 'sem_marcacao';
  if (lista.some((a) => a.montadora_id && aplicacaoCasa(a, carro))) return 'serve';
  if (lista.some((a) => !a.montadora_id)) return 'qualquer_carro';
  return 'nao_marcada';
}

/**
 * Chips de ano de um modelo, partidos nos pontos de corte das faixas: as
 * faixas 2009-2016 e 2013-2016 viram "2009 a 2012" e "2013 a 2016". Cada
 * aplicacao cobre um chip inteiro ou nenhum pedaco dele. So os chips que
 * alguma aplicacao cobre; mais de 8 -> [] (a tela mostra o campo "Ano").
 * Saida: [{ de, ate }] com lado nulo = aberto.
 */
function faixasDeAno(aplicacoes) {
  const lista = (aplicacoes || []).filter((a) => a && (a.ano_de != null || a.ano_ate != null));
  if (lista.length === 0) return [];
  const pontos = new Set();
  let abertoEmbaixo = false;
  let abertoEmCima = false;
  for (const a of lista) {
    if (a.ano_de != null) pontos.add(a.ano_de); else abertoEmbaixo = true;
    if (a.ano_ate != null) pontos.add(a.ano_ate + 1); else abertoEmCima = true;
  }
  const p = [...pontos].sort((x, y) => x - y);
  const chips = [];
  if (abertoEmbaixo) chips.push({ de: null, ate: p[0] - 1 });
  for (let i = 0; i < p.length - 1; i += 1) chips.push({ de: p[i], ate: p[i + 1] - 1 });
  if (abertoEmCima) chips.push({ de: p[p.length - 1], ate: null });
  const cobertos = chips.filter((c) => lista.some((a) => cobreChip(a, c)));
  return cobertos.length > 8 ? [] : cobertos;
}

/** A aplicacao cobre o chip inteiro? */
function cobreChip(a, c) {
  const deOk = a.ano_de == null || (c.de != null && a.ano_de <= c.de);
  const ateOk = a.ano_ate == null || (c.ate != null && a.ano_ate >= c.ate);
  return deOk && ateOk;
}

/** "2009 a 2012", "2015", "até 2012", "2017 em diante", "todos os anos". */
function textoDaFaixa(de, ate) {
  if (de != null && ate != null) return de === ate ? String(de) : `${de} a ${ate}`;
  if (de == null && ate != null) return `até ${ate}`;
  if (de != null && ate == null) return `${de} em diante`;
  return 'todos os anos';
}

/**
 * Separa da busca os termos de carro. catalogo = { montadoras: [{ id,
 * chave, apelidos }], modelos: [{ montadora_id, chave }] }.
 *   - montadora (nome ou apelido) e modelo do catalogo, ate 3 palavras
 *     ("land rover", "grand siena"), a mais longa primeiro;
 *   - ano (4 digitos, 1950..2100) e motor ("1.6") SO contam como carro
 *     quando ha montadora ou modelo na busca: "filtro 2000" e "2015" (SKU)
 *     continuam busca de texto.
 * Saida: { resto: [palavras], termos: [palavras de carro], carro } com
 * carro = null ou { montadoras: [ids], modelos: [{ montadora_id, chave }],
 * ano, motor }.
 */
function separarBuscaDoCarro(texto, catalogo) {
  const palavras = chaveDoNome(texto).split(' ').filter(Boolean);
  const vazio = { resto: palavras, termos: [], carro: null };
  if (palavras.length === 0 || !catalogo) return vazio;
  const porMontadora = new Map();
  for (const m of catalogo.montadoras || []) {
    for (const k of [m.chave, ...(m.apelidos || [])]) {
      if (!k) continue;
      if (!porMontadora.has(k)) porMontadora.set(k, new Set());
      porMontadora.get(k).add(String(m.id));
    }
  }
  const porModelo = new Map();
  for (const mo of catalogo.modelos || []) {
    if (!mo.chave) continue;
    if (!porModelo.has(mo.chave)) porModelo.set(mo.chave, []);
    porModelo.get(mo.chave).push({ montadora_id: String(mo.montadora_id), chave: mo.chave });
  }
  const resto = [];
  const termos = [];
  const montadoras = new Set();
  let modelos = null;
  const numericos = [];
  for (let i = 0; i < palavras.length;) {
    let achou = false;
    for (let n = Math.min(3, palavras.length - i); n >= 1 && !achou; n -= 1) {
      const frase = palavras.slice(i, i + n).join(' ');
      if (porMontadora.has(frase)) {
        for (const id of porMontadora.get(frase)) montadoras.add(id);
        termos.push(frase); i += n; achou = true;
      } else if (porModelo.has(frase)) {
        modelos = (modelos || []).concat(porModelo.get(frase));
        termos.push(frase); i += n; achou = true;
      }
    }
    if (achou) continue;
    const w = palavras[i];
    if (/^\d{4}$/.test(w) && Number(w) >= ANO_BUSCA_MIN && Number(w) <= ANO_MAX) numericos.push({ w, ano: Number(w) });
    else if (/^\d[.,]\d$/.test(w)) numericos.push({ w, motor: normalizarMotor(w) });
    else resto.push(w);
    i += 1;
  }
  if (montadoras.size === 0 && !modelos) return vazio;
  let ano = null;
  let motor = null;
  for (const x of numericos) {
    if (x.ano != null && ano == null) { ano = x.ano; termos.push(x.w); } else if (x.motor && !motor) { motor = x.motor; termos.push(x.w); } else resto.push(x.w);
  }
  if (modelos && montadoras.size > 0) {
    const filtrados = modelos.filter((mo) => montadoras.has(mo.montadora_id));
    if (filtrados.length > 0) modelos = filtrados;
  }
  return { resto, termos, carro: { montadoras: [...montadoras], modelos: modelos || [], ano, motor } };
}

/** Alguma aplicacao satisfaz o carro da busca (separarBuscaDoCarro)? */
function aplicacoesCasamComBusca(aplicacoes, carro) {
  if (!carro) return true;
  for (const a of aplicacoes || []) {
    if (!a.montadora_id) return true; // serve em qualquer carro
    const mid = String(a.montadora_id);
    if (carro.modelos.length > 0) {
      const ok = carro.modelos.some((mo) => mo.montadora_id === mid && (!a.modelo_chave || a.modelo_chave === mo.chave));
      if (!ok) continue;
    } else if (!carro.montadoras.includes(mid)) continue;
    if (carro.ano != null && ((a.ano_de != null && carro.ano < a.ano_de) || (a.ano_ate != null && carro.ano > a.ano_ate))) continue;
    if (carro.motor && a.motores && a.motores.length > 0 && !a.motores.includes(carro.motor)) continue;
    return true;
  }
  return false;
}

/**
 * A peca passa na busca? peca = { texto (o haystack ja normalizado),
 * aplicacoes }; busca = saida de separarBuscaDoCarro. As palavras que
 * sobram tem de estar no texto; os termos de carro, numa mesma aplicacao
 * (ou a peca serve em qualquer carro) OU todos no proprio texto ("Filtro
 * 2000", SKU "2015-A").
 */
function pecaPassaNaBusca(peca, busca) {
  const texto = peca.texto || '';
  for (const w of busca.resto) if (!texto.includes(w)) return false;
  if (!busca.carro) return true;
  if (aplicacoesCasamComBusca(peca.aplicacoes, busca.carro)) return true;
  return busca.termos.every((t) => texto.includes(t));
}

/** Nome do carro para o aviso: "Gol 2015", "Volkswagen 1.6". */
function nomeDoCarro({ montadora, modelo, ano, motor }) {
  return [modelo || montadora || 'este carro', motor || null, ano || null].filter(Boolean).join(' ');
}

function avisoDoResultado(resultado, carroNome) {
  if (resultado === 'nao_marcada') return `Esta peça não está marcada para ${carroNome}. Confira antes de aplicar.`;
  if (resultado === 'sem_marcacao') return 'Esta peça ainda não tem veículo ligado.';
  return null;
}

// ─── 2. banco ───────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ehUuid = (v) => UUID.test(String(v || ''));

/** 42P01 (base sem a 523/524): GET devolve vazio; escrita, 503. */
const semTabela = (err) => !!(err && err.code === '42P01');
function indisponivel() {
  return new ErroAplicacao(503, 'APLICACAO_INDISPONIVEL', 'Esta função ainda está sendo instalada. Tente de novo em alguns minutos.');
}

const SQL_MONTADORA_VISIVEL = (cid, alias = 'm.') => `(${alias}company_id IS NULL OR ${companyGroupWhere(cid, alias)})`;

/** Catalogo: montadoras visiveis e modelos do grupo, um por (montadora_id, chave). */
async function catalogo(db, companyId) {
  try {
    const [m, mo] = await Promise.all([
      db.query(
        `SELECT m.id, m.nome, m.chave, m.apelidos, (m.company_id IS NOT NULL) AS da_loja
           FROM montadoras m WHERE ${SQL_MONTADORA_VISIVEL('$1')} ORDER BY m.nome`, [companyId]),
      db.query(
        `SELECT DISTINCT ON (mo.montadora_id, mo.chave) mo.id, mo.montadora_id, mo.nome, mo.chave
           FROM veiculo_modelos mo WHERE ${companyGroupWhere('$1', 'mo.')}
          ORDER BY mo.montadora_id, mo.chave, mo.criado_em, mo.id`, [companyId]),
    ]);
    return {
      montadoras: m.rows.map((r) => ({ id: r.id, nome: r.nome, chave: r.chave, apelidos: r.apelidos || [], da_loja: r.da_loja === true })),
      modelos: mo.rows.map((r) => ({ id: r.id, montadora_id: r.montadora_id, nome: r.nome, chave: r.chave }))
        .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')),
    };
  } catch (err) {
    if (semTabela(err)) return { montadoras: [], modelos: [] };
    throw err;
  }
}

/** "Outra montadora": acha pela chave (Aura + grupo, nome ou apelido) ou cria na loja. */
async function criarMontadora(db, companyId, nomeBruto) {
  const nome = limparTexto(nomeBruto);
  if (!nome || nome.length > MAX_NOME) throw invalido('Escreva o nome da montadora (até 60 letras).');
  const chave = chaveDoNome(nome);
  try {
    const achada = await db.query(
      `SELECT m.id, m.nome, m.chave, m.apelidos, (m.company_id IS NOT NULL) AS da_loja
         FROM montadoras m
        WHERE ${SQL_MONTADORA_VISIVEL('$1')} AND (m.chave = $2 OR $2 = ANY (m.apelidos))
        ORDER BY (m.company_id IS NULL) DESC, m.criado_em LIMIT 1`, [companyId, chave]);
    if (achada.rows[0]) return { criada: false, montadora: { ...achada.rows[0], apelidos: achada.rows[0].apelidos || [] } };
    const { rows } = await db.query(
      `INSERT INTO montadoras (company_id, nome, chave) VALUES ($1, $2, $3)
       ON CONFLICT (company_id, chave) WHERE company_id IS NOT NULL DO UPDATE SET nome = montadoras.nome
       RETURNING id, nome, chave, apelidos, true AS da_loja`, [companyId, nome, chave]);
    return { criada: true, montadora: { ...rows[0], apelidos: rows[0].apelidos || [] } };
  } catch (err) {
    if (semTabela(err)) throw indisponivel();
    throw err;
  }
}

/**
 * O indice da tela e da busca, compacto:
 *   { versao: 1, completo, total_aplicacoes,
 *     montadoras: [{ id, nome, chave, apelidos }],      -- so as usadas
 *     modelos: [[montadora_idx, chave, nome]],           -- um por (montadora, chave)
 *     pecas: [[product_id, qualquer(0|1), [[mi, moi|-1, de|0, ate|0, "1.0 1.6"]], ["codigo"]]] }
 * Escopo: { companyId } (a loja, productVisibilityWhere) ou { companyIds }
 * (consolidado do dono). montadoraId: so as aplicacoes dessa montadora
 * (modo por montadora, acima do teto). Sem a 523/524: indice vazio.
 */
async function indice(db, { companyId, companyIds, montadoraId = null }) {
  const vazio = { versao: 1, completo: true, total_aplicacoes: 0, montadoras: [], modelos: [], pecas: [] };
  const params = [];
  let vis;
  if (companyIds) { params.push(companyIds); vis = 'p.company_id = ANY($1::uuid[])'; }
  else { params.push(companyId); vis = productVisibilityWhere('$1', 'p.'); }
  let filtroM = '';
  if (montadoraId) { params.push(montadoraId); filtroM = ` AND a.montadora_id = $${params.length}`; }
  try {
    const total = await db.query(
      `SELECT count(*)::int AS n FROM peca_aplicacoes a JOIN products p ON p.id = a.product_id
        WHERE p.is_active IS NOT FALSE AND ${vis}${filtroM}`, params);
    const n = total.rows[0] ? total.rows[0].n : 0;
    if (!montadoraId && n > TETO_APLICACOES_NO_INDICE) {
      // Grande demais para um aparelho: o app pede por montadora.
      return { ...vazio, completo: false, total_aplicacoes: n, por_montadora: await contagemPorMontadora(db, vis, params) };
    }
    const { rows } = await db.query(
      `WITH vis AS (
         SELECT p.id FROM products p WHERE p.is_active IS NOT FALSE AND ${vis}
       ), ap AS (
         SELECT a.product_id,
                bool_or(a.montadora_id IS NULL) AS qualquer,
                json_agg(json_build_array(a.montadora_id, a.modelo_id, a.ano_de, a.ano_ate, array_to_string(a.motores, ' '))
                         ORDER BY a.criado_em, a.id) FILTER (WHERE a.montadora_id IS NOT NULL) AS aps
           FROM peca_aplicacoes a
           JOIN vis ON vis.id = a.product_id
          WHERE true${filtroM}
          GROUP BY a.product_id
       ), co AS (
         SELECT c.product_id, json_agg(c.codigo ORDER BY c.tipo, c.ordem) AS cods
           FROM peca_codigos c JOIN vis ON vis.id = c.product_id
          ${montadoraId ? 'WHERE false' : ''}
          GROUP BY c.product_id
       )
       SELECT COALESCE(ap.product_id, co.product_id) AS product_id, ap.qualquer, ap.aps, co.cods
         FROM ap FULL JOIN co ON co.product_id = ap.product_id`, params);
    // Montadoras e modelos citados (poucas linhas): o modelo vira
    // (montadora, chave), que junta o "Gol" de duas filiais num so.
    const usados = `SELECT DISTINCT a.montadora_id, a.modelo_id FROM peca_aplicacoes a JOIN products p ON p.id = a.product_id
                     WHERE a.montadora_id IS NOT NULL AND p.is_active IS NOT FALSE AND ${vis}${filtroM}`;
    const [mont, mods] = await Promise.all([
      db.query(`SELECT m.id, m.nome, m.chave, m.apelidos FROM montadoras m
                 WHERE m.id IN (SELECT montadora_id FROM (${usados}) u) ORDER BY m.nome`, params),
      db.query(`SELECT mo.id, mo.montadora_id, mo.chave, mo.nome, mo.criado_em FROM veiculo_modelos mo
                 WHERE mo.id IN (SELECT modelo_id FROM (${usados}) u WHERE modelo_id IS NOT NULL)
                 ORDER BY mo.criado_em, mo.id`, params),
    ]);
    return { ...montarIndice(rows, mont.rows, mods.rows), completo: true, total_aplicacoes: n };
  } catch (err) {
    if (semTabela(err)) return vazio;
    throw err;
  }
}

async function contagemPorMontadora(db, vis, params) {
  const { rows } = await db.query(
    `SELECT a.montadora_id, count(*)::int AS n FROM peca_aplicacoes a JOIN products p ON p.id = a.product_id
      WHERE a.montadora_id IS NOT NULL AND p.is_active IS NOT FALSE AND ${vis}
      GROUP BY a.montadora_id`, params);
  return rows.map((r) => [r.montadora_id, r.n]);
}

/**
 * Linhas do SQL -> formato compacto. Modelos agrupados por (montadora,
 * chave): o mais antigo da o nome; os ids repetidos (filiais) caem no
 * mesmo indice.
 */
function montarIndice(rows, montadorasRows, modelosRows) {
  const montadoras = montadorasRows.map((m) => ({ id: m.id, nome: m.nome, chave: m.chave, apelidos: m.apelidos || [] }));
  const idxM = new Map(montadoras.map((m, i) => [String(m.id), i]));
  const modelos = [];
  const idxMoPorChave = new Map();
  const idxMoPorId = new Map();
  for (const mo of modelosRows || []) {
    const mi = idxM.get(String(mo.montadora_id));
    if (mi === undefined) continue;
    const k = `${mi}|${mo.chave}`;
    let moi = idxMoPorChave.get(k);
    if (moi === undefined) { moi = modelos.length; modelos.push([mi, mo.chave, mo.nome]); idxMoPorChave.set(k, moi); }
    idxMoPorId.set(String(mo.id), moi);
  }
  const pecas = [];
  for (const r of rows) {
    const aps = [];
    for (const a of r.aps || []) {
      const mi = idxM.get(String(a[0]));
      if (mi === undefined) continue;
      const moi = a[1] ? idxMoPorId.get(String(a[1])) : -1;
      aps.push([mi, moi === undefined ? -1 : moi, a[2] || 0, a[3] || 0, a[4] || '']);
    }
    pecas.push([r.product_id, r.qualquer ? 1 : 0, aps, r.cods || []]);
  }
  return { versao: 1, montadoras, modelos, pecas };
}

/** O produto, se a loja o ve (mesma regra do PATCH de produtos). */
async function produtoVisivel(db, companyId, productId) {
  if (!ehUuid(productId)) return null;
  const { rows } = await db.query(
    `SELECT id, company_id FROM products WHERE id = $2 AND ${productVisibilityWhere('$1')}`, [companyId, productId]);
  return rows[0] || null;
}

async function lerAplicacoesDaPeca(db, productId) {
  const { rows } = await db.query(
    `SELECT a.id, a.montadora_id, m.nome AS montadora_nome, a.modelo_id, mo.nome AS modelo_nome, mo.chave AS modelo_chave,
            a.ano_de, a.ano_ate, a.motores, a.observacao, a.import_batch_id
       FROM peca_aplicacoes a
       LEFT JOIN montadoras m ON m.id = a.montadora_id
       LEFT JOIN veiculo_modelos mo ON mo.id = a.modelo_id
      WHERE a.product_id = $1
      ORDER BY m.nome NULLS FIRST, mo.nome NULLS FIRST, a.ano_de NULLS FIRST, a.criado_em, a.id`, [productId]);
  return rows;
}

function fichaDaPeca(aps, cods) {
  return {
    qualquer_carro: aps.some((a) => !a.montadora_id),
    aplicacoes: aps.filter((a) => a.montadora_id).map((a) => ({
      id: a.id,
      montadora: { id: a.montadora_id, nome: a.montadora_nome },
      modelo: a.modelo_id ? { id: a.modelo_id, nome: a.modelo_nome, chave: a.modelo_chave } : null,
      ano_de: a.ano_de, ano_ate: a.ano_ate, motores: a.motores || [], observacao: a.observacao || null,
    })),
    codigos: {
      original: cods.filter((c) => c.tipo === 'original').map((c) => c.codigo),
      similares: cods.filter((c) => c.tipo === 'similar').map((c) => c.codigo),
    },
  };
}

async function abrirPeca(db, { companyId, productId }) {
  const p = await produtoVisivel(db, companyId, productId);
  if (!p) throw new ErroAplicacao(404, 'PECA_NAO_ENCONTRADA', 'Peça não encontrada.');
  try {
    const [aps, cods] = await Promise.all([
      lerAplicacoesDaPeca(db, productId),
      db.query(`SELECT tipo, codigo FROM peca_codigos WHERE product_id = $1 ORDER BY ordem, id`, [productId]).then((r) => r.rows),
    ]);
    return fichaDaPeca(aps, cods);
  } catch (err) {
    if (semTabela(err)) return fichaDaPeca([], []);
    throw err;
  }
}

/** Corpo do PUT -> { qualquer_carro?, aplicacoes?, codigos? } validado. */
function lerCorpoDaPeca(body) {
  const b = body && typeof body === 'object' ? body : {};
  const saida = {};
  if (b.qualquer_carro !== undefined) saida.qualquer_carro = b.qualquer_carro === true;
  if (b.aplicacoes !== undefined) {
    if (!Array.isArray(b.aplicacoes)) throw invalido('aplicacoes deve ser uma lista.');
    if (b.aplicacoes.length > MAX_APLICACOES_POR_PECA) throw invalido(`No máximo ${MAX_APLICACOES_POR_PECA} veículos por peça.`);
    saida.aplicacoes = b.aplicacoes.map((a) => {
      const x = a && typeof a === 'object' ? a : {};
      if (!ehUuid(x.montadora_id)) throw invalido('Escolha a montadora.');
      const modeloNome = limparTexto(x.modelo_nome);
      if (x.modelo_id != null && x.modelo_id !== '' && !ehUuid(x.modelo_id)) throw invalido('Modelo inválido.');
      if (modeloNome.length > MAX_NOME) throw invalido('Nome do modelo com até 60 letras.');
      const anoDe = lerAno(x.ano_de);
      const anoAte = lerAno(x.ano_ate);
      if (anoDe != null && anoAte != null && anoDe > anoAte) throw invalido('O "Ano de" não pode ser depois do "Ano até".');
      const obs = limparTexto(x.observacao);
      if (obs.length > MAX_OBSERVACAO) throw invalido(`Observação com até ${MAX_OBSERVACAO} letras.`);
      return {
        montadora_id: x.montadora_id, modelo_id: ehUuid(x.modelo_id) ? x.modelo_id : null,
        modelo_nome: modeloNome || null, ano_de: anoDe, ano_ate: anoAte, motores: lerMotores(x.motores), observacao: obs || null,
      };
    });
  }
  if (b.codigos !== undefined) {
    const c = b.codigos && typeof b.codigos === 'object' ? b.codigos : {};
    const lista = [];
    const vistos = new Set();
    for (const [tipo, campo] of [['original', 'original'], ['similar', 'similares']]) {
      const arr = c[campo] === undefined ? [] : c[campo];
      if (!Array.isArray(arr)) throw invalido(`codigos.${campo} deve ser uma lista.`);
      for (const bruto of arr) {
        const codigo = limparTexto(bruto);
        if (!codigo) continue;
        if (codigo.length > MAX_CODIGO) throw invalido(`Código com até ${MAX_CODIGO} caracteres.`);
        const chave = chaveDoCodigo(codigo);
        if (!chave) throw invalido(`Código "${codigo}" sem letras nem números.`);
        if (vistos.has(chave)) continue;
        vistos.add(chave);
        lista.push({ tipo, codigo, chave });
      }
    }
    if (lista.length > MAX_CODIGOS_POR_PECA) throw invalido(`No máximo ${MAX_CODIGOS_POR_PECA} códigos por peça.`);
    saida.codigos = lista;
  }
  return saida;
}

/** Chave de igualdade de uma aplicacao (para manter as linhas que nao mudaram). */
function chaveDaAplicacao(a, modeloChave) {
  return [a.montadora_id || '', modeloChave || '', a.ano_de == null ? '' : a.ano_de, a.ano_ate == null ? '' : a.ano_ate,
    (a.motores || []).join(','), a.observacao || ''].join('|');
}

/** Acha (no grupo) ou cria (na loja) os modelos pedidos. Map "montadora|chave" -> { id, chave }. */
async function resolverModelos(conn, companyId, pedidos) {
  const unicos = new Map();
  for (const p of pedidos) unicos.set(`${p.montadora_id}|${p.chave}`, p);
  const saida = new Map();
  if (unicos.size === 0) return saida;
  const mids = [...unicos.values()].map((p) => p.montadora_id);
  const chaves = [...unicos.values()].map((p) => p.chave);
  const achar = async () => {
    const { rows } = await conn.query(
      `SELECT DISTINCT ON (mo.montadora_id, mo.chave) mo.id, mo.montadora_id, mo.chave
         FROM veiculo_modelos mo
         JOIN unnest($2::uuid[], $3::text[]) AS q(mid, chave) ON q.mid = mo.montadora_id AND q.chave = mo.chave
        WHERE ${companyGroupWhere('$1', 'mo.')}
        ORDER BY mo.montadora_id, mo.chave, mo.criado_em, mo.id`, [companyId, mids, chaves]);
    for (const r of rows) saida.set(`${r.montadora_id}|${r.chave}`, { id: r.id, chave: r.chave });
  };
  await achar();
  const faltam = [...unicos.values()].filter((p) => !saida.has(`${p.montadora_id}|${p.chave}`));
  if (faltam.length > 0) {
    await conn.query(
      `INSERT INTO veiculo_modelos (company_id, montadora_id, nome, chave)
       SELECT $1, q.mid, q.nome, q.chave FROM unnest($2::uuid[], $3::text[], $4::text[]) AS q(mid, nome, chave)
       ON CONFLICT (company_id, montadora_id, chave) DO NOTHING`,
      [companyId, faltam.map((p) => p.montadora_id), faltam.map((p) => p.nome), faltam.map((p) => p.chave)]);
    await achar();
  }
  return saida;
}

/** Montadoras que a loja ve, entre os ids pedidos. */
async function montadorasVisiveis(conn, companyId, ids) {
  if (ids.length === 0) return new Set();
  const { rows } = await conn.query(
    `SELECT m.id FROM montadoras m WHERE m.id = ANY($2::uuid[]) AND ${SQL_MONTADORA_VISIVEL('$1')}`, [companyId, ids]);
  return new Set(rows.map((r) => String(r.id)));
}

/**
 * PUT da ficha: troca a lista inteira numa transacao. Chave ausente no
 * corpo = mantem o gravado. Linhas iguais as gravadas ficam (com o id e o
 * lote da planilha); as outras saem ou entram.
 */
async function gravarPeca(db, { companyId, productId, body, userId }) {
  const p = await produtoVisivel(db, companyId, productId);
  if (!p) throw new ErroAplicacao(404, 'PECA_NAO_ENCONTRADA', 'Peça não encontrada.');
  const corpo = lerCorpoDaPeca(body);
  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    const atuais = await lerAplicacoesDaPeca(conn, productId);
    const temEspecificas = (corpo.aplicacoes !== undefined ? corpo.aplicacoes.length : atuais.filter((a) => a.montadora_id).length) > 0;
    const querQualquer = corpo.qualquer_carro !== undefined ? corpo.qualquer_carro : atuais.some((a) => !a.montadora_id);
    if (querQualquer && temEspecificas) {
      throw new ErroAplicacao(400, 'APLICACAO_CONFLITO', 'Marcar “serve em qualquer carro” tira os veículos da lista. Tire os veículos ou desmarque.');
    }
    if (corpo.aplicacoes !== undefined) {
      const ids = [...new Set(corpo.aplicacoes.map((a) => a.montadora_id))];
      const vis = await montadorasVisiveis(conn, companyId, ids);
      if (ids.some((id) => !vis.has(String(id)))) throw invalido('Montadora não encontrada.');
      // modelo_id informado -> a chave dele (e tem de ser do grupo e da montadora)
      const porId = corpo.aplicacoes.filter((a) => a.modelo_id).map((a) => a.modelo_id);
      const chavesPorId = new Map();
      if (porId.length > 0) {
        const { rows } = await conn.query(
          `SELECT mo.id, mo.montadora_id, mo.chave, mo.nome FROM veiculo_modelos mo
            WHERE mo.id = ANY($2::uuid[]) AND ${companyGroupWhere('$1', 'mo.')}`, [companyId, porId]);
        for (const r of rows) chavesPorId.set(String(r.id), r);
      }
      const pedidos = [];
      for (const a of corpo.aplicacoes) {
        if (a.modelo_id) {
          const r = chavesPorId.get(String(a.modelo_id));
          if (!r || String(r.montadora_id) !== String(a.montadora_id)) throw invalido('Modelo não encontrado para esta montadora.');
          a.modelo_chave = r.chave;
          pedidos.push({ montadora_id: a.montadora_id, chave: r.chave, nome: r.nome });
        } else if (a.modelo_nome) {
          a.modelo_chave = chaveDoNome(a.modelo_nome);
          pedidos.push({ montadora_id: a.montadora_id, chave: a.modelo_chave, nome: a.modelo_nome });
        } else a.modelo_chave = null;
      }
      const modelos = await resolverModelos(conn, companyId, pedidos);
      const novas = new Map();
      for (const a of corpo.aplicacoes) {
        const k = chaveDaAplicacao(a, a.modelo_chave);
        if (!novas.has(k)) novas.set(k, { ...a, modelo_id: a.modelo_chave ? modelos.get(`${a.montadora_id}|${a.modelo_chave}`).id : null });
      }
      const sair = [];
      for (const a of atuais.filter((x) => x.montadora_id)) {
        const k = chaveDaAplicacao(a, a.modelo_chave);
        if (novas.has(k)) novas.delete(k); else sair.push(a.id);
      }
      if (sair.length > 0) await conn.query(`DELETE FROM peca_aplicacoes WHERE id = ANY($1::uuid[])`, [sair]);
      const entrar = [...novas.values()];
      if (entrar.length > 0) {
        await conn.query(
          `INSERT INTO peca_aplicacoes (company_id, product_id, montadora_id, modelo_id, ano_de, ano_ate, motores, observacao, criado_por)
           SELECT $1, $2, q.mid, q.moid, q.de, q.ate, COALESCE(string_to_array(NULLIF(q.mot, ''), ','), '{}'), q.obs, $3
             FROM unnest($4::uuid[], $5::uuid[], $6::smallint[], $7::smallint[], $8::text[], $9::text[])
                  AS q(mid, moid, de, ate, mot, obs)`,
          [p.company_id, productId, userId || null,
            entrar.map((a) => a.montadora_id), entrar.map((a) => a.modelo_id), entrar.map((a) => a.ano_de),
            entrar.map((a) => a.ano_ate), entrar.map((a) => (a.motores || []).join(',')), entrar.map((a) => a.observacao)]);
      }
    }
    if (corpo.qualquer_carro !== undefined) {
      if (corpo.qualquer_carro) {
        await conn.query(
          `INSERT INTO peca_aplicacoes (company_id, product_id, criado_por) VALUES ($1, $2, $3)
           ON CONFLICT (product_id) WHERE montadora_id IS NULL DO NOTHING`, [p.company_id, productId, userId || null]);
      } else {
        await conn.query(`DELETE FROM peca_aplicacoes WHERE product_id = $1 AND montadora_id IS NULL`, [productId]);
      }
    }
    if (corpo.codigos !== undefined) {
      await conn.query(`DELETE FROM peca_codigos WHERE product_id = $1`, [productId]);
      if (corpo.codigos.length > 0) {
        await conn.query(
          `INSERT INTO peca_codigos (company_id, product_id, tipo, codigo, chave, ordem)
           SELECT $1, $2, q.tipo, q.codigo, q.chave, q.n FROM unnest($3::text[], $4::text[], $5::text[]) WITH ORDINALITY AS q(tipo, codigo, chave, n)`,
          [p.company_id, productId, corpo.codigos.map((c) => c.tipo), corpo.codigos.map((c) => c.codigo), corpo.codigos.map((c) => c.chave)]);
      }
    }
    await conn.query('COMMIT');
  } catch (err) {
    try { await conn.query('ROLLBACK'); } catch (_) { /* conexao ja caiu */ }
    if (semTabela(err)) throw indisponivel();
    throw err;
  } finally {
    if (typeof conn.release === 'function') conn.release();
  }
  return abrirPeca(db, { companyId, productId });
}

/**
 * Carro pedido pela fase 1 ou pela tela: aceita id ou texto.
 * -> { montadora_id, montadora, modelo_chave, modelo, ano, motor } ou null
 * (montadora que a loja nao ve ou nao existe).
 */
async function resolverCarro(db, companyId, q) {
  const ano = q.ano === undefined || q.ano === '' ? null : lerAno(q.ano);
  const motor = q.motor ? normalizarMotor(q.motor) : null;
  if (q.motor && !motor) throw invalido('Motor não reconhecido. Use, por exemplo, 1.0 ou 1.6.');
  let mont = null;
  if (ehUuid(q.montadora_id)) {
    const { rows } = await db.query(`SELECT m.id, m.nome FROM montadoras m WHERE m.id = $2 AND ${SQL_MONTADORA_VISIVEL('$1')}`, [companyId, q.montadora_id]);
    mont = rows[0] || null;
  } else if (limparTexto(q.montadora)) {
    const chave = chaveDoNome(q.montadora);
    const { rows } = await db.query(
      `SELECT m.id, m.nome FROM montadoras m WHERE ${SQL_MONTADORA_VISIVEL('$1')} AND (m.chave = $2 OR $2 = ANY (m.apelidos))
        ORDER BY (m.company_id IS NULL) DESC, m.criado_em LIMIT 1`, [companyId, chave]);
    mont = rows[0] || null;
  } else {
    throw invalido('Informe a montadora do carro.');
  }
  if (!mont) return null;
  let modeloChave = null;
  let modeloNome = null;
  if (q.modelo_id !== undefined && q.modelo_id !== null && q.modelo_id !== '') {
    // modelo_id que a loja nao ve (outro dono, outra montadora, inexistente
    // ou quebrado): carro desconhecido, como a montadora que nao existe.
    // Nunca cai na montadora inteira.
    if (!ehUuid(q.modelo_id)) return null;
    const { rows } = await db.query(
      `SELECT mo.chave, mo.nome FROM veiculo_modelos mo WHERE mo.id = $2 AND mo.montadora_id = $3 AND ${companyGroupWhere('$1', 'mo.')}`,
      [companyId, q.modelo_id, mont.id]);
    if (!rows[0]) return null;
    modeloChave = rows[0].chave; modeloNome = rows[0].nome;
  } else if (limparTexto(q.modelo)) {
    modeloChave = chaveDoNome(q.modelo);
    // O nome como a loja cadastrou ("gol" -> "Gol"); sem cadastro, o digitado.
    const { rows } = await db.query(
      `SELECT mo.nome FROM veiculo_modelos mo WHERE mo.montadora_id = $2 AND mo.chave = $3 AND ${companyGroupWhere('$1', 'mo.')}
        ORDER BY mo.criado_em, mo.id LIMIT 1`, [companyId, mont.id, modeloChave]);
    modeloNome = rows[0] ? rows[0].nome : limparTexto(q.modelo);
  }
  return { montadora_id: mont.id, montadora: mont.nome, modelo_chave: modeloChave, modelo: modeloNome, ano, motor };
}

/** "Pecas para este carro": a porta da fase 1. Marcadas primeiro, depois as de qualquer carro. */
async function pecasParaOCarro(db, companyId, query) {
  const carro = await resolverCarro(db, companyId, query || {});
  if (!carro) return { carro: null, pecas: [] };
  try {
    const { rows } = await db.query(
      `SELECT p.id, p.name, p.brand, p.sku, p.price,
              COALESCE((SELECT SUM(pv.stock_qty) FROM product_variants pv WHERE pv.product_id = p.id AND pv.is_active = true),
                       CASE WHEN p.kit_modo = 'na_hora' THEN kit_da_para_montar(p.id) ELSE p.stock_qty END) AS estoque,
              bool_or(a.montadora_id IS NOT NULL) AS marcada
         FROM peca_aplicacoes a
         JOIN products p ON p.id = a.product_id
         LEFT JOIN veiculo_modelos mo ON mo.id = a.modelo_id
        WHERE p.is_active IS NOT FALSE AND ${productVisibilityWhere('$1', 'p.')}
          AND (a.montadora_id IS NULL OR (
                a.montadora_id = $2
            AND (a.modelo_id IS NULL OR ($3::text IS NOT NULL AND mo.chave = $3))
            AND ($4::int IS NULL OR ((a.ano_de IS NULL OR a.ano_de <= $4) AND (a.ano_ate IS NULL OR a.ano_ate >= $4)))
            AND ($5::text IS NULL OR cardinality(a.motores) = 0 OR $5 = ANY (a.motores))))
        GROUP BY p.id
        ORDER BY bool_or(a.montadora_id IS NOT NULL) DESC, p.name
        LIMIT ${MAX_PECAS_DO_CARRO}`,
      [companyId, carro.montadora_id, carro.modelo_chave, carro.ano, carro.motor]);
    return {
      carro,
      pecas: rows.map((r) => ({
        product_id: r.id, nome: r.name, marca: r.brand || '', codigo: r.sku || '',
        estoque: parseFloat(r.estoque) || 0, preco: parseFloat(r.price) || 0,
        como: r.marcada ? 'marcada' : 'qualquer_carro',
      })),
    };
  } catch (err) {
    if (semTabela(err)) return { carro, pecas: [] };
    throw err;
  }
}

/** "Serve neste carro?": aviso, nunca trava. */
async function serve(db, companyId, query) {
  const productId = (query || {}).product_id;
  const p = await produtoVisivel(db, companyId, productId);
  if (!p) throw new ErroAplicacao(404, 'PECA_NAO_ENCONTRADA', 'Peça não encontrada.');
  const carro = await resolverCarro(db, companyId, query || {});
  let aps = [];
  try { aps = await lerAplicacoesDaPeca(db, productId); } catch (err) { if (!semTabela(err)) throw err; }
  const resultado = serveNoCarro(aps, carro || {});
  const nome = nomeDoCarro(carro || { montadora: limparTexto(query.montadora) || null, ano: query.ano || null });
  return { resultado, aviso: avisoDoResultado(resultado, nome) };
}

// ─── planilha ───────────────────────────────────────────────

/**
 * Importa aplicacoes: uma linha por veiculo. So ACRESCENTA; o que ja
 * existe na peca e ignorado (ja_tinha). Tudo numa transacao, com insercao
 * em lote (unnest). Devolve { batch_id, gravadas, pecas, ja_tinha, puladas }.
 */
async function importar(db, { companyId, linhas, userId, batchId }) {
  if (!Array.isArray(linhas) || linhas.length === 0) throw invalido('A planilha não tem linhas.');
  if (linhas.length > MAX_LINHAS_IMPORTACAO) throw invalido(`No máximo ${MAX_LINHAS_IMPORTACAO} linhas por vez.`);
  const lote = ehUuid(batchId) ? batchId : require('crypto').randomUUID();
  const puladas = [];
  const pular = (linha, motivo) => puladas.push({ linha, motivo });
  const cat = await catalogo(db, companyId);
  const porMontadora = new Map();
  for (const m of cat.montadoras) for (const k of [m.chave, ...(m.apelidos || [])]) if (k && !porMontadora.has(k)) porMontadora.set(k, String(m.id));
  const prontas = [];
  linhas.forEach((bruta, i) => {
    const l = bruta && typeof bruta === 'object' ? bruta : {};
    const linha = Number.isInteger(l.linha) ? l.linha : i + 2;
    const codigo = chaveDoCodigo(l.codigo);
    if (!codigo) return pular(linha, 'Peça não encontrada pelo código');
    const mid = porMontadora.get(chaveDoNome(l.montadora));
    if (!mid) return pular(linha, 'Montadora não reconhecida');
    let de; let ate; let motores;
    try { de = lerAno(l.ano_de); ate = lerAno(l.ano_ate); } catch (_) { return pular(linha, 'Ano inválido'); }
    if (de != null && ate != null && de > ate) return pular(linha, 'Ano inválido');
    try { motores = lerMotores(l.motor); } catch (_) { return pular(linha, 'Motor não reconhecido'); }
    const modeloNome = limparTexto(l.modelo).slice(0, MAX_NOME);
    prontas.push({ linha, codigo, montadora_id: mid, modelo_nome: modeloNome || null, modelo_chave: modeloNome ? chaveDoNome(modeloNome) : null, ano_de: de, ano_ate: ate, motores });
  });
  if (prontas.length === 0) return { batch_id: lote, gravadas: 0, pecas: 0, ja_tinha: 0, puladas };
  const codigos = [...new Set(prontas.map((x) => x.codigo))];
  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    // SKU e codigo de barras normalizados AQUI, com o mesmo chaveDoCodigo
    // da planilha e da peca_codigos (acento: "Ção-1" = CAO1 dos dois lados;
    // o regexp do SQL tirava a letra inteira). Uma leitura das pecas
    // visiveis com codigo; os similares/originais vem por igualdade de chave.
    const procurados = new Set(codigos);
    const porCodigo = new Map();
    const anotar = (chave, id, dona) => {
      if (!procurados.has(chave)) return;
      if (!porCodigo.has(chave)) porCodigo.set(chave, new Map());
      porCodigo.get(chave).set(String(id), dona);
    };
    const { rows: visiveis } = await conn.query(
      `SELECT p.id, p.company_id, p.sku, p.barcode FROM products p
        WHERE p.is_active IS NOT FALSE AND (COALESCE(p.sku, '') <> '' OR COALESCE(p.barcode, '') <> '')
          AND ${productVisibilityWhere('$1', 'p.')}`, [companyId]);
    for (const r of visiveis) {
      if (r.sku) anotar(chaveDoCodigo(r.sku), r.id, r.company_id);
      if (r.barcode) anotar(chaveDoCodigo(r.barcode), r.id, r.company_id);
    }
    const { rows: porSimilar } = await conn.query(
      `SELECT c.chave, p.id, p.company_id FROM peca_codigos c JOIN products p ON p.id = c.product_id
        WHERE c.chave = ANY ($2::text[]) AND p.is_active IS NOT FALSE AND ${productVisibilityWhere('$1', 'p.')}`, [companyId, codigos]);
    for (const r of porSimilar) anotar(r.chave, r.id, r.company_id);
    const comPeca = [];
    for (const x of prontas) {
      const ps = porCodigo.get(x.codigo);
      if (!ps || ps.size === 0) pular(x.linha, 'Peça não encontrada pelo código');
      else if (ps.size > 1) pular(x.linha, 'O código acha mais de uma peça');
      else { const [[pid, dona]] = [...ps.entries()]; comPeca.push({ ...x, product_id: pid, company_id: dona }); }
    }
    const pids = [...new Set(comPeca.map((x) => x.product_id))];
    const existentes = new Set();
    // Veiculos por peca (os que ja tem + os deste lote): o mesmo teto do
    // PUT da ficha (300). Sem isso a planilha passava do teto e todo Salvar
    // da peca depois voltava 400.
    const porPeca = new Map();
    if (pids.length > 0) {
      const { rows } = await conn.query(
        `SELECT a.product_id, a.montadora_id, mo.chave AS modelo_chave, a.ano_de, a.ano_ate, a.motores, a.observacao
           FROM peca_aplicacoes a LEFT JOIN veiculo_modelos mo ON mo.id = a.modelo_id
          WHERE a.product_id = ANY($1::uuid[]) AND a.montadora_id IS NOT NULL`, [pids]);
      for (const r of rows) {
        existentes.add(`${r.product_id}#${chaveDaAplicacao(r, r.modelo_chave)}`);
        porPeca.set(String(r.product_id), (porPeca.get(String(r.product_id)) || 0) + 1);
      }
    }
    let jaTinha = 0;
    const entrar = [];
    for (const x of comPeca) {
      const k = `${x.product_id}#${chaveDaAplicacao(x, x.modelo_chave)}`;
      if (existentes.has(k)) { jaTinha += 1; continue; }
      const n = porPeca.get(x.product_id) || 0;
      if (n >= MAX_APLICACOES_POR_PECA) { pular(x.linha, `A peça já tem ${MAX_APLICACOES_POR_PECA} veículos`); continue; }
      porPeca.set(x.product_id, n + 1);
      existentes.add(k);
      entrar.push(x);
    }
    // So os modelos das linhas que entram nascem (linha pulada nao cria modelo).
    const modelos = await resolverModelos(conn, companyId,
      entrar.filter((x) => x.modelo_chave).map((x) => ({ montadora_id: x.montadora_id, chave: x.modelo_chave, nome: x.modelo_nome })));
    for (const x of entrar) x.modelo_id = x.modelo_chave ? modelos.get(`${x.montadora_id}|${x.modelo_chave}`).id : null;
    if (entrar.length > 0) {
      await conn.query(
        `INSERT INTO peca_aplicacoes (company_id, product_id, montadora_id, modelo_id, ano_de, ano_ate, motores, import_batch_id, criado_por)
         SELECT q.cid, q.pid, q.mid, q.moid, q.de, q.ate, COALESCE(string_to_array(NULLIF(q.mot, ''), ','), '{}'), $1, $2
           FROM unnest($3::uuid[], $4::uuid[], $5::uuid[], $6::uuid[], $7::smallint[], $8::smallint[], $9::text[])
                AS q(cid, pid, mid, moid, de, ate, mot)`,
        [lote, userId || null, entrar.map((x) => x.company_id), entrar.map((x) => x.product_id), entrar.map((x) => x.montadora_id),
          entrar.map((x) => x.modelo_id), entrar.map((x) => x.ano_de), entrar.map((x) => x.ano_ate), entrar.map((x) => x.motores.join(','))]);
    }
    await conn.query('COMMIT');
    puladas.sort((a, b) => a.linha - b.linha);
    return { batch_id: lote, gravadas: entrar.length, pecas: new Set(entrar.map((x) => x.product_id)).size, ja_tinha: jaTinha, puladas };
  } catch (err) {
    try { await conn.query('ROLLBACK'); } catch (_) { /* conexao ja caiu */ }
    if (semTabela(err)) throw indisponivel();
    throw err;
  } finally {
    if (typeof conn.release === 'function') conn.release();
  }
}

/** Desfaz uma importacao: apaga so as linhas daquele lote, nas pecas que a loja ve. */
async function desfazerImportacao(db, companyId, batchId) {
  if (!ehUuid(batchId)) throw new ErroAplicacao(404, 'IMPORTACAO_NAO_ENCONTRADA', 'Importação não encontrada.');
  try {
    const { rowCount } = await db.query(
      `DELETE FROM peca_aplicacoes a USING products p
        WHERE a.import_batch_id = $2 AND p.id = a.product_id AND ${productVisibilityWhere('$1', 'p.')}`, [companyId, batchId]);
    return { apagadas: rowCount || 0 };
  } catch (err) {
    if (semTabela(err)) throw indisponivel();
    throw err;
  }
}

module.exports = {
  // regras puras
  chaveDoNome, chaveDoCodigo, normalizarMotor, lerMotores, lerAno, aplicacaoCasa, serveNoCarro,
  faixasDeAno, cobreChip, textoDaFaixa, separarBuscaDoCarro, aplicacoesCasamComBusca, pecaPassaNaBusca, nomeDoCarro, avisoDoResultado,
  lerCorpoDaPeca, montarIndice,
  // banco
  catalogo, criarMontadora, indice, abrirPeca, gravarPeca, pecasParaOCarro, serve, importar, desfazerImportacao,
  // usados tambem pela garagem do cliente (fase 1, services/veiculos.js)
  resolverModelos, montadorasVisiveis,
  // constantes
  ErroAplicacao, ehUuid, MAX_APLICACOES_POR_PECA, MAX_CODIGOS_POR_PECA, MAX_LINHAS_IMPORTACAO, TETO_APLICACOES_NO_INDICE,
};
