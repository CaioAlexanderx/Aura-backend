// ============================================================
// AURA. — Salão (Adegas e Bares, fase 1, migration 512, 16/12/2026)
//
// O que as rotas das mesas (routes/mesas.js) e os acréscimos da comanda
// (routes/comandas.js: PATCH, juntar, couvert) dividem: o gate, a sonda da
// 512 e a leitura/validação dos campos.
//
// GATE das rotas novas: o módulo "salao" visível para a empresa (plano
// Negócio ou superior, ou override do ClientsAdmin — services/modules.js),
// lido do BANCO (o plano no JWT fica velho), e, na escrita, comanda_enabled
// em pdv_settings. A leitura (GET /mesas) só olha o plano: desligar a
// comanda com mesas abertas não esconde o que a loja tem a cobrar (mesma
// regra da comanda). As rotas antigas da comanda não passam por aqui: o
// Essencial segue com a comanda simples.
//
// Sem a 512 (deploy antes da migration): 503 SALAO_UNAVAILABLE.
// ============================================================
'use strict';

const { getVisibleModules } = require('./modules');
const { temSalao } = require('./comandaSaleHooks');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_NOME_MESA = 30;

const round2 = (n) => Math.round(n * 100) / 100;

// Plano e overrides da empresa (alias `c` para companies). module_overrides
// vem por to_jsonb: a coluna nao nasce de nenhuma migration deste repo (o
// banco do CI nao a tem) e o lancamento da comanda, que tambem le isto, nao
// pode cair com 42703 por causa dela.
const COLUNAS_DO_PLANO = `c.plan::text AS plan, to_jsonb(c)->'module_overrides' AS module_overrides`;

function erro(status, message, code) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  return e;
}

// Recusa de plano por módulo. bar_cozinha (513, fase 2) usa o mesmo gate.
const SEM_MODULO = {
  salao: {
    code: 'PLANO_SEM_SALAO',
    msg: 'Mesas, juntar comandas e couvert fazem parte do plano Negócio. A comanda do Caixa continua funcionando normalmente.',
  },
  bar_cozinha: {
    code: 'PLANO_SEM_BAR_COZINHA',
    msg: 'A tela Bar e cozinha faz parte do plano Negócio. A comanda do Caixa continua funcionando normalmente.',
  },
};

/**
 * Libera as rotas do Salão. Lança 503/404/403 (erro com .status e .code).
 * @param {object} q - db (ou client)
 * @param {string} companyId
 * @param {{escrita?: boolean, modulo?: string}} [opts] - escrita: exige
 *   comanda_enabled; modulo: a chave de modules.js que precisa estar
 *   visível (padrão "salao"; a tela Bar e cozinha passa "bar_cozinha").
 */
async function assertSalao(q, companyId, opts = {}) {
  if (!(await temSalao(q))) {
    throw erro(503, 'O Salão ainda não está disponível. Tente de novo em instantes.', 'SALAO_UNAVAILABLE');
  }
  const modulo = opts.modulo || 'salao';
  const { rows } = await q.query(
    `SELECT ${COLUNAS_DO_PLANO}, pdv_settings->>'comanda_enabled' AS enabled
       FROM companies c WHERE id = $1`,
    [companyId]
  );
  if (!rows.length) throw erro(404, 'Empresa não encontrada');
  const visiveis = getVisibleModules(rows[0].plan || 'essencial', rows[0].module_overrides || {});
  if (!visiveis.includes(modulo)) {
    const sem = SEM_MODULO[modulo] || SEM_MODULO.salao;
    throw erro(403, sem.msg, sem.code);
  }
  if (opts.escrita && rows[0].enabled !== 'true') {
    throw erro(403, 'Ligue "Comandas" em Configurações › Caixa para usar comandas.', 'COMANDA_DISABLED');
  }
}

/** O Salão está liberado para a empresa? (sem lançar; para o lançamento antigo). */
function salaoNoPlano(plan, overrides, modulo = 'salao') {
  return getVisibleModules(plan || 'essencial', overrides || {}).includes(modulo);
}

// "7", " 07 " → 7. Fora de 1..999 → null.
function numeroDaMesa(raw) {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 1 && raw <= 999 ? raw : null;
  const s = String(raw == null ? '' : raw).trim();
  if (!/^\d{1,3}$/.test(s)) return null;
  const n = parseInt(s, 10);
  return n >= 1 && n <= 999 ? n : null;
}

// Nome da mesa ("Varanda", "Fundo"): aparado, até 30. Vazio → null.
function nomeDaMesa(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const s = String(raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return Array.from(s).slice(0, MAX_NOME_MESA).join('').trim();
}

/**
 * Inteiro em [min, max]. undefined = não veio; null/'' = veio vazio;
 * NaN = inválido.
 */
function inteiroEntre(raw, min, max) {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : (/^\s*\d+\s*$/.test(String(raw)) ? parseInt(String(raw), 10) : NaN);
  if (!Number.isInteger(n) || n < min || n > max) return NaN;
  return n;
}

function mesaOut(m) {
  return {
    id: m.id,
    numero: Number(m.numero),
    nome: m.nome || null,
    lugares: m.lugares == null ? null : Number(m.lugares),
  };
}

/**
 * {unit, pessoas, total, motivo, pago} ou null (sem couvert). pago = uma
 * venda ja cobrou o couvert (couvert_sale_id; services/comandaSaleHooks.js).
 */
function couvertOut(c) {
  const unit = c.couvert_unit == null ? 0 : Number(c.couvert_unit);
  if (!(unit > 0)) return null;
  const pessoas = Number(c.couvert_pessoas) || 0;
  return {
    unit: round2(unit),
    pessoas,
    total: round2(unit * pessoas),
    motivo: c.couvert_motivo || null,
    pago: !!c.couvert_sale_id,
  };
}

function couvertTotal(c) {
  const cv = couvertOut(c);
  return cv ? cv.total : 0;
}

module.exports = {
  UUID_RE, COLUNAS_DO_PLANO, erro, assertSalao, salaoNoPlano, numeroDaMesa, nomeDaMesa, inteiroEntre,
  mesaOut, couvertOut, couvertTotal, temSalao,
};
