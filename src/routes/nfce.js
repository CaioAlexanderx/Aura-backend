// ============================================================
// AURA. — NFC-e / NF-e PDV
// Mounted at: /companies/:id/nfce
//
// Mai/2026 features:
// - /config GET/POST inclui auto_emit_nfce (toggle de emissao automatica)
// - /emit aceita body.payments[] (multi-pagamento, soma deve bater com total)
// - /:nfceId/danfe-termica retorna HTML 80mm pra impressao termica
// - paymentCode mapeia 'crediario' → '05' (Credito Loja, tPag 05).
//   Correcao 29/05/2026: era '01' (Dinheiro), incorreto fiscalmente.
//   indPag=1 (a prazo) propagado automaticamente para crediario nos payments[].
//
// 02/06/2026 (#3 corrida de numeracao): /emit reserva o numero de forma
//   ATOMICA (UPDATE nfce_config ... RETURNING) antes de transmitir, em vez de
//   ler next_number e so incrementar pos-SEFAZ. Sem isso, duas emissoes
//   concorrentes pegavam o MESMO numero e a SEFAZ rejeitava por duplicidade.
//   Retransmissao da MESMA venda (apos corrigir rejeicao) reusa o numero ja
//   reservado — so nota autorizada/denegada consome numero. (Consequencia
//   aceita: nota abandonada apos rejeicao vira gap de numeracao, resolvivel
//   por inutilizacao na SEFAZ.)
//
// 23/09/2026 (Matcon M1/M2): /emit aceita `delivery_id` — a NF-e que nasce
//   de uma entrega (components/matcon/nfeEntregaUtil.ts no app). O minimo
//   pra esteira de Entregas mostrar "NF-E #N · status" e o DANFE: grava
//   matcon_deliveries.nfe_emission_id depois do INSERT da emissao. Com
//   delivery_id, a idempotencia e o reuso de numero apos rejeicao passam a
//   ser POR ENTREGA (a 2a viagem do mesmo pedido tem a sua propria nota,
//   com outros itens), nao por venda. Sem delivery_id: nada muda.
//   O bloco <transp> e o CSOSN por item (resto do M2) ficam fora daqui.
//
// 10/11/2026: servico (products.unit 'srv') NAO entra na nota. Venda mista:
//   so os produtos, pagamentos reduzidos na proporcao (services/
//   nfceSemServico.js) e `servicos_fora_da_nfce` na resposta. Venda so de
//   servico: 200 { skipped: true, reason: 'somente_servicos', nfce: null },
//   sem reservar numero. NCM/tax_profile do item compartilhado do grupo
//   lidos com a regra de visibilidade (utils/companyGroup.js). Venda sem
//   servico: payload, XML, escritas e resposta identicos (fixture em
//   __tests__/fixtures/nfceSemServico/golden.json).
//
// 13/11/2026: a NFC-e ignorava o desconto da venda (cupom + manual). Com
//   sale_id e sales.discount_amount > 0 os itens saem da venda gravada, com o
//   desconto rateado no vDesc de cada linha (frete fora); pagamento dividido
//   volta a fechar. Desconto que zera os produtos: 422 NFCE_DESCONTO_TOTAL
//   antes de reservar numero. Venda sem desconto: identico (fixture em
//   __tests__/fixtures/nfceDescontoDaVenda/golden.json, SP/AP/MG/RJ).
//   services/descontoDaVendaNaNfce.js.
// ============================================================

const express = require('express');
const router  = express.Router({ mergeParams: true });
const db      = require('../config/database');
const { requireAuth, requireRole } = require('../middleware/auth');
const { logAuditAction }           = require('../middleware/auditLog');
const regimeReconferir             = require('../services/regimeReconferir');
const nuvemfiscal                  = require('../services/nuvemfiscal');
const sefazSp                      = require('../services/sefazSp');
const engineBreaker                = require('../services/sefazSp/engineBreaker');
const rejectionCatalog             = require('../services/sefazSp/rejectionCatalog');
const taxEngine                    = require('../services/sefazSp/taxEngine');
const { buildDanfeNfceHtml }       = require('../utils/buildDanfeNfceHtml');
const { buildDanfeNfceA4Html }     = require('../utils/buildDanfeNfceA4Html');
// 20/10/2026: conta sem CNPJ (cadastro com CPF) — mensagem unica de "precisa de CNPJ".
const { cnpjRequiredBody }         = require('../services/documentoEmpresa');
// 06/08/2026 — Nuvem Fiscal não existe mais: precisamos validar, na hora de
// SALVAR a config (não só na hora de emitir), se a UF da empresa já tem
// suporte na engine própria — hoje SP, AP (SVRS), MG (08/11/2026), RJ (SVRS,
// 11/11/2026) e BA (SVRS, 23/11/2026). Ver services/sefazSp/endpoints.js.
const {
  ENDPOINTS: SEFAZ_SP_ENDPOINTS_65, ufSuportada, mensagemUfNaoSuportada,
} = require('../services/sefazSp/endpoints');
// 10/11/2026: servico (unit 'srv') fora da NFC-e; item do grupo acha o NCM.
const { productVisibilityWhere }   = require('../utils/companyGroup');
const ncmDaNota = require('../services/ncmDaNota');
const { separarServicos, totaisDosItens, pagamentosDosProdutos } = require('../services/nfceSemServico');
// 22/12/2026: vale-presente (tPag 12, venda so de vale sem nota, carrinho misto).
const valePresente = require('../services/valePresente');
const { preencherNcm, ncmsDosAvulsos, oQueFalta } = require('../services/preencherNcm');
const { contextoDaRequisicao } = require('../middleware/auditLog');
const { tPagDaForma, pagamentosDaNota } = require('../services/formaDaNota');
// 13/11/2026: desconto da venda (cupom + manual) rateado nos itens da nota.
const { itensComDescontoDaVenda, ehUuid, MENSAGEM_DESCONTO_TOTAL } = require('../services/descontoDaVendaNaNfce');
// 18/12/2026 (Perfumaria fase 2, migration 517): kit aberto na nota.
const { abrirKitsNaNota } = require('../services/kitNaNota');
// 14/11/2026: trava "uma nota de produtos por venda" (NF-e 55 de venda).
const { nfeDeVendaQueTrava }       = require('../services/nfe55Venda');
// 14/11/2026 (CP5): cancelamento da NF-e 55 pelo evento da 55, não o da NFC-e.
const eventos55                    = require('../services/nfe55Eventos');
const nfceCancelamento             = require('../services/nfceCancelamento');
// products.nota_fiscal (migration 442): false = base sem a coluna.
let temColunaNotaFiscal = true;
// 11/11/2026 — fiscal do produto na nota (migration 350: cest, origem,
// icms_st_paid). Base sem as colunas (42703) le como antes e memoriza.
let temColunasFiscais = true;

const INSTRUCOES_NOTA = {
  nfce: 'NFC-e (Nota Fiscal do Consumidor): ideal para vendas a pessoas fisicas. O CPF do comprador e opcional. Use na maioria das vendas do balcao.',
  nfe:  'NF-e (Nota Fiscal Eletronica): use quando o cliente informar CNPJ ou exigir nota de empresa. CPF ou CNPJ do destinatario e obrigatorio.',
  dica: 'Na duvida, use NFC-e. Mude para NF-e somente quando o cliente pedir nota com CNPJ.',
};

// 08/11/2026: MG e RJ alinhados com a urlChave oficial (consulta por chave):
// MG = Portal SPED MG "Web Services" (produção) e ACBr [NFCe_MG_P];
// RJ = ACBr [NFCe_RJ_P] URL-ConsultaNFCe_2.00. Os hosts antigos não eram
// o portal de consulta (nfce.fazenda.mg.gov.br é o dos webservices).
// 23/11/2026: BA = urlChave de produção da ENCAT (www.sefaz.ba.gov.br/nfce/consulta),
// a mesma do XML (services/sefazSp/endpoints.js).
const CONSULTA_NFCE_URL = {
  SP: 'https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica',
  RJ: 'https://www.fazenda.rj.gov.br/nfce/consulta',
  BA: 'https://www.sefaz.ba.gov.br/nfce/consulta',
  MG: 'https://portalsped.fazenda.mg.gov.br/portalnfce',
  RS: 'https://www.sefaz.rs.gov.br/NFCE/NFCE-COM.aspx',
  PR: 'http://www.fazenda.pr.gov.br/nfce',
  SC: 'https://sat.sef.sc.gov.br/nfce/consulta',
  _:  'https://www.nfe.fazenda.gov.br/portal/consulta.aspx',
};
function consultaUrlByUf(uf) {
  return CONSULTA_NFCE_URL[(uf || '').toUpperCase()] || CONSULTA_NFCE_URL._;
}

// Mapeia metodo PDV → tPag SEFAZ.
// crediario → '05' (Credito Loja): correcao de 29/05/2026.
// Anteriormente era '01' (Dinheiro) — incorreto fiscalmente pois
// credito de loja tem tPag proprio definido pela tabela B17 NT 2015.002.
//
// 29/10/2026 (tq-39 — NFC-e da troca com valor a pagar):
//   - credito_troca → '05' (Credito Loja) A VISTA (indPag 0): o credito da
//     devolucao cobre parte dos itens novos. Antes a troca mandava so o
//     liquido nos pagamentos, a soma nao batia com os itens e o /emit
//     recusava com 400. Nao vira desconto (desconto reduz a base dos
//     tributos; o credito e forma de pagamento).
//   - cartao_credito/cartao_debito (nomes do wizard da troca) caiam no
//     default '01' (Dinheiro). Agora '03'/'04'.
//
// 22/12/2026: a tabela mora em services/formaDaNota.js. Forma desconhecida
// e 99 (Outros), nunca 01.
const paymentCode = tPagDaForma;

function extractProvFields(resp) {
  if (!resp) return {};
  const aut   = resp.autorizacao || resp.protocolo_autorizacao || {};
  const proto = aut.protocolo || aut;
  const supl  = resp.infNFeSupl || resp.inf_nfe_supl || {};
  const cStat = resp.codigo_status || resp.c_stat || resp.cStat
    || aut.codigo_status || aut.c_stat || aut.cStat || proto.cStat || null;
  const xMotivo = resp.motivo_status || aut.motivo_status || proto.xMotivo || aut.xMotivo
    || resp.x_motivo || resp.xMotivo || null;
  const motivoTop = (resp.motivo && resp.motivo !== '-') ? resp.motivo : null;
  const motivo = motivoTop || xMotivo || resp.mensagem_sefaz || resp.mensagem || null;
  return {
    nuvemfiscalId: resp.id || null,
    chaveAcesso:   resp.chave_acesso || resp.chave || aut.chave_acesso || resp.chNFe || proto.chNFe || null,
    protocolo:     resp.protocolo || resp.numero_protocolo || aut.numero_protocolo
                   || aut.protocolo || proto.nProt || aut.nProt || null,
    xmlUrl:        resp.link_xml || resp.url_xml || resp.xml_url || null,
    pdfUrl:        resp.link_pdf || resp.url_pdf || resp.pdf_url || resp.danfe_url || null,
    qrCode:        resp.qr_code  || resp.qrCode  || supl.qrCode  || supl.qr_code || null,
    urlConsulta:   resp.url_consulta || resp.urlChave || supl.urlChave || supl.url_chave || null,
    status:        resp.status || aut.status || null,
    cStat, motivo,
  };
}

function validateItems(items) {
  if (!Array.isArray(items) || items.length === 0) return { error: 'items obrigatorio (array de produtos)' };
  for (let i = 0; i < items.length; i++) {
    const it = items[i] || {};
    const qty = Number(it.quantity);
    const price = Number(it.unit_price !== undefined ? it.unit_price : it.price);
    if (!isFinite(qty) || qty <= 0) return { error: `Item ${i+1}: quantidade deve ser > 0` };
    if (!isFinite(price) || price < 0) return { error: `Item ${i+1}: preco unitario invalido` };
    if (!String(it.product_name || it.name || '').trim()) return { error: `Item ${i+1}: nome do produto obrigatorio` };
  }
  return null;
}

function validatePayments(payments, totalNfce) {
  if (!Array.isArray(payments)) return null;
  if (payments.length === 0) return { error: 'payments[] vazio' };
  let sum = 0;
  for (let i = 0; i < payments.length; i++) {
    const p = payments[i] || {};
    if (!p.method) return { error: `payments[${i}]: method obrigatorio` };
    const v = Number(p.value);
    if (!isFinite(v) || v <= 0) return { error: `payments[${i}]: value invalido (${p.value})` };
    sum += v;
  }
  const diff = Math.abs(Math.round((sum - totalNfce) * 100));
  if (diff > 1) return { error: `Soma dos pagamentos (R$ ${sum.toFixed(2)}) nao bate com total (R$ ${totalNfce.toFixed(2)})` };
  return null;
}

// ── S4.2: cache module-level do check "colunas do fallback existem?" ──
// Migration 237 (serie_sefaz_sp/next_number_sefaz_sp/provider_used/
// fallback_reason) pode não estar aplicada quando o backend sobe (padrão do
// CLAUDE.md). Sem as colunas, caímos no comportamento LEGADO: sem fallback,
// série única do gateway, sem gravar provider_used. Cache pra não repetir o
// probe a cada request (só reprobiamos se o primeiro probe deu erro).
let _fallbackColsAvailable = null; // true | false | null(=ainda não checado)
async function fallbackColsAvailable() {
  if (_fallbackColsAvailable !== null) return _fallbackColsAvailable;
  try {
    await db.query(
      `SELECT serie_sefaz_sp, next_number_sefaz_sp FROM nfce_config LIMIT 0`
    );
    await db.query(
      `SELECT provider_used, fallback_reason FROM nfce_emissions LIMIT 0`
    );
    _fallbackColsAvailable = true;
  } catch (e) {
    if (e.code === '42703' || e.code === '42P01') {
      _fallbackColsAvailable = false;
    } else {
      // erro transitório (conexão etc): não cacheia, tenta de novo na próxima
      return false;
    }
  }
  return _fallbackColsAvailable;
}

// ── 16/07: aptidão pra emissão própria (modo AUTO do "Aura Notas").
// Apta = A1 vigente salvo (company_certificates) + CSC configurado.
// Cache 60s por company; defensivo pra tabela ausente (42P01 → gateway).
const _engineCapableCache = new Map(); // companyId → { ok, at }
async function engineCapable(companyId, config) {
  const hasCsc = !!(config.csc_id && (config.csc_token_enc || config.csc_token));
  if (!hasCsc) return false;
  const hit = _engineCapableCache.get(companyId);
  if (hit && Date.now() - hit.at < 60000) return hit.ok;
  let ok = false;
  try {
    const { rows } = await db.query(
      'SELECT 1 FROM company_certificates WHERE company_id=$1 AND not_after > NOW() LIMIT 1',
      [companyId]
    );
    ok = rows.length > 0;
  } catch (e) {
    if (e.code !== '42P01' && e.code !== '42703') throw e;
    ok = false;
  }
  _engineCapableCache.set(companyId, { ok, at: Date.now() });
  return ok;
}

// ── 03/10/2026: o gateway (Nuvem Fiscal) não existe mais em produção. Sem as
// credenciais, qualquer queda pra ele terminava em "NUVEM_FISCAL_CLIENT_ID e
// NUVEM_FISCAL_CLIENT_SECRET nao configurados" na tela do lojista —
// escondendo o motivo real (no caso que originou isto: A1 vencido).
function gatewayConfigured() {
  return !!(process.env.NUVEM_FISCAL_CLIENT_ID && process.env.NUVEM_FISCAL_CLIENT_SECRET);
}

// Por que a emissão própria não pode sair pra esta empresa, em texto que o
// lojista consegue resolver. Só é chamada quando engineCapable deu false.
async function engineBlockReason(companyId, config) {
  const hasCsc = !!(config.csc_id && (config.csc_token_enc || config.csc_token));
  if (!hasCsc) {
    return 'CSC (codigo de seguranca do contribuinte) nao configurado. Cadastre em Configuracoes > Nota Fiscal.';
  }
  try {
    const { rows } = await db.query(
      'SELECT not_after FROM company_certificates WHERE company_id=$1 ORDER BY not_after DESC LIMIT 1',
      [companyId]
    );
    if (!rows.length) {
      return 'Certificado digital (A1) nao enviado. Envie o certificado em Configuracoes > Nota Fiscal para emitir.';
    }
    const venceu = new Date(rows[0].not_after).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    return `O certificado digital (A1) da empresa venceu em ${venceu}. Envie o novo certificado em Configuracoes > Nota Fiscal para voltar a emitir.`;
  } catch (e) {
    if (e.code !== '42P01' && e.code !== '42703') throw e;
    return 'Emissao de nota fiscal indisponivel para esta empresa. Fale com o suporte.';
  }
}

// S4.2: grava provider_used/fallback_reason na emissão (defensivo p/ 42703).
async function persistProviderUsed(emissionId, providerUsed, fallbackReason) {
  if (!(await fallbackColsAvailable())) return; // migration 237 ausente: no-op
  try {
    await db.query(
      `UPDATE nfce_emissions SET provider_used=$1, fallback_reason=$2 WHERE id=$3`,
      [providerUsed || null, fallbackReason || null, emissionId]
    );
  } catch (e) {
    if (e.code !== '42703') throw e;
    _fallbackColsAvailable = false; // corrige cache se o probe mentiu
  }
}

router.get('/config', requireAuth, async (req, res) => {
  try {
    // S4.4: provider + série/contador próprios (defensivo p/ migration 237 ausente)
    let rows;
    try {
      ({ rows } = await db.query(
        `SELECT id, company_id, serie_nfce, next_number, ambiente, uf,
                inscricao_estadual, is_active, csc_id, auto_emit_nfce,
                provider, serie_sefaz_sp, next_number_sefaz_sp
           FROM nfce_config WHERE company_id=$1`,
        [req.params.id]
      ));
    } catch (e) {
      if (e.code !== '42703') throw e;
      ({ rows } = await db.query(
        `SELECT id, company_id, serie_nfce, next_number, ambiente, uf,
                inscricao_estadual, is_active, csc_id, auto_emit_nfce, provider
           FROM nfce_config WHERE company_id=$1`,
        [req.params.id]
      ));
    }
    // 08/11/2026: o regime mora em companies.tax_regime (é ele que decide o
    // CRT na emissão). Vai junto da config e também no topo — empresa sem
    // nfce_config ainda tem regime.
    const regime = await regimeDaEmpresa(req.params.id);
    const config = rows[0] ? { ...rows[0], ...(regime ? { regime } : {}) } : null;
    res.json({ config, ...(regime ? { regime } : {}), instrucoes: INSTRUCOES_NOTA });
  } catch (err) { res.status(500).json({ error: 'Erro ao buscar config NFC-e' }); }
});

// ─── Regime fiscal (Matcon M2, RegimeFiscal no app) ──────────
// 08/11/2026: o app manda { regime: 'simples'|'presumido'|'real' } para
// POST /config, mas nfce_config nunca teve essa coluna. O regime de verdade
// é companies.tax_regime (enum mei | simples_nacional | lucro_presumido |
// lucro_real), o mesmo que vira o CRT na emissão (ver crtCompany em /emit).
// 21/12/2026 (F1-2 parte C): a tela oferece MEI ('mei', o valor do enum).
// Antes o MEI lia "simples" e escolher Simples mantinha o MEI, porque não
// havia como mostrar nem escolher MEI; agora cada opção grava o que diz.
const REGIME_PARA_TAX_REGIME = {
  mei: 'mei',
  simples: 'simples_nacional',
  presumido: 'lucro_presumido',
  real: 'lucro_real',
};

function regimeDoTaxRegime(taxRegime) {
  if (taxRegime === 'mei') return 'mei';
  if (taxRegime === 'lucro_presumido') return 'presumido';
  if (taxRegime === 'lucro_real') return 'real';
  return 'simples'; // simples_nacional e vazio: CSOSN (família do Simples)
}

async function regimeDaEmpresa(companyId) {
  try {
    const { rows } = await db.query('SELECT tax_regime FROM companies WHERE id=$1', [companyId]);
    return rows.length ? regimeDoTaxRegime(rows[0].tax_regime) : null;
  } catch (_) {
    return null; // nunca derrubar a leitura da config por causa do regime
  }
}

// Grava SÓ companies.tax_regime. A escolha da lojista vale: tira a marca de
// "conferir o regime na Receita" (services/regimeReconferir).
async function salvarRegime(req, regime) {
  const companyId = req.params.id;
  const { rows } = await db.query('SELECT tax_regime FROM companies WHERE id=$1', [companyId]);
  if (!rows.length) return null;
  const atual = rows[0].tax_regime;
  const novo = REGIME_PARA_TAX_REGIME[regime];
  await regimeReconferir.limparMarca(db, companyId);
  if (novo !== atual) {
    await db.query(
      'UPDATE companies SET tax_regime=$1, updated_at=NOW() WHERE id=$2',
      [novo, companyId]
    );
    await logAuditAction(req.user?.id || null, companyId, 'tax_regime.changed',
      `Regime fiscal: ${atual || '-'} -> ${novo}`,
      { de: atual || null, para: novo, origem: 'nfe_regime_fiscal' });
  }
  return regimeDoTaxRegime(novo);
}

// ─── Upsert parcial da config ────────────────────────────────
// 08/11/2026: antes o ON CONFLICT reescrevia serie/ambiente/uf/IE/CSC com os
// defaults (homologacao, SP, null) sempre que o campo não vinha no corpo —
// salvar só o regime voltava uma loja em produção para homologação e
// apagava IE e CSC. Agora: campo ausente (undefined) = não mexe. Linha nova
// nasce com os defaults de sempre e provider NULL (modo AUTO; 'nuvemfiscal'
// não existe mais). is_active, csc_token_enc, contadores: nunca daqui.
//
// Devolve { insert: {col: valor}, update: [cols] } — o INSERT leva todas as
// colunas (presentes ou default), o DO UPDATE só as presentes.
function planoUpsertConfig(body, { legado = false } = {}) {
  const presentes = {};
  const { serie_nfce, ambiente, uf, inscricao_estadual, csc_id, csc_token,
          auto_emit_nfce, provider, serie_sefaz_sp } = body;

  // NOT NULL na prática: null/'' não apagam (mantém o atual).
  if (serie_nfce !== undefined && serie_nfce !== null && serie_nfce !== '') presentes.serie_nfce = serie_nfce;
  if (ambiente !== undefined && ambiente !== null && ambiente !== '') presentes.ambiente = ambiente;
  if (uf !== undefined && uf !== null && uf !== '') presentes.uf = uf;
  // Anuláveis: presente com null/'' = limpar de propósito (contrato do app).
  if (inscricao_estadual !== undefined) presentes.inscricao_estadual = inscricao_estadual || null;
  if (csc_id !== undefined) presentes.csc_id = csc_id || null;
  if (csc_token !== undefined) presentes.csc_token = csc_token || null;
  if (typeof auto_emit_nfce === 'boolean') presentes.auto_emit_nfce = auto_emit_nfce;
  if (!legado) {
    // null = não mexe (compat com o COALESCE de antes)
    if (provider !== undefined && provider !== null) presentes.provider = provider;
    if (serie_sefaz_sp !== undefined && serie_sefaz_sp !== null) presentes.serie_sefaz_sp = serie_sefaz_sp;
  }

  const defaults = legado
    ? { serie_nfce: 1, ambiente: 'homologacao', uf: 'SP', inscricao_estadual: null,
        csc_id: null, csc_token: null, auto_emit_nfce: false }
    : { serie_nfce: 1, ambiente: 'homologacao', uf: 'SP', inscricao_estadual: null,
        csc_id: null, csc_token: null, auto_emit_nfce: false, provider: null, serie_sefaz_sp: 2 };

  return { insert: { ...defaults, ...presentes }, update: Object.keys(presentes) };
}

async function upsertConfig(companyId, plano) {
  const cols = Object.keys(plano.insert);
  const params = [companyId, ...cols.map((c) => plano.insert[c])];
  const sets = plano.update.map((c) => `${c}=EXCLUDED.${c}`).concat('updated_at=NOW()');
  const { rows } = await db.query(
    `INSERT INTO nfce_config (company_id, ${cols.join(', ')})
     VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')})
     ON CONFLICT (company_id) DO UPDATE SET ${sets.join(', ')}
     RETURNING *`,
    params
  );
  return rows[0];
}

router.post('/config', requireAuth, requireRole('client','analyst','admin'), async (req, res) => {
  const body = req.body || {};
  const { uf, provider, serie_sefaz_sp, regime } = body;

  // S4.4: seletor de provider por empresa. Whitelist restrita (focusnfe não
  // é ofertável ainda). undefined = não mexe no provider (compat).
  if (provider !== undefined && provider !== null &&
      !['nuvemfiscal', 'sefaz_sp'].includes(provider)) {
    return res.status(400).json({ error: 'provider inválido (use "nuvemfiscal" ou "sefaz_sp")' });
  }

  if (regime !== undefined && !REGIME_PARA_TAX_REGIME[regime]) {
    return res.status(400).json({ error: 'Regime inválido. Use "mei", "simples", "presumido" ou "real".' });
  }

  let serieSefazSp;
  if (serie_sefaz_sp !== undefined && serie_sefaz_sp !== null) {
    const s = parseInt(serie_sefaz_sp, 10);
    if (!Number.isInteger(s) || s < 1 || s > 999) {
      return res.status(400).json({ error: 'serie_sefaz_sp inválida (inteiro 1–999)' });
    }
    serieSefazSp = s;
  }

  try {
    // 06/08/2026 — Nuvem Fiscal não existe mais: forçar provider='sefaz_sp'
    // (engine própria) pra uma UF sem endpoints configurados vai estourar só
    // na hora de emitir (erro genérico no meio do fluxo do PDV). Bloqueia
    // aqui, na config, com uma mensagem clara — antes era só SP; hoje
    // inclui AP, RJ e BA (via SVRS) e MG (ver services/sefazSp/endpoints.js).
    // 08/11/2026: sem uf no corpo, vale a UF já gravada (o update é parcial).
    if (provider === 'sefaz_sp') {
      let ufEfetiva = uf;
      if (ufEfetiva === undefined || ufEfetiva === null || ufEfetiva === '') {
        const { rows } = await db.query('SELECT uf FROM nfce_config WHERE company_id=$1', [req.params.id]);
        ufEfetiva = rows[0]?.uf;
      }
      const ufKey = String(ufEfetiva || 'SP').toUpperCase();
      if (!SEFAZ_SP_ENDPOINTS_65[ufKey]) {
        return res.status(400).json({
          error: `UF ${ufKey} ainda não é suportada na emissão própria (engine SEFAZ). `
            + `UFs disponíveis: ${Object.keys(SEFAZ_SP_ENDPOINTS_65).join(', ')}.`,
        });
      }
    }

    // Regime: só companies.tax_regime. Não toca em nenhum campo da nfce_config.
    let regimeSalvo;
    if (regime !== undefined) {
      regimeSalvo = await salvarRegime(req, regime);
      if (regimeSalvo === null) return res.status(404).json({ error: 'Empresa não encontrada' });
    }

    const campos = { ...body, serie_sefaz_sp: serieSefazSp };
    let config;
    if (planoUpsertConfig(campos).update.length === 0) {
      // Nada da config fiscal no corpo (ex.: só o regime): não grava nada
      // aqui — nem cria linha com defaults.
      const { rows } = await db.query('SELECT * FROM nfce_config WHERE company_id=$1', [req.params.id]);
      config = rows[0] || null;
    } else {
      try {
        // S4.4: caminho com colunas da migration 237
        config = await upsertConfig(req.params.id, planoUpsertConfig(campos));
      } catch (e) {
        if (e.code !== '42703') throw e;
        // Fallback legado (migration 237 não aplicada): sem provider/serie própria
        const legado = planoUpsertConfig(campos, { legado: true });
        if (legado.update.length === 0) {
          const { rows } = await db.query('SELECT * FROM nfce_config WHERE company_id=$1', [req.params.id]);
          config = rows[0] || null;
        } else {
          config = await upsertConfig(req.params.id, legado);
        }
      }
    }

    const regimeAtual = regimeSalvo || (await regimeDaEmpresa(req.params.id));
    return res.json({
      config: config ? { ...config, ...(regimeAtual ? { regime: regimeAtual } : {}) } : null,
      ...(regimeAtual ? { regime: regimeAtual } : {}),
    });
  } catch (err) {
    // ap-54a (migration 526): gatilho recusa a série de um computador do modo offline.
    if (err && err.code === 'P0001' && err.message === 'SERIE_DE_APARELHO') {
      return res.status(409).json({ code: 'SERIE_DE_APARELHO', error: 'Esta série já é de um computador do caixa (modo offline). Escolha outra.' });
    }
    res.status(500).json({ error: 'Erro ao salvar config' });
  }
});

// ─── Matcon: NF-e a partir da entrega ────────────────────────
// Defensivo a migration 352 pendente (42P01/42703): sem a tabela nao ha
// entrega nenhuma pra achar, e o 404 diz isso.
async function findDeliveryForEmission(companyId, deliveryId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(deliveryId))) return null;
  try {
    const { rows } = await db.query(
      `SELECT id, sale_id, nfe_emission_id FROM matcon_deliveries
        WHERE id=$1 AND company_id=$2 AND cancelled_at IS NULL`,
      [deliveryId, companyId]
    );
    return rows[0] || null;
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') return null;
    throw e;
  }
}

async function linkDeliveryEmission(companyId, deliveryId, emissionId) {
  try {
    await db.query(
      `UPDATE matcon_deliveries SET nfe_emission_id=$1 WHERE id=$2 AND company_id=$3`,
      [emissionId, deliveryId, companyId]
    );
  } catch (e) {
    // Nunca derrubar a emissao por causa do vinculo com a esteira.
    console.error('[nfce] vinculo com a entrega falhou:', e.message);
  }
}

router.post('/emit', requireAuth, requireRole('client','analyst','admin'), async (req, res) => {
  const {
    items: itensDoCorpo, customer_cpf, customer_name, customer_email, recipient_cnpj,
    payment_method, payment_change, payments,
    sale_id, transaction_id, observacoes,
    tipo = 'nfce',
    delivery_id,
    discount_amount,
    nota_pendente_id, ncm_avulsos,
  } = req.body;

  // 532: vale-presente nao e mercadoria, nao tem nota (parecer fiscal de
  // 22/12/2026, condicoes 1 e 2). A linha dele sai do corpo; venda so de vale
  // responde 200 + skipped, como a venda so de servicos: nada fica pendente e
  // nenhum numero e reservado.
  const items = Array.isArray(itensDoCorpo) ? itensDoCorpo.filter((it) => !valePresente.linhaDeVale(it)) : itensDoCorpo;
  try {
    const tirou = Array.isArray(itensDoCorpo) && items.length < itensDoCorpo.length;
    if (await valePresente.vendaSoDeVale(db, { companyId: req.params.id, saleId: sale_id, items, tirou })) {
      return res.status(200).json({
        skipped: true, reason: 'somente_vale_presente', nfce: null, tipo,
        message: 'Esta venda é só de vale-presente, então não tem nota fiscal. A nota fiscal sai na compra paga com ele.',
      });
    }
  } catch (e) {
    console.error('[nfce] conferencia do vale-presente falhou (segue):', e.message);
  }

  const itemsErr = validateItems(items);
  if (itemsErr) return res.status(400).json(itemsErr);
  // NCM do item digitado, preenchido na tela da nota: vale so para esta nota.
  const avulsos = ncmsDosAvulsos(ncm_avulsos);
  if (avulsos.recusa) return res.status(avulsos.recusa.status).json(avulsos.recusa.body);
  if (tipo === 'nfe' && !customer_cpf && !recipient_cnpj) {
    return res.status(400).json({ error: 'NF-e (modelo 55) exige CPF ou CNPJ do destinatario.', instrucao: INSTRUCOES_NOTA.nfe });
  }

  try {
    // Matcon: a entrega tem que ser desta loja. Sem ela, 404 antes de
    // reservar numero. deliveryEmissionId = nota ja ligada a esta entrega.
    let deliveryEmissionId = null;
    if (delivery_id) {
      const delivery = await findDeliveryForEmission(req.params.id, delivery_id);
      if (!delivery) return res.status(404).json({ error: 'Entrega nao encontrada nesta loja.' });
      deliveryEmissionId = delivery.nfe_emission_id || null;
    }

    if (delivery_id) {
      if (deliveryEmissionId) {
        const { rows: existing } = await db.query(
          `SELECT * FROM nfce_emissions
            WHERE id=$1 AND company_id=$2
              AND status IN ('autorizada','processando')`,
          [deliveryEmissionId, req.params.id]
        );
        if (existing.length) {
          const e = existing[0];
          return res.status(200).json({ nfce: e, tipo, pdf_url: e.pdf_url, xml_url: e.xml_url, qr_code: e.qr_code, url_consulta: e.url_consulta, idempotent: true });
        }
      }
    } else if (sale_id) {
      const { rows: existing } = await db.query(
        `SELECT * FROM nfce_emissions
          WHERE company_id=$1 AND sale_id=$2 AND tipo=$3
            AND status IN ('autorizada','processando')
          ORDER BY created_at DESC LIMIT 1`,
        [req.params.id, sale_id, tipo]
      );
      if (existing.length) {
        const e = existing[0];
        return res.status(200).json({ nfce: e, tipo, pdf_url: e.pdf_url, xml_url: e.xml_url, qr_code: e.qr_code, url_consulta: e.url_consulta, idempotent: true });
      }
      // 14/11/2026 (NF-e 55 de venda, CP2): uma nota de PRODUTOS por venda.
      // Se a venda ja tem NF-e de venda autorizada (ou em processamento, que
      // pode estar autorizada na SEFAZ), a NFC-e nao sai. A devolucao 55
      // (finalidade 4) nao conta. Sem NF-e de venda: nada muda aqui.
      if (tipo === 'nfce') {
        // Falha na leitura nunca trava o Caixa: segue como antes.
        const nfeVenda = await nfeDeVendaQueTrava(db, req.params.id, sale_id).catch((e) => {
          console.error('[nfce] conferencia da NF-e de venda falhou (segue):', e.message);
          return null;
        });
        if (nfeVenda) {
          return res.status(409).json({
            error: `Esta venda ja tem a NF-e no ${nfeVenda.numero} (${nfeVenda.status}). Cada venda tem uma nota de produtos so.`,
            code: 'NOTA_DE_PRODUTOS_JA_EXISTE',
            nota: { id: nfeVenda.id, tipo: nfeVenda.tipo, numero: nfeVenda.numero, serie: nfeVenda.serie, status: nfeVenda.status, chave_acesso: nfeVenda.chave_acesso || null },
          });
        }
      }
    }

    // Nota pendente aberta pela lista de notas (a do pedido online nao tem
    // venda): se ela ja saiu, devolve a mesma nota em vez de emitir outra.
    const pendenteId = !delivery_id && ehUuid(nota_pendente_id) ? nota_pendente_id : null;
    if (pendenteId) {
      const { rows: aNota } = await db.query(
        'SELECT * FROM nfce_emissions WHERE id=$1 AND company_id=$2',
        [pendenteId, req.params.id]
      );
      const e = aNota[0];
      // A venda foi cancelada ou saiu em NF-e: a pendente nao existe mais, e
      // uma lista aberta ha tempo nao pode virar nota nova.
      if (!e || e.status === 'cancelada') {
        return res.status(409).json({ error: 'Essa nota não está mais pendente. Atualize a lista.', code: 'NOTA_NAO_ESTA_PENDENTE' });
      }
      if (e.status === 'autorizada' || e.status === 'processando') {
        return res.status(200).json({ nfce: e, tipo: e.tipo, pdf_url: e.pdf_url, xml_url: e.xml_url, qr_code: e.qr_code, url_consulta: e.url_consulta, idempotent: true });
      }
    }

    // ── 10/11/2026: servico nao entra na NFC-e ───────────────────────────
    // Servico = products.unit 'srv' (ou item que ja chega com unit 'srv').
    // Migration 442: o cadastro escolhe a nota (products.nota_fiscal) e a
    // escolha vence o tipo — regra unica em services/notaDoItem.js.
    // A nota e de mercadoria: o servico sairia com NCM 00000000 e CFOP 5102.
    // Decisao do dono: na venda mista os produtos saem na nota e os servicos
    // ficam de fora (NFS-e separada). Venda so de servico: nada a emitir.
    //
    // A leitura do produto usa a regra de visibilidade do grupo
    // (utils/companyGroup.js, a mesma do Estoque, do bipe e da venda): o
    // item compartilhado da matriz vendido pela filial agora acha o NCM e o
    // tax_profile. Item da propria empresa: mesma linha de antes.
    //
    // Esta consulta saiu de dentro do envio (la embaixo) para cá, porque a
    // venda so de servico tem que parar ANTES de reservar numero. Se ela
    // falhar, o erro e guardado e relancado no MESMO ponto de antes (nota em
    // 'erro' + 502), entao nada muda para quem nao vende servico.
    // ── 13/11/2026: desconto da venda na nota ────────────────────────────
    // A venda gravada e a fonte da verdade: com sale_id e desconto gravado
    // (sales.discount_amount = cupom + manual), os itens saem de sale_items
    // e o desconto e rateado no vDesc de cada linha (frete fica fora), de
    // modo que a nota fecha com o total da venda e com os pagamentos. Regra
    // e motivo em services/descontoDaVendaNaNfce.js. Venda sem desconto:
    // itens do corpo, exatamente como antes. NF-e da entrega (delivery_id)
    // leva so os itens daquela viagem: fora daqui.
    let itensDaVenda = items;
    if (!delivery_id) {
      const comDesconto = await itensComDescontoDaVenda(db, {
        companyId: req.params.id, saleId: sale_id, itensDoCorpo: items, descontoDoCorpo: discount_amount,
      });
      if (comDesconto && comDesconto.erro) {
        // Antes de reservar numero: nada a inutilizar depois.
        return res.status(422).json({ error: MENSAGEM_DESCONTO_TOTAL, code: 'NFCE_DESCONTO_TOTAL' });
      }
      if (comDesconto) itensDaVenda = comDesconto.itens;
      // 18/12/2026 (parecer da Celia): o kit sai ABERTO, uma linha por
      // componente, pela divisao gravada na venda (services/kitNaNota.js).
      // Venda sem kit: nada muda.
      const abertos = await abrirKitsNaNota(db, { companyId: req.params.id, saleId: sale_id, itens: itensDaVenda });
      if (abertos) itensDaVenda = abertos;
    }

    // So UUID vai para a busca: a linha de frete do Caixa chega com
    // product_id 'frete', e o cast ::uuid[] derrubava a busca inteira (a nota
    // caia em 'erro'). Sem frete, a busca e a mesma de antes.
    const productIds = itensDaVenda.map(i => i.product_id).filter(ehUuid);
    const productById = new Map();
    let productLookupErr = null;
    if (productIds.length > 0) {
      // Migration 442: nota_fiscal (o item escolhe a nota). Base sem a
      // coluna (42703) le como antes, sem ela, e memoriza.
      const sqlProdutos = (extra) => `SELECT id, ncm, tax_profile, unit${extra} FROM products
            WHERE id=ANY($1::uuid[]) AND ${productVisibilityWhere('$2')}`;
      const FISCAIS = ', cest, origem, icms_st_paid';
      try {
        let prodRows;
        if (temColunaNotaFiscal && temColunasFiscais) {
          try {
            ({ rows: prodRows } = await db.query(sqlProdutos(', nota_fiscal' + FISCAIS), [productIds, req.params.id]));
          } catch (e) {
            if (e.code !== '42703') throw e;
          }
        }
        if (!prodRows && temColunasFiscais) {
          try {
            ({ rows: prodRows } = await db.query(sqlProdutos(FISCAIS), [productIds, req.params.id]));
            temColunaNotaFiscal = false;
          } catch (e) {
            if (e.code !== '42703') throw e;
            temColunasFiscais = false;
          }
        }
        if (!prodRows && temColunaNotaFiscal) {
          try {
            ({ rows: prodRows } = await db.query(sqlProdutos(', nota_fiscal'), [productIds, req.params.id]));
          } catch (e) {
            if (e.code !== '42703') throw e;
            temColunaNotaFiscal = false;
          }
        }
        if (!prodRows) ({ rows: prodRows } = await db.query(sqlProdutos(''), [productIds, req.params.id]));
        for (const p of prodRows) productById.set(p.id, p);
      } catch (lookupErr) {
        productLookupErr = lookupErr;
      }
    }
    if (!productLookupErr && Array.isArray(ncm_avulsos) && ncm_avulsos.length) {
      itensDaVenda = itensDaVenda.map((i) => {
        const ncm = avulsos.ncmDe(i, (id) => productById.has(id));
        return ncm ? { ...i, ncm } : i;
      });
    }
    // Sem servico, itensNota e o proprio `itensDaVenda` (mesma referencia).
    const { produtos: itensNota, servicos: itensServico } = separarServicos(itensDaVenda, productById);
    const totalServicos = itensServico.length ? totaisDosItens(itensServico).total : 0;
    if (itensNota.length === 0) {
      // Nao e erro: nao ha mercadoria para a nota. 200 + skipped para o app
      // nao mostrar falha ao lojista (o servico sai em nota de servico).
      return res.status(200).json({
        skipped: true, reason: 'somente_servicos', nfce: null, tipo,
        message: `Venda so de servicos: nao ha ${tipo === 'nfe' ? 'NF-e' : 'NFC-e'} a emitir. Servico sai em nota de servico (NFS-e).`,
        servicos_fora_da_nfce: { itens: itensServico.length, total: totalServicos },
      });
    }

    const { rows: configs } = await db.query('SELECT * FROM nfce_config WHERE company_id=$1', [req.params.id]);
    if (!configs.length || !configs[0].is_active) {
      // 20/10/2026: conta sem CNPJ (cadastro com CPF) nunca vai configurar a
      // nota — diz o motivo real em vez de mandar para a configuracao. So
      // consulta o banco neste caminho de erro; a venda com nota segue igual.
      const { rows: semConfig } = await db.query('SELECT cnpj FROM companies WHERE id=$1', [req.params.id]);
      if (semConfig.length && !semConfig[0].cnpj) {
        return res.status(400).json(cnpjRequiredBody({ instrucao: INSTRUCOES_NOTA.dica }));
      }
      return res.status(400).json({ error: 'Emissao de nota fiscal nao configurada. Acesse Configuracoes > Nota Fiscal.', instrucao: INSTRUCOES_NOTA.dica });
    }
    const config = configs[0];

    const { rows: companies } = await db.query(
      `SELECT id, cnpj, legal_name, trade_name,
              address_street, address_number, address_district AS address_neighborhood,
              address_city, address_state, address_zip,
              inscricao_estadual, inscricao_municipal, ibge_code, email, phone, tax_regime
         FROM companies WHERE id=$1`,
      [req.params.id]
    );
    if (!companies.length) return res.status(404).json({ error: 'Empresa nao encontrada' });
    const company = companies[0];
    if (!company.cnpj) return res.status(400).json(cnpjRequiredBody());
    if (!company.ibge_code) return res.status(400).json({ error: 'Codigo IBGE da empresa nao cadastrado (campo cMun obrigatorio). Atualize em Configuracoes > Empresa.' });
    if (!company.inscricao_estadual && config.inscricao_estadual) company.inscricao_estadual = config.inscricao_estadual;
    if (!company.inscricao_estadual) return res.status(400).json({ error: 'Inscricao Estadual da empresa nao cadastrada.' });

    let totalProducts = 0, totalDiscount = 0;
    for (const item of itensNota) {
      totalProducts += (Number(item.quantity)||1) * (Number(item.unit_price||item.price)||0);
      totalDiscount += Number(item.discount)||0;
    }
    const totalNfce = Math.round((totalProducts - totalDiscount) * 100) / 100;

    // Pagamentos da nota. Sem servico: os da venda, como sempre. Venda mista:
    // o app manda os pagamentos da venda INTEIRA. Se a soma ja bate com o
    // total dos produtos, vao como vieram; se bate com o total da venda,
    // cada forma entra na proporcao total da nota / total da venda (soma
    // fecha exata no vNF; regra e motivo em services/nfceSemServico.js).
    //
    // 22/12/2026: sem a lista (uma forma so), ela sai da venda gravada, com a
    // parte paga em vale-presente. Antes o emissor proprio recebia "undefined"
    // e escrevia 01 (Dinheiro).
    const temLista = Array.isArray(payments) && payments.length > 0; // lista vazia e como nao mandar
    let paymentsNota = temLista ? payments : await pagamentosDaNota(db, {
      companyId: req.params.id, saleId: sale_id, formaDoCorpo: payment_method, totalNota: totalNfce,
    });
    let paymentsErr = temLista ? validatePayments(payments, totalNfce) : null;
    // 532: a soma nao bateu e a venda tem vale-presente vendido: o dinheiro do
    // vale sai dos pagamentos e a nota fica so com o dos produtos.
    if (paymentsErr) {
      const semVale = await valePresente.pagamentosSemVale(db, { companyId: req.params.id, saleId: sale_id, payments });
      if (semVale) {
        paymentsNota = semVale;
        paymentsErr = validatePayments(semVale, totalNfce);
        if (paymentsErr && itensServico.length && !validatePayments(semVale, totaisDosItens(itensDaVenda).total)) {
          paymentsNota = pagamentosDosProdutos(semVale, totalNfce);
          paymentsErr = null;
        }
      }
    }
    if (paymentsErr) {
      if (!itensServico.length) return res.status(400).json(paymentsErr);
      const vendaErr = validatePayments(payments, totaisDosItens(itensDaVenda).total);
      if (vendaErr) return res.status(400).json(vendaErr);
      paymentsNota = pagamentosDosProdutos(payments, totalNfce);
    }

    // ── S4.2: seletor de provider + fallback engine→gateway ──────────────
    // CLASSIFICAÇÃO DE ERROS (regra de ouro):
    //   • THROW de sefazSp.emitNfce = defeito da NOSSA engine (cert não
    //     carrega/decripta, CSC ausente, falha de assinatura, bug de XML) →
    //     registra no breaker e FALLBACK pro gateway na MESMA request.
    //   • Resultado 'contingencia' = SEFAZ fora do ar → NÃO faz fallback
    //     (o gateway fala com a MESMA SEFAZ e falharia igual; a contingência
    //     offline já resolve). Segue o fluxo S3.
    //   • Resultado 'rejeitado' = SEFAZ respondeu → NÃO faz fallback (é
    //     problema de dado, o gateway rejeitaria igual) e conta como SUCESSO
    //     pro breaker (a engine funcionou).
    //
    // Numeração: a emissão própria usa SÉRIE/CONTADOR dedicados
    // (serie_sefaz_sp / next_number_sefaz_sp) pra nunca colidir com o gateway
    // no fallback. Se as colunas da migration 237 não existirem (42703),
    // caímos no comportamento LEGADO: sem fallback, série única do gateway.
    // ── 16/07: "Aura Notas" é o provedor PRIMÁRIO e OCULTO (sem seletor na
    // UI — decisão de produto). Semântica do nfce_config.provider:
    //   'nuvemfiscal' → força gateway (kill-switch interno, via SQL);
    //   'sefaz_sp'    → força engine;
    //   NULL / outro  → AUTO: engine quando a empresa está APTA (A1 vigente
    //                   salvo + CSC configurado), senão gateway. Fallback
    //                   S4.2 + breaker S4.3 cobrem falhas em runtime.
    const wantSefazSp = tipo === 'nfce'
      && config.provider !== 'nuvemfiscal'
      && (config.provider === 'sefaz_sp' || await engineCapable(req.params.id, config));
    const hasFallbackCols = await fallbackColsAvailable();
    const gatewayOn = gatewayConfigured();

    // Sem gateway, NFC-e que não pode sair pela engine não tem pra onde ir:
    // devolve o motivo real ANTES de reservar número e criar a emissão.
    const homologStub = config.ambiente === 'homologacao' && process.env.NUVEM_FISCAL_FORCE !== 'true';
    if (tipo === 'nfce' && !wantSefazSp && !gatewayOn && !homologStub) {
      const motivo = (await engineBlockReason(req.params.id, config))
        || 'Emissao de nota fiscal indisponivel para esta empresa. Fale com o suporte.';
      // A tela da venda mostra o error_message da última tentativa: troca o
      // texto das que ficaram em erro pra não seguir exibindo o motivo antigo.
      if (sale_id) {
        await db.query(
          `UPDATE nfce_emissions SET error_message=$1
            WHERE company_id=$2 AND sale_id=$3 AND tipo=$4 AND status='erro'`,
          [motivo, req.params.id, sale_id, tipo]
        );
      }
      return res.status(422).json({ error: motivo, code: 'NFCE_ENGINE_UNAVAILABLE' });
    }

    // Breaker aberto desvia pro gateway — sem gateway, segue tentando a engine.
    const breakerOpen = wantSefazSp && hasFallbackCols && gatewayOn && engineBreaker.isOpen(req.params.id);
    // useSefazSp = de fato vamos tentar a engine (provider próprio, colunas
    // presentes E breaker fechado). Breaker aberto → direto ao gateway.
    let useSefazSp = wantSefazSp && hasFallbackCols && !breakerOpen;
    let providerUsed = useSefazSp ? 'sefaz_sp' : 'nuvemfiscal';
    let fallbackReason = breakerOpen ? 'breaker_open' : null;

    // 11/11/2026 (RJ): UF ainda sem emissão própria e sem gateway. Antes a
    // engine estourava DEPOIS de reservar número e o lojista lia "Erro ao
    // transmitir nota para SEFAZ-SP: sefazSp: UF RJ não suportada...". Agora
    // responde com texto gentil ANTES de reservar número (nada a inutilizar
    // depois) e o detalhe técnico fica só no log. Mesma UF que a engine usa.
    const ufEngine = String(config.uf || 'SP').toUpperCase().trim();
    if (tipo === 'nfce' && useSefazSp && !gatewayOn && !ufSuportada(ufEngine)) {
      const motivo = mensagemUfNaoSuportada(ufEngine);
      console.warn(`[nfce] emissão própria sem endpoints para a UF ${ufEngine} (empresa ${req.params.id}). `
        + `UFs disponíveis: ${Object.keys(SEFAZ_SP_ENDPOINTS_65).join(', ')}.`);
      if (sale_id) {
        await db.query(
          `UPDATE nfce_emissions SET error_message=$1
            WHERE company_id=$2 AND sale_id=$3 AND tipo=$4 AND status='erro'`,
          [motivo, req.params.id, sale_id, tipo]
        );
      }
      return res.status(422).json({ error: motivo, code: 'NFCE_UF_NAO_SUPORTADA' });
    }

    // ── 22/12/2026: produto sem NCM nao vai para a nota ──────────────────
    // Antes ele saia como 00000000. A nota inteira espera, SEM reservar
    // numero, e a venda (ja gravada) segue valendo. Regra e textos em
    // services/ncmDaNota.js. Se a leitura do cadastro falhou, nao da para
    // saber: segue o caminho de sempre, que nao transmite (erro + 502).
    const formaGravada = temLista || paymentsNota.length > 1 ? JSON.stringify(paymentsNota) : paymentsNota[0].method;
    const ncmDoItem = (i) => ncmDaNota.ncmValido(i.ncm) || ncmDaNota.ncmValido((productById.get(i.product_id) || {}).ncm);
    const semNcm = productLookupErr ? [] : ncmDaNota.produtosSemNcm(itensNota, ncmDoItem);
    if (semNcm.length) {
      const mensagem = ncmDaNota.mensagemSemNcm(semNcm);
      let pendente = null;
      // Nota da entrega (Matcon) e nota avulsa: a tela aberta mostra o motivo.
      if (!delivery_id && (sale_id || pendenteId)) {
        pendente = await ncmDaNota.guardarPendente((sql, p) => db.query(sql, p), {
          companyId: req.params.id, saleId: sale_id || null, id: pendenteId, tipo, transactionId: transaction_id,
          customerCpf: customer_cpf, customerName: customer_name, itens: itensNota,
          totalProdutos: totalProducts, totalDesconto: totalDiscount, totalNota: totalNfce,
          formaDePagamento: formaGravada, userId: req.user.id, mensagem,
        });
      }
      return res.status(422).json({
        error: mensagem, code: ncmDaNota.CODIGO_SEM_NCM, produtos: semNcm,
        nfce: pendente ? { id: pendente.id, status: 'pendente', numero: null } : null,
      });
    }

    // ── #3 (02/06/2026): reserva ATOMICA do numero ANTES de transmitir ──
    // Retransmissao da MESMA venda+tipo apos rejeicao reusa o numero ja
    // reservado (so nota autorizada/denegada consome numero na SEFAZ).
    // S4.2: a coluna de contador depende do provider efetivo.
    const numCol   = useSefazSp ? 'next_number_sefaz_sp' : 'next_number';
    let   serieNF  = useSefazSp ? config.serie_sefaz_sp : config.serie_nfce;
    let numeroNF = null;
    if (delivery_id) {
      // Por entrega: so reusa o numero da nota rejeitada DESTA entrega.
      if (deliveryEmissionId) {
        const { rows: prevRej } = await db.query(
          `SELECT numero FROM nfce_emissions
            WHERE id=$1 AND company_id=$2 AND tipo=$3 AND numero IS NOT NULL
              AND status IN ('rejeitada','erro')`,
          [deliveryEmissionId, req.params.id, tipo]
        );
        if (prevRej.length && prevRej[0].numero != null) numeroNF = parseInt(prevRej[0].numero, 10);
      }
    } else if (sale_id) {
      const { rows: prevRej } = await db.query(
        `SELECT numero FROM nfce_emissions
          WHERE company_id=$1 AND sale_id=$2 AND tipo=$3 AND numero IS NOT NULL
            AND status IN ('rejeitada','erro')
          ORDER BY created_at DESC LIMIT 1`,
        [req.params.id, sale_id, tipo]
      );
      if (prevRej.length && prevRej[0].numero != null) numeroNF = parseInt(prevRej[0].numero, 10);
    }
    if (numeroNF == null) {
      // Incremento atomico: o row-lock de nfce_config serializa concorrentes,
      // entao cada emissao concorrente recebe um numero distinto.
      const { rows: rsv } = await db.query(
        `UPDATE nfce_config SET ${numCol} = ${numCol} + 1, updated_at=NOW()
          WHERE company_id=$1 RETURNING (${numCol} - 1) AS numero`,
        [req.params.id]
      );
      numeroNF = (rsv[0] && rsv[0].numero != null) ? parseInt(rsv[0].numero, 10)
        : (useSefazSp ? (config.next_number_sefaz_sp || 1) : config.next_number);
    }

    const now = new Date();
    const yy = String(now.getFullYear()).slice(2);
    const mm = String(now.getMonth()+1).padStart(2,'0');
    const modelo = tipo==='nfe' ? '55' : '65';
    const cUF = String(nuvemfiscal.ufToCodigo(config.uf||company.address_state)).padStart(2,'0');
    const buildChaveTmp = (serie, numero) =>
      `${cUF}${yy}${mm}${'0'.repeat(14)}${modelo}${String(serie).padStart(3,'0')}` +
      `${String(numero).padStart(9,'0')}1${'0'.repeat(8)}1`;
    let chaveAcessoTmp = buildChaveTmp(serieNF, numeroNF);

    const valoresDaNota =
      [req.params.id, sale_id||null, transaction_id||null, numeroNF, serieNF, chaveAcessoTmp,
       customer_cpf||null, customer_name||null, JSON.stringify(itensNota),
       totalProducts, totalDiscount, totalNfce,
       // Uma forma so, sem lista da tela: grava o nome, como sempre.
       formaGravada, payment_change||0, req.user.id, tipo];
    // A nota estava pendente por falta de NCM: a mesma linha vira a nota (o
    // pedido online aponta para o id dela). Se outra chamada chegou antes,
    // nada volta daqui e a nota entra em linha nova, como sempre.
    let created = [];
    const pendente = delivery_id ? null : await ncmDaNota.acharPendente((sql, p) => db.query(sql, p), {
      companyId: req.params.id, saleId: sale_id || null, id: pendenteId, tipo,
    });
    if (pendente) {
      ({ rows: created } = await db.query(
        `UPDATE nfce_emissions
            SET sale_id=COALESCE($2,sale_id), transaction_id=COALESCE($3,transaction_id), numero=$4, serie=$5,
                chave_acesso=$6, status='processando', customer_cpf=$7, customer_name=$8, items=$9,
                total_products=$10, total_discount=$11, total_nfce=$12, payment_method=$13, payment_change=$14,
                emitted_by=$15, error_message=NULL, created_at=NOW()
          WHERE id=$17 AND company_id=$1 AND tipo=$16 AND status='pendente' AND numero IS NULL
          RETURNING *`,
        [...valoresDaNota, pendente.id]
      ));
    }
    if (!created.length) {
      ({ rows: created } = await db.query(
        `INSERT INTO nfce_emissions
         (company_id, sale_id, transaction_id, numero, serie, chave_acesso, status,
          customer_cpf, customer_name, items, total_products, total_discount, total_nfce,
          payment_method, payment_change, emitted_by, tipo)
       VALUES ($1,$2,$3,$4,$5,$6,'processando',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING *`,
        valoresDaNota
      ));
    }
    const emission = created[0];

    // Matcon: liga a nota a entrega ANTES de transmitir — se a SEFAZ
    // rejeitar, a entrega ja mostra a nota rejeitada pra reprocessar.
    if (delivery_id) await linkDeliveryEmission(req.params.id, delivery_id, emission.id);

    let finalStatus = 'processando';
    let prov = {};

    // useSefazSp já foi decidido acima (provider próprio + colunas + breaker
    // fechado). S1.6: emissão própria só NFC-e (65); NF-e (55) segue no gateway.

    if (config.ambiente === 'homologacao' && !useSefazSp && process.env.NUVEM_FISCAL_FORCE !== 'true') {
      prov.protocolo = 'HOMOLOG-' + String(numeroNF).padStart(6,'0');
      finalStatus = 'autorizada';
      await db.query(`UPDATE nfce_emissions SET status='autorizada', protocolo=$1, authorized_at=NOW() WHERE id=$2`, [prov.protocolo, emission.id]);
      await persistProviderUsed(emission.id, providerUsed, fallbackReason);
    } else {
      try {
        // Produtos lidos la em cima (regra de visibilidade do grupo).
        if (productLookupErr) throw productLookupErr;
        const taxProfileByProductId = new Map(); // S3.2
        for (const p of productById.values()) {
          if (p.tax_profile) taxProfileByProductId.set(p.id, p.tax_profile);
        }

        const crtCompany = company.tax_regime === 'mei' ? 4
          : (company.tax_regime === 'lucro_presumido' || company.tax_regime === 'lucro_real') ? 3 : 1;
        const nfItems = itensNota.map(i => {
          const base = {
            code: String(i.product_id||i.code||''), name: i.product_name||i.name||'',
            description: i.description||i.product_name||i.name||'',
            // So a linha de frete chega aqui sem NCM (o resto parou la em cima).
            ncm: ncmDoItem(i)||'00000000', cfop: i.cfop||'5102',
            // A unidade e a do cadastro; sem ela, a que veio no item.
            unit: ncmDaNota.unidadeDaNota((productById.get(i.product_id) || {}).unit, i.unit),
            quantity: Number(i.quantity||1), price: Number(i.unit_price||i.price||0),
            discount: Number(i.discount)||0,
            barcode: i.barcode||undefined,
          };
          // Kit aberto: o nome do kit nas informacoes do item.
          if (i.infAdProd) base.infAdProd = i.infAdProd;
          // S3.2: motor tributário só no caminho próprio (gateway intocado)
          // 11/11/2026: o cadastro decide — "imposto já veio pago" (ST) vira
          // CSOSN 500 + CFOP 5405, a origem e o CEST saem do produto.
          if (useSefazSp) {
            const prod = productById.get(i.product_id) || {};
            const tax = taxEngine.resolveItemTax({
              taxProfile: taxProfileByProductId.get(i.product_id), crt: crtCompany,
              icmsStPaid: prod.icms_st_paid === true, origem: prod.origem,
            });
            base.csosn = tax.csosn; base.orig = tax.orig;
            base.pisCst = tax.pisCst; base.cofinsCst = tax.cofinsCst;
            if (!i.cfop) base.cfop = tax.cfop;
            if (prod.cest) base.cest = prod.cest;
          }
          return base;
        });

        // F4 (29/05/2026): crediario = indPag 1 (a prazo) automaticamente.
        const nfPayments = Array.isArray(paymentsNota)
          ? paymentsNota.map(p => ({
              method: paymentCode(p.method),
              value:  Number(p.value),
              change: p.change,
              // crediario: a prazo (indPag=1); outros: a vista (indPag=0) salvo se caller definiu
              indPag: p.indPag !== undefined
                ? p.indPag
                : ((p.method||'').toLowerCase() === 'crediario' ? 1 : 0),
            }))
          : undefined;

        const buildEmitPayload = (serie, numero) => ({
          items: nfItems, total_value: totalNfce, payments: nfPayments,
          payment_method: paymentCode(payment_method), payment_change,
          recipient_cpf: customer_cpf, recipient_cnpj, recipient_name: customer_name,
          recipient_email: customer_email,
          serie, numero, observacoes,
          reference: `${tipo}-${emission.id}`,
        });

        let provResult;
        if (useSefazSp) {
          // ── S4.2: tenta a engine própria. THROW = defeito NOSSO → fallback.
          try {
            provResult = await sefazSp.emitNfce(
              company, buildEmitPayload(serieNF, numeroNF),
              { db, config, allowContingency: true }
            );
            // Chegou aqui: engine devolveu resultado (autorizado/rejeitado/
            // contingencia). Rejeição/autorização = SUCESSO pro breaker; a
            // contingência NÃO é falha da engine (é SEFAZ fora), então também
            // NÃO conta como falha — só não conta como sucesso.
            if (provResult && provResult.status !== 'contingencia') {
              engineBreaker.recordSuccess(req.params.id);
            }
          } catch (engineErr) {
            // Defeito de infra da nossa engine → registra no breaker e FALLBACK
            // pro gateway na MESMA request. O número da série própria já
            // reservado fica QUEIMADO (gap aceitável, resolúvel por inutilização
            // S2.1). Reservamos um número NOVO da série do GATEWAY.
            // 11/11/2026: UF sem endpoints não é defeito de infra — não abre o
            // breaker (senão a próxima tentativa perde a mensagem gentil).
            if (engineErr.code !== 'UF_NAO_SUPORTADA') engineBreaker.recordFailure(req.params.id);
            console.error('[nfce] engine SEFAZ-SP falhou (fallback→gateway):',
              engineErr.message, engineErr.payload || '');

            // Sem gateway não há fallback: o erro que interessa é o da engine.
            if (!gatewayOn) throw engineErr;

            useSefazSp = false;
            providerUsed = 'nuvemfiscal';
            fallbackReason = ('engine_error: ' + (engineErr.message || 'erro desconhecido')).slice(0, 500);

            // reserva atômica do número do GATEWAY + recalcula série/chave temp
            const { rows: gRsv } = await db.query(
              `UPDATE nfce_config SET next_number = next_number + 1, updated_at=NOW()
                WHERE company_id=$1 RETURNING (next_number - 1) AS numero`,
              [req.params.id]
            );
            numeroNF = (gRsv[0] && gRsv[0].numero != null) ? parseInt(gRsv[0].numero, 10) : config.next_number;
            serieNF = config.serie_nfce;
            chaveAcessoTmp = buildChaveTmp(serieNF, numeroNF);
            await db.query(
              `UPDATE nfce_emissions SET numero=$1, serie=$2, chave_acesso=$3 WHERE id=$4`,
              [numeroNF, serieNF, chaveAcessoTmp, emission.id]
            );

            const emitFn = tipo === 'nfe' ? nuvemfiscal.emitNfe : nuvemfiscal.emitNfce;
            provResult = await emitFn(company, buildEmitPayload(serieNF, numeroNF));
          }
        } else {
          if (!gatewayOn) {
            throw new Error(tipo === 'nfe'
              ? 'A emissao de NF-e (modelo 55) de venda ainda nao esta disponivel. Fale com o suporte.'
              : 'Emissao de nota fiscal indisponivel no momento. Tente novamente em instantes.');
          }
          const emitFn = tipo==='nfe' ? nuvemfiscal.emitNfe : nuvemfiscal.emitNfce;
          provResult = await emitFn(company, buildEmitPayload(serieNF, numeroNF));
        }

        console.log('[nfce] provResult (POST):', JSON.stringify(provResult, null, 2));
        prov = extractProvFields(provResult);
        finalStatus = (prov.status==='autorizado'||prov.status==='autorizada') ? 'autorizada'
                    : (prov.status==='rejeitado' ||prov.status==='rejeitada')  ? 'rejeitada'
                    : 'processando';

        if (finalStatus==='rejeitada' && prov.nuvemfiscalId && !prov.motivo) {
          try {
            const queryFn = tipo==='nfe' ? nuvemfiscal.queryNfe : nuvemfiscal.queryNfce;
            const fullResult = await queryFn(prov.nuvemfiscalId);
            const fullProv = extractProvFields(fullResult);
            if (fullProv.motivo) prov.motivo = fullProv.motivo;
            if (fullProv.cStat)  prov.cStat  = fullProv.cStat;
          } catch (e) { console.warn('[nfce] GET detalhe rejeicao falhou:', e.message); }
        }

        if (finalStatus==='autorizada' && !prov.urlConsulta && prov.chaveAcesso) {
          prov.urlConsulta = consultaUrlByUf(company.address_state||config.uf);
        }

        console.log(`[nfce] nfce #${numeroNF} status=${finalStatus} cStat=${prov.cStat} motivo=${prov.motivo}`);

        const authorizedAt = finalStatus==='autorizada' ? new Date() : null;
        const errorMessage = finalStatus==='rejeitada'
          ? (prov.motivo ? (prov.cStat ? `[${prov.cStat}] ${prov.motivo}` : prov.motivo) : JSON.stringify(provResult).slice(0,5000))
          : null;

        await db.query(
          `UPDATE nfce_emissions SET status=$1, nuvemfiscal_id=$2,
              chave_acesso=COALESCE($3,chave_acesso), protocolo=$4,
              xml_url=COALESCE(xml_url,$5), pdf_url=COALESCE(pdf_url,$6),
              qr_code=COALESCE(qr_code,$7), url_consulta=COALESCE(url_consulta,$8),
              authorized_at=$10, error_message=$11
            WHERE id=$9`,
          [finalStatus, prov.nuvemfiscalId, prov.chaveAcesso, prov.protocolo,
           prov.xmlUrl, prov.pdfUrl, prov.qrCode, prov.urlConsulta, emission.id,
           authorizedAt, errorMessage]
        );

        // S2.2: rejection_code é provider-agnóstico (catálogo amigável)
        if (finalStatus === 'rejeitada' && prov.cStat) {
          await db.query(`UPDATE nfce_emissions SET rejection_code=$1 WHERE id=$2`, [String(prov.cStat).slice(0,8), emission.id]);
        }

        // S1.6/S3.1: extras da emissão própria (migrations 234/175)
        if (useSefazSp) {
          await db.query(
            `UPDATE nfce_emissions SET xml_signed=$1, tp_emis=$2,
                rejection_code=$3, transmitted_at=CASE WHEN $4 THEN NOW() ELSE transmitted_at END,
                contingency_at=COALESCE($6, contingency_at)
              WHERE id=$5`,
            [provResult.xml_signed || null, provResult.tp_emis || 1,
             finalStatus==='rejeitada' ? (prov.cStat || null) : null,
             finalStatus==='autorizada', emission.id,
             provResult.contingency_at || null]
          );
          // S3.1: contingência entra na fila de retransmissão (prazo legal)
          if (provResult.status === 'contingencia') {
            const deadlineH = parseInt(process.env.NFCE_CONTINGENCY_DEADLINE_H || '24', 10);
            await db.query(
              `INSERT INTO nfce_pending_transmission (company_id, emission_id, deadline_at)
               VALUES ($1, $2, NOW() + ($3 || ' hours')::interval)
               ON CONFLICT (emission_id) DO NOTHING`,
              [req.params.id, emission.id, deadlineH]
            );
            console.log(`[nfce] contingência: nota ${numeroNF} enfileirada (prazo ${deadlineH}h)`);
          }
        }

        // S4.2: rastro do provider efetivamente usado + motivo do fallback.
        // Defensivo p/ migration 237 ausente (comportamento legado).
        await persistProviderUsed(emission.id, providerUsed, fallbackReason);

      } catch (apiErr) {
        // Chega aqui quando: gateway puro falhou, OU o PRÓPRIO fallback falhou.
        // Em ambos, providerUsed/fallbackReason já refletem o caminho tomado.
        // 11/11/2026: o rótulo é o da UF da nota — nada de "SEFAZ-SP" para loja
        // de outro estado (SP continua com o texto de sempre).
        const providerLabel = useSefazSp ? (ufEngine === 'SP' ? 'SEFAZ-SP' : `SEFAZ-${ufEngine}`) : 'Nuvem Fiscal';
        console.error(`[nfce] ${providerLabel} emit error:`, apiErr.message, apiErr.payload||'');
        // UF sem emissão própria (rede de segurança do aviso antes da reserva):
        // texto gentil para o lojista, detalhe técnico só no log acima.
        const msgUf = apiErr && apiErr.code === 'UF_NAO_SUPORTADA'
          ? mensagemUfNaoSuportada(apiErr.uf || ufEngine) : null;
        await db.query(`UPDATE nfce_emissions SET status='erro', error_message=$1 WHERE id=$2`, [msgUf || apiErr.message, emission.id]);
        await persistProviderUsed(emission.id, providerUsed, fallbackReason);
        if (msgUf) {
          return res.status(422).json({
            error: msgUf, code: 'NFCE_UF_NAO_SUPORTADA', nfce_id: emission.id,
            provider_used: providerUsed, fallback: fallbackReason != null,
          });
        }
        return res.status(502).json({
          error: (!useSefazSp && !gatewayOn)
            ? apiErr.message
            : `Erro ao transmitir nota para ${providerLabel}: `+apiErr.message,
          payload: apiErr.payload||null, nfce_id: emission.id,
          provider_used: providerUsed, fallback: fallbackReason != null,
        });
      }
    }

    const { rows: final } = await db.query('SELECT * FROM nfce_emissions WHERE id=$1', [emission.id]);
    logAuditAction(req.user.id, req.params.id, 'nfce_emitted', `${tipo.toUpperCase()} no ${numeroNF} emitida -- R$ ${totalNfce}`);

    const amigavel = finalStatus === 'rejeitada'
      ? rejectionCatalog.lookup(prov.cStat, prov.motivo)
      : null;
    res.status(201).json({ nfce: final[0], tipo,
      pdf_url: prov.pdfUrl||final[0].pdf_url, xml_url: prov.xmlUrl||final[0].xml_url,
      qr_code: prov.qrCode||final[0].qr_code, url_consulta: prov.urlConsulta||final[0].url_consulta,
      motivo: prov.motivo||null, cStat: prov.cStat||null,
      rejeicao_amigavel: amigavel,
      contingencia: prov.status === 'contingencia',
      // S4.2: transparência do fallback pro frontend
      provider_used: providerUsed, fallback: fallbackReason != null,
      // Venda mista: o que ficou fora da nota (vai na NFS-e). Ausente sem servico.
      ...(itensServico.length ? { servicos_fora_da_nfce: { itens: itensServico.length, total: totalServicos } } : {}) });

  } catch (err) {
    console.error('nfce emit error:', err);
    res.status(500).json({ error: 'Erro ao emitir nota fiscal' });
  }
});

// 07/12/2026: a lista virou listarEmissoes (abaixo) para o app da Aura no
// ChatGPT conferir as MESMAS notas (services/mcp/ferramentas.js). Resposta igual.
router.get('/', requireAuth, async (req, res) => {
  try {
    res.json(await listarEmissoes(req.params.id, req.query));
  } catch (err) { res.status(500).json({ error: 'Erro ao listar emissoes' }); }
});

async function listarEmissoes(companyId, filtros) {
  const { status, start, end, tipo } = filtros || {};
  {
    const params = [companyId];
    let where = 'WHERE company_id=$1';
    if (status) { params.push(status); where += ` AND status=$${params.length}`; }
    if (tipo)   { params.push(tipo);   where += ` AND tipo=$${params.length}`; }
    if (start)  { params.push(start);  where += ` AND created_at>=$${params.length}`; }
    if (end)    { params.push(end);    where += ` AND created_at<=$${params.length}`; }
    // S4.4: provider_used/fallback_reason no SELECT (defensivo p/ migration 237)
    let rawRows;
    try {
      ({ rows: rawRows } = await db.query(
        `SELECT id, numero, serie, tipo, chave_acesso, protocolo, status,
                customer_cpf, customer_name, total_nfce, payment_method,
                xml_url, pdf_url, qr_code, url_consulta,
                authorized_at, cancelled_at, created_at, error_message,
                rejection_code, tp_emis, provider_used, fallback_reason
           FROM nfce_emissions ${where} ORDER BY created_at DESC, id DESC LIMIT 100`,
        params
      ));
    } catch (e) {
      if (e.code !== '42703') throw e;
      ({ rows: rawRows } = await db.query(
        `SELECT id, numero, serie, tipo, chave_acesso, protocolo, status,
                customer_cpf, customer_name, total_nfce, payment_method,
                xml_url, pdf_url, qr_code, url_consulta,
                authorized_at, cancelled_at, created_at, error_message,
                rejection_code, tp_emis
           FROM nfce_emissions ${where} ORDER BY created_at DESC, id DESC LIMIT 100`,
        params
      ));
    }
    // S2.2: motivo amigável (catálogo) pra rejeitadas/erro
    const rows = rawRows.map(r => {
      if (r.status !== 'rejeitada' && r.status !== 'erro') return r;
      const code = r.rejection_code || rejectionCatalog.cStatFromErrorMessage(r.error_message);
      return { ...r, rejeicao_amigavel: rejectionCatalog.lookup(code, r.error_message) };
    });
    const { rows: stats } = await db.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status='autorizada')::int AS authorized,
              COUNT(*) FILTER (WHERE status='cancelada')::int  AS cancelled,
              COUNT(*) FILTER (WHERE tipo='nfe')::int          AS total_nfe,
              COUNT(*) FILTER (WHERE tipo='nfce')::int         AS total_nfce,
              COALESCE(SUM(total_nfce) FILTER (WHERE status='autorizada'),0)::numeric AS total_value
         FROM nfce_emissions WHERE company_id=$1`,
      [companyId]
    );
    return { emissions: rows, stats: stats[0] };
  }
}

// ── 22/12/2026: o NCM que falta, preenchido na tela da nota ────────────────
// Regra e registro em services/preencherNcm.js. Mesma porta do /emit: quem
// emite a nota preenche o NCM vazio, sem poder mexer no resto do cadastro.
router.post('/ncm', requireAuth, requireRole('client','analyst','admin'), async (req, res) => {
  try {
    const b = req.body || {};
    const r = await preencherNcm(db, {
      companyId: req.params.id, userId: req.user.id, itens: b.itens, saleId: b.sale_id, nfceId: b.nfce_id,
      ...contextoDaRequisicao(req),
    });
    if (r.recusa) return res.status(r.recusa.status).json(r.recusa.body);
    res.json(r);
  } catch (err) {
    console.error('[nfce] preencher NCM falhou:', err.message);
    res.status(500).json({ error: 'Não consegui salvar o NCM. Tente de novo.' });
  }
});

router.get('/:nfceId/falta-ncm', requireAuth, async (req, res) => {
  try {
    const r = await oQueFalta(db, { companyId: req.params.id, nfceId: req.params.nfceId });
    if (!r) return res.status(404).json({ error: 'Nota nao encontrada' });
    res.json(r);
  } catch (err) {
    console.error('[nfce] o que falta na nota falhou:', err.message);
    res.status(500).json({ error: 'Erro ao consultar nota' });
  }
});

router.get('/diagnostico/:nuvemfiscalId', requireAuth, async (req, res) => {
  try {
    const { nuvemfiscalId } = req.params;
    const queryFn = nuvemfiscalId.startsWith('nfe_') ? nuvemfiscal.queryNfe : nuvemfiscal.queryNfce;
    const raw = await queryFn(nuvemfiscalId);
    console.log('[nfce] diagnostico raw:', JSON.stringify(raw, null, 2));
    res.json({ nuvemfiscalId, raw });
  } catch (err) {
    console.error('[nfce] diagnostico error:', err.message, err.payload||'');
    res.status(502).json({ error: err.message, payload: err.payload||null });
  }
});

router.get('/:nfceId/danfe-termica', requireAuth, async (req, res) => {
  try {
    const { id: cid, nfceId } = req.params;
    const { rows: emissions } = await db.query('SELECT * FROM nfce_emissions WHERE id=$1 AND company_id=$2', [nfceId, cid]);
    if (!emissions.length) return res.status(404).type('text/plain').send('Nota nao encontrada');
    const emission = emissions[0];
    const isContingenciaPendente = Number(emission.tp_emis) === 9 && emission.status === 'processando';
    if (emission.status !== 'autorizada' && !isContingenciaPendente) {
      return res.status(409).type('text/plain').send(`DANFE so pode ser impressa quando autorizada (ou em contingencia pendente). Status: ${emission.status}`);
    }
    const { rows: companies } = await db.query(
      `SELECT id, cnpj, legal_name, trade_name, inscricao_estadual,
              address_street, address_number, address_district,
              address_city, address_state, address_zip, logo_url
         FROM companies WHERE id=$1`, [cid]
    );
    if (!companies.length) return res.status(404).type('text/plain').send('Empresa nao encontrada');
    // ?formato=a4 = a mesma DANFE em folha A4; sem o parametro, 80mm como sempre.
    const build = req.query.formato === 'a4' ? buildDanfeNfceA4Html : buildDanfeNfceHtml;
    const html = build({ emission, company: companies[0] });
    res.type('html').send(html);
  } catch (err) {
    console.error('[nfce] danfe-termica error:', err);
    res.status(500).type('text/plain').send('Erro ao gerar DANFE termica');
  }
});

router.get('/:nfceId', requireAuth, async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM nfce_emissions WHERE id=$1 AND company_id=$2', [req.params.nfceId, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Nota nao encontrada' });
    let emission = rows[0];
    if (emission.status === 'processando' && emission.nuvemfiscal_id) {
      try {
        const queryFn = emission.tipo==='nfe' ? nuvemfiscal.queryNfe : nuvemfiscal.queryNfce;
        const provResult = await queryFn(emission.nuvemfiscal_id);
        const prov = extractProvFields(provResult);
        if (prov.status==='autorizado'||prov.status==='autorizada') {
          if (!prov.urlConsulta && prov.chaveAcesso) {
            const cUF = String(prov.chaveAcesso).slice(0,2);
            const ufFromCuf = {'11':'RO','12':'AC','13':'AM','14':'RR','15':'PA','16':'AP','17':'TO','21':'MA','22':'PI','23':'CE','24':'RN','25':'PB','26':'PE','27':'AL','28':'SE','29':'BA','31':'MG','32':'ES','33':'RJ','35':'SP','41':'PR','42':'SC','43':'RS','50':'MS','51':'MT','52':'GO','53':'DF'}[cUF];
            prov.urlConsulta = consultaUrlByUf(ufFromCuf);
          }
          await db.query(
            `UPDATE nfce_emissions SET status='autorizada',
                chave_acesso=COALESCE($1,chave_acesso), protocolo=COALESCE($2,protocolo),
                xml_url=COALESCE($3,xml_url), pdf_url=COALESCE($4,pdf_url),
                qr_code=COALESCE($5,qr_code), url_consulta=COALESCE($6,url_consulta),
                authorized_at=NOW() WHERE id=$7`,
            [prov.chaveAcesso, prov.protocolo, prov.xmlUrl, prov.pdfUrl, prov.qrCode, prov.urlConsulta, emission.id]
          );
          const refreshed = await db.query('SELECT * FROM nfce_emissions WHERE id=$1', [emission.id]);
          emission = refreshed.rows[0];
        }
      } catch (e) { /* best-effort */ }
    }
    res.json({ emission });
  } catch (err) { res.status(500).json({ error: 'Erro ao consultar nota' }); }
});

router.post('/:nfceId/cancel', requireAuth, requireRole('client','analyst','admin'), async (req, res) => {
  // 17/11/2026 (b-troca-prazo-nfce): o corpo foi para services/nfceCancelamento.js
  // (o cancelar venda usa o mesmo). Prazo da NFC-e por UF em
  // services/nfcePrazoCancelamento.js; o caminho de cada nota nao mudou.
  try {
    const r = await nfceCancelamento.cancelarEmissao(db, {
      companyId: req.params.id, nfceId: req.params.nfceId,
      reason: req.body && req.body.reason, userId: req.user && req.user.id,
    });
    res.status(r.status).json(r.body);
  } catch (err) { res.status(500).json({ error: 'Erro ao cancelar nota' }); }
});

// ── S2.4: refresh manual (consulta situação na origem) ──
router.post('/:nfceId/refresh', requireAuth, async (req, res) => {
  try {
    const { rows } = await db.query('SELECT * FROM nfce_emissions WHERE id=$1 AND company_id=$2', [req.params.nfceId, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Nota não encontrada' });
    let emission = rows[0];

    if (emission.xml_signed) {
      // Emissão própria: consulta por chave na SEFAZ-SP
      const { rows: cfgs } = await db.query('SELECT * FROM nfce_config WHERE company_id=$1', [req.params.id]);
      if (!cfgs.length) return res.status(400).json({ error: 'Config NFC-e não encontrada' });
      try {
        const r = await sefazSp.queryNfce({
          chave: emission.chave_acesso, config: cfgs[0], db, companyId: req.params.id,
        });
        if (r.status === 'autorizado' && emission.status !== 'autorizada') {
          await db.query(
            `UPDATE nfce_emissions SET status='autorizada', protocolo=COALESCE($1, protocolo),
                authorized_at=COALESCE(authorized_at, NOW()), transmitted_at=COALESCE(transmitted_at, NOW()),
                refresh_attempts=refresh_attempts+1, last_refresh_at=NOW() WHERE id=$2`,
            [r.protocolo, emission.id]
          );
        } else if (r.status === 'rejeitado' && emission.status !== 'rejeitada') {
          // Rejeição definitiva (não é mais "ainda processando"): persiste
          // agora com o cStat/motivo reais e libera reemissão — /emit só
          // bloqueia reemissão pra status IN ('autorizada','processando').
          await db.query(
            `UPDATE nfce_emissions SET status='rejeitada', rejection_code=$1, error_message=$2,
                refresh_attempts=refresh_attempts+1, last_refresh_at=NOW() WHERE id=$3`,
            [r.codigo_status, r.motivo_status, emission.id]
          );
        } else {
          await db.query(`UPDATE nfce_emissions SET refresh_attempts=refresh_attempts+1, last_refresh_at=NOW() WHERE id=$1`, [emission.id]);
        }
        const refreshed = await db.query('SELECT * FROM nfce_emissions WHERE id=$1', [emission.id]);
        return res.json({ emission: refreshed.rows[0], consulta: { cStat: r.codigo_status, motivo: r.motivo_status } });
      } catch (apiErr) {
        return res.status(502).json({ error: 'SEFAZ-SP indisponível pra consulta: ' + apiErr.message, emission });
      }
    }

    // Gateway: mesma lógica best-effort do GET /:nfceId
    if (emission.status === 'processando' && emission.nuvemfiscal_id) {
      try {
        const queryFn = emission.tipo==='nfe' ? nuvemfiscal.queryNfe : nuvemfiscal.queryNfce;
        const provResult = await queryFn(emission.nuvemfiscal_id);
        const prov = extractProvFields(provResult);
        if (prov.status==='autorizado'||prov.status==='autorizada') {
          await db.query(
            `UPDATE nfce_emissions SET status='autorizada',
                chave_acesso=COALESCE($1,chave_acesso), protocolo=COALESCE($2,protocolo),
                xml_url=COALESCE($3,xml_url), pdf_url=COALESCE($4,pdf_url),
                qr_code=COALESCE($5,qr_code), authorized_at=COALESCE(authorized_at, NOW()) WHERE id=$6`,
            [prov.chaveAcesso, prov.protocolo, prov.xmlUrl, prov.pdfUrl, prov.qrCode, emission.id]
          );
          const refreshed = await db.query('SELECT * FROM nfce_emissions WHERE id=$1', [emission.id]);
          emission = refreshed.rows[0];
        }
      } catch (e) { /* best-effort */ }
    }
    res.json({ emission });
  } catch (err) { res.status(500).json({ error: 'Erro ao atualizar nota' }); }
});

// ── S2.1: inutilização de faixa (emissão própria) ──
// Pros números reservados e abandonados (gap após rejeição não retransmitida).
router.post('/inutilizar', requireAuth, requireRole('client','analyst','admin'), async (req, res) => {
  const { serie, numero_inicial, numero_final, justificativa, ano } = req.body;
  if (!justificativa || String(justificativa).trim().length < 15) {
    return res.status(400).json({ error: 'Justificativa exige ao menos 15 caracteres (regra SEFAZ)' });
  }
  try {
    const { rows: configs } = await db.query('SELECT * FROM nfce_config WHERE company_id=$1', [req.params.id]);
    if (!configs.length) return res.status(400).json({ error: 'Config NFC-e não encontrada' });
    const config = configs[0];
    if (config.provider !== 'sefaz_sp') {
      return res.status(400).json({ error: 'Inutilização direta disponível apenas na emissão própria (provider sefaz_sp).' });
    }
    const { rows: companies } = await db.query('SELECT cnpj FROM companies WHERE id=$1', [req.params.id]);
    if (!companies.length || !companies[0].cnpj) return res.status(400).json({ error: 'CNPJ da empresa não cadastrado' });

    const r = await sefazSp.inutilizarFaixa({
      db, config, companyId: req.params.id,
      cnpj: companies[0].cnpj,
      serie: serie || config.serie_nfce,
      nIni: numero_inicial, nFin: numero_final,
      justificativa, ano2: ano ? String(ano).slice(-2) : undefined,
    });
    if (!r.sucesso) {
      return res.status(422).json({ error: `SEFAZ-SP recusou a inutilização: [${r.cStat}] ${r.xMotivo || ''}`, cStat: r.cStat });
    }
    logAuditAction(req.user.id, req.params.id, 'nfce_inutilizada',
      `Faixa ${numero_inicial}-${numero_final} série ${serie || config.serie_nfce} inutilizada (protocolo ${r.protocolo || r.cStat})`);
    res.json({ inutilizacao: { cStat: r.cStat, protocolo: r.protocolo, faixa: [numero_inicial, numero_final] } });
  } catch (err) {
    console.error('[nfce] inutilizar error:', err.message);
    res.status(502).json({ error: 'Erro ao inutilizar faixa: ' + err.message });
  }
});

// ── S3.3: telemetria da emissão (página NFe / S4.1) ──
router.get('/telemetry/resumo', requireAuth, async (req, res) => {
  try {
    const cid = req.params.id;
    const { rows: [m] } = await db.query(
      `SELECT
         COUNT(*) FILTER (WHERE created_at >= NOW()-INTERVAL '30 days')::int AS emitidas_30d,
         COUNT(*) FILTER (WHERE status='autorizada' AND created_at >= NOW()-INTERVAL '30 days')::int AS autorizadas_30d,
         COUNT(*) FILTER (WHERE status='rejeitada' AND created_at >= NOW()-INTERVAL '30 days')::int AS rejeitadas_30d,
         COUNT(*) FILTER (WHERE tp_emis=9 AND created_at >= NOW()-INTERVAL '1 day')::int AS contingencias_24h,
         COUNT(*) FILTER (WHERE tp_emis=9 AND created_at >= NOW()-INTERVAL '30 days')::int AS contingencias_30d,
         COALESCE(AVG(EXTRACT(EPOCH FROM (authorized_at - created_at)) * 1000)
           FILTER (WHERE status='autorizada' AND tp_emis=1 AND authorized_at IS NOT NULL
                   AND created_at >= NOW()-INTERVAL '7 days'), 0)::int AS latencia_media_ms_7d
       FROM nfce_emissions WHERE company_id=$1`, [cid]);

    const { rows: [fila] } = await db.query(
      `SELECT COUNT(*) FILTER (WHERE status='pending')::int AS pendentes,
              COUNT(*) FILTER (WHERE status='rejected')::int AS rejeitadas_tardias,
              COUNT(*) FILTER (WHERE status='expired')::int AS expiradas,
              MIN(deadline_at) FILTER (WHERE status='pending') AS proximo_prazo
         FROM nfce_pending_transmission WHERE company_id=$1`, [cid]);

    const { rows: certs } = await db.query(
      `SELECT subject_cn, not_after,
              EXTRACT(DAY FROM (not_after - NOW()))::int AS dias_pra_vencer
         FROM company_certificates WHERE company_id=$1`, [cid]);

    const taxa = m.emitidas_30d > 0 ? Math.round((m.autorizadas_30d / m.emitidas_30d) * 1000) / 10 : null;
    res.json({
      emissao: { ...m, taxa_autorizacao_30d_pct: taxa, baseline_gateway_pct: 88 },
      fila_contingencia: fila,
      certificado: certs[0] ? {
        subject_cn: certs[0].subject_cn, not_after: certs[0].not_after,
        dias_pra_vencer: certs[0].dias_pra_vencer,
        alerta: certs[0].dias_pra_vencer <= 7 ? 'critical'
          : certs[0].dias_pra_vencer <= 15 ? 'warning'
          : certs[0].dias_pra_vencer <= 30 ? 'info' : null,
      } : null,
    });
  } catch (err) {
    console.error('[nfce] telemetry error:', err.message);
    res.status(500).json({ error: 'Erro ao calcular telemetria' });
  }
});

module.exports = router;
module.exports.listarEmissoes = listarEmissoes;
