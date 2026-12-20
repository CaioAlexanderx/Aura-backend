// ============================================================
// AURA. — Prontidão da NFC-e da loja (F1-8, 20/12/2026)
//
// Uma conta só, a partir do banco, do que está pronto e do que falta para a
// loja emitir o cupom fiscal: CNPJ, certificado A1, inscrição estadual,
// endereço, CSC, numeração e teste. Contrato: docs/CONTRACT_NFCE_ATIVACAO.md.
//
// Regras do Caio (08/11/2026 e 19/12/2026):
//   - a loja liga sozinha, direto em produção, depois do teste de conexão;
//   - sem inscrição estadual não há NFC-e em estado nenhum (NT 2026.007,
//     rejeição 156); "ISENTO" e só zeros não valem;
//   - estado fora da emissão própria segue pela equipe (caminho 'equipe'), e
//     também Lucro Presumido/Real (a emissão própria só cobre MEI e Simples) e
//     loja que a equipe desligou;
//   - loja que já emite não muda nada; trocar CSC, IE ou certificado pede
//     teste novo, mas não desliga;
//   - CSC/QR Code ou IE recusados na primeira nota: o item volta a pendente.
//
// SEGREDO: o CSC só entra aqui para o hash e para os 4 últimos caracteres.
// Nunca sai inteiro, nem em erro, nem em log.
// ============================================================
'use strict';

const crypto = require('crypto');
const db = require('../config/database');
const { ufSuportada } = require('./sefazSp/endpoints');
const { cnpjDoCn, cnpjConfere, soDigitos } = require('./sefazSp/certCnpj');
const { cscOk, daysLeft, engineCapable, providerEfetivo } = require('./auraNotas/gestao');
const { decryptString } = require('../utils/secretCrypto');
const { isValidCnpj } = require('../utils/cpfCnpj');

const VALIDADE_DO_TESTE_MIN = 15;
const ITENS = ['cnpj', 'certificado', 'ie', 'endereco', 'csc', 'numeracao', 'teste'];

const ESTADOS = {
  AC: 'Acre', AL: 'Alagoas', AP: 'Amapá', AM: 'Amazonas', BA: 'Bahia', CE: 'Ceará', DF: 'Distrito Federal',
  ES: 'Espírito Santo', GO: 'Goiás', MA: 'Maranhão', MT: 'Mato Grosso', MS: 'Mato Grosso do Sul',
  MG: 'Minas Gerais', PA: 'Pará', PB: 'Paraíba', PR: 'Paraná', PE: 'Pernambuco', PI: 'Piauí',
  RJ: 'Rio de Janeiro', RN: 'Rio Grande do Norte', RS: 'Rio Grande do Sul', RO: 'Rondônia', RR: 'Roraima',
  SC: 'Santa Catarina', SP: 'São Paulo', SE: 'Sergipe', TO: 'Tocantins',
};

// Números da inscrição estadual, só nos estados da emissão própria (os
// comprimentos são fixos e públicos). Nos outros, vale de 2 a 14 números.
const TAMANHO_DA_IE = { SP: [12], MG: [13], RJ: [8], AP: [9], BA: [8, 9] };

// Rejeições da primeira nota que devolvem o item a pendente.
//   462/463 identificador do CSC não cadastrado/revogado; 464 hash do QR Code
//   não confere (código do CSC errado).
const REJEICOES_DO_CSC = ['462', '463', '464'];
//   203 emissor não habilitado: falta o credenciamento (ou, em MG, liberar a
//   produção). Trocar o código não resolve, então o motivo é outro.
const REJEICOES_DO_CREDENCIAMENTO = ['203'];
//   156 sem IE (NT 2026.007); 209 IE inválida; 229 não informada; 230 não
//   cadastrada; 231 não vinculada ao CNPJ.
const REJEICOES_DA_IE = ['156', '209', '229', '230', '231'];

class AtivacaoIndisponivelError extends Error {
  constructor() {
    super('nfce_ativacao ausente (migration 527 pendente)');
    this.code = 'ATIVACAO_INDISPONIVEL';
  }
}

const temTexto = (v) => v != null && String(v).trim() !== '';
const normalizarUf = (v) => {
  const u = String(v == null ? '' : v).trim().toUpperCase();
  return ESTADOS[u] ? u : null;
};

/**
 * A inscrição serve para a NFC-e? "ISENTO", vazio e só zeros não servem.
 * @returns {{ ok: true, valor: string } | { ok: false, motivo: 'falta_ie'|'ie_invalida', tamanho?: number[] }}
 */
function validarIe(ie, uf) {
  const bruto = String(ie == null ? '' : ie).trim();
  if (!bruto || /isent/i.test(bruto)) return { ok: false, motivo: 'falta_ie' };
  const d = bruto.replace(/[.\-/\s]/g, '');
  if (!/^\d+$/.test(d)) return { ok: false, motivo: 'ie_invalida' };
  if (/^0+$/.test(d)) return { ok: false, motivo: 'falta_ie' };
  const tam = TAMANHO_DA_IE[uf];
  if (tam ? !tam.includes(d.length) : d.length < 2 || d.length > 14) {
    return { ok: false, motivo: 'ie_invalida', ...(tam ? { tamanho: tam } : {}) };
  }
  return { ok: true, valor: d };
}

function ieDaEmpresa(ctx) {
  const e = ctx.empresa;
  // Mesma ordem da emissão (routes/nfce.js): o cadastro, depois a config.
  return temTexto(e.inscricao_estadual) ? e.inscricao_estadual : (ctx.config && ctx.config.inscricao_estadual) || null;
}

function ufDaEmpresa(ctx) {
  const doEndereco = normalizarUf(ctx.empresa.address_state);
  if (doEndereco) return doEndereco;
  // Loja que já emite sem estado no endereço: vale a UF da emissão.
  if (ctx.config && ctx.config.is_active === true) return normalizarUf(ctx.config.uf || 'SP');
  return null;
}

// Impressão digital da configuração que o teste provou. O CSC entra cifrado
// (o envelope muda a cada gravação, então regravar o mesmo código também pede
// teste novo). O próximo número fica de fora: ele anda sozinho a cada nota e é
// conferido à parte (teste_numero).
function hashDaConfig(ctx) {
  const e = ctx.empresa;
  const c = ctx.config || {};
  const cert = ctx.certificado || {};
  const iso = (v) => (v ? new Date(v).toISOString() : null);
  const partes = [
    soDigitos(e.cnpj), soDigitos(ieDaEmpresa(ctx)), ufDaEmpresa(ctx), soDigitos(e.ibge_code),
    e.address_street, e.address_number, e.address_complement, e.address_district, e.address_city, soDigitos(e.address_zip),
    c.csc_id, c.csc_token_enc || c.csc_token, c.serie_sefaz_sp,
    cert.subject_cn, iso(cert.not_after), iso(cert.updated_at),
  ].map((v) => (v == null ? '' : String(v)));
  return crypto.createHash('sha256').update(JSON.stringify(partes)).digest('hex');
}

// Só os 4 últimos caracteres. Falha ao decifrar vira null (nunca derruba a
// tela e nunca diz o motivo com o conteúdo).
function finalDoCsc(config) {
  try {
    const t = config.csc_token_enc ? decryptString(config.csc_token_enc) : config.csc_token;
    return t ? String(t).slice(-4) : null;
  } catch (_) {
    return null;
  }
}

async function linhas(runner, sql, params) {
  const { rows } = await runner.query(sql, params);
  return rows || [];
}

/**
 * Lê tudo o que a conta precisa. `trava` segura a linha da nfce_config até o
 * fim da transação de quem chama (ligar e mudar numeração).
 * @returns {Promise<object|null>} null = empresa não existe
 */
async function carregar(companyId, runner = db, { trava = false } = {}) {
  let ativacao;
  let pedido;
  try {
    [ativacao] = await linhas(runner,
      `SELECT a.*, (a.teste_em > clock_timestamp() - make_interval(mins => ${VALIDADE_DO_TESTE_MIN})) AS teste_recente
         FROM nfce_ativacao a WHERE a.company_id = $1`, [companyId]);
    [pedido] = await linhas(runner,
      `SELECT status, created_at FROM nfce_ativacao_pedidos
        WHERE company_id = $1 AND status IN ('pendente', 'em_andamento') LIMIT 1`, [companyId]);
  } catch (e) {
    if (e && e.code === '42P01') throw new AtivacaoIndisponivelError();
    throw e;
  }
  const [config] = await linhas(runner,
    `SELECT * FROM nfce_config WHERE company_id = $1${trava ? ' FOR UPDATE' : ''}`, [companyId]);
  // to_jsonb: address_complement e ibge_code não existem em toda base.
  const [empresa] = await linhas(runner,
    `SELECT c.id, c.owner_id, COALESCE(NULLIF(c.trade_name, ''), c.legal_name) AS nome, c.cnpj, c.tax_regime, c.inscricao_estadual,
            c.address_street, c.address_number, c.address_district, c.address_city, c.address_state, c.address_zip,
            to_jsonb(c)->>'address_complement' AS address_complement, to_jsonb(c)->>'ibge_code' AS ibge_code
       FROM companies c WHERE c.id = $1`, [companyId]);
  if (!empresa) return null;
  const [certificado] = await linhas(runner,
    'SELECT subject_cn, not_before, not_after, updated_at FROM company_certificates WHERE company_id = $1', [companyId]);

  // Rejeição da primeira nota: só para quem ligou por aqui e ainda não teve
  // nenhuma nota autorizada depois disso.
  let rejeicao = null;
  if (config && config.is_active === true && ativacao && ativacao.ativada_em) {
    const [r] = await linhas(runner,
      `SELECT e.rejection_code, e.created_at
         FROM nfce_emissions e
        WHERE e.company_id = $1 AND e.tipo = 'nfce' AND e.status = 'rejeitada' AND e.created_at >= $2
          AND NOT EXISTS (SELECT 1 FROM nfce_emissions a
                           WHERE a.company_id = $1 AND a.tipo = 'nfce'
                             AND a.status IN ('autorizada', 'cancelada') AND a.created_at >= $2)
        ORDER BY e.created_at DESC LIMIT 1`, [companyId, ativacao.ativada_em]);
    rejeicao = r || null;
  }
  return { empresa, config: config || null, certificado: certificado || null, ativacao: ativacao || null, pedido: pedido || null, rejeicao };
}

// Quem já emite vê "tudo pronto": só aparece como pendente o que de fato trava
// a nota. Falta de CSC ou de certificado na Aura não conta (pode emitir pelo
// emissor parceiro, que guarda os seus), nem item ainda não conferido.
const PENDENTE_MESMO_ATIVA = ['vencido', 'falta_ie', 'ie_invalida', 'rejeitada', 'rejeitado', 'credenciar', 'testar_de_novo'];

const item = (chave, motivo, extra) => ({ chave, pronto: !motivo, bloqueado: false, motivo: motivo || null, ...(extra || {}) });

// A rejeição ainda vale para este item? Corrigir depois dela limpa.
function rejeitadoPor(ctx, codigos, corrigidoEm) {
  const r = ctx.rejeicao;
  if (!r || !codigos.includes(String(r.rejection_code || ''))) return false;
  return !(corrigidoEm && new Date(corrigidoEm) > new Date(r.created_at));
}

function itemCertificado(ctx, agora) {
  const c = ctx.certificado;
  if (!c) return item('certificado', 'sem_certificado');
  if (!c.not_after || new Date(c.not_after) <= agora) return item('certificado', 'vencido');
  // O e-CNPJ da matriz vale para a filial (8 primeiros números). CNPJ que não
  // dá para ler no nome do certificado é conferido no teste, com o arquivo aberto.
  const doCert = cnpjDoCn(c.subject_cn);
  if (doCert && !cnpjConfere(doCert, ctx.empresa.cnpj, true)) return item('certificado', 'outra_empresa');
  return item('certificado');
}

function enderecoCompleto(e) {
  return ['address_street', 'address_number', 'address_district', 'address_city'].every((k) => temTexto(e[k]))
    && !!normalizarUf(e.address_state) && soDigitos(e.address_zip).length === 8;
}

// O regime vira um código na nota (CRT), e a Sefaz o confere com a Receita
// (rejeição 180). Presumido e Real usam o mesmo código.
const GRUPO_DO_REGIME = { mei: 'mei', simples: 'simples_nacional', simples_nacional: 'simples_nacional', lucro_presumido: 'normal', lucro_real: 'normal' };
const grupoDoRegime = (v) => GRUPO_DO_REGIME[String(v || '').trim().toLowerCase()] || null;

/**
 * O regime gravado na Aura difere do que a Receita afirma? Só compara com
 * dado certo da Receita; estimativa por porte não conta. Não grava nada.
 * @returns {{ cadastro: string, receita: string } | null}
 */
function regimeDiverge(taxRegime, consulta) {
  if (!consulta || consulta.regime_fonte !== 'receita') return null;
  const cadastro = grupoDoRegime(taxRegime);
  const receita = grupoDoRegime(consulta.suggested_regime);
  return cadastro && receita && cadastro !== receita ? { cadastro, receita } : null;
}

/** O objeto do contrato. Pura. */
function calcular(ctx, agora = new Date()) {
  const { empresa, config, ativacao, pedido } = ctx;
  const a = ativacao || {};
  const cnpj = soDigitos(empresa.cnpj);
  const temCnpj = isValidCnpj(cnpj);
  const ativa = !!config && config.is_active === true;
  const uf = ufDaEmpresa(ctx);
  const porQueEquipe = ativa || !uf ? null
    : !ufSuportada(uf) ? 'estado'
      : grupoDoRegime(empresa.tax_regime) === 'normal' ? 'regime'
        : a.desligada_em ? 'reativacao' : null;
  const caminho = ativa ? 'propria' : !uf ? null : porQueEquipe ? 'equipe' : 'propria';
  const confirmado = !!a.dados_confirmados_em;

  const ie = ieDaEmpresa(ctx);
  const ieOk = validarIe(ie, ativa ? null : uf);
  const motivoIe = !ieOk.ok ? ieOk.motivo
    : rejeitadoPor(ctx, REJEICOES_DA_IE, a.dados_confirmados_em) ? 'rejeitada'
      : !confirmado ? 'conferir' : null;

  const ibgeOk = /^\d{7}$/.test(soDigitos(empresa.ibge_code));
  const motivoEnd = !ibgeOk || !enderecoCompleto(empresa) ? 'falta_endereco' : !confirmado ? 'conferir' : null;

  const temCsc = cscOk(config);
  const motivoCsc = !temCsc ? 'falta'
    : rejeitadoPor(ctx, REJEICOES_DO_CSC, a.csc_salvo_em) ? 'rejeitado'
      : uf === 'MG' && !a.producao_liberada_em ? 'liberar_producao'
        : rejeitadoPor(ctx, REJEICOES_DO_CREDENCIAMENTO, a.csc_salvo_em) ? 'credenciar' : null;

  const temNumeracao = !!config && config.serie_sefaz_sp != null && (ativa || !!a.numeracao_confirmada_em);

  const itens = [
    item('cnpj', temCnpj ? null : 'sem_cnpj'),
    itemCertificado(ctx, agora),
    item('ie', motivoIe),
    item('endereco', motivoEnd),
    item('csc', motivoCsc),
    item('numeracao', temNumeracao ? null : 'escolher'),
  ];
  if (ativa) {
    for (const i of itens) if (!i.pronto && !PENDENTE_MESMO_ATIVA.includes(i.motivo)) Object.assign(i, { pronto: true, motivo: null });
  }
  const faltaAlgum = itens.some((i) => !i.pronto);

  const hash = hashDaConfig(ctx);
  const mesmoHash = !!a.teste_hash && a.teste_hash === hash;
  const testeValido = a.teste_ok === true && a.teste_recente === true && mesmoHash
    && Number(a.teste_numero) === Number(config ? config.next_number_sefaz_sp : NaN);
  // Já emite: mudou algo desde o último teste certo (ou mudou por aqui).
  const pedeTesteNovo = ativa && (
    (!!a.mudou_em && !(a.teste_ok === true && mesmoHash)) || (a.teste_ok === true && !!a.teste_hash && !mesmoHash)
  );
  const motivoTeste = ativa ? (pedeTesteNovo ? 'testar_de_novo' : null)
    : caminho === 'equipe' ? (pedido ? 'com_a_equipe' : 'pedir') : 'testar';
  itens.push(item('teste', motivoTeste, { bloqueado: !!motivoTeste && faltaAlgum && !ativa }));

  // Pelo emissor parceiro a numeração é outra: melhor não mostrar a errada.
  const certValido = !!ctx.certificado && new Date(ctx.certificado.not_after) > agora;
  const peloParceiro = ativa && providerEfetivo(config.provider, engineCapable(config, certValido)) === 'nuvemfiscal';

  const situacao = !temCnpj ? 'sem_cnpj' : ativa ? 'ativa' : caminho === 'equipe' && pedido ? 'com_a_equipe' : 'em_preparo';
  const cert = ctx.certificado;
  return {
    empresa: { id: empresa.id, nome: empresa.nome || null, cnpj: cnpj || null, uf, estado: uf ? ESTADOS[uf] : null, mei: empresa.tax_regime === 'mei' },
    situacao,
    caminho,
    caminho_motivo: porQueEquipe,
    itens,
    prontos: itens.filter((i) => i.pronto).length,
    total: ITENS.length,
    dados: {
      ie: ieOk.ok ? ieOk.valor : null,
      cep: soDigitos(empresa.address_zip) || null,
      rua: empresa.address_street || null,
      numero: empresa.address_number || null,
      complemento: empresa.address_complement || null,
      bairro: empresa.address_district || null,
      cidade: empresa.address_city || null,
      uf,
      ibge: ibgeOk ? soDigitos(empresa.ibge_code) : null,
    },
    certificado: cert ? {
      valido_ate: cert.not_after || null,
      dias: daysLeft(cert.not_after, agora),
      vencido: !cert.not_after || new Date(cert.not_after) <= agora,
    } : null,
    csc: temCsc ? { id: config.csc_id, final: finalDoCsc(config) } : null,
    producao_liberada: !!a.producao_liberada_em,
    numeracao: temNumeracao && !peloParceiro ? {
      modo: a.numeracao_modo || null, serie: Number(config.serie_sefaz_sp), proximo_numero: Number(config.next_number_sefaz_sp || 1),
    } : null,
    teste: a.teste_em ? {
      em: a.teste_em, ok: a.teste_ok === true, valido: testeValido, motivo: a.teste_motivo || null, detalhe: a.teste_codigo || null,
    } : null,
    pede_teste_novo: pedeTesteNovo,
    ambiente: (config && config.ambiente) || null,
    emissao_automatica: !!(config && config.auto_emit_nfce === true),
    ativada_em: ativa ? a.ativada_em || null : null,
    pedido: !ativa && pedido ? { em: pedido.created_at, status: pedido.status } : null,
  };
}

async function prontidao(companyId, runner = db) {
  const ctx = await carregar(companyId, runner);
  return ctx ? calcular(ctx) : null;
}

module.exports = {
  ITENS, ESTADOS, TAMANHO_DA_IE, VALIDADE_DO_TESTE_MIN, REJEICOES_DO_CSC, REJEICOES_DO_CREDENCIAMENTO, REJEICOES_DA_IE,
  AtivacaoIndisponivelError, validarIe, normalizarUf, ufDaEmpresa, ieDaEmpresa, hashDaConfig,
  regimeDiverge, carregar, calcular, prontidao,
};
