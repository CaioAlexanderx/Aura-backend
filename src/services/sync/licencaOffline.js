// ============================================================
// AURA. — Licença offline do app instalado (ap-07)
//
// Formato (docs/CONTRACT_SYNC_OFFLINE.md, seção 1):
//   "<payload base64url>.<assinatura Ed25519 base64url>"
// O payload é JSON com company_id, device_id, user_id, plano, modulos,
// emitida_em, expira_em e aviso_a_partir_de. O aparelho confere a
// assinatura com a chave pública e para de vender quando expira_em passa.
//
// Prazo (D4): 7 dias; aviso a partir do 3º dia. O prazo menor de quem
// emite NFC-e (até o 1º dia útil) é do ap-55d e entra como `dias`.
//
// A chave privada vem de OFFLINE_LICENSE_PRIVATE_KEY: PEM (com \n
// literal ou quebra real) ou o DER PKCS#8 em base64. Nunca vai para o
// aparelho nem para o JWT_SECRET.
//
// ap-07b (12/12): sem a variável, o servidor usa a chave que ele mesmo
// gerou e guardou na tabela sync_chave_licenca (migration 501), cifrada
// com CERT_MASTER_KEY. carregarChaveDoBanco() busca (ou cria) essa chave;
// roda no boot e antes de cada cadastro/renovação, e daí em diante a
// assinatura segue síncrona. A variável, se existir, tem prioridade.
// ============================================================
'use strict';

const crypto = require('crypto');

const DIAS_PADRAO = 7;
const AVISO_NO_DIA = 3;
const DIA_MS = 24 * 60 * 60 * 1000;
// Brasil sem horário de verão desde 2019: São Paulo é sempre -03:00.
const FUSO_MIN = -180;

class LicencaNaoConfigurada extends Error {
  constructor() {
    super('OFFLINE_LICENSE_PRIVATE_KEY ausente ou inválida');
    this.name = 'LicencaNaoConfigurada';
    this.code = 'LICENSE_NOT_CONFIGURED';
  }
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function lerChavePrivada(valor) {
  if (!valor || !String(valor).trim()) throw new LicencaNaoConfigurada();
  const texto = String(valor).trim().replace(/\\n/g, '\n');
  try {
    const chave = texto.includes('BEGIN')
      ? crypto.createPrivateKey(texto)
      : crypto.createPrivateKey({ key: Buffer.from(texto, 'base64'), format: 'der', type: 'pkcs8' });
    if (chave.asymmetricKeyType !== 'ed25519') throw new Error('não é ed25519');
    return chave;
  } catch (_) {
    throw new LicencaNaoConfigurada();
  }
}

// Cache por valor da variável: troca de chave no Railway reinicia o processo,
// mas o teste troca process.env entre casos.
let cache = { valor: null, privada: null, publica: null };
// Chave gerada pelo servidor (ap-07b), já decifrada, em memória.
let doBanco = null;

function chaves(env = process.env) {
  const valor = env.OFFLINE_LICENSE_PRIVATE_KEY;
  if ((!valor || !String(valor).trim()) && doBanco) return doBanco;
  if (cache.valor === valor && cache.privada) return cache;
  const privada = lerChavePrivada(valor);
  const publica = crypto.createPublicKey(privada);
  cache = { valor, privada, publica };
  return cache;
}

// "ed25519:<32 bytes base64url>": a chave crua, sem o cabeçalho SPKI.
function chavePublicaTexto(env = process.env) {
  const der = chaves(env).publica.export({ format: 'der', type: 'spki' });
  return 'ed25519:' + b64url(der.subarray(der.length - 32));
}

// ISO com o fuso de São Paulo, sem milissegundos: 2026-12-12T16:00:00-03:00
function isoSaoPaulo(data) {
  const local = new Date(data.getTime() + FUSO_MIN * 60 * 1000);
  return local.toISOString().slice(0, 19) + '-03:00';
}

function assinarLicenca(dados, { agora = new Date(), dias = DIAS_PADRAO, env = process.env } = {}) {
  const { privada } = chaves(env);
  const emitida = new Date(Math.floor(agora.getTime() / 1000) * 1000);
  const expira = new Date(emitida.getTime() + dias * DIA_MS);
  const aviso = new Date(emitida.getTime() + Math.min(AVISO_NO_DIA, dias) * DIA_MS);
  const payload = {
    v: 1,
    company_id: dados.company_id,
    device_id: dados.device_id,
    user_id: dados.user_id,
    plano: dados.plano,
    modulos: dados.modulos,
    emitida_em: isoSaoPaulo(emitida),
    aviso_a_partir_de: isoSaoPaulo(aviso),
    expira_em: isoSaoPaulo(expira),
  };
  const corpo = b64url(JSON.stringify(payload));
  const assinatura = crypto.sign(null, Buffer.from(corpo), privada);
  return {
    licenca: corpo + '.' + b64url(assinatura),
    payload,
    emitida,
    expira,
    aviso,
  };
}

// O que o aparelho faz (e o servidor, para conferir uma licença que recebe).
// Devolve o payload ou null: assinatura errada, formato errado ou vencida.
function conferirLicenca(licenca, chavePublica, { agora = new Date() } = {}) {
  const partes = String(licenca || '').split('.');
  if (partes.length !== 2) return null;
  const [corpo, assinatura] = partes;
  let chave = chavePublica;
  if (typeof chave === 'string') {
    const cru = Buffer.from(chave.replace(/^ed25519:/, ''), 'base64url');
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), cru]);
    chave = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  }
  let ok = false;
  try { ok = crypto.verify(null, Buffer.from(corpo), chave, Buffer.from(assinatura, 'base64url')); } catch (_) { ok = false; }
  if (!ok) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(corpo, 'base64url').toString('utf8')); } catch (_) { return null; }
  if (!(new Date(payload.expira_em) > agora)) return null;
  return payload;
}

// ------------------------------------------------------------
// ap-07b: chave gerada e guardada pelo próprio servidor
// ------------------------------------------------------------

/**
 * Garante a chave da licença quando a variável não existe: lê a linha de
 * sync_chave_licenca e decifra; se não houver, gera uma Ed25519, cifra com
 * CERT_MASTER_KEY e grava (dois processos ao mesmo tempo: o segundo perde
 * no ON CONFLICT e lê a do primeiro). Nunca lança: sem tabela (migration
 * pendente), sem CERT_MASTER_KEY ou com erro, devolve false e a assinatura
 * segue respondendo LicencaNaoConfigurada (503), como antes.
 */
async function carregarChaveDoBanco(db, { env = process.env } = {}) {
  const valor = env.OFFLINE_LICENSE_PRIVATE_KEY;
  if (valor && String(valor).trim()) return true; // a variável manda
  if (doBanco) return true;
  const secreto = require('../../utils/secretCrypto');
  if (!secreto.hasMasterKey()) return false;
  try {
    let { rows } = await db.query('SELECT privada_cifrada FROM sync_chave_licenca WHERE id = 1');
    if (!rows.length) {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
      const der = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
      const pub = publicKey.export({ format: 'der', type: 'spki' });
      await db.query(
        `INSERT INTO sync_chave_licenca (id, privada_cifrada, publica)
         VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING`,
        [secreto.encryptString(der), 'ed25519:' + b64url(pub.subarray(pub.length - 32))]
      );
      ({ rows } = await db.query('SELECT privada_cifrada FROM sync_chave_licenca WHERE id = 1'));
      if (!rows.length) return false;
    }
    const privada = lerChavePrivada(secreto.decryptString(rows[0].privada_cifrada));
    doBanco = { valor: null, privada, publica: crypto.createPublicKey(privada) };
    return true;
  } catch (e) {
    // 42P01 = migration 501 ainda não aplicada. Nada de ecoar a chave.
    if (!(e && e.code === '42P01')) console.error('[licencaOffline] chave do banco indisponível:', e && (e.code || e.name));
    return false;
  }
}

function _limparCache() { cache = { valor: null, privada: null, publica: null }; doBanco = null; }

module.exports = {
  DIAS_PADRAO,
  AVISO_NO_DIA,
  LicencaNaoConfigurada,
  assinarLicenca,
  conferirLicenca,
  chavePublicaTexto,
  isoSaoPaulo,
  carregarChaveDoBanco,
  _limparCache,
};
