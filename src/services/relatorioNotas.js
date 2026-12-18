// ============================================================
// AURA. — Relatório de notas fiscais (18/12/2026, pedido do Caio)
//
// O lojista gera, dentro de Notas fiscais, o relatório das notas emitidas
// num período: PDF (com a logo e a identificação da loja) ou ZIP com o XML
// autorizado de cada nota. Este módulo cuida do que é comum aos dois:
//   - filtros (de/ate em America/Sao_Paulo, tipos, status, formato);
//   - leitura das notas: uma consulta por fonte (nfce_emissions para
//     NFC-e e NF-e 55, nfse para NFS-e), pulando a fonte que não foi pedida;
//   - status normalizado em 4 grupos (STATUS_GRUPOS abaixo);
//   - resumo (total, por tipo, por status, sem_xml).
// O PDF mora em relatorioNotasPdf.js e o ZIP em relatorioNotasZip.js.
//
// Regras do contrato (relatorio-notas-18-12/contrato.md):
//   - data da NFC-e/NF-e: coalesce(authorized_at, created_at); da NFS-e:
//     coalesce(issued_at, created_at). De 00:00 de `de` a 23:59:59.999 de
//     `ate`, horário de Brasília (-03:00; o Brasil não tem horário de verão
//     desde 2019);
//   - valor: total_nfce (NFC-e/NF-e), service_amount (NFS-e);
//   - NFS-e de homologação (ambiente <> 'producao') fica fora; ambiente nulo
//     (notas antigas, antes do emissor nacional) fica. A nota de teste do
//     passo a passo (source_type 'teste') também fica fora, como na lista;
//   - "Total autorizado" soma só as autorizadas. Por isso total.valor e
//     por_tipo[t].valor são o valor AUTORIZADO; total.quantidade e
//     por_tipo[t].quantidade contam todas as notas do filtro, e
//     por_status[g].valor é a soma do próprio grupo;
//   - período de no máximo 366 dias (400 PERIODO_INVALIDO) e 10.000 notas
//     (5.000 no PDF e 3.000 no ZIP; ver LIMITE_PDF)
//     (422 RELATORIO_GRANDE). GET nunca grava.
// ============================================================
'use strict';

const { getVisibleModules } = require('./modules');

const TIPOS = ['nfce', 'nfe', 'nfse'];
const GRUPOS = ['autorizada', 'cancelada', 'rejeitada', 'pendente'];
const FORMATOS = ['pdf', 'xml'];
const LIMITE_NOTAS = 10000;
// 18/12/2026 (revisão do be#1268): teto do PDF, medido em processo com notas
// fictícias (NFS-e + NFC-e, com destinatários): 5.000 notas = 0,9 s e pico de
// RSS de 276 MB (+215 MB); 10.000 = 1,7 s e 359 MB (+296 MB). O tempo cabe
// folgado nos ~20 s da requisição; quem pesa é a memória do processo da API
// (pdfkit com bufferPages guarda as ~250 páginas até o rodapé "Página X de Y").
// O /resumo continua contando até LIMITE_NOTAS e devolve limite_pdf.
const LIMITE_PDF = 5000;
const MAX_DIAS = 366;
const MODULO = 'nfe'; // a tela Notas fiscais (services/modules.js)

// Status reais gravados nas duas tabelas (grep em src/, 18/12/2026):
//   nfce_emissions: pendente, processando, contingencia, autorizada,
//     rejeitada, erro, denegada, cancelada, inutilizada (comentário da
//     migration 032); a engine e o gateway devolvem autorizado/rejeitado,
//     que a rota traduz antes de gravar.
//   nfse: pendente, processando, emitindo, autorizada, rejeitada, erro,
//     cancelada (migrations 058 e 429).
// Valores em inglês e no masculino entram por garantia (provedores antigos).
// Qualquer outro valor (ou nulo) cai em "pendente": nunca some do relatório.
const STATUS_GRUPOS = {
  autorizada: ['autorizada', 'autorizado', 'authorized', 'emitida'],
  cancelada: ['cancelada', 'cancelado', 'cancelled', 'canceled'],
  rejeitada: ['rejeitada', 'rejeitado', 'rejected', 'erro', 'error', 'failed',
    'denegada', 'denegado', 'inutilizada'],
  // pendente: o resto (pendente, pending, processando, emitindo,
  // contingencia, aguardando, pendente_dados, nulo...)
};

const ROTULO_TIPO = { nfce: 'NFC-e', nfe: 'NF-e', nfse: 'NFS-e' };
const ROTULO_GRUPO = { autorizada: 'Autorizada', cancelada: 'Cancelada', rejeitada: 'Rejeitada', pendente: 'Pendente' };
const ROTULO_GRUPO_PLURAL = { autorizada: 'Autorizadas', cancelada: 'Canceladas', rejeitada: 'Rejeitadas', pendente: 'Pendentes' };

const MSG = {
  periodoFaltando: 'Informe a data inicial e a final do período.',
  periodoData: 'Data inválida. Use o formato AAAA-MM-DD.',
  periodoInvertido: 'A data final vem antes da inicial.',
  periodoLongo: 'O período pode ter no máximo 366 dias.',
  tipo: 'Tipo de nota inválido. Use nfce, nfe ou nfse.',
  status: 'Status inválido. Use autorizada, cancelada, rejeitada ou pendente.',
  formato: 'Formato inválido. Use pdf ou xml.',
  grande: 'Período com muitas notas. Escolha um período menor.',
  modulo: 'As notas fiscais não estão liberadas para esta loja.',
  empresa: 'Empresa não encontrada.',
};

class RelatorioErro extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function normalizarStatus(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  for (const g of ['autorizada', 'cancelada', 'rejeitada']) {
    if (STATUS_GRUPOS[g].includes(s)) return g;
  }
  return 'pendente';
}

// ?tipos=a,b ou ?tipos=a&tipos=b
function lista(v) {
  if (v == null) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.flatMap((x) => String(x).split(',')).map((x) => x.trim().toLowerCase()).filter(Boolean);
}

function dataValida(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return null;
  const [a, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(a, m - 1, d));
  if (dt.getUTCFullYear() !== a || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt;
}

/**
 * Lê e valida os filtros da query string.
 * @returns {{ de, ate, inicio: string, fim: string, tipos: string[], status: string[], formato: string }}
 */
function lerFiltros(q = {}, { exigirFormato = false } = {}) {
  const de = q.de == null ? '' : String(q.de).trim();
  const ate = q.ate == null ? '' : String(q.ate).trim();
  if (!de || !ate) throw new RelatorioErro(400, 'PERIODO_INVALIDO', MSG.periodoFaltando);
  const dDe = dataValida(de);
  const dAte = dataValida(ate);
  if (!dDe || !dAte) throw new RelatorioErro(400, 'PERIODO_INVALIDO', MSG.periodoData);
  if (dAte < dDe) throw new RelatorioErro(400, 'PERIODO_INVALIDO', MSG.periodoInvertido);
  const dias = Math.round((dAte - dDe) / 86400000) + 1;
  if (dias > MAX_DIAS) throw new RelatorioErro(400, 'PERIODO_INVALIDO', MSG.periodoLongo);

  const tiposPedidos = lista(q.tipos);
  if (tiposPedidos.some((t) => !TIPOS.includes(t))) throw new RelatorioErro(400, 'FILTRO_INVALIDO', MSG.tipo);
  const statusPedidos = lista(q.status);
  if (statusPedidos.some((s) => !GRUPOS.includes(s))) throw new RelatorioErro(400, 'FILTRO_INVALIDO', MSG.status);

  let formato = q.formato == null || q.formato === '' ? 'pdf' : String(q.formato).trim().toLowerCase();
  if (exigirFormato && !FORMATOS.includes(formato)) throw new RelatorioErro(400, 'FORMATO_INVALIDO', MSG.formato);
  if (!FORMATOS.includes(formato)) formato = 'pdf';

  return {
    de,
    ate,
    // limites do período em Brasília, como timestamptz
    inicio: `${de}T00:00:00.000-03:00`,
    fim: `${ate}T23:59:59.999-03:00`,
    // ordem canônica, sem repetição
    tipos: tiposPedidos.length ? TIPOS.filter((t) => tiposPedidos.includes(t)) : [...TIPOS],
    status: statusPedidos.length ? GRUPOS.filter((g) => statusPedidos.includes(g)) : [...GRUPOS],
    formato,
  };
}

// ── SQL ─────────────────────────────────────────────────────
const sqlGrupo = (col) => `CASE
           WHEN lower(btrim(COALESCE(${col}, ''))) = ANY($4::text[]) THEN 'autorizada'
           WHEN lower(btrim(COALESCE(${col}, ''))) = ANY($5::text[]) THEN 'cancelada'
           WHEN lower(btrim(COALESCE(${col}, ''))) = ANY($6::text[]) THEN 'rejeitada'
           ELSE 'pendente' END`;

function sqlEmissoes(tipos) {
  const nfce = tipos.includes('nfce');
  const nfe = tipos.includes('nfe');
  const filtroTipo = nfce && nfe ? "(e.tipo IN ('nfce', 'nfe') OR e.tipo IS NULL)"
    : nfce ? "(e.tipo = 'nfce' OR e.tipo IS NULL)"
      : "e.tipo = 'nfe'";
  return `SELECT * FROM (
  SELECT e.id,
         CASE WHEN e.tipo = 'nfe' THEN 'nfe' ELSE 'nfce' END AS tipo,
         e.numero::text AS numero, e.serie::text AS serie,
         e.chave_acesso AS chave, e.protocolo, NULL::text AS codigo_verificacao,
         e.status AS status_original,
         ${sqlGrupo('e.status')} AS grupo,
         COALESCE(e.authorized_at, e.created_at) AS data,
         e.customer_name AS destinatario_nome, e.customer_cpf AS destinatario_doc,
         COALESCE(e.total_nfce, 0) AS valor, NULL::numeric AS iss, NULL::boolean AS iss_retido,
         NULL::text AS provider,
         (e.xml_signed IS NOT NULL) AS tem_xml_guardado,
         (e.protocolo IS NOT NULL OR e.metadata->>'prot_xml' IS NOT NULL
           OR e.metadata->'nfe55_venda'->>'prot_xml' IS NOT NULL) AS tem_protocolo,
         (NULLIF(btrim(e.xml_url), '') IS NOT NULL) AS tem_xml_url
    FROM nfce_emissions e
   WHERE e.company_id = $1
     AND COALESCE(e.authorized_at, e.created_at) >= $2::timestamptz
     AND COALESCE(e.authorized_at, e.created_at) <= $3::timestamptz
     AND ${filtroTipo}
) t
 WHERE t.grupo = ANY($7::text[])
 ORDER BY t.data, t.id
 LIMIT $8`;
}

const SQL_NFSE = `SELECT * FROM (
  SELECT n.id, 'nfse'::text AS tipo,
         COALESCE(NULLIF(btrim(n.nfse_number), ''), n.dps_number::text, n.rps_number::text) AS numero,
         COALESCE(NULLIF(btrim(n.dps_serie), ''), n.rps_serie) AS serie,
         n.chave_acesso AS chave, NULL::text AS protocolo, n.verification_code AS codigo_verificacao,
         n.status AS status_original,
         ${sqlGrupo('n.status')} AS grupo,
         COALESCE(n.issued_at, n.created_at) AS data,
         n.recipient_name AS destinatario_nome, n.recipient_doc AS destinatario_doc,
         COALESCE(n.service_amount, 0) AS valor, n.iss_value AS iss, n.iss_retained AS iss_retido,
         n.provider,
         (n.xml_nfse IS NOT NULL) AS tem_xml_guardado,
         true AS tem_protocolo,
         (NULLIF(btrim(n.xml_url), '') IS NOT NULL) AS tem_xml_url
    FROM nfse n
   WHERE n.company_id = $1
     AND (n.ambiente IS NULL OR n.ambiente = 'producao')
     AND n.source_type IS DISTINCT FROM 'teste'
     AND COALESCE(n.issued_at, n.created_at) >= $2::timestamptz
     AND COALESCE(n.issued_at, n.created_at) <= $3::timestamptz
) t
 WHERE t.grupo = ANY($7::text[])
 ORDER BY t.data, t.id
 LIMIT $8`;

const numero = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

function normalizarLinha(r) {
  return {
    id: r.id,
    tipo: r.tipo,
    numero: r.numero == null ? null : String(r.numero),
    serie: r.serie == null ? null : String(r.serie),
    chave: r.chave || null,
    protocolo: r.protocolo || null,
    codigo_verificacao: r.codigo_verificacao || null,
    status_original: r.status_original == null ? null : String(r.status_original),
    // o SQL já agrupa; normalizarStatus é a mesma regra (mocks e defesa)
    status: GRUPOS.includes(r.grupo) ? r.grupo : normalizarStatus(r.status_original),
    data: r.data ? new Date(r.data) : null,
    destinatario_nome: r.destinatario_nome ? String(r.destinatario_nome).trim() : '',
    destinatario_doc: r.destinatario_doc ? String(r.destinatario_doc).replace(/\D/g, '') : '',
    valor: numero(r.valor),
    iss: r.iss == null ? null : numero(r.iss),
    iss_retido: r.iss_retido == null ? null : !!r.iss_retido,
    provider: r.provider || null,
    tem_xml_guardado: !!r.tem_xml_guardado,
    tem_protocolo: !!r.tem_protocolo,
    tem_xml_url: !!r.tem_xml_url,
  };
}

/**
 * Notas do filtro, das duas fontes, em ordem de data.
 * @returns {Promise<object[]>}
 */
async function buscarNotas(db, companyId, f, { limite = LIMITE_NOTAS } = {}) {
  const base = [
    companyId, f.inicio, f.fim,
    STATUS_GRUPOS.autorizada, STATUS_GRUPOS.cancelada, STATUS_GRUPOS.rejeitada,
    f.status, limite + 1,
  ];
  const consultas = [];
  if (f.tipos.includes('nfce') || f.tipos.includes('nfe')) consultas.push(db.query(sqlEmissoes(f.tipos), base));
  if (f.tipos.includes('nfse')) consultas.push(db.query(SQL_NFSE, base));
  const resultados = await Promise.all(consultas);
  const notas = resultados.flatMap((r) => (r.rows || []).map(normalizarLinha));
  if (notas.length > limite) throw new RelatorioErro(422, 'RELATORIO_GRANDE', MSG.grande);
  notas.sort((a, b) => ((a.data ? a.data.getTime() : 0) - (b.data ? b.data.getTime() : 0))
    || String(a.id).localeCompare(String(b.id)));
  return notas;
}

/** A nota tem XML autorizado guardado (ou um link para ele)? */
function temXml(n) {
  if (n.status !== 'autorizada' && n.status !== 'cancelada') return false;
  if (n.tipo === 'nfse') return n.tem_xml_guardado || n.tem_xml_url;
  return (n.tem_xml_guardado && n.tem_protocolo) || n.tem_xml_url;
}

// centavos, para a soma não acumular erro de ponto flutuante
const c = (v) => Math.round(numero(v) * 100);
const r = (cent) => cent / 100;

function resumir(notas, f) {
  const total = { q: 0, aut: 0 };
  const porTipo = Object.fromEntries(TIPOS.map((t) => [t, { q: 0, aut: 0 }]));
  const porStatus = Object.fromEntries(GRUPOS.map((g) => [g, { q: 0, v: 0 }]));
  let semXml = 0;
  for (const n of notas) {
    total.q += 1;
    porTipo[n.tipo].q += 1;
    porStatus[n.status].q += 1;
    porStatus[n.status].v += c(n.valor);
    if (n.status === 'autorizada') {
      total.aut += c(n.valor);
      porTipo[n.tipo].aut += c(n.valor);
    }
    if (!temXml(n)) semXml += 1;
  }
  return {
    periodo: { de: f.de, ate: f.ate },
    total: { quantidade: total.q, valor: r(total.aut) },
    por_tipo: Object.fromEntries(TIPOS.map((t) => [t, { quantidade: porTipo[t].q, valor: r(porTipo[t].aut) }])),
    por_status: Object.fromEntries(GRUPOS.map((g) => [g, { quantidade: porStatus[g].q, valor: r(porStatus[g].v) }])),
    // notas sem XML autorizado guardado (vão para o LEIA-ME do zip)
    sem_xml: semXml,
    // acima disto o PDF responde 422 RELATORIO_GRANDE (o app desliga a opção)
    limite_pdf: LIMITE_PDF,
  };
}

// ── Empresa e gate ──────────────────────────────────────────
// to_jsonb(c)->>: coluna ausente num banco novo vira null em vez de 42703.
const SQL_EMPRESA = `SELECT c.id, c.plan::text AS plan, to_jsonb(c)->'module_overrides' AS module_overrides,
       to_jsonb(c)->>'legal_name' AS legal_name, to_jsonb(c)->>'trade_name' AS trade_name,
       to_jsonb(c)->>'cnpj' AS cnpj, to_jsonb(c)->>'cpf' AS cpf,
       to_jsonb(c)->>'inscricao_estadual' AS inscricao_estadual,
       COALESCE(NULLIF(to_jsonb(c)->>'inscricao_municipal', ''),
                (SELECT nc.inscricao_municipal FROM nfse_config nc WHERE nc.company_id = c.id LIMIT 1)) AS inscricao_municipal,
       to_jsonb(c)->>'address_street' AS address_street, to_jsonb(c)->>'address_number' AS address_number,
       to_jsonb(c)->>'address_complement' AS address_complement, to_jsonb(c)->>'address_district' AS address_district,
       to_jsonb(c)->>'address_city' AS address_city, to_jsonb(c)->>'address_state' AS address_state,
       to_jsonb(c)->>'address_zip' AS address_zip, to_jsonb(c)->>'address' AS address,
       to_jsonb(c)->>'logo_url' AS logo_url
  FROM companies c
 WHERE c.id = $1`;

function lerObjeto(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try { const o = JSON.parse(raw); return o && typeof o === 'object' ? o : {}; } catch (_) { return {}; }
  }
  return {};
}

/**
 * Empresa da rota + gate do módulo Notas fiscais lido do BANCO (o plano do
 * JWT fica velho). O acesso à empresa já foi conferido por
 * requireCompanyAccess no mount de /companies/:id.
 */
async function carregarEmpresa(db, companyId) {
  const { rows } = await db.query(SQL_EMPRESA, [companyId]);
  const e = rows && rows[0];
  if (!e) throw new RelatorioErro(404, 'EMPRESA_NAO_ENCONTRADA', MSG.empresa);
  if (!getVisibleModules(e.plan || 'essencial', lerObjeto(e.module_overrides)).includes(MODULO)) {
    throw new RelatorioErro(403, 'MODULO_SEM_ACESSO', MSG.modulo);
  }
  return e;
}

// ── Formatação compartilhada (PDF e LEIA-ME) ────────────────
function formatarDoc(d) {
  const s = String(d || '').replace(/\D/g, '');
  if (s.length === 11) return s.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  if (s.length === 14) return s.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  return s;
}

// Brasília fixo em -03:00 (sem horário de verão desde 2019).
function emBrasilia(d) {
  const x = new Date(new Date(d).getTime() - 3 * 3600e3);
  const p = (n) => String(n).padStart(2, '0');
  return {
    ano: x.getUTCFullYear(), mes: x.getUTCMonth() + 1, dia: x.getUTCDate(),
    hora: x.getUTCHours(), min: x.getUTCMinutes(), seg: x.getUTCSeconds(), diaSemana: x.getUTCDay(),
    data: `${p(x.getUTCDate())}/${p(x.getUTCMonth() + 1)}/${x.getUTCFullYear()}`,
    hhmm: `${p(x.getUTCHours())}:${p(x.getUTCMinutes())}`,
    iso: `${x.getUTCFullYear()}-${p(x.getUTCMonth() + 1)}-${p(x.getUTCDate())}T${p(x.getUTCHours())}:${p(x.getUTCMinutes())}:${p(x.getUTCSeconds())}-03:00`,
  };
}

function dataBr(iso) { // 'AAAA-MM-DD' → 'DD/MM/AAAA'
  const [a, m, d] = String(iso).split('-');
  return `${d}/${m}/${a}`;
}

const brl = (v) => 'R$ ' + numero(v).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');

function nomeDoArquivo(f, ext) {
  return `relatorio-notas-${f.de}_a_${f.ate}${ext}`;
}

module.exports = {
  TIPOS, GRUPOS, STATUS_GRUPOS, LIMITE_NOTAS, LIMITE_PDF, MAX_DIAS, MSG,
  ROTULO_TIPO, ROTULO_GRUPO, ROTULO_GRUPO_PLURAL,
  RelatorioErro, normalizarStatus, lerFiltros, buscarNotas, resumir, temXml,
  carregarEmpresa, formatarDoc, emBrasilia, dataBr, brl, nomeDoArquivo,
  _sql: { sqlEmissoes, SQL_NFSE, SQL_EMPRESA },
};
