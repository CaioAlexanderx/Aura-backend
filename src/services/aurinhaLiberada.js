// ============================================================
// AURA — Trava da Aurinha no WhatsApp (28/11/2026)
//
// Decisao do Caio: a primeira versao do WhatsApp sai SEM a Aurinha (a IA que
// responde as clientes); ainda ha teste a fazer. O codigo fica, desligado.
//
// Env AURINHA_WA_LIBERADA, desligada por padrao ('1' / 'true' / 'sim' / 'on'
// liga). Desligada, a Aurinha nao responde loja nenhuma, mesmo que a loja
// tenha ligado o interruptor antes, e o saldo "aurinha" nao e consumido.
//
// Passam, para teste: a propria Aura (AURA_COMPANY_ID) e empresa com
// companies.is_sandbox = true. A trava vale tambem com WA_HUB_LOJAS_LIGADO=1.
//
// Piloto por loja (10/12/2026): AURINHA_LOJAS_LIBERADAS = ids de empresa
// separados por virgula. So essas lojas passam, com a trava geral desligada.
// Id que nao e uuid e ignorado. Vazia = ninguem alem da Aura e do sandbox.
//
// Mesmo desenho do app (utils/aurinhaLiberada.ts).
// ============================================================
'use strict';

const db = require('../config/database');

const MOTIVO = 'AURINHA_NAO_LIBERADA';

function ligada() {
  return ['1', 'true', 'sim', 'on'].includes(String(process.env.AURINHA_WA_LIBERADA || '').trim().toLowerCase());
}

function ehAura(companyId) {
  const v = String(process.env.AURA_COMPANY_ID || '').trim();
  return !!v && !!companyId && String(companyId) === v;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Lojas do piloto (AURINHA_LOJAS_LIBERADAS). Lida a cada chamada: mudar a
// lista na Railway vale sem deploy de codigo.
function lojasDoPiloto() {
  return String(process.env.AURINHA_LOJAS_LIBERADAS || '')
    .split(',').map((v) => v.trim().toLowerCase()).filter((v) => UUID_RE.test(v));
}

function noPiloto(companyId) {
  if (!companyId) return false;
  return lojasDoPiloto().includes(String(companyId).toLowerCase());
}

// Empresa sandbox? Falha de leitura = nao (na duvida, a Aurinha fica calada).
async function ehSandbox(companyId) {
  if (!companyId) return false;
  try {
    const { rows } = await db.query('SELECT is_sandbox FROM companies WHERE id = $1 LIMIT 1', [companyId]);
    return !!rows[0] && rows[0].is_sandbox === true;
  } catch (e) {
    if (e && e.code !== '42703' && e.code !== '42P01') console.error('[aurinhaLiberada] is_sandbox:', e.code || '', e.message);
    return false;
  }
}

// A Aurinha pode atender esta empresa agora? Nunca lanca.
async function permitida(companyId) {
  if (ligada()) return true;
  if (ehAura(companyId)) return true;
  if (noPiloto(companyId)) return true;
  return ehSandbox(companyId);
}

// Pode LIGAR a Aurinha (PUT /hub/settings)? `user` e o req.user: equipe Aura
// (is_staff) tambem passa.
async function podeLigar(companyId, user) {
  if (user && user.is_staff === true) return true;
  return permitida(companyId);
}

module.exports = { MOTIVO, ligada, permitida, podeLigar, noPiloto, lojasDoPiloto };
