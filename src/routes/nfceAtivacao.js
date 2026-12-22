// ============================================================
// AURA. — A loja liga a própria NFC-e (F1-8, 20/12/2026)
// Montada em /companies/:id/nfce/ativacao (routes/private.js), ANTES de /nfce.
// Contrato: docs/CONTRACT_NFCE_ATIVACAO.md. A conta do que está pronto vive em
// services/nfceProntidao.js; aqui ficam a gravação, o teste e a ligação.
//
// Garantias:
//   - a nota só liga por POST /ligar (ou pela equipe, em /admin/aura-notas), e
//     só com o último teste certo, de até 15 min e da MESMA configuração;
//   - o CSC é cifrado ao gravar e nunca volta: nem em resposta, nem em log,
//     nem em auditoria;
//   - só o dono da empresa (ou a equipe da Aura) grava, testa, liga ou pede;
//   - o próximo número só anda para a frente;
//   - loja que já emite não é desligada, nem muda de ambiente ou de numeração
//     por aqui; a que a equipe desligou só volta pela equipe.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const redis = require('../config/redis');
const { logAuditAction, contextoDaRequisicao } = require('../middleware/auditLog');
const p = require('../services/nfceProntidao');
const sefazSp = require('../services/sefazSp');
const certStore = require('../services/sefazSp/certStore');
const { openPfx } = require('../services/sefazSp/pfx');
const { extrairCnpjDoCertificado, cnpjConfere, soDigitos } = require('../services/sefazSp/certCnpj');
const { validateCscId, validateCscToken } = require('../services/auraNotas/gestao');
const { encryptString, hasMasterKey } = require('../utils/secretCrypto');
const { cnpjRequiredBody } = require('../services/documentoEmpresa');
const { lookupDadosFiscais } = require('../services/cnpj');
const { ibgePeloCep } = require('../services/ibgePeloCep');
const { ibgePeloNome } = require('../services/nfseNacional/municipio');

// Mesma regra do certificado (routes/fiscalCertificate.js): nota fiscal é
// responsabilidade de quem é dono da empresa. A equipe passa, para suporte.
const ehDonoOuEquipe = (req, ownerId) => !!req.user
  && (req.user.is_staff === true || req.user.role === 'admin' || (!!ownerId && String(ownerId) === String(req.user.id)));

async function podeGravar(req, res, next) {
  try {
    const { rows } = await db.query('SELECT owner_id FROM companies WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Não encontramos esta empresa.', code: 'EMPRESA_NAO_ENCONTRADA' });
    if (!ehDonoOuEquipe(req, rows[0].owner_id)) {
      return res.status(403).json({ error: 'Só o dono da empresa pode ligar a nota fiscal. Peça para ele abrir esta tela.', code: 'APENAS_DONO' });
    }
    return next();
  } catch (err) {
    return responderErro(res, err, 'permissão');
  }
}

// A prontidão + se quem pediu pode mexer (a tela esconde os botões).
async function prontidaoPara(req) {
  const ctx = await p.carregar(req.params.id);
  return ctx ? { ...p.calcular(ctx), pode_configurar: ehDonoOuEquipe(req, ctx.empresa.owner_id) } : null;
}

const TESTES_POR_JANELA = 8;
const JANELA_MS = 10 * 60 * 1000;
const TEMPO_DO_TESTE_MS = 35000;
const SERIE_MAX = 889; // 890 em diante é reservada pela Sefaz
const NUMERO_MAX = 999999999;

class Recusa extends Error {
  constructor(status, code, error, extra) {
    super(error);
    this.status = status;
    this.corpo = { error, code, ...(extra || {}) };
  }
}
const campoInvalido = (campo, error) => new Recusa(422, 'DADOS_INVALIDOS', error, { campo });

function responderErro(res, err, onde) {
  if (err instanceof Recusa) return res.status(err.status).json(err.corpo);
  if (err && (err.code === 'ATIVACAO_INDISPONIVEL' || err.code === '42P01')) {
    return res.status(503).json({ error: 'Esta parte ainda não abriu por aqui. Tente de novo em alguns minutos.', code: 'ATIVACAO_INDISPONIVEL' });
  }
  if (err && err.code === 'P0001' && err.message === 'SERIE_DE_APARELHO') {
    return res.status(409).json({
      error: 'Esta série já é de um computador do seu Caixa. Escolha outra, e os números não se encontram.',
      code: 'SERIE_DE_APARELHO', campo: 'serie',
    });
  }
  // Só o código do erro: a mensagem poderia trazer parâmetro da consulta.
  console.error(`[nfce-ativacao] ${onde}:`, (err && err.code) || (err && err.name) || 'erro');
  return res.status(500).json({ error: 'Não deu certo agora. Tente de novo em alguns minutos.', code: 'ERRO_INTERNO' });
}

// ── uma transação por gravação ──────────────────────────────
async function emTransacao(fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* conexão caiu */ }
    throw e;
  } finally {
    client.release();
  }
}

async function carregarParaGravar(companyId, runner, opts) {
  const ctx = await p.carregar(companyId, runner, opts);
  if (!ctx) throw new Recusa(404, 'EMPRESA_NAO_ENCONTRADA', 'Não encontramos esta empresa.');
  if (soDigitos(ctx.empresa.cnpj).length !== 14) {
    const corpo = cnpjRequiredBody();
    throw new Recusa(400, corpo.code, corpo.error);
  }
  return ctx;
}

const estaAtiva = (ctx) => !!ctx.config && ctx.config.is_active === true;

// Grava só as colunas informadas em nfce_ativacao (a linha nasce aqui). Os
// nomes vêm sempre deste arquivo, nunca do corpo do pedido.
async function marcar(runner, companyId, campos) {
  const nomes = Object.keys(campos);
  await runner.query(
    `INSERT INTO nfce_ativacao (company_id, ${nomes.join(', ')})
     VALUES ($1, ${nomes.map((_, i) => `$${i + 2}`).join(', ')})
     ON CONFLICT (company_id) DO UPDATE SET ${nomes.map((n) => `${n} = EXCLUDED.${n}`).join(', ')}, updated_at = now()`,
    [companyId, ...nomes.map((n) => campos[n])]);
}

// Tudo o que vem antes do teste (o próprio teste fica de fora).
const itensPendentes = (pr) => pr.itens.filter((i) => !i.pronto && i.chave !== 'teste').map((i) => i.chave);

const recusaDaEquipe = (pr) => new Recusa(409, 'CAMINHO_DA_EQUIPE',
  `Para ${pr.caminho_motivo === 'estado' ? pr.empresa.estado : 'a sua empresa'}, quem liga a emissão é a equipe Aura. Toque em “Pedir ativação”.`);

// ── GET / ───────────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const pr = await prontidaoPara(req);
    if (!pr) return res.status(404).json({ error: 'Não encontramos esta empresa.', code: 'EMPRESA_NAO_ENCONTRADA' });
    res.json(pr);
  } catch (err) {
    responderErro(res, err, 'GET /');
  }
});

// ── GET /dados-do-cnpj — sugestão para a loja conferir. Não grava. ──
const _consultas = new Map(); // cnpj → { dados, ate }
async function consultarCnpj(cnpj) {
  const hit = _consultas.get(cnpj);
  if (hit && hit.ate > Date.now()) return hit.dados;
  try {
    const dados = await lookupDadosFiscais(cnpj, redis);
    if (_consultas.size > 500) _consultas.clear();
    _consultas.set(cnpj, { dados, ate: Date.now() + JANELA_MS });
    return dados;
  } catch (_) {
    return null; // sem consulta, a loja preenche
  }
}

router.get('/dados-do-cnpj', async (req, res) => {
  try {
    const ctx = await carregarParaGravar(req.params.id, db);
    const atual = p.calcular(ctx).dados;
    const rf = await consultarCnpj(soDigitos(ctx.empresa.cnpj));
    const uf = atual.uf || (rf && p.normalizarUf(rf.address_state)) || null;

    // Endereço: o que já está na Aura, se completo; senão o da consulta
    // inteiro (nunca metade de um e metade do outro).
    const completo = atual.cep && atual.rua && atual.numero && atual.bairro && atual.cidade && atual.uf;
    const doCnpj = rf && rf.address_street && p.normalizarUf(rf.address_state) === uf;
    let dados = { ...atual, uf };
    let origemEnd = completo ? 'cadastro' : null;
    if (!completo && doCnpj) {
      dados = {
        ...dados,
        cep: soDigitos(rf.address_zip) || null, rua: rf.address_street, numero: rf.address_number || null,
        complemento: rf.address_complement || null, bairro: rf.address_district || null,
        cidade: rf.address_city || null, ibge: rf.ibge || null,
      };
      origemEnd = 'cnpj';
    } else if (!dados.ibge && doCnpj && rf.ibge && soDigitos(rf.address_zip) === dados.cep) {
      dados.ibge = rf.ibge;
    }

    let origemIe = dados.ie ? 'cadastro' : null;
    let ieInativa = false;
    if (!dados.ie && rf && Array.isArray(rf.inscricoes)) {
      const doEstado = rf.inscricoes.filter((i) => i.uf === uf && p.validarIe(i.numero, uf).ok);
      const ativa = doEstado.find((i) => i.ativa);
      if (ativa) {
        dados.ie = p.validarIe(ativa.numero, uf).valor;
        origemIe = 'cnpj';
      } else {
        ieInativa = doEstado.length > 0;
      }
    }
    res.json({ dados, origem: { ie: origemIe, endereco: origemEnd }, consulta: rf ? 'ok' : 'falhou', ie_inativa: ieInativa,
      regime_diverge: p.regimeDiverge(ctx.empresa.tax_regime, rf) });
  } catch (err) {
    responderErro(res, err, 'GET /dados-do-cnpj');
  }
});

// ── PUT /dados — passo 1 ────────────────────────────────────
const texto = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

async function lerDados(b, antes) {
  if (b.confirmado !== true) throw campoInvalido('confirmado', 'Marque que conferiu os dados para seguir.');
  const cep = soDigitos(b.cep);
  if (cep.length !== 8) throw campoInvalido('cep', 'O CEP tem 8 números. Confira e tente de novo.');
  const rua = texto(b.rua, 200);
  const numero = texto(b.numero, 20);
  const bairro = texto(b.bairro, 100);
  let cidade = texto(b.cidade, 100);
  if (!rua) throw campoInvalido('rua', 'Falta o nome da rua.');
  if (!numero) throw campoInvalido('numero', 'Falta o número. Se não tiver, escreva S/N.');
  if (!bairro) throw campoInvalido('bairro', 'Falta o bairro.');

  // Município e código do IBGE: quem diz é o CEP; sem resposta, o nome da
  // cidade. O estado é o do cadastro; só entra pelo CEP se não houver.
  const via = await ibgePeloCep(cep).catch(() => null);
  const ufDoCep = via && p.normalizarUf(via.uf);
  const uf = p.ufDaEmpresa(antes) || ufDoCep || p.normalizarUf(b.uf);
  if (!uf) throw campoInvalido('cep', 'Não encontramos o estado por este CEP. Confira e tente de novo.');
  if (ufDoCep && ufDoCep !== uf) {
    throw campoInvalido('cep', `Este CEP é de outro estado, e a sua empresa está cadastrada em ${p.ESTADOS[uf]}. Confira o CEP. Se a empresa mudou de estado, fale com o seu contador ou com o suporte Aura.`);
  }
  if (via && via.municipio) cidade = via.municipio;
  if (!cidade) throw campoInvalido('cidade', 'Falta a cidade.');

  const ie = p.validarIe(b.ie, uf);
  if (!ie.ok) {
    throw campoInvalido('ie', ie.motivo === 'falta_ie'
      ? 'Falta a inscrição estadual. “Isento” e só zeros não valem para a nota fiscal.'
      : ie.tamanho ? `A inscrição estadual de ${p.ESTADOS[uf]} tem ${ie.tamanho.join(' ou ')} números. Confira e tente de novo.`
        : 'A inscrição estadual tem só números. Confira e tente de novo.');
  }

  const e = antes.empresa;
  let ibge = (via && via.ibge) || await ibgePeloNome(cidade, uf).catch(() => null);
  if (!ibge && /^\d{7}$/.test(soDigitos(e.ibge_code)) && soDigitos(e.address_zip) === cep) ibge = soDigitos(e.ibge_code);
  if (!ibge) throw new Recusa(503, 'CEP_INDISPONIVEL', 'Não conseguimos conferir o CEP agora. Tente de novo em alguns minutos.');

  return { ie: ie.valor, cep, rua, numero, complemento: texto(b.complemento, 100) || null, bairro, cidade, uf, ibge };
}

async function gravarEmpresa(client, cid, d) {
  // ibge_code e address_complement não existem em toda base.
  const { rows } = await client.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'companies' AND column_name IN ('ibge_code', 'address_complement')`);
  const existe = new Set(rows.map((r) => r.column_name));
  const campos = {
    inscricao_estadual: d.ie, address_zip: d.cep, address_street: d.rua, address_number: d.numero,
    address_district: d.bairro, address_city: d.cidade, address_state: d.uf,
  };
  if (existe.has('ibge_code')) campos.ibge_code = d.ibge;
  if (existe.has('address_complement')) campos.address_complement = d.complemento;
  const nomes = Object.keys(campos);
  await client.query(
    `UPDATE companies SET ${nomes.map((n, i) => `${n} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`,
    [cid, ...nomes.map((n) => campos[n])]);
}

router.put('/dados', podeGravar, async (req, res) => {
  const cid = req.params.id;
  try {
    const dados = await lerDados(req.body || {}, await carregarParaGravar(cid, db));
    await emTransacao(async (client) => {
      const ctx = await carregarParaGravar(cid, client, { trava: true });
      await gravarEmpresa(client, cid, dados);
      // Nasce desligada e em homologação (padrão da tabela): quem liga é /ligar.
      await client.query(
        `INSERT INTO nfce_config (company_id, uf, inscricao_estadual, is_active) VALUES ($1, $2, $3, false)
         ON CONFLICT (company_id) DO UPDATE SET uf = EXCLUDED.uf, inscricao_estadual = EXCLUDED.inscricao_estadual, updated_at = now()`,
        [cid, dados.uf, dados.ie]);
      const agora = new Date();
      await marcar(client, cid, {
        dados_confirmados_em: agora, dados_confirmados_por: req.user.id,
        ...(estaAtiva(ctx) ? { mudou_em: agora } : {}),
      });
    });
    logAuditAction(req.user.id, cid, 'nfce.dados_confirmados', 'Dados da empresa conferidos para o cupom fiscal', { uf: dados.uf }, contextoDaRequisicao(req));
    res.json(await prontidaoPara(req));
  } catch (err) {
    responderErro(res, err, 'PUT /dados');
  }
});

// ── PUT /csc — passo 2 ──────────────────────────────────────
function lerCsc(b) {
  const idR = validateCscId(b.csc_id);
  if (!idR.ok) throw campoInvalido('csc_id', 'O identificador tem só números, até 6 dígitos.');
  const tokR = validateCscToken(b.csc_token);
  if (!tokR.ok) {
    throw campoInvalido('csc_token', String(b.csc_token || '').trim().length < 16
      ? 'Esse código parece curto. Copie e cole de novo do portal da Sefaz.'
      : 'Esse código tem algo que o da Sefaz não usa. Copie e cole de novo, sem espaços.');
  }
  if (!hasMasterKey()) {
    console.error('[nfce-ativacao] PUT /csc: CERT_MASTER_KEY ausente');
    throw new Recusa(503, 'GUARDA_INDISPONIVEL', 'Não conseguimos guardar o código com segurança agora. Tente de novo em alguns minutos.');
  }
  return { id: idR.value, cifrado: encryptString(tokR.value) };
}

router.put('/csc', podeGravar, async (req, res) => {
  const cid = req.params.id;
  const b = req.body || {};
  const temLiberacao = typeof b.producao_liberada === 'boolean';
  const soLiberacao = temLiberacao && b.csc_id === undefined && b.csc_token === undefined;
  try {
    const csc = soLiberacao ? null : lerCsc(b);
    await emTransacao(async (client) => {
      const ctx = await carregarParaGravar(cid, client, { trava: true });
      if (!ctx.config) throw new Recusa(409, 'ITENS_PENDENTES', 'Confira primeiro os dados da empresa.', { itens: ['ie', 'endereco'] });
      const agora = new Date();
      const campos = {};
      if (csc) {
        await client.query(
          'UPDATE nfce_config SET csc_id = $2, csc_token_enc = $3, csc_token = NULL, updated_at = now() WHERE company_id = $1',
          [cid, csc.id, csc.cifrado]);
        campos.csc_salvo_em = agora;
        if (estaAtiva(ctx)) campos.mudou_em = agora;
      }
      if (temLiberacao) campos.producao_liberada_em = b.producao_liberada ? agora : null;
      await marcar(client, cid, campos);
    });
    if (csc) {
      logAuditAction(req.user.id, cid, 'nfce.csc_salvo', 'CSC do cupom fiscal salvo pela loja', { csc_id: csc.id, csc_token: 'trocado' }, contextoDaRequisicao(req));
    }
    res.json(await prontidaoPara(req));
  } catch (err) {
    responderErro(res, err, 'PUT /csc');
  }
});

// ── PUT /numeracao — passo 3 ────────────────────────────────
function lerNumeracao(b) {
  const serie = () => {
    const s = String(b.serie == null ? '' : b.serie).trim();
    const n = /^\d{1,3}$/.test(s) ? Number(s) : 0;
    if (n < 1 || n > SERIE_MAX) throw campoInvalido('serie', `A série é um número de 1 a ${SERIE_MAX}.`);
    return n;
  };
  if (b.modo === 'nova') return { modo: 'nova', serie: 2, proximo: 1 };
  if (b.modo === 'serie_propria') return { modo: 'serie_propria', serie: serie(), proximo: 1 };
  if (b.modo === 'continua') {
    const s = serie();
    const ultimo = String(b.ultimo_numero == null ? '' : b.ultimo_numero).replace(/[.\s]/g, '');
    if (!/^\d{1,9}$/.test(ultimo) || Number(ultimo) >= NUMERO_MAX) throw campoInvalido('ultimo_numero', 'Falta o número da última nota fiscal.');
    return { modo: 'continua', serie: s, proximo: Number(ultimo) + 1 };
  }
  throw campoInvalido('modo', 'Escolha uma das opções para a gente saber de onde continuar.');
}

// O piso: o maior número que a Aura já usou nesta série e, se a nota já foi
// ligada alguma vez, o contador atual.
async function pisoDaSerie(client, cid, ctx, serie) {
  const { rows } = await client.query(
    "SELECT COALESCE(MAX(numero), 0)::int AS maior FROM nfce_emissions WHERE company_id = $1 AND tipo = 'nfce' AND serie = $2",
    [cid, serie]);
  const piso = Number(rows[0].maior) + 1;
  const jaLigou = !!(ctx.ativacao && ctx.ativacao.ativada_em);
  if (!jaLigou || Number(ctx.config.serie_sefaz_sp) !== serie) return piso;
  return Math.max(piso, Number(ctx.config.next_number_sefaz_sp || 1));
}

router.put('/numeracao', podeGravar, async (req, res) => {
  const cid = req.params.id;
  try {
    const n = lerNumeracao(req.body || {});
    await emTransacao(async (client) => {
      const ctx = await carregarParaGravar(cid, client, { trava: true });
      if (!ctx.config) throw new Recusa(409, 'ITENS_PENDENTES', 'Confira primeiro os dados da empresa.', { itens: ['ie', 'endereco'] });
      if (estaAtiva(ctx)) {
        throw new Recusa(409, 'NUMERACAO_EM_USO', 'As suas notas já saem com esta numeração. Para mudar a série ou o número, fale com o suporte Aura.');
      }
      const piso = await pisoDaSerie(client, cid, ctx, n.serie);
      if (n.proximo < piso && n.modo === 'continua') {
        throw new Recusa(409, 'NUMERO_NAO_VOLTA',
          `A Aura já usou números desta série. O próximo é o ${piso.toLocaleString('pt-BR')}, e ele só anda para a frente.`,
          { campo: 'ultimo_numero', proximo_numero: piso });
      }
      n.proximo = Math.max(n.proximo, piso);
      await client.query(
        'UPDATE nfce_config SET serie_sefaz_sp = $2, next_number_sefaz_sp = $3, updated_at = now() WHERE company_id = $1',
        [cid, n.serie, n.proximo]);
      await marcar(client, cid, { numeracao_modo: n.modo, numeracao_confirmada_em: new Date() });
    });
    logAuditAction(req.user.id, cid, 'nfce.numeracao_definida', `Numeração do cupom fiscal: série ${n.serie}, próximo número ${n.proximo}`,
      { modo: n.modo, serie: n.serie, proximo_numero: n.proximo }, contextoDaRequisicao(req));
    res.json(await prontidaoPara(req));
  } catch (err) {
    responderErro(res, err, 'PUT /numeracao');
  }
});

// ── POST /testar — passo 4 ──────────────────────────────────
const _testes = new Map(); // companyId → [instantes]
function freioDoTeste(companyId) {
  const agora = Date.now();
  const recentes = (_testes.get(companyId) || []).filter((t) => agora - t < JANELA_MS);
  if (recentes.length >= TESTES_POR_JANELA) {
    throw new Recusa(429, 'MUITAS_TENTATIVAS', 'Foram muitos testes seguidos. Espere alguns minutos e teste de novo.',
      { espera_s: Math.ceil((recentes[0] + JANELA_MS - agora) / 1000) });
  }
  if (_testes.size > 2000) _testes.clear();
  _testes.set(companyId, [...recentes, agora]);
}

function comPrazo(promessa, ms) {
  let timer;
  const prazo = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('tempo esgotado')), ms); });
  return Promise.race([promessa, prazo]).finally(() => clearTimeout(timer));
}

// O status do serviço prova o certificado e a conexão. NÃO prova o CSC nem a
// inscrição estadual: esses só se provam na primeira nota (REJEICOES_* em
// services/nfceProntidao.js).
async function perguntarASefaz(companyId, ctx) {
  let cnpjDoCert = null;
  try {
    const { pfx, password } = await certStore.loadCertificate(db, companyId);
    const lido = extrairCnpjDoCertificado(openPfx(pfx, password));
    cnpjDoCert = lido && lido.cnpj;
  } catch (e) {
    return /expirado/i.test((e && e.message) || '')
      ? { ok: false, motivo: 'certificado_vencido', detalhe: 'Validação antes da Sefaz: certificado fora da validade.' }
      : { ok: false, motivo: 'certificado', detalhe: 'Validação antes da Sefaz: não conseguimos abrir o certificado.' };
  }
  if (!cnpjConfere(cnpjDoCert, ctx.empresa.cnpj, true)) {
    return {
      ok: false, motivo: 'certificado_outra_empresa', cnpj_do_certificado: cnpjDoCert || null,
      detalhe: 'Validação antes da Sefaz: raiz do CNPJ do certificado diferente da raiz da empresa.',
    };
  }
  try {
    // Sempre a Sefaz de produção: é nela que a loja vai emitir. O ambiente
    // gravado só muda em /ligar.
    const config = { ...ctx.config, ambiente: 'producao', uf: p.ufDaEmpresa(ctx) };
    const r = await comPrazo(sefazSp.statusServico({ config, db, companyId }), TEMPO_DO_TESTE_MS);
    const ok = r.online === true || String(r.cStat) === '107';
    const frase = r.xMotivo ? ` (${String(r.xMotivo).slice(0, 160)})` : '';
    return { ok, motivo: ok ? null : 'sefaz', detalhe: `Resposta da Sefaz: ${r.cStat || 'sem código'}${frase}` };
  } catch (e) {
    const tempo = /tempo esgotado|timeout/i.test((e && e.message) || '');
    return { ok: false, motivo: 'sefaz', detalhe: tempo ? 'A Sefaz não respondeu a tempo.' : 'Não conseguimos falar com a Sefaz.' };
  }
}

router.post('/testar', podeGravar, async (req, res) => {
  const cid = req.params.id;
  const inicio = Date.now();
  try {
    const ctx = await carregarParaGravar(cid, db);
    const pr = p.calcular(ctx);
    if (pr.caminho === 'equipe') throw recusaDaEquipe(pr);
    const faltam = itensPendentes(pr);
    if (faltam.length) throw new Recusa(409, 'ITENS_PENDENTES', 'Antes do teste, complete os itens que faltam.', { itens: faltam });
    freioDoTeste(cid);

    // O hash é do que foi lido ANTES de perguntar: se algo mudar no meio, o
    // teste não vale para a configuração nova.
    const hash = p.hashDaConfig(ctx);
    const r = await perguntarASefaz(cid, ctx);
    await db.query(
      `INSERT INTO nfce_ativacao (company_id, teste_em, teste_ok, teste_hash, teste_numero, teste_motivo, teste_codigo)
       VALUES ($1, clock_timestamp(), $2, $3, $4, $5, $6)
       ON CONFLICT (company_id) DO UPDATE SET teste_em = EXCLUDED.teste_em, teste_ok = EXCLUDED.teste_ok,
         teste_hash = EXCLUDED.teste_hash, teste_numero = EXCLUDED.teste_numero,
         teste_motivo = EXCLUDED.teste_motivo, teste_codigo = EXCLUDED.teste_codigo, updated_at = now()`,
      [cid, r.ok, hash, ctx.config.next_number_sefaz_sp, r.motivo, r.detalhe]);
    const prontidao = await prontidaoPara(req);
    res.json({ resultado: { ...r, latencia_ms: Date.now() - inicio, em: prontidao.teste.em }, prontidao });
  } catch (err) {
    responderErro(res, err, 'POST /testar');
  }
});

// ── POST /ligar — a única ação da loja que liga a nota ──────
const TEXTO_DO_TESTE = {
  sem_teste: 'Falta o teste de conexão. Ele leva só alguns segundos.',
  nao_passou: 'O último teste não passou. Teste de novo antes de ligar.',
  mudou: 'Algo mudou depois do teste. Teste de novo antes de ligar.',
  vencido: `O teste vale por ${p.VALIDADE_DO_TESTE_MIN} minutos. Teste de novo antes de ligar.`,
};

function porQueTestarDeNovo(ctx) {
  const a = ctx.ativacao;
  if (!a || !a.teste_em) return 'sem_teste';
  if (a.teste_ok !== true) return 'nao_passou';
  if (a.teste_hash !== p.hashDaConfig(ctx) || Number(a.teste_numero) !== Number(ctx.config.next_number_sefaz_sp)) return 'mudou';
  return a.teste_recente === true ? null : 'vencido';
}

router.post('/ligar', podeGravar, async (req, res) => {
  const cid = req.params.id;
  const automatica = (req.body || {}).emissao_automatica === true;
  try {
    const r = await emTransacao(async (client) => {
      const ctx = await carregarParaGravar(cid, client, { trava: true });
      if (estaAtiva(ctx)) return { jaEstava: true };
      const pr = p.calcular(ctx);
      if (pr.caminho === 'equipe') throw recusaDaEquipe(pr);
      const faltam = itensPendentes(pr);
      if (faltam.length) throw new Recusa(409, 'ITENS_PENDENTES', 'Antes de ligar, complete os itens que faltam.', { itens: faltam });
      const motivo = porQueTestarDeNovo(ctx);
      if (motivo) throw new Recusa(409, 'TESTE_NECESSARIO', TEXTO_DO_TESTE[motivo], { motivo });
      await client.query(
        `UPDATE nfce_config SET is_active = true, ambiente = 'producao', provider = NULL, uf = $2, auto_emit_nfce = $3, updated_at = now()
          WHERE company_id = $1`, [cid, pr.empresa.uf, automatica]);
      await marcar(client, cid, { ativada_em: new Date(), ativada_por: req.user.id, mudou_em: null });
      await client.query(
        "UPDATE nfce_ativacao_pedidos SET status = 'ativado', updated_at = now() WHERE company_id = $1 AND status IN ('pendente', 'em_andamento')", [cid]);
      return { jaEstava: false, uf: pr.empresa.uf, numeracao: pr.numeracao, teste: ctx.ativacao.teste_hash };
    });
    if (!r.jaEstava) {
      await logAuditAction(req.user.id, cid, 'nfce.ligada_pela_loja', 'A loja ligou a emissão do cupom fiscal (produção)', {
        uf: r.uf, serie: r.numeracao.serie, proximo_numero: r.numeracao.proximo_numero, emissao_automatica: automatica, teste: r.teste,
      }, contextoDaRequisicao(req));
    }
    res.json({ ligada: true, ja_estava: r.jaEstava, prontidao: await prontidaoPara(req) });
  } catch (err) {
    responderErro(res, err, 'POST /ligar');
  }
});

// ── POST /pedir — estados que a equipe liga ─────────────────
router.post('/pedir', podeGravar, async (req, res) => {
  const cid = req.params.id;
  try {
    const ctx = await carregarParaGravar(cid, db);
    const pr = p.calcular(ctx);
    if (pr.caminho === 'propria') throw new Recusa(409, 'CAMINHO_PROPRIO', 'No seu estado você mesmo liga: faça o teste de conexão.');
    const faltam = itensPendentes(pr);
    if (faltam.length) throw new Recusa(409, 'ITENS_PENDENTES', 'Antes de pedir, complete os itens que faltam.', { itens: faltam });
    const ins = await db.query(
      `INSERT INTO nfce_ativacao_pedidos (company_id, uf, user_id) VALUES ($1, $2, $3)
       ON CONFLICT (company_id) WHERE status IN ('pendente', 'em_andamento') DO NOTHING RETURNING id`,
      [cid, pr.empresa.uf, req.user.id]);
    const jaExistia = !ins.rows.length;
    if (!jaExistia) {
      logAuditAction(req.user.id, cid, 'nfce.ativacao_pedida', 'Pedido de ativação do cupom fiscal', { uf: pr.empresa.uf }, contextoDaRequisicao(req));
    }
    const prontidao = await prontidaoPara(req);
    res.json({ pedido: prontidao.pedido, ja_existia: jaExistia, prontidao });
  } catch (err) {
    responderErro(res, err, 'POST /pedir');
  }
});

/** Só para os testes: o freio e a consulta do CNPJ vivem na memória. */
router._limparMemoria = () => { _testes.clear(); _consultas.clear(); };

module.exports = router;
