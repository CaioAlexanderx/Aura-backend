// ============================================================
// AURA. — Aparelhos do modo offline (ap-07, migration 498)
//
// Cadastro, lista, renovação da licença e revogação. O plano e os módulos
// vêm do BANCO, nunca do JWT (plano no JWT fica velho: CLAUDE.md, armadilha 9).
// D4: todo plano que tem Caixa (módulo "pdv" visível) pode usar o offline.
//
// Multi-CNPJ: o aparelho pertence a UMA empresa (a da URL). Num grupo, cada
// loja cadastra o seu computador; a licença leva só o company_id dele.
// ============================================================
'use strict';

const crypto = require('crypto');
const db = require('../../config/database');
const AppError = require('../../errors/AppError');
const { getVisibleModules } = require('../modules');
const saudeAparelhos = require('./saudeAparelhos');
const nfceSerie = require('./nfceSerieAparelho');
const cofreFiscal = require('./cofreFiscal');
const { assinarLicenca, chavePublicaTexto, isoSaoPaulo, LicencaNaoConfigurada, carregarChaveDoBanco } = require('./licencaOffline');

const PLATAFORMAS = ['windows', 'mac', 'linux', 'ios', 'android'];
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

// ULID: 48 bits de tempo + 80 aleatórios, em base32 Crockford (26 letras).
// Ordena por data de criação, como o "dev_01J..." do contrato.
function novoDeviceId(agora = Date.now()) {
  let t = agora;
  let tempo = '';
  for (let i = 0; i < 10; i++) { tempo = CROCKFORD[t % 32] + tempo; t = Math.floor(t / 32); }
  const bytes = crypto.randomBytes(16);
  let aleatorio = '';
  for (let i = 0; i < 16; i++) aleatorio += CROCKFORD[bytes[i] % 32];
  return 'dev_' + tempo + aleatorio;
}

function erroLicenca(e) {
  if (e instanceof LicencaNaoConfigurada) {
    return new AppError('A licença offline ainda não foi configurada no servidor.', 503, { code: 'LICENSE_NOT_CONFIGURED' });
  }
  return e;
}

async function planoDaEmpresa(companyId) {
  const { rows } = await db.query(
    'SELECT plan, module_overrides FROM companies WHERE id = $1',
    [companyId]
  );
  if (!rows.length) throw new AppError('Empresa não encontrada', 404);
  const plano = rows[0].plan || 'essencial';
  const modulos = getVisibleModules(plano, rows[0].module_overrides || {});
  if (!modulos.includes('pdv')) {
    throw new AppError('O plano desta empresa não inclui o Caixa offline.', 403, { code: 'PLAN_WITHOUT_CAIXA' });
  }
  return { plano, modulos };
}

function respostaDaLicenca(assinada) {
  return {
    licenca: assinada.licenca,
    licenca_expira_em: assinada.payload.expira_em,
    aviso_a_partir_de: assinada.payload.aviso_a_partir_de,
    chave_publica_servidor: chavePublicaTexto(),
  };
}

function validarCadastro(body = {}) {
  const nome = typeof body.nome === 'string' ? body.nome.trim() : '';
  if (!nome || nome.length > 60) throw new AppError('Dê um nome de até 60 letras ao aparelho (ex.: Caixa 1).', 400, { code: 'NOME_INVALIDO' });
  const plataforma = String(body.plataforma || '').toLowerCase();
  if (!PLATAFORMAS.includes(plataforma)) throw new AppError('Plataforma inválida.', 400, { code: 'PLATAFORMA_INVALIDA', aceitas: PLATAFORMAS });
  const app_version = body.app_version == null ? null : String(body.app_version).slice(0, 40);
  const public_key_cliente = body.public_key_cliente == null ? null : String(body.public_key_cliente).slice(0, 200);
  return { nome, plataforma, app_version, public_key_cliente };
}

async function cadastrar(companyId, userId, body, { agora = new Date() } = {}) {
  const dados = validarCadastro(body);
  const { plano, modulos } = await planoDaEmpresa(companyId);
  const deviceId = novoDeviceId(agora.getTime());
  await carregarChaveDoBanco(db); // ap-07b: sem a variável, a chave do servidor
  let assinada;
  try {
    assinada = assinarLicenca({ company_id: companyId, device_id: deviceId, user_id: userId, plano, modulos }, { agora });
  } catch (e) { throw erroLicenca(e); }
  await db.query(
    `INSERT INTO sync_devices
       (id, company_id, nome, plataforma, app_version, public_key_cliente, cadastrado_por,
        criado_em, visto_em, licenca_emitida_em, licenca_expira_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $8, $9)`,
    [deviceId, companyId, dados.nome, dados.plataforma, dados.app_version, dados.public_key_cliente,
      userId, assinada.emitida, assinada.expira]
  );
  // ap-54a: empresa que emite NFC-e → o computador já sai com a série dele.
  const nfce = await nfceSerie.garantirSeEmite(companyId, deviceId, userId);
  return { device_id: deviceId, ...respostaDaLicenca(assinada), nfce_serie: nfce ? nfce.serie : null };
}

async function buscar(companyId, deviceId) {
  const { rows } = await db.query(
    'SELECT * FROM sync_devices WHERE id = $1 AND company_id = $2',
    [deviceId, companyId]
  );
  if (!rows.length) throw new AppError('Aparelho não encontrado', 404, { code: 'DEVICE_NOT_FOUND' });
  return rows[0];
}

// Usado pelo próprio aparelho (e, depois, por /sync/push e /sync/pull).
async function renovar(companyId, deviceId, userId, { agora = new Date(), app_version } = {}) {
  const aparelho = await buscar(companyId, deviceId);
  if (aparelho.revogado_em) throw new AppError('Este aparelho foi bloqueado pelo dono da loja.', 403, { code: 'DEVICE_REVOKED' });
  const { plano, modulos } = await planoDaEmpresa(companyId);
  await carregarChaveDoBanco(db); // ap-07b
  let assinada;
  try {
    assinada = assinarLicenca({ company_id: companyId, device_id: deviceId, user_id: userId, plano, modulos }, { agora });
  } catch (e) { throw erroLicenca(e); }
  await db.query(
    `UPDATE sync_devices
        SET visto_em = $3, licenca_emitida_em = $3, licenca_expira_em = $4,
            app_version = COALESCE($5, app_version)
      WHERE id = $1 AND company_id = $2`,
    [deviceId, companyId, assinada.emitida, assinada.expira, app_version == null ? null : String(app_version).slice(0, 40)]
  );
  // ap-54a: a empresa passou a emitir NFC-e depois do cadastro → a série
  // chega na próxima renovação. Nunca derruba a renovação.
  const nfce = await nfceSerie.garantirSeEmite(companyId, deviceId, userId);
  return { device_id: deviceId, ...respostaDaLicenca(assinada), nfce_serie: nfce ? nfce.serie : null };
}

// Tela Aparelhos (ap-35). Leitura nunca é bloqueada por plano (armadilha 3).
// ap-15: com { comSaude: true } (dono ou admin) cada aparelho leva `saude`:
// fila, última sincronização, último lote, último erro e contagens de
// sync_ops (services/sync/saudeAparelhos.js).
async function listar(companyId, { comSaude = false } = {}) {
  const { rows } = await db.query(
    `SELECT d.id, d.nome, d.plataforma, d.app_version, d.criado_em, d.visto_em,
            d.licenca_expira_em, d.revogado_em,
            u.full_name AS cadastrado_por_nome
       FROM sync_devices d
       LEFT JOIN users u ON u.id = d.cadastrado_por
      WHERE d.company_id = $1
      ORDER BY d.revogado_em IS NOT NULL, d.criado_em DESC`,
    [companyId]
  );
  const saude = comSaude && rows.length ? await saudeAparelhos.saudeDosAparelhos(companyId) : null;
  // ap-54a: série de NFC-e de cada computador (null sem série ou sem a 526).
  const series = rows.length ? await nfceSerie.seriesDaEmpresa(companyId) : new Map();
  // ap-54b: quem pode receber o certificado (nunca o segredo). Sem a 531: null.
  const cofre = rows.length ? await cofreFiscal.resumoDaEmpresa(companyId) : null;
  return rows.map((r) => ({
    device_id: r.id,
    nome: r.nome,
    plataforma: r.plataforma,
    app_version: r.app_version,
    cadastrado_por: r.cadastrado_por_nome || null,
    criado_em: r.criado_em,
    visto_em: r.visto_em,
    licenca_expira_em: r.licenca_expira_em ? isoSaoPaulo(new Date(r.licenca_expira_em)) : null,
    bloqueado: !!r.revogado_em,
    bloqueado_em: r.revogado_em,
    nfce_serie: series.has(r.id) ? series.get(r.id).serie : null,
    nfce: series.get(r.id) || null,
    cofre_fiscal: cofre ? (cofre.porAparelho.get(r.id) || { permitido: false, permitido_em: null, chave_registrada: false, ultima_entrega_em: null }) : null,
    ...(saude ? { saude: saude.get(r.id) || saudeAparelhos.saudeVazia() } : null),
  }));
}

// Bloquear: idempotente. O aparelho para de sincronizar na hora (403
// DEVICE_REVOKED) e de vender quando a licença local vencer.
async function revogar(companyId, deviceId, userId) {
  const aparelho = await buscar(companyId, deviceId);
  if (aparelho.revogado_em) return { device_id: deviceId, bloqueado: true, bloqueado_em: aparelho.revogado_em };
  const { rows } = await db.query(
    `UPDATE sync_devices SET revogado_em = now(), revogado_por = $3
      WHERE id = $1 AND company_id = $2 AND revogado_em IS NULL
      RETURNING revogado_em`,
    [deviceId, companyId, userId]
  );
  // ap-54b: a permissão de receber o certificado cai junto.
  await cofreFiscal.aoRevogar(companyId, deviceId, userId);
  return { device_id: deviceId, bloqueado: true, bloqueado_em: rows[0] ? rows[0].revogado_em : new Date() };
}

module.exports = { PLATAFORMAS, novoDeviceId, cadastrar, renovar, listar, revogar };
