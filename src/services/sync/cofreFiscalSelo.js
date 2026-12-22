// ============================================================
// AURA. — Selo do cofre fiscal (ap-54b): cifra o material para UM computador.
//
// O certificado A1, a senha e o CSC saem do servidor cifrados para a chave
// pública X25519 que o próprio computador gerou (a privada fica só no cofre
// do sistema dele). Quem vê a resposta no caminho, no painel (renderer) ou
// num log de proxy só vê texto cifrado.
//
// Esquema (v1, "X25519-HKDF-SHA256-A256GCM"):
//   1. par X25519 efêmero novo a cada entrega;
//   2. segredo = X25519(efêmera privada, chave do computador);
//   3. chave AES = HKDF-SHA256(segredo, sal = efêmera pública || chave do
//      computador, info = "aura-cofre-fiscal v1", 32 bytes);
//   4. AES-256-GCM, iv de 12 bytes aleatório, AAD = cabeçalho (versão,
//      empresa, computador, versão do material, data, efêmera). Trocar
//      qualquer campo do cabeçalho invalida a tag.
//
// O desktop tem o espelho em desktop/src/cofreFiscal.js (aura-app), com o
// mesmo vetor de teste.
//
// Puro (só crypto do Node), sem banco e sem log.
// ============================================================
'use strict';

const crypto = require('crypto');

const ALG = 'X25519-HKDF-SHA256-A256GCM';
const VERSAO_DO_SELO = 1;
const INFO = Buffer.from('aura-cofre-fiscal v1', 'utf8');
const RE_CHAVE = /^x25519:([A-Za-z0-9_-]{43})$/;

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function deB64url(texto) {
  return Buffer.from(String(texto).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/** "x25519:<32 bytes base64url>" → bytes crus, ou null se o formato não bate. */
function bytesDaChave(texto) {
  const m = RE_CHAVE.exec(String(texto || ''));
  if (!m) return null;
  const raw = deB64url(m[1]);
  return raw.length === 32 ? raw : null;
}

function chaveValida(texto) {
  const raw = bytesDaChave(texto);
  if (!raw) return false;
  // Chave toda zero (ou de ordem baixa) daria segredo previsível: recusa.
  if (raw.every((b) => b === 0)) return false;
  try { publicaDeBytes(raw); return true; } catch { return false; }
}

function publicaDeBytes(raw) {
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: b64url(raw) }, format: 'jwk' });
}

function bytesDaPublica(keyObject) {
  return deB64url(keyObject.export({ format: 'jwk' }).x);
}

/** Impressão curta da chave (para o computador conferir que é a dele). */
function impressaoDaChave(texto) {
  const raw = bytesDaChave(texto);
  if (!raw) return null;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function aadDoCabecalho(c) {
  return Buffer.from(
    ['aura-cofre-fiscal', 'v' + c.v, c.alg, c.company_id, c.device_id, c.versao, c.emitido_em, c.epk].join('|'),
    'utf8'
  );
}

function chaveAes(segredo, epkRaw, destinoRaw) {
  return Buffer.from(crypto.hkdfSync('sha256', segredo, Buffer.concat([epkRaw, destinoRaw]), INFO, 32));
}

/**
 * Sela `material` (objeto JSON) para a chave do computador.
 * opcoes._efemera / opcoes._iv: só para o vetor de teste.
 */
function selar(material, chavePublicaDoAparelho, { company_id, device_id, versao, emitido_em }, opcoes = {}) {
  const destinoRaw = bytesDaChave(chavePublicaDoAparelho);
  if (!destinoRaw || !chaveValida(chavePublicaDoAparelho)) throw new Error('Chave pública do computador inválida.');
  const destino = publicaDeBytes(destinoRaw);
  const efemera = opcoes._efemera || crypto.generateKeyPairSync('x25519').privateKey;
  const epkRaw = bytesDaPublica(crypto.createPublicKey(efemera));
  const segredo = crypto.diffieHellman({ privateKey: efemera, publicKey: destino });
  const chave = chaveAes(segredo, epkRaw, destinoRaw);
  const iv = opcoes._iv || crypto.randomBytes(12);
  const cabecalho = {
    v: VERSAO_DO_SELO,
    alg: ALG,
    company_id: String(company_id),
    device_id: String(device_id),
    versao: String(versao),
    emitido_em: String(emitido_em),
    epk: b64url(epkRaw),
  };
  const cifra = crypto.createCipheriv('aes-256-gcm', chave, iv);
  cifra.setAAD(aadDoCabecalho(cabecalho));
  const ct = Buffer.concat([cifra.update(Buffer.from(JSON.stringify(material), 'utf8')), cifra.final()]);
  const tag = cifra.getAuthTag();
  chave.fill(0);
  segredo.fill(0);
  return { ...cabecalho, iv: b64url(iv), ct: b64url(ct), tag: b64url(tag) };
}

/** Abre um selo com a chave privada X25519 (KeyObject). Usado nos testes. */
function abrir(selo, chavePrivada) {
  if (!selo || selo.v !== VERSAO_DO_SELO || selo.alg !== ALG) throw new Error('Selo em formato desconhecido.');
  const destinoRaw = bytesDaPublica(crypto.createPublicKey(chavePrivada));
  const epkRaw = deB64url(selo.epk);
  const segredo = crypto.diffieHellman({ privateKey: chavePrivada, publicKey: publicaDeBytes(epkRaw) });
  const chave = chaveAes(segredo, epkRaw, destinoRaw);
  const decifra = crypto.createDecipheriv('aes-256-gcm', chave, deB64url(selo.iv));
  decifra.setAAD(aadDoCabecalho(selo));
  decifra.setAuthTag(deB64url(selo.tag));
  const claro = Buffer.concat([decifra.update(deB64url(selo.ct)), decifra.final()]);
  return JSON.parse(claro.toString('utf8'));
}

module.exports = {
  ALG,
  VERSAO_DO_SELO,
  b64url,
  deB64url,
  bytesDaChave,
  chaveValida,
  impressaoDaChave,
  selar,
  abrir,
};
