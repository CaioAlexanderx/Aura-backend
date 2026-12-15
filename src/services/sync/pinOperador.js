// ============================================================
// AURA. — PIN do operador do Caixa (card ap-33, migration 505)
//
// No app para PC, a loja já está logada (sessão de 30 dias, banco local
// cifrado). Trocar QUEM opera o Caixa é tocar no nome da vendedora e digitar
// um PIN de 4 dígitos, inclusive sem internet. A venda sai com o employee_id
// dela.
//
// MODELO DE AMEAÇA (o PIN é um interruptor, não uma fechadura)
//   - Protege contra: uma vendedora vender no nome da outra por descuido ou
//     de propósito no balcão (cada uma digita o seu).
//   - NÃO protege contra quem tem o computador e o banco local: 4 dígitos são
//     10.000 combinações, e quem tem o verificador acha o PIN em minutos, seja
//     qual for o hash. Quem tem o PC aberto já tem a sessão da loja logada.
//   - Por isso: PIN nunca em claro, nunca reaproveitável fora do aparelho, e
//     nunca vale como login (nenhuma rota aceita PIN no lugar da senha).
//
// COMO É GUARDADO
//   servidor: PBKDF2-SHA256(pin, sal de 16 bytes, ITERACOES) → `hash`
//             (employee_pins). O hash não sai do servidor.
//   aparelho: recebe { sal, iteracoes, verificador } com
//             verificador = HMAC-SHA256(chave = hash, "aura-pin-v1|<device>|<employee>").
//             O aparelho refaz o PBKDF2 com o PIN digitado e o HMAC, e compara.
//   Um banco local roubado não serve em outro aparelho nem revela o hash do
//   servidor. PBKDF2 (e não scrypt) porque o app confere no navegador do
//   Electron, que só tem PBKDF2 no WebCrypto, sem biblioteca nova.
// ============================================================
'use strict';

const crypto = require('crypto');
const { promisify } = require('util');

const pbkdf2 = promisify(crypto.pbkdf2);

const VERSAO = 1;
const ALGORITMO = 'pbkdf2-sha256';
// OWASP 2023 para PBKDF2-SHA256. No PC do caixa leva ~0,2 s por tentativa.
const ITERACOES = 600000;
const TAMANHO = 32;
const RE_PIN = /^[0-9]{4}$/;

const b64url = (buf) => Buffer.from(buf).toString('base64url');

/**
 * PIN aceito: 4 dígitos, sem os óbvios (todos iguais, 1234, 4321...).
 * Devolve o código do erro ou null.
 */
function problemaDoPin(pin) {
  const s = typeof pin === 'string' ? pin : '';
  if (!RE_PIN.test(s)) return 'PIN_INVALIDO';
  if (/^(\d)\1{3}$/.test(s)) return 'PIN_FRACO';
  const d = s.split('').map(Number);
  const sobe = d.every((x, i) => i === 0 || x === d[i - 1] + 1);
  const desce = d.every((x, i) => i === 0 || x === d[i - 1] - 1);
  if (sobe || desce) return 'PIN_FRACO';
  return null;
}

async function gerarHash(pin, { iteracoes = ITERACOES, sal = crypto.randomBytes(16) } = {}) {
  const salBuf = typeof sal === 'string' ? Buffer.from(sal, 'base64url') : sal;
  const hash = await pbkdf2(String(pin), salBuf, iteracoes, TAMANHO, 'sha256');
  return { algoritmo: ALGORITMO, iteracoes, sal: b64url(salBuf), hash: b64url(hash) };
}

/** O que só este aparelho recebe para conferir o PIN desta vendedora. */
function verificadorDoAparelho(hash, deviceId, employeeId) {
  return b64url(
    crypto.createHmac('sha256', Buffer.from(String(hash), 'base64url'))
      .update(`aura-pin-v${VERSAO}|${deviceId}|${employeeId}`)
      .digest()
  );
}

/**
 * O campo `pin` do vendedor na descida (contrato, seção 4), ou null sem PIN.
 * Sem deviceId não desce nada: o PIN só vai para aparelho cadastrado.
 */
function pinParaOAparelho(linha, deviceId) {
  if (!linha || !linha.pin_hash || !deviceId) return null;
  return {
    v: VERSAO,
    algoritmo: linha.pin_algoritmo || ALGORITMO,
    iteracoes: Number(linha.pin_iteracoes),
    sal: linha.pin_sal,
    verificador: verificadorDoAparelho(linha.pin_hash, deviceId, String(linha.id)),
  };
}

/** Confere um PIN contra o que desceu (o app faz o mesmo no WebCrypto). Para teste e suporte. */
async function conferirNoAparelho(pin, pinDescido, deviceId, employeeId) {
  if (!pinDescido || problemaDoPin(pin) === 'PIN_INVALIDO') return false;
  const { hash } = await gerarHash(pin, { iteracoes: pinDescido.iteracoes, sal: pinDescido.sal });
  const esperado = Buffer.from(pinDescido.verificador, 'base64url');
  const calculado = Buffer.from(verificadorDoAparelho(hash, deviceId, employeeId), 'base64url');
  return esperado.length === calculado.length && crypto.timingSafeEqual(esperado, calculado);
}

module.exports = {
  VERSAO,
  ALGORITMO,
  ITERACOES,
  problemaDoPin,
  gerarHash,
  verificadorDoAparelho,
  pinParaOAparelho,
  conferirNoAparelho,
};
