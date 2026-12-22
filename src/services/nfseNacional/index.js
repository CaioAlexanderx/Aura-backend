// ============================================================
// AURA. — nfseNacional: emissor PRÓPRIO de NFS-e pelo Emissor Público
// Nacional (API Sefin Nacional) — orquestrador.
//
// Por quê: Resolução CGSN 191/2026 — desde 01/11/2026 ME/EPP do Simples
// emitem NFS-e pelo Emissor Nacional (web ou API). Jacareí-SP, a cidade da
// Aura, só usa o Emissor Nacional desde 15/12/2025. Multiempresa: qualquer
// empresa com A1 + configuração apta usa; a primeira será a própria Aura.
//
// Fluxo de emitir(), com chave de idempotência obrigatória do chamador:
//   0. liga NFSE_NACIONAL_ENABLED desligada → recusa (nada sai);
//   1. mesma chave já gravada:
//        autorizada/rejeitada/cancelada → devolve a MESMA nota (replay);
//        pendente/erro → retoma com o MESMO número (nunca renumera);
//      mesma chave com OUTROS dados → recusa (409);
//   2. valida os dados ANTES de numerar (dado inválido não gasta número);
//   3. numa transação (repo.reservar): reserva nDPS (UPDATE ... RETURNING
//      em nfse_config, trava a linha) e grava a nota 'pendente' com a chave.
//      Corrida com a mesma chave → o UNIQUE (company_id, idempotency_key)
//      barra a segunda, que desfaz a reserva e devolve a primeira;
//   4. monta e assina a DPS com o A1 da empresa (cofre da NFC-e), grava o
//      XML assinado e transmitted_at ANTES do POST;
//   5. POST /nfse: autorizada → chave, número, XML; rejeitada → códigos;
//      ambíguo (timeout/5xx) → consulta GET /dps/{Id} na hora; sem
//      confirmação a nota fica 'pendente' e a próxima chamada com a mesma
//      chave consulta de novo antes de reenviar o MESMO XML.
//   6. recuperação pela DPS (timeout ou E0014): a NFS-e devolvida só é
//      adotada se for da DPS que a Aura assinou (conferenciaDps: assinatura,
//      senão valor, cTribNac, dhEmi, dCompet e tomador). Outra DPS com a
//      mesma série/número (outro emissor da empresa, incidente de
//      10/11/2026) → nota 'erro' DPS_NUMERO_JA_USADO, evidência à parte, e
//      a config fica com o conflito: nenhuma nota nova gasta número até a
//      loja conferir a série e o último número. Nunca renumera às cegas.
//
// Defesas de 11/11/2026 (a nota alheia nunca vira nem age como nota da Aura):
//   * 201 direto: a NFS-e devolvida precisa trazer a DPS com o Id que a
//     Aura assinou; senão fica pendente e a consulta confere pelo digest;
//   * repo.gravarAutorizada só grava nota aberta e nunca uma marcada
//     DPS_NUMERO_JA_USADO; provider_response é sempre mesclado;
//   * cancelar só assina o evento se a NFS-e gravada conferir 'igual' com
//     a DPS da linha;
//   * DANFSe, XML e consulta pela chave só valem para nota autorizada ou
//     cancelada; nota marcada DPS_NUMERO_JA_USADO não muda nem é servida;
//   * a primeira nota de verdade só sai com o passo da série respondido.
//
// Breaker por empresa (mesma semântica do engineBreaker da NFC-e, estado
// separado): falhas de transporte seguidas abrem 15 min de recusa imediata.
// ============================================================
'use strict';

const crypto = require('crypto');
const { loadCertificate } = require('../sefazSp/certStore');
const { openPfx, assertValidity } = require('../sefazSp/pfx');
const { extrairCnpjDoCertificado } = require('../sefazSp/certCnpj');
const { signElementById } = require('../sefazSp/signer');
const { createBreaker } = require('../sefazSp/engineBreaker');
const client = require('./client');
const repo = require('./repo');
const {
  buildDps, validarEntrada, hojeBR, paraLatin1, leiauteDoAmbiente, leiauteForcado, LEIAUTE_102,
} = require('./dpsBuilder');
const { grupoDaNota, pendenciasDoGrupo } = require('./ibscbs');
const { usa102 } = require('./leiaute102');
const { buildCancelamento, COD_CANCELAMENTO } = require('./eventoBuilder');
const {
  resolverRegime, avaliarAptidao, avaliarPassos, sugestaoDaEmpresa, faltasParaLigar, CODIGOS_PREFEITURA, SERIE_TESTE,
  aceitoComAvisoDoAmbienteDeTestes, AVISO_SO_DO_AMBIENTE_DE_TESTES,
} = require('./config');
const { getEndpoints, nacionalHabilitado, producaoHabilitada, exigirProducaoRestrita } = require('./endpoints');
const {
  NfseNacionalError, NfseNacionalTransportError, DPS_NUMERO_JA_USADO, mensagemDpsNumeroJaUsado, temDpsNumeroJaUsado,
} = require('./errors');
const { conferirNfseComDps } = require('./conferenciaDps');
const { lerNfse, versaoDaDps } = require('./nfseParser');
const { gerarDanfsePdf } = require('./danfseLocal');
const { pendenciaDaSerieAntesDaPrimeiraNota } = require('./config');
const municipio = require('./municipio');
const {
  idDaDpsEmbutida, conferirNotaGravada, podeServirNota, SERVIVEIS, MSG_NOTA_DE_OUTRO_EMISSOR, MSG_NOTA_NAO_CONFERIDA,
} = require('./notaDaAura');

const breaker = createBreaker();
const MARGEM_RELOGIO_MS = 60 * 1000; // dhEmi ≤ dhProc (E0008): folga para relógio adiantado
const FINAIS = new Set(['autorizada', 'rejeitada', 'cancelada']);
const XML_DECL = '<?xml version="1.0" encoding="UTF-8"?>';

const onlyDigits = (v) => String(v == null ? '' : v).replace(/\D/g, '');

// ── utilidades ─────────────────────────────────────────────

/** Endereços da nota já montada: os do leiaute da DPS assinada (xml_dps). */
function exigirAmbienteDaNota(row) {
  return exigirAmbiente(row.ambiente, { leiaute102: versaoDaDps(row.xml_dps) === '1.02' });
}

/**
 * IBS/CBS (entrega B): pendência do grupo vira erro com texto gentil para a
 * loja (sem código fiscal) e o detalhe técnico separado, para a equipe.
 * Lança antes de reservar o número: nada é gasto nem enviado.
 */
function exigirGrupoSemPendencia(entrada) {
  if (!entrada || !entrada.ibscbs) return;
  const p = pendenciasDoGrupo(entrada.ibscbs, entrada.tomador, { dCompet: entrada.dCompet });
  if (!p.length) return;
  const texto = p.filter((x) => !x.repetido).map((x) => x.texto).join(' ');
  throw new NfseNacionalError(texto, 'IBSCBS_PENDENTE',
    p.map(({ codigo, texto: t, detalhe_tecnico: d }) => ({ codigo, texto: t, detalhe_tecnico: d })));
}

function exigirLigado() {
  if (!nacionalHabilitado()) {
    throw new NfseNacionalError(
      'Emissor nacional de NFS-e desligado neste servidor (NFSE_NACIONAL_ENABLED). Nada foi enviado.',
      'NACIONAL_DESLIGADO'
    );
  }
}

/**
 * Endereços do ambiente, com a trava da produção. `leiaute102`: a empresa
 * (ou a nota) está no 1.02 — na produção, o endereço do 1.02 (leiaute102.js).
 */
function exigirAmbiente(ambiente, { leiaute102 = false } = {}) {
  const ep = getEndpoints(ambiente, { leiaute102 });
  if (ep.ambiente === 'producao' && !producaoHabilitada()) {
    throw new NfseNacionalError(
      'Emissão em PRODUÇÃO ainda não liberada neste servidor (NFSE_NACIONAL_PRODUCAO). Nada foi enviado.',
      'PRODUCAO_DESLIGADA'
    );
  }
  return ep;
}

function validarChave(key) {
  const k = String(key == null ? '' : key).trim();
  if (!/^[A-Za-z0-9._:-]{1,120}$/.test(k)) {
    throw new NfseNacionalError(
      'Chave de idempotência obrigatória (1 a 120 caracteres: letras, números, ponto, hífen, dois-pontos, sublinhado).',
      'IDEMPOTENCY_KEY'
    );
  }
  return k;
}

function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

/** Impressão digital dos dados pedidos: mesma chave + dados diferentes = erro. */
function fingerprint(nota) {
  return crypto.createHash('sha256').update(stable(nota || {})).digest('hex');
}

const agora = (ctx) => (ctx && typeof ctx.now === 'function' ? ctx.now() : new Date());
const comMargem = (ctx) => new Date(agora(ctx).getTime() - MARGEM_RELOGIO_MS);

function transportOpts(cert, ctx = {}) {
  return {
    pfx: cert.pfx, passphrase: cert.password,
    transport: ctx.transport, timeoutMs: ctx.timeoutMs, retry: ctx.retry,
  };
}

// 02/12/2026: rejection_reason é o que o lojista lê. O complemento do Sefin
// pode vir em inglês (o validador de esquema: "The element 'infDPS'...") —
// esse fica só em error_codes, junto com o código, para a equipe.
const ERRO_DE_FORMATO = 'E1235';
const MSG_ERRO_DE_FORMATO = 'A nota saiu com um erro de formato do lado da Aura, não do seu cadastro. '
  + 'Fale com o suporte da Aura para emitir esta nota.';
const PARECE_INGLES = /\b(the|element|elements|expected|invalid|namespace|possible|value|is not|must be)\b/i;

function textoErros(erros) {
  return (erros || []).map((e) => {
    if (e.codigo === ERRO_DE_FORMATO) return `${e.codigo} - ${MSG_ERRO_DE_FORMATO}`;
    const complemento = e.complemento && !PARECE_INGLES.test(e.complemento) ? e.complemento : null;
    return [e.codigo, e.descricao, complemento].filter(Boolean).join(' - ');
  }).join(' | ');
}

const MSG_SEM_RESPOSTA = 'O Sistema Nacional da NFS-e não respondeu a tempo. Não emita de novo: '
  + 'a nota fica aguardando a confirmação.';

async function abrirCertificado(db, companyId, cnpjEmpresa) {
  let c;
  try {
    const { pfx, password } = await loadCertificate(db, companyId);
    const info = openPfx(pfx, password);
    assertValidity(info);
    c = { pfx, password, keyPem: info.keyPem, certDerBase64: info.certDerBase64, info };
  } catch (err) {
    throw new NfseNacionalError(`Certificado A1: ${err.message}`, 'CERTIFICADO');
  }
  const doCert = extrairCnpjDoCertificado(c.info);
  if (!doCert || doCert.cnpj !== onlyDigits(cnpjEmpresa)) {
    // E0718: a DPS precisa ser assinada com o certificado do próprio emitente
    throw new NfseNacionalError('O certificado A1 enviado não é do CNPJ desta empresa.', 'CERTIFICADO');
  }
  return c;
}

const temTexto = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * Descrição da nota: a da nota, senão a do item para NFS-e (nfse_descricao),
 * senão o nome do item. Sem item, a da nota como sempre foi.
 */
function descricaoDoServico(nota, item) {
  if (!item || temTexto(nota.descricao)) return nota.descricao;
  if (temTexto(item.nfse_descricao)) return item.nfse_descricao;
  return item.name;
}

/**
 * Pedido da rota/serviço → entrada normalizada do dpsBuilder (sem série/número).
 * `item` (opcional) = serviço do estoque citado pela nota (repo.buscarItem).
 * Precedência por campo: valor explícito na nota → valor do item → padrão da
 * empresa (nfse_config). Sem item, a entrada sai igual à de antes.
 * cTribMun do item ainda não entra no leiaute (PR próprio).
 * IBS/CBS (leiaute 1.02, ibscbs.js): o grupo só entra quando o ambiente está
 * no 1.02 (NFSE_NACIONAL_LEIAUTE_102) e a nota precisa dele (não optante
 * sempre; Simples a partir da competência 01/2027). CST, cClassTrib e
 * cIndOp: nota.ibscbs → colunas ibscbs_* do item (migration 437) → no
 * balcão (ibscbs.NO_BALCAO) ou, com nota.ibscbs.entregue_fora, o Anexo VIII
 * pelo cTribNac. CST/cClassTrib: o padrão é 000/000001.
 * Só a bancada (emitirNaBancada) usa os dois últimos: `leiaute` força um
 * leiaute nesta nota (vai na entrada e vale também na retomada) e
 * `forcarIbscbs` manda o grupo no Simples antes de 2027.
 */
function montarEntrada({ nota, config, company, tpAmb, dhEmi, item = null, leiaute = null, forcarIbscbs = false, companyId = null }) {
  const regime = resolverRegime(config, company);
  const empresa = companyId || (company && company.id) || null;
  const doItem = (col) => (item && item[col] != null && item[col] !== '' ? item[col] : null);
  const t = nota.tomador;
  const tomador = t && (t.doc || t.nome) ? {
    doc: t.doc, nome: t.nome,
    email: t.email || null, fone: t.fone || null, im: t.im || null,
    endereco: t.endereco || null,
  } : null;
  const retido = nota.iss_retido === true;
  // ISSQN retido: nota → item → alíquota efetiva do Simples da loja
  // (aliquota_iss_retencao_sn, migration 441). default_iss_rate NÃO entra:
  // ela nasce com 2,00 de fábrica (058) e a alíquota de quem retém no
  // Simples depende do faturamento — sem ela a nota para com aviso gentil.
  const aliqRetida = nota.aliquota_iss != null ? nota.aliquota_iss
    : (doItem('nfse_aliquota_iss') != null ? doItem('nfse_aliquota_iss') : config.aliquota_iss_retencao_sn);
  const dCompet = nota.competencia || hojeBR(dhEmi);
  const cTribNac = String(nota.ctribnac || doItem('nfse_ctribnac') || config.ctribnac_padrao || '');
  const ni = nota.ibscbs || {};
  const ibscbs = grupoDaNota({
    versao: (leiaute != null ? leiauteForcado(tpAmb, leiaute) : leiauteDoAmbiente(tpAmb, process.env, { companyId: empresa })).versao,
    forcar: forcarIbscbs === true,
    opSimpNac: regime.opSimpNac,
    dCompet,
    cTribNac,
    tomador,
    explicito: {
      CST: ni.cst || doItem('ibscbs_cst'),
      cClassTrib: ni.cclasstrib || doItem('ibscbs_cclasstrib'),
      cIndOp: ni.cindop || doItem('ibscbs_cindop'),
      indFinal: ni.ind_final,
      entregueFora: ni.entregue_fora === true,
    },
  });
  return {
    tpAmb,
    // empresa: o leiaute 1.02 da produção é por empresa (leiaute102.js)
    ...(empresa ? { companyId: String(empresa) } : {}),
    ...(leiaute != null ? { leiaute } : {}),
    dhEmi,
    dCompet,
    cLocEmi: onlyDigits(config.municipio_ibge),
    prestador: {
      cnpj: onlyDigits(company.cnpj),
      im: config.inscricao_municipal || null,
      opSimpNac: regime.opSimpNac,
      regApTribSN: regime.regApTribSN,
      regEspTrib: regime.regEspTrib,
    },
    tomador,
    servico: {
      cTribNac,
      cNBS: nota.cnbs || doItem('nfse_cnbs') || config.cnbs_padrao || null,
      descricao: descricaoDoServico(nota, item),
      cLocPrestacao: onlyDigits(nota.municipio_prestacao || config.municipio_ibge),
    },
    valores: {
      vServ: Number(nota.valor),
      tpRetISSQN: retido ? 2 : 1,
      pAliq: retido && aliqRetida != null && aliqRetida !== '' ? Number(aliqRetida) : null,
      pTotTribSN: config.p_tot_trib_sn != null ? Number(config.p_tot_trib_sn) : null,
      totTrib: nota.tot_trib || null,
    },
    ...(ibscbs ? { ibscbs } : {}),
  };
}

// ── transmissão ────────────────────────────────────────────

const ehTeste = (row) => String((row && row.idempotency_key) || '').startsWith('teste:');

const MSG_SEM_CONFERENCIA = 'O Sistema Nacional devolveu uma NFS-e para esta série e este número, mas não conseguimos '
  + 'conferir se ela é desta nota. Nada foi gravado como emitido. Fale com o suporte Aura antes de tentar de novo.';

const MSG_E0014_SEM_CONFERENCIA = 'O Sistema Nacional diz que esta série e este número já viraram NFS-e e ainda não '
  + 'conseguimos conferir qual. Tente de novo em instantes — repetir é seguro.';

/** Marca a nota com DPS_NUMERO_JA_USADO e bloqueia a numeração da loja (fora do teste). */
async function marcarNumeroJaUsado(db, row, evidencia) {
  const mensagem = mensagemDpsNumeroJaUsado(row.dps_serie, row.dps_number);
  await repo.marcarNumeroJaUsado(db, row, { mensagem, evidencia, bloquearConfig: !ehTeste(row) });
  console.warn('[nfse nacional] DPS com série/número já usados por outro emissor:', JSON.stringify({
    nfse_id: row.id, company_id: row.company_id, serie: row.dps_serie, numero: row.dps_number,
    divergencias: evidencia && evidencia.divergencias, motivo: evidencia && evidencia.motivo,
  }));
}

/**
 * GET /dps/{Id} → GET /nfse/{chave} → confere a NFS-e com a DPS assinada
 * pela Aura (row.xml_dps). O Id da DPS só tem município, CNPJ, série e
 * número: outra DPS da mesma empresa com a mesma série/número tem o MESMO Id.
 * @returns {'adotada'|'nao_encontrada'|'numero_ja_usado'|'indeterminado'}
 *   adotada         a NFS-e é desta DPS: gravada como autorizada;
 *   numero_ja_usado é de OUTRA DPS: nota em erro, NFS-e só como evidência;
 *   indeterminado   faltou dado para conferir: segue pendente, nada adotado.
 */
async function recuperarPelaDps(db, row, ep, cert, ctx) {
  if (temDpsNumeroJaUsado(row)) return 'numero_ja_usado'; // já conferida: não consulta nem remarca
  const r = await client.consultarDps({ sefinUrl: ep.sefin, idDps: row.dps_id, ...transportOpts(cert, ctx) });
  if (!r.encontrada) return 'nao_encontrada';
  const n = await client.consultarNfse({ sefinUrl: ep.sefin, chave: r.chaveAcesso, ...transportOpts(cert, ctx) });
  if (!n) return 'nao_encontrada';
  const conf = conferirNfseComDps({ nfseXml: n.nfseXml, dpsXml: row.xml_dps });
  if (conf.resultado === 'igual') {
    const g = await repo.gravarAutorizada(db, row.id, {
      chaveAcesso: r.chaveAcesso, nfseXml: n.nfseXml, alertas: [],
      cabecalho: { recuperada_por: 'consulta_dps', conferida_por: conf.por },
    });
    // a guarda do SQL barrou (nota já fechada ou marcada como de outro
    // emissor por outra requisição): vale o que está no banco
    if (g && g.gravada === false && temDpsNumeroJaUsado(g.nota)) return 'numero_ja_usado';
    return 'adotada';
  }
  const evidencia = {
    em: agora(ctx).toISOString(),
    motivo: conf.resultado === 'diferente' ? 'nfse_de_outra_dps' : 'sem_conferencia',
    conferida_por: conf.por,
    divergencias: conf.divergencias,
    faltando: conf.faltando,
    chave_acesso: r.chaveAcesso,
    nNFSe: conf.nfse ? conf.nfse.nNFSe : null,
    dps_devolvida: conf.devolvida,
    dps_da_aura: conf.nossa,
    xml_nfse: n.nfseXml,
  };
  if (conf.resultado === 'diferente') {
    await marcarNumeroJaUsado(db, row, evidencia);
    return 'numero_ja_usado';
  }
  await repo.marcarSemConfirmacao(db, row.id, MSG_SEM_CONFERENCIA);
  console.warn('[nfse nacional] NFS-e devolvida pela consulta da DPS sem como conferir:', JSON.stringify({
    nfse_id: row.id, company_id: row.company_id, faltando: conf.faltando,
  }));
  return 'indeterminado';
}

const resolvida = (rec) => rec === 'adotada' || rec === 'numero_ja_usado';

/**
 * Notas de produção da loja → { notaDaAura, series } para a regra da série
 * antes da primeira nota de verdade. Nota da Aura = autorizada/cancelada,
 * sem DPS_NUMERO_JA_USADO e com a NFS-e conferida 'igual' com a DPS.
 */
async function historicoDeProducao(db, companyId) {
  const notas = (await repo.notasDeProducao(db, companyId)) || [];
  return {
    notaDaAura: notas.some((n) => SERVIVEIS.has(n.status) && conferirNotaGravada(n).resultado === 'igual'),
    series: [...new Set(notas.map((n) => (n.dps_serie != null ? String(n.dps_serie) : null)).filter(Boolean))],
  };
}

/**
 * @param row   a nota com dps_id e xml_dps (a DPS assinada)
 * @param reenvio true = o MESMO XML já saiu antes (retomada depois de um
 *   timeout): um E0014 pode ser da própria nota
 */
async function transmitir(db, row, signedXml, ep, cert, ctx, { reenvio = false } = {}) {
  const recarregar = () => repo.buscarPorId(db, row.company_id, row.id);
  let r;
  try {
    r = await client.enviarDps({ sefinUrl: ep.sefin, signedXml, ...transportOpts(cert, ctx) });
  } catch (err) {
    if (!(err instanceof NfseNacionalTransportError)) throw err;
    breaker.recordFailure(row.company_id);
    console.warn('[nfse-nacional] sem confirmação:', row.id, err.message);
    await repo.marcarSemConfirmacao(db, row.id, MSG_SEM_RESPOSTA);
    // Ambíguo: pergunta na hora se a DPS virou nota. Nunca reenvia aqui.
    try {
      if (resolvida(await recuperarPelaDps(db, row, ep, cert, ctx))) return { nota: await recarregar() };
    } catch (e) {
      if (!(e instanceof NfseNacionalTransportError)) throw e;
      /* consulta também falhou: segue pendente */
    }
    return { nota: await recarregar(), aguardando: true };
  }
  breaker.recordSuccess(row.company_id);

  if (r.kind === 'autorizada') {
    // 201 direto: a NFS-e tem de trazer a DPS que a Aura acabou de mandar
    // (mesmo Id). Id diferente ou ausente = não grava; fica pendente e a
    // próxima consulta confere pela DPS (assinatura/campos) antes de adotar.
    const idEmbutido = idDaDpsEmbutida(r.nfseXml);
    if (!row.dps_id || idEmbutido !== row.dps_id) {
      await repo.anexarEvidencia(db, row.id, {
        autorizada_sem_conferencia: {
          em: agora(ctx).toISOString(), chave_acesso: r.chaveAcesso || null,
          id_dps_esperado: row.dps_id || null, id_dps_devolvido: idEmbutido, xml_nfse: r.nfseXml || null,
        },
      });
      await repo.marcarSemConfirmacao(db, row.id, MSG_SEM_CONFERENCIA);
      console.warn('[nfse nacional] 201 com NFS-e de outra DPS: nada gravado como autorizada', JSON.stringify({
        nfse_id: row.id, company_id: row.company_id, esperado: row.dps_id, devolvido: idEmbutido,
      }));
      return { nota: await recarregar(), aguardando: true };
    }
    await repo.gravarAutorizada(db, row.id, r);
    return { nota: await recarregar() };
  }
  if (r.kind === 'rejeitada') {
    // E0014 (Anexo I): "Conjunto de Série, Número, Código do Município
    // Emissor e CNPJ/CPF informado nesta DPS já existe em uma NFS-e gerada a
    // partir de uma DPS enviada anteriormente". Pode ser a própria nota (um
    // timeout que na verdade autorizou) ou OUTRA DPS da empresa, de outro
    // emissor, com a mesma série/número. Só a conferência decide.
    if (r.erros.some((e) => e.codigo === 'E0014')) {
      let rec;
      try {
        rec = await recuperarPelaDps(db, row, ep, cert, ctx);
      } catch (e) {
        if (!(e instanceof NfseNacionalTransportError)) throw e;
        rec = 'sem_resposta';
      }
      if (resolvida(rec)) return { nota: await recarregar() };
      if (rec === 'nao_encontrada' && !reenvio) {
        // primeiro envio desta DPS e o conjunto já virou NFS-e: o número é de outro emissor
        await marcarNumeroJaUsado(db, row, {
          em: agora(ctx).toISOString(), motivo: 'rejeicao_e0014', erros: r.erros, cabecalho: r.cabecalho,
        });
        return { nota: await recarregar() };
      }
      if (rec !== 'indeterminado') await repo.marcarSemConfirmacao(db, row.id, MSG_E0014_SEM_CONFERENCIA);
      return { nota: await recarregar(), aguardando: true };
    }
    await repo.gravarRejeitada(db, row.id, { texto: textoErros(r.erros), erros: r.erros, cabecalho: r.cabecalho });
    return { nota: await recarregar() };
  }
  // 'recusada' (401/403): certificado da conexão recusado — nada processado
  await repo.marcarErro(db, row.id, `Certificado recusado pelo Sistema Nacional (HTTP ${r.httpStatus}).`, r.erros);
  return { nota: await recarregar() };
}

/**
 * Monta, assina, grava o XML e transmite uma nota reservada que ainda não saiu.
 * `ajustarXml` (só a bancada): troca um campo do XML ainda sem assinatura,
 * para o erro de propósito que a validação local não deixaria montar.
 */
async function montarETransmitir(db, row, entrada, env, ctx, { ajustarXml = null } = {}) {
  let cert;
  try {
    cert = await abrirCertificado(db, row.company_id, env.company.cnpj);
  } catch (err) {
    await repo.marcarErro(db, row.id, err.message);
    throw err;
  }
  let built;
  let signedXml;
  try {
    built = buildDps({ companyId: row.company_id, ...entrada, serie: row.dps_serie, nDPS: String(row.dps_number) });
    if (typeof ajustarXml === 'function') built = { ...built, xml: ajustarXml(built.xml) };
    signedXml = XML_DECL + signElementById(built.xml, {
      elementName: 'infDPS', keyPem: cert.keyPem, certDerBase64: cert.certDerBase64,
    });
  } catch (err) {
    await repo.marcarErro(db, row.id, err.message);
    throw err instanceof NfseNacionalError ? err : new NfseNacionalError(`Falha ao montar a DPS: ${err.message}`, 'INVALID_INPUT');
  }
  // XML e transmitted_at ANTES do POST: se o processo cair no meio, a
  // próxima tentativa sabe que precisa consultar antes de reenviar.
  await repo.marcarTransmitindo(db, row.id, { idDps: built.idDps, xml: signedXml });
  // endereço do leiaute que saiu: na produção o 1.02 vai para o endereço dele
  const ep = env.ep.leiaute102 === (built.versao === '1.02') ? env.ep
    : exigirAmbiente(env.ep.ambiente, { leiaute102: built.versao === '1.02' });
  return transmitir(db, { ...row, dps_id: built.idDps, xml_dps: signedXml }, signedXml, ep, cert, ctx);
}

/** Nota da mesma chave em 'pendente'/'erro': retoma sem renumerar. */
async function retomar(db, rowCurta, env, ctx) {
  const row = await repo.buscarPorId(db, rowCurta.company_id, rowCurta.id);
  const ep = exigirAmbienteDaNota(row);
  if (row.transmitted_at && row.xml_dps && row.dps_id) {
    const cert = await abrirCertificado(db, row.company_id, env.company.cnpj);
    let achou;
    try {
      achou = await recuperarPelaDps(db, row, ep, cert, ctx);
    } catch (err) {
      if (!(err instanceof NfseNacionalTransportError)) throw err;
      breaker.recordFailure(row.company_id);
      throw new NfseNacionalError(
        'Ainda sem confirmação do Sistema Nacional para esta nota. Tente de novo em instantes — repetir é seguro.',
        'NACIONAL_INDISPONIVEL'
      );
    }
    if (achou === 'indeterminado') return { nota: await repo.buscarPorId(db, row.company_id, row.id), aguardando: true };
    if (resolvida(achou)) return { nota: await repo.buscarPorId(db, row.company_id, row.id) };
    // A DPS não virou nota: reenvia o MESMO XML assinado (mesmo número).
    return transmitir(db, row, row.xml_dps, ep, cert, ctx, { reenvio: true });
  }
  if (!row.dps_dados) throw new NfseNacionalError('Nota sem os dados da DPS para retomar.', 'ESTADO_INVALIDO');
  const entrada = { ...row.dps_dados, dhEmi: comMargem(ctx) };
  return montarETransmitir(db, row, entrada, { ...env, ep }, ctx);
}

// ── API ────────────────────────────────────────────────────

/**
 * Emite uma NFS-e pelo emissor nacional.
 * @param db   pool pg (query + connect)
 * @param {{ companyId, idempotencyKey, nota }} p
 *   nota = { descricao, valor, competencia?, ctribnac?, cnbs?, municipio_prestacao?, product_id?,
 *            tomador?: { doc, nome, email?, fone?, im?, endereco? }, iss_retido?, aliquota_iss?,
 *            tot_trib?: { fed, est, mun }, customer_id?, payment_id?, source_type? }
 * @param ctx  { transport?, now?, timeoutMs?, retry? } (testes)
 * @returns {{ nota, replay?: boolean, aguardando?: boolean }}
 */
async function emitir(db, { companyId, idempotencyKey, nota = {} }, ctx = {}) {
  exigirLigado();
  const key = validarChave(idempotencyKey);
  if (key.startsWith('teste:')) {
    throw new NfseNacionalError('Chaves que começam com "teste:" são da nota de teste (POST /nfse/teste).', 'IDEMPOTENCY_KEY');
  }
  const fp = fingerprint(nota);

  const existente = await repo.buscarPorChave(db, companyId, key);
  if (existente && existente.idempotency_fingerprint && existente.idempotency_fingerprint !== fp) {
    throw new NfseNacionalError('Esta chave de idempotência já foi usada com outros dados de nota.', 'ESTADO_INVALIDO');
  }
  // Nota morta por série/número já usados: nunca retoma com o mesmo número.
  // Tentar de novo = chave nova (o emissor automático já faz assim).
  if (existente && (FINAIS.has(existente.status) || temDpsNumeroJaUsado(existente))) return { nota: existente, replay: true };

  const { config, company, certInfo } = await repo.carregarContexto(db, companyId);
  if (!config) throw new NfseNacionalError('NFS-e não configurada nesta empresa.', 'CONFIG_MISSING');
  const apt = avaliarAptidao({ config, company, certInfo, now: agora(ctx) });
  if (!apt.apta) {
    throw new NfseNacionalError('Configuração da NFS-e incompleta: ' + apt.pendencias.join(' '), 'CONFIG_NAO_APTA', apt.pendencias);
  }
  const ep = exigirAmbiente(config.ambiente, {
    leiaute102: usa102({ ambiente: getEndpoints(config.ambiente).ambiente, companyId }),
  });
  if (breaker.isOpen(companyId)) {
    throw new NfseNacionalError(
      'O Sistema Nacional NFS-e não respondeu nas últimas tentativas. Nova tentativa liberada em alguns minutos.',
      'NACIONAL_INDISPONIVEL'
    );
  }
  // Primeira nota de verdade só com o passo da série respondido (incidente
  // de 10/11/2026). Nota já transmitida segue: precisa consultar o gov.br.
  if (ep.ambiente === 'producao' && !(existente && existente.transmitted_at)
      && config.outro_emissor !== true && config.outro_emissor !== false) {
    const pend = pendenciaDaSerieAntesDaPrimeiraNota({ config, historico: await historicoDeProducao(db, companyId) });
    if (pend) throw new NfseNacionalError(pend, 'SERIE_NAO_RESPONDIDA');
  }
  const env = { config, company, ep };
  if (existente) return retomar(db, existente, env, ctx);

  // Série/número da loja em conflito com outro emissor (migration 443):
  // nenhuma nota nova gasta número até a loja conferir a configuração.
  if (config.dps_conflito_em) {
    throw new NfseNacionalError(
      mensagemDpsNumeroJaUsado(config.dps_conflito_serie, config.dps_conflito_numero),
      DPS_NUMERO_JA_USADO
    );
  }

  // Serviço do estoque citado pela nota (migration 437). Só numa emissão
  // nova: a retomada usa os dados já gravados (dps_dados), então editar o
  // item depois não muda uma nota que já tem número.
  let item = null;
  if (nota.product_id) {
    item = await repo.buscarItem(db, companyId, nota.product_id);
    if (!item) {
      throw new NfseNacionalError(
        'Não encontramos este serviço no estoque desta empresa. Confira se ele não foi excluído — item de outra empresa do grupo só vale aqui quando está compartilhado.',
        'NOT_FOUND'
      );
    }
  }

  const entrada = montarEntrada({ nota, config, company, tpAmb: ep.tpAmb, dhEmi: comMargem(ctx), item, companyId });
  exigirGrupoSemPendencia(entrada);
  if (entrada.valores.tpRetISSQN === 2 && entrada.prestador.opSimpNac === 3 && entrada.valores.pAliq == null) {
    throw new NfseNacionalError(
      'Esta nota tem Retenção do ISSQN pelo cliente, e ainda falta a Alíquota do ISSQN no Simples Nacional. '
        + 'Peça o número ao seu contador e preencha em Notas fiscais > Emitir NFS-e. Nada foi enviado.',
      'ALIQUOTA_RETENCAO_AUSENTE'
    );
  }
  const erros = validarEntrada(entrada, { semNumero: true });
  if (erros.length) throw new NfseNacionalError('Dados da nota inválidos: ' + erros.join(' '), 'INVALID_INPUT', erros);

  const reserva = await repo.reservar(db, { companyId, key, fp, entrada, nota, ambiente: ep.ambiente });
  if (reserva.semConfig) throw new NfseNacionalError('NFS-e não configurada nesta empresa.', 'CONFIG_MISSING');
  if (reserva.corrida) {
    const outra = await repo.buscarPorChave(db, companyId, key);
    return { nota: outra, replay: true, aguardando: !(outra && FINAIS.has(outra.status)) };
  }
  return montarETransmitir(db, reserva.row, entrada, env, ctx);
}

/**
 * Cancela (evento 101101). Repetir é seguro: confirma pelo evento já registrado.
 * `leiaute` (só a bancada): versão forçada do pedido de evento.
 */
async function cancelar(db, { companyId, nfseId, cMotivo = 9, xMotivo, leiaute = null }, ctx = {}) {
  exigirLigado();
  const row = await repo.buscarPorId(db, companyId, nfseId);
  if (!row || row.provider !== 'nacional') throw new NfseNacionalError('NFS-e não encontrada.', 'NOT_FOUND');
  if (row.status === 'cancelada') return { nota: row, replay: true };
  // Nota da série/número de outro emissor: não é da Aura, nada a cancelar.
  if (temDpsNumeroJaUsado(row)) throw new NfseNacionalError(MSG_NOTA_DE_OUTRO_EMISSOR, 'NOTA_NAO_CONFERIDA');
  if (row.status !== 'autorizada' || !row.chave_acesso) {
    throw new NfseNacionalError(`Só dá para cancelar nota autorizada (situação atual: ${row.status}).`, 'ESTADO_INVALIDO');
  }
  // Antes de assinar o evento: a NFS-e gravada é mesmo da DPS que a Aura
  // assinou? Cancelar a nota de outro emissor (incidente de 10/11/2026)
  // cancelaria, no gov.br, a nota de verdade de outra venda.
  const daAura = conferirNotaGravada(row);
  if (daAura.resultado !== 'igual') {
    console.warn('[nfse nacional] cancelamento recusado: NFS-e gravada não confere com a DPS da Aura', JSON.stringify({
      nfse_id: row.id, company_id: row.company_id, resultado: daAura.resultado,
      divergencias: daAura.conf ? daAura.conf.divergencias : null,
    }));
    throw new NfseNacionalError(MSG_NOTA_NAO_CONFERIDA, 'NOTA_NAO_CONFERIDA', { resultado: daAura.resultado });
  }
  const ep = exigirAmbienteDaNota(row);
  const { company } = await repo.carregarContexto(db, companyId);
  const ev = buildCancelamento({
    tpAmb: ep.tpAmb, chave: row.chave_acesso, cnpjAutor: company && company.cnpj,
    cMotivo, xMotivo, dhEvento: comMargem(ctx),
    // a bancada força o leiaute das notas dela (o evento sai na mesma versão)
    // o evento sai na versão da DPS da nota (1.01 ou 1.02), para o mesmo endereço dela
    versao: leiaute != null ? leiauteForcado(ep.tpAmb, leiaute).versao
      : (versaoDaDps(row.xml_dps) || leiauteDoAmbiente(ep.tpAmb, process.env, { companyId }).versao),
  });
  const cert = await abrirCertificado(db, companyId, company.cnpj);
  const signedXml = XML_DECL + signElementById(ev.xml, {
    elementName: 'infPedReg', keyPem: cert.keyPem, certDerBase64: cert.certDerBase64,
  });

  const cancelada = async (eventoXml) => {
    await repo.gravarCancelada(db, row.id, { motivo: paraLatin1(xMotivo), eventoXml });
    return { nota: await repo.buscarPorId(db, companyId, row.id) };
  };
  const eventoJaRegistrado = () => client.consultarEvento({
    sefinUrl: ep.sefin, chave: row.chave_acesso, tipoEvento: COD_CANCELAMENTO, nSeq: 1, ...transportOpts(cert, ctx),
  });

  let r;
  try {
    r = await client.enviarEvento({ sefinUrl: ep.sefin, chave: row.chave_acesso, signedXml, ...transportOpts(cert, ctx) });
  } catch (err) {
    if (!(err instanceof NfseNacionalTransportError)) throw err;
    breaker.recordFailure(companyId);
    try {
      const ja = await eventoJaRegistrado();
      if (ja) return cancelada(ja.eventoXml);
    } catch (_) { /* consulta também falhou */ }
    throw new NfseNacionalError(
      'Sem confirmação do cancelamento pelo Sistema Nacional. Tente de novo — repetir é seguro.',
      'NACIONAL_INDISPONIVEL'
    );
  }
  breaker.recordSuccess(companyId);
  if (r.kind === 'registrado') return cancelada(r.eventoXml);

  // Rejeitado: pode ser "evento já existe" de uma tentativa anterior.
  try {
    const ja = await eventoJaRegistrado();
    if (ja) return cancelada(ja.eventoXml);
  } catch (_) { /* segue com a rejeição */ }
  await repo.gravarCancelamentoRecusado(db, row.id, r.erros);
  throw new NfseNacionalError(`Cancelamento recusado pelo Sistema Nacional: ${textoErros(r.erros) || 'sem detalhe'}`, 'REJEITADA', r.erros);
}

/** Reconsulta no Sefin (pela chave; pendente: pela DPS, sem reenviar). */
async function consultar(db, { companyId, nfseId }, ctx = {}) {
  exigirLigado();
  const row = await repo.buscarPorId(db, companyId, nfseId);
  if (!row || row.provider !== 'nacional') throw new NfseNacionalError('NFS-e não encontrada.', 'NOT_FOUND');
  const ep = exigirAmbienteDaNota(row);
  // Nota marcada como de outro emissor: a consulta nunca muda status nem XML.
  if (temDpsNumeroJaUsado(row)) return { nota: row };
  const pelaDps = !SERVIVEIS.has(row.status);
  // Fora de autorizada/cancelada a consulta é só pela DPS transmitida (que
  // confere antes de adotar); a chave de outra situação nunca é seguida.
  if (pelaDps && !(row.transmitted_at && row.dps_id)) return { nota: row };
  if (!pelaDps && !row.chave_acesso) return { nota: row };
  // Autorizada/cancelada: a consulta só mexe na nota (XML novo ou o
  // cancelamento descoberto pelo evento) se a NFS-e gravada é da DPS da Aura.
  if (!pelaDps && conferirNotaGravada(row).resultado !== 'igual') {
    console.warn('[nfse nacional] consulta sem efeito: NFS-e gravada não confere com a DPS da Aura', JSON.stringify({
      nfse_id: row.id, company_id: row.company_id,
    }));
    return { nota: row };
  }
  const { company } = await repo.carregarContexto(db, companyId);
  const cert = await abrirCertificado(db, companyId, company && company.cnpj);
  if (pelaDps) {
    await recuperarPelaDps(db, row, ep, cert, ctx);
    return { nota: await repo.buscarPorId(db, companyId, row.id) };
  }
  const n = await client.consultarNfse({ sefinUrl: ep.sefin, chave: row.chave_acesso, ...transportOpts(cert, ctx) });
  if (n && conferirNfseComDps({ nfseXml: n.nfseXml, dpsXml: row.xml_dps }).resultado === 'igual') {
    await repo.atualizarXmlNfse(db, row.id, n.nfseXml);
  }
  if (row.status === 'autorizada') {
    const ev = await client.consultarEvento({
      sefinUrl: ep.sefin, chave: row.chave_acesso, tipoEvento: COD_CANCELAMENTO, nSeq: 1, ...transportOpts(cert, ctx),
    }).catch(() => null);
    if (ev) await repo.gravarCancelada(db, row.id, { motivo: null, eventoXml: ev.eventoXml });
  }
  return { nota: await repo.buscarPorId(db, companyId, row.id) };
}

// ── DANFSe ─────────────────────────────────────────────────
//
// Primeiro o PDF do ADN. Quando o ADN não entrega (produção, 11/11/2026:
// HTTP 503 em toda tentativa com a nota autorizada), a Aura gera o DANFSe
// do XML autorizado gravado na nota (danfseLocal.js):
//   * 5xx, timeout, erro de transporte ou resposta que não é PDF;
//   * 404 ("ainda não disponível") com a nota autorizada há mais de
//     MINUTOS_ATE_O_ADN_TER_O_PDF — antes disso devolve null (tente de novo);
//   * certificado A1 que não abre mais (vencido depois da emissão): o ADN
//     exige mTLS, mas o XML autorizado já está na nota.
// A regra de quem pode ver a nota é a MESMA nos dois caminhos e vem antes
// de tudo (podeServirNota: nunca a NFS-e de outro emissor, 10/11/2026), e
// o XML só é usado se a chave dele for a chave gravada na nota.

const MINUTOS_ATE_O_ADN_TER_O_PDF = 5;
const DANFSE_TIMEOUT_MS = 15000;
const DANFSE_RETRY = { attempts: 2, baseDelayMs: 500 };

function autorizadaHaMinutos(row, agora) {
  let quando = row.issued_at ? new Date(row.issued_at).getTime() : NaN; // pg devolve Date
  if (!Number.isFinite(quando) && row.xml_nfse) {
    try { quando = Date.parse(lerNfse(row.xml_nfse).dhProc); } catch (_) { /* sem data */ }
  }
  // sem data nenhuma a nota está autorizada e com XML: não há o que esperar
  if (!Number.isFinite(quando)) return Infinity;
  return (agora.getTime() - quando) / 60000;
}

async function danfseDaAura(row, motivo) {
  const recusa = () => new NfseNacionalError(
    'O DANFSe não está disponível no gov.br agora. Tente de novo em instantes.',
    'NACIONAL_INDISPONIVEL'
  );
  if (!row.xml_nfse) throw recusa();
  let chaveDoXml = null;
  try { chaveDoXml = lerNfse(row.xml_nfse).chaveAcesso; } catch (_) { /* ilegível */ }
  if (!chaveDoXml || chaveDoXml !== String(row.chave_acesso)) {
    console.warn('[nfse nacional] DANFSe da Aura recusado: XML gravado sem a chave da nota', JSON.stringify({
      nfse_id: row.id, company_id: row.company_id, motivo,
    }));
    throw recusa();
  }
  const pdf = await gerarDanfsePdf(row.xml_nfse, { cancelada: row.status === 'cancelada' });
  console.warn('[nfse nacional] ADN sem o DANFSe: PDF gerado pela Aura do XML autorizado', JSON.stringify({
    nfse_id: row.id, company_id: row.company_id, ambiente: row.ambiente, motivo,
  }));
  return pdf;
}

/**
 * PDF do DANFSe: o do ADN, ou o gerado pela Aura do XML autorizado quando o
 * ADN não entrega. null só no 404 logo depois da autorização.
 * @returns {Promise<Buffer|null>}
 */
async function danfse(db, { companyId, nfseId }, ctx = {}) {
  exigirLigado();
  const row = await repo.buscarPorId(db, companyId, nfseId);
  if (!row || row.provider !== 'nacional') throw new NfseNacionalError('NFS-e não encontrada.', 'NOT_FOUND');
  const pode = podeServirNota(row);
  if (!pode.ok) throw new NfseNacionalError(pode.message, pode.code);
  if (!row.chave_acesso) throw new NfseNacionalError('A nota ainda não tem chave de acesso.', 'ESTADO_INVALIDO');
  const ep = exigirAmbiente(row.ambiente);
  let motivo;
  try {
    const { company } = await repo.carregarContexto(db, companyId);
    const cert = await abrirCertificado(db, companyId, company && company.cnpj);
    const pdf = await client.baixarDanfse({
      danfseUrl: ep.danfse, chave: row.chave_acesso,
      ...transportOpts(cert, ctx),
      timeoutMs: ctx.timeoutMs != null ? ctx.timeoutMs : DANFSE_TIMEOUT_MS,
      retry: ctx.retry || DANFSE_RETRY,
    });
    if (pdf) return pdf;
    const agora = typeof ctx.now === 'function' ? ctx.now() : new Date();
    if (autorizadaHaMinutos(row, agora) < MINUTOS_ATE_O_ADN_TER_O_PDF) return null;
    motivo = 'adn_404';
  } catch (err) {
    if (err instanceof NfseNacionalTransportError) motivo = err.httpStatus ? `adn_http_${err.httpStatus}` : 'adn_transporte';
    else if (err instanceof NfseNacionalError && err.code === 'CERTIFICADO') motivo = 'certificado';
    else throw err;
  }
  return danfseDaAura(row, motivo);
}

// ── nota de teste (migration 441) ──────────────────────────

const NOTA_TESTE = Object.freeze({
  descricao: 'NOTA DE TESTE - SEM VALOR FISCAL. Conferencia da configuracao da NFS-e na Aura.',
  valor: 1,
  source_type: 'teste',
});

const PASSOS_DO_TESTE = ['certificado', 'dados_fiscais', 'codigo_padrao', 'serie'];

function cidadeDe(company) {
  const c = company && company.address_city;
  return c ? String(c).trim() : '';
}

function codigosDe(nota) {
  const e = nota && nota.error_codes;
  return Array.isArray(e) ? e.filter((x) => x && x.codigo) : [];
}

/**
 * Resultado da nota de teste em português simples: o que aconteceu, em que
 * passo cai e o caminho a seguir. E0084/E0116/E0120 caem no passo
 * "prefeitura" (cadastro que só a prefeitura faz). Nunca "não atendido".
 * Rejeitada SÓ com códigos de ERROS_SO_DO_AMBIENTE_DE_TESTES (E0312) →
 * status 'aviso': pode seguir com aviso, o Ligar fica liberado; `aviso`
 * traz o texto para a tela. Gravado como 'rejeitado' (é o que o gov.br
 * respondeu) e o passo "teste" vira 'ok' com aviso pelos error_codes.
 * @returns {{ status: 'ok'|'aviso'|'rejeitado'|'erro', passo, codigo, titulo, mensagem, caminho: string[], aviso?, aguardando? }}
 */
function traduzirResultadoTeste({ nota = null, aguardando = false, erro = null, company = null }) {
  const cidade = cidadeDe(company);
  const pref = cidade ? `a prefeitura de ${cidade}` : 'a prefeitura';
  const Pref = pref.charAt(0).toUpperCase() + pref.slice(1);
  const semResposta = {
    status: 'erro', passo: 'teste', codigo: null,
    titulo: 'Não conseguimos resposta do gov.br agora.',
    mensagem: 'Nada foi cobrado e nenhuma nota de verdade saiu. Tente de novo em alguns minutos.',
    caminho: [],
  };
  if (erro) {
    if (erro.code === 'CERTIFICADO') {
      return {
        status: 'erro', passo: 'certificado', codigo: null,
        titulo: 'O certificado digital A1 não passou na conferência.',
        mensagem: erro.message,
        caminho: ['Envie de novo o certificado A1 desta empresa (arquivo .pfx e senha).', 'Depois, emita a nota de teste de novo.'],
      };
    }
    if (erro.code === 'NACIONAL_INDISPONIVEL') return semResposta;
    return {
      status: 'erro', passo: 'teste', codigo: null,
      titulo: 'A nota de teste não saiu.',
      mensagem: erro.message,
      caminho: [],
    };
  }
  if (aguardando || !nota || nota.status === 'pendente') return { ...semResposta, aguardando: true };
  if (nota.status === 'autorizada') {
    return {
      status: 'ok', passo: 'teste', codigo: null,
      titulo: 'Deu certo! O gov.br aceitou a nota de teste.',
      mensagem: 'Certificado, prefeitura e código conferem. Falta só ligar a NFS-e.',
      caminho: [],
    };
  }
  if (nota.status === 'rejeitada') {
    const cods = codigosDe(nota);
    if (aceitoComAvisoDoAmbienteDeTestes(cods)) {
      return {
        status: 'aviso', passo: 'teste', codigo: cods[0].codigo,
        titulo: 'Pode ligar a NFS-e.',
        mensagem: AVISO_SO_DO_AMBIENTE_DE_TESTES,
        aviso: AVISO_SO_DO_AMBIENTE_DE_TESTES,
        caminho: [],
      };
    }
    const daPref = cods.find((c) => CODIGOS_PREFEITURA.has(c.codigo));
    if (daPref && daPref.codigo === 'E0084') {
      return {
        status: 'rejeitado', passo: 'prefeitura', codigo: 'E0084',
        titulo: `Quase lá: ${pref} ainda não liberou a sua empresa no Emissor Nacional.`,
        mensagem: 'O certificado e o código estão certos. Falta um cadastro que só a prefeitura faz: '
          + 'incluir a empresa no Cadastro Nacional de Contribuintes da NFS-e (CNC). Não é erro seu nem da Aura.',
        caminho: [
          `Peça ao setor de tributos (ISS) de ${pref} para incluir a empresa no Cadastro Nacional de Contribuintes da NFS-e (CNC).`,
          'Se a prefeitura passar uma Inscrição Municipal, preencha aqui.',
          'Assim que a prefeitura fizer o cadastro, emita a nota de teste de novo.',
        ],
      };
    }
    if (daPref && daPref.codigo === 'E0116') {
      return {
        status: 'rejeitado', passo: 'prefeitura', codigo: 'E0116',
        titulo: `${Pref} pede a Inscrição Municipal na nota.`,
        mensagem: 'O resto está certo. A sua cidade pede a Inscrição Municipal da empresa em toda NFS-e.',
        caminho: [
          'A Inscrição Municipal está no alvará ou no carnê do ISS. Se não tiver, peça à prefeitura.',
          'Preencha a Inscrição Municipal aqui.',
          'Emita a nota de teste de novo.',
        ],
      };
    }
    if (daPref && daPref.codigo === 'E0120') {
      return {
        status: 'rejeitado', passo: 'prefeitura', codigo: 'E0120',
        titulo: 'A Inscrição Municipal ainda não aparece no cadastro da prefeitura.',
        mensagem: 'O gov.br recebeu a Inscrição Municipal, mas a prefeitura ainda não cadastrou a empresa com ela no Cadastro Nacional de Contribuintes da NFS-e (CNC).',
        caminho: [
          `Peça a ${pref} para incluir a empresa e a Inscrição Municipal no CNC da NFS-e.`,
          'Se a sua cidade não pede Inscrição Municipal, apague o campo e emita a nota de teste de novo.',
        ],
      };
    }
    if (daPref && daPref.codigo === 'E0039') {
      // "habilitar, nunca retirar": a loja segue emitindo pela prefeitura e
      // a Aura acompanha a cidade; nada é desligado nem escondido.
      return {
        status: 'rejeitado', passo: 'prefeitura', codigo: 'E0039',
        titulo: `${Pref} ainda emite NFS-e pelo sistema próprio, não pelo Emissor Nacional.`,
        mensagem: 'O certificado e os dados da nota estão certos. Fora do MEI e do Simples Nacional, o gov.br só aceita a NFS-e '
          + 'das cidades que já usam o Emissor Nacional, e a sua ainda não usa. Não é erro seu nem da Aura.',
        caminho: [
          'Enquanto isso, continue emitindo a NFS-e no site da prefeitura, como hoje. A venda na Aura segue normal.',
          'Se a empresa é MEI ou ME/EPP do Simples Nacional, confira a Situação perante o Simples Nacional no passo Dados da nota: '
            + 'desde 01/11/2026 a NFS-e dessas empresas sai pelo Emissor Nacional em qualquer cidade.',
          'Chame o suporte Aura: a gente acompanha a sua cidade com você e avisa assim que der para emitir por aqui.',
        ],
      };
    }
    if (cods.some((c) => c.codigo === 'E0160')) {
      return {
        status: 'rejeitado', passo: 'dados_fiscais', codigo: 'E0160',
        titulo: 'A Situação perante o Simples Nacional não bate com o cadastro da Receita.',
        mensagem: 'O gov.br confere, no mês da nota, se a empresa é MEI, ME/EPP do Simples Nacional ou não optante, '
          + 'e a opção escolhida aqui é diferente do cadastro do Simples Nacional. Nenhuma nota de verdade saiu.',
        caminho: [
          'Confira com o seu contador a situação da empresa no Simples Nacional neste mês.',
          'Ajuste a Situação perante o Simples Nacional no passo Dados da nota.',
          'Emita a nota de teste de novo.',
        ],
      };
    }
    const primeiro = cods[0] || null;
    return {
      status: 'rejeitado', passo: 'teste', codigo: primeiro ? primeiro.codigo : null,
      titulo: 'O gov.br devolveu a nota de teste com um aviso.',
      mensagem: (primeiro && primeiro.descricao ? `Aviso do gov.br: ${primeiro.descricao}. ` : '')
        + 'Em caso de dúvidas, acione seu contador ou o suporte Aura.',
      caminho: [],
    };
  }
  return semResposta; // 'erro': falha nossa ou certificado recusado na conexão
}

/**
 * Emite a nota de teste: SEMPRE em produção restrita (tpAmb 2), valor
 * mínimo, descrição de teste, série SERIE_TESTE com contador próprio
 * (teste_next_dps_number) e chave de idempotência própria ("teste:...").
 * Não exige is_active nem a produção liberada — é o que vem ANTES de ligar.
 * Grava o resultado em nfse_config.ultimo_teste_*.
 * @param {{ companyId, idempotencyKey? }} p — sem chave, uma nova por chamada
 * @returns {{ resultado, nota, replay? }}
 */
async function emitirTeste(db, { companyId, idempotencyKey }, ctx = {}) {
  exigirLigado();
  const sufixo = String(idempotencyKey == null ? '' : idempotencyKey).trim() || crypto.randomUUID();
  const key = validarChave(`teste:${sufixo}`);

  const { config, company, certInfo } = await repo.carregarContexto(db, companyId);
  if (!config) {
    throw new NfseNacionalError(
      'Antes da nota de teste, confira os dados da nota: município, Situação perante o Simples Nacional, Código de Tributação Nacional e Série da DPS.',
      'CONFIG_MISSING'
    );
  }
  const av = avaliarPassos({ config, company, certInfo, now: agora(ctx) });
  const faltam = PASSOS_DO_TESTE.filter((k) => av.passos[k].estado !== 'ok');
  if (faltam.length) {
    throw new NfseNacionalError(
      'A nota de teste libera quando estes passos estiverem prontos: ' + faltam.map((k) => av.passos[k].motivo).join(' '),
      'TESTE_TRAVADO',
      faltam
    );
  }
  const ep = getEndpoints('producao_restrita');
  const env = { config, company, ep };

  let r;
  try {
    const existente = await repo.buscarPorChave(db, companyId, key);
    if (existente && (FINAIS.has(existente.status) || temDpsNumeroJaUsado(existente))) {
      r = { nota: existente, replay: true };
    } else {
      if (breaker.isOpen(companyId)) {
        throw new NfseNacionalError('O Sistema Nacional NFS-e não respondeu nas últimas tentativas.', 'NACIONAL_INDISPONIVEL');
      }
      if (existente) {
        r = await retomar(db, existente, env, ctx);
      } else {
        // Teste sem valor fiscal: sem o percentual do Simples ainda (ele é
        // pedido no último passo), vai 0,00; não optante vai com tributos 0.
        const { opSimpNac } = resolverRegime(config, company);
        const cfgTeste = { ...config, p_tot_trib_sn: config.p_tot_trib_sn != null ? config.p_tot_trib_sn : 0 };
        const nota = { ...NOTA_TESTE, ...(opSimpNac === 1 ? { tot_trib: { fed: 0, est: 0, mun: 0 } } : {}) };
        const entrada = montarEntrada({ nota, config: cfgTeste, company, tpAmb: ep.tpAmb, dhEmi: comMargem(ctx) });
        const erros = validarEntrada(entrada, { semNumero: true });
        if (erros.length) throw new NfseNacionalError('Algum dado da nota não passou na conferência: ' + erros.join(' '), 'INVALID_INPUT', erros);
        const reserva = await repo.reservar(db, {
          companyId, key, fp: fingerprint(nota), entrada, nota, ambiente: ep.ambiente, serieTeste: SERIE_TESTE,
        });
        if (reserva.semConfig) throw new NfseNacionalError('NFS-e não configurada nesta empresa.', 'CONFIG_MISSING');
        if (reserva.corrida) {
          const outra = await repo.buscarPorChave(db, companyId, key);
          r = { nota: outra, replay: true, aguardando: !(outra && FINAIS.has(outra.status)) };
        } else {
          r = await montarETransmitir(db, reserva.row, entrada, env, ctx);
        }
      }
    }
  } catch (err) {
    if (!(err instanceof NfseNacionalError)) throw err;
    const resultado = traduzirResultadoTeste({ erro: err, company });
    await repo.gravarResultadoTeste(db, companyId, { status: resultado.status, codigo: resultado.codigo, mensagem: resultado.titulo, nfseId: null });
    return { resultado, nota: null };
  }
  const resultado = traduzirResultadoTeste({ nota: r.nota, aguardando: r.aguardando, company });
  await repo.gravarResultadoTeste(db, companyId, {
    // 'aviso' grava 'rejeitado' (a resposta do gov.br): o passo "teste" relê
    // os error_codes da nota e decide pela lista ERROS_SO_DO_AMBIENTE_DE_TESTES.
    status: resultado.status === 'aviso' ? 'rejeitado' : resultado.status,
    codigo: resultado.codigo, mensagem: resultado.titulo, nfseId: r.nota && r.nota.id,
  });
  return { resultado, nota: r.nota, replay: !!r.replay };
}

/**
 * Pode ligar a NFS-e (is_active) com esta config final? Exige os passos
 * obrigatórios prontos, a nota de teste aceita em produção restrita e, no
 * Simples (ME/EPP), o percentual de tributos e a resposta sobre a retenção.
 * O teste rejeitado só com erros do ambiente de testes (E0312) conta como
 * aceito: os error_codes vêm da nota de teste, pelo repo.
 * A trava da produção (NFSE_NACIONAL_PRODUCAO) é conferida pela rota.
 * @returns {{ ok: boolean, motivos: string[], passos }}
 */
async function avaliarLigar(db, companyId, configFinal) {
  const { config, company, certInfo } = await repo.carregarContexto(db, companyId);
  // a config final vem do SELECT da rota, sem os error_codes da nota de teste
  const cfg = { ...configFinal };
  if (cfg.ultimo_teste_error_codes === undefined && config
      && String(config.ultimo_teste_nfse_id || '') === String(cfg.ultimo_teste_nfse_id || '')) {
    cfg.ultimo_teste_error_codes = config.ultimo_teste_error_codes;
  }
  const av = avaliarPassos({ config: cfg, company, certInfo, producaoLiberada: true });
  const motivos = PASSOS_DO_TESTE.filter((k) => av.passos[k].estado !== 'ok').map((k) => av.passos[k].motivo);
  if (av.passos.teste.estado !== 'ok') {
    motivos.push('Antes de ligar, emita a nota de teste: ela confere, sem valor fiscal, que o gov.br aceita as suas notas.');
  }
  motivos.push(...faltasParaLigar(cfg, company));
  return { ok: motivos.length === 0, motivos, passos: av.passos };
}

// 23/11/2026 (lojas da Bahia): a sugestão do município e da situação no
// Simples não depende mais de companies.ibge_code — ver ./municipio.js.
// Prazo total da resolução na abertura da tela; o que não chegar a tempo
// segue em segundo plano e enche o cache para a próxima abertura.
const PRAZO_SUGESTAO_MS = 6000;

function depsPadraoDoMunicipio() {
  // carregado só aqui: o lookup da Receita puxa https e o Redis opcional
  const { lookupCNPJ } = require('../cnpj');
  return { lookupReceita: (cnpj) => lookupCNPJ(cnpj, null) };
}

/**
 * Sugestão da tela com o município (IBGE) e a situação no Simples
 * resolvidos. Só consulta fora (IBGE, ViaCEP, Receita) enquanto a loja
 * ainda está montando a NFS-e (dados da nota ou nota de teste pendentes);
 * nunca lança.
 */
async function sugestaoResolvida({ config, company, apt, deps }) {
  const base = sugestaoDaEmpresa(company);
  const passos = (apt && apt.passos) || {};
  const montando = !passos.dados_fiscais || passos.dados_fiscais.estado !== 'ok'
    || !passos.teste || passos.teste.estado !== 'ok';
  if (!company || !montando) return base;
  let timer = null;
  try {
    const d = deps || depsPadraoDoMunicipio();
    const resolucao = await Promise.race([
      municipio.resolverMunicipioERegime(company, d),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), d.prazoMs || PRAZO_SUGESTAO_MS); }),
    ]);
    return resolucao ? municipio.completarSugestao(base, resolucao, company, config) : base;
  } catch (e) {
    console.warn('[nfse nacional] sugestão do município falhou:', e && e.message);
    return base;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Situação da configuração (sem segredo) para a tela/GET /config.
 * ctx.municipioDeps: dependências da resolução do município (testes).
 */
async function situacaoConfig(db, companyId, ctx = {}) {
  const { config, company, certInfo } = await repo.carregarContexto(db, companyId);
  const apt = avaliarAptidao({ config, company, certInfo, producaoLiberada: producaoHabilitada() });
  return {
    ...apt,
    ligado: nacionalHabilitado(),
    ambiente: getEndpoints(config && config.ambiente).ambiente,
    certificado: certInfo ? { subject_cn: certInfo.subject_cn, not_after: certInfo.not_after } : null,
    sugestao: await sugestaoResolvida({ config, company, apt, deps: ctx.municipioDeps }),
    serie_teste: SERIE_TESTE,
  };
}

// ── bancada da NFS-e (scripts/nfse102-bancada.js) ──────────
//
// Ferramenta da equipe, rodada no servidor: notas de TESTE na produção
// restrita (sem valor fiscal) para conferir o leiaute 1.02 caso a caso.

/**
 * Chave das notas da bancada. Começa com "teste:" de propósito: ehTeste()
 * vale para elas, então um conflito de série/número (DPS_NUMERO_JA_USADO)
 * nunca trava a numeração de verdade da loja, e emitir() recusa a chave.
 */
const PREFIXO_BANCADA = 'teste:bancada-';

/**
 * Entrada da DPS de uma nota da bancada, SEM gravar nada: o mesmo
 * montarEntrada da emissão, sempre em produção restrita (tpAmb 2), com o
 * leiaute forçado (padrão 1.02) e, como na nota de teste, pTotTribSN 0,00
 * quando a loja ainda não tem o percentual. `ajustarEntrada` (opcional)
 * mexe só no campo do caso, sobre a entrada já montada pelo fluxo.
 */
function montarEntradaDaBancada({ nota, config, company, dhEmi, leiaute = LEIAUTE_102, forcarIbscbs = true, ajustarEntrada = null }) {
  const ep = exigirProducaoRestrita(getEndpoints('producao_restrita'));
  const cfg = { ...config, p_tot_trib_sn: config.p_tot_trib_sn != null ? config.p_tot_trib_sn : 0 };
  const entrada = montarEntrada({ nota, config: cfg, company, tpAmb: ep.tpAmb, dhEmi, leiaute, forcarIbscbs });
  return typeof ajustarEntrada === 'function' ? ajustarEntrada(entrada) : entrada;
}

/**
 * Emite UMA nota da bancada. É o caminho da nota de teste (emitirTeste):
 * repo.reservar com SERIE_TESTE e o contador próprio teste_next_dps_number
 * (a numeração de verdade da loja não anda), montarETransmitir e a mesma
 * gravação na tabela nfse (source_type 'teste'). Diferenças:
 *   - NÃO grava nfse_config.ultimo_teste_*: o passo "teste" da tela da loja
 *     fica como está;
 *   - não confere os passos da tela; a validação da entrada é a de sempre,
 *     antes de gastar número;
 *   - endereço SEMPRE da produção restrita (exigirProducaoRestrita), sem
 *     olhar nfse_config.ambiente;
 *   - nota, leiaute forçado e ajustes do caso vêm de quem chama.
 * Cada chamada usa uma chave nova: a bancada nunca retoma nota.
 * @returns {{ nota, aguardando? }}
 */
async function emitirNaBancada(db, {
  companyId, idempotencyKey, nota = {}, leiaute = LEIAUTE_102, forcarIbscbs = true, ajustarEntrada = null, ajustarXml = null,
}, ctx = {}) {
  exigirLigado();
  const key = validarChave(`${PREFIXO_BANCADA}${idempotencyKey}`);
  const ep = exigirProducaoRestrita(getEndpoints('producao_restrita'));
  const { config, company } = await repo.carregarContexto(db, companyId);
  if (!config) throw new NfseNacionalError('NFS-e não configurada nesta empresa.', 'CONFIG_MISSING');
  if (await repo.buscarPorChave(db, companyId, key)) {
    throw new NfseNacionalError('Esta chave da bancada já foi usada. Cada execução usa chaves novas.', 'IDEMPOTENCY_KEY');
  }
  if (breaker.isOpen(companyId)) {
    throw new NfseNacionalError('O Sistema Nacional NFS-e não respondeu nas últimas tentativas.', 'NACIONAL_INDISPONIVEL');
  }
  const notaTeste = { ...nota, source_type: 'teste' };
  const entrada = montarEntradaDaBancada({
    nota: notaTeste, config, company, dhEmi: comMargem(ctx), leiaute, forcarIbscbs, ajustarEntrada,
  });
  const erros = validarEntrada(entrada, { semNumero: true, tecnico: true }); // bancada: só a equipe
  if (erros.length) throw new NfseNacionalError('Dados da nota inválidos: ' + erros.join(' '), 'INVALID_INPUT', erros);
  const reserva = await repo.reservar(db, {
    companyId, key, fp: fingerprint(notaTeste), entrada, nota: notaTeste, ambiente: ep.ambiente, serieTeste: SERIE_TESTE,
  });
  if (reserva.semConfig) throw new NfseNacionalError('NFS-e não configurada nesta empresa.', 'CONFIG_MISSING');
  if (reserva.corrida) throw new NfseNacionalError('Esta chave da bancada já foi usada.', 'IDEMPOTENCY_KEY');
  return montarETransmitir(db, reserva.row, entrada, { config, company, ep }, ctx, { ajustarXml });
}

/**
 * Cancela uma nota DA BANCADA (chave PREFIXO_BANCADA, produção restrita),
 * com o pedido de evento no leiaute forçado. Qualquer outra nota: recusa.
 */
async function cancelarNaBancada(db, { companyId, nfseId, xMotivo, leiaute = LEIAUTE_102 }, ctx = {}) {
  exigirLigado();
  const row = await repo.buscarPorId(db, companyId, nfseId);
  if (!row || !String(row.idempotency_key || '').startsWith(PREFIXO_BANCADA)) {
    throw new NfseNacionalError('A bancada só cancela as notas que ela mesma emitiu.', 'ESTADO_INVALIDO');
  }
  exigirProducaoRestrita(getEndpoints(row.ambiente));
  return cancelar(db, { companyId, nfseId, cMotivo: 9, xMotivo, leiaute }, ctx);
}

/**
 * O certificado A1 da empresa abre, está no prazo e é do CNPJ dela? Só o
 * resultado; nada do certificado sai daqui.
 */
async function conferirCertificado(db, companyId, cnpj) {
  try {
    await abrirCertificado(db, companyId, cnpj);
    return { ok: true };
  } catch (err) {
    return { ok: false, mensagem: err.message };
  }
}

module.exports = {
  emitir, cancelar, consultar, danfse, situacaoConfig, emitirTeste, traduzirResultadoTeste, avaliarLigar,
  montarEntrada, fingerprint, podeServirNota, conferirNotaGravada,
  emitirNaBancada, cancelarNaBancada, montarEntradaDaBancada, conferirCertificado, PREFIXO_BANCADA,
  _breaker: breaker,
  _textoErros: textoErros,
  MARGEM_RELOGIO_MS,
};
