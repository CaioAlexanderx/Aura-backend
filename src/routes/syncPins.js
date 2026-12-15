// ============================================================
// AURA. — PIN do operador do Caixa (card ap-33, migration 505)
//
// GET    /companies/:id/sync/pins              — vendedoras ativas e quem tem PIN
// PUT    /companies/:id/sync/pins/:employeeId  — define/troca o PIN { pin: "4 dígitos" }
// DELETE /companies/:id/sync/pins/:employeeId  — apaga o PIN
//
// Quem pode: a própria vendedora (employees.user_id = quem está logado) ou o
// dono/admin da loja (para a vendedora sem login no painel, que é a maioria).
// O PIN só serve para trocar o operador do Caixa no app para PC; não é
// login (ver o modelo de ameaça em services/sync/pinOperador.js).
//
// Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 4 ("PIN do operador").
// Sem a tabela (migration 505 pendente): GET responde a lista sem PIN e
// `pronto: false`; PUT e DELETE respondem 503 MIGRATION_PENDENTE.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const asyncHandler = require('../utils/asyncHandler');
const AppError = require('../errors/AppError');
const db = require('../config/database');
const { problemaDoPin, gerarHash } = require('../services/sync/pinOperador');
const { _esquecerTabelaDePin } = require('../services/sync/descida');

const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ehDono = (req) => ['owner', 'admin'].includes(req.companyRole);
const semTabela = (e) => e && (e.code === '42P01' || e.code === '42703');

function migrationPendente() {
  return new AppError('O PIN ainda não está pronto no servidor.', 503, { code: 'MIGRATION_PENDENTE' });
}

/** A vendedora da URL, desta empresa e ativa, e se quem pede pode mexer no PIN dela. */
async function vendedoraQuePosso(req) {
  const employeeId = String(req.params.employeeId || '');
  if (!RE_UUID.test(employeeId)) throw new AppError('Vendedora não encontrada.', 404, { code: 'VENDEDORA_NAO_ENCONTRADA' });
  const { rows } = await db.query(
    `SELECT id, user_id FROM employees
      WHERE id = $1 AND company_id = $2 AND COALESCE(is_active, true) = true`,
    [employeeId, req.params.id]
  );
  if (!rows.length) throw new AppError('Vendedora não encontrada.', 404, { code: 'VENDEDORA_NAO_ENCONTRADA' });
  const propria = !!(req.user && rows[0].user_id && String(rows[0].user_id) === String(req.user.id));
  if (!propria && !ehDono(req)) {
    throw new AppError('Só a própria vendedora ou o dono da loja mexe neste PIN.', 403, { code: 'SOMENTE_PROPRIA_OU_DONO' });
  }
  return rows[0];
}

router.get('/', asyncHandler(async (req, res) => {
  const base = `SELECT e.id, e.user_id, COALESCE(NULLIF(e.social_name, ''), e.name) AS nome`;
  const filtro = `FROM employees e WHERE e.company_id = $1 AND COALESCE(e.is_active, true) = true`;
  let rows;
  let pronto = true;
  try {
    ({ rows } = await db.query(
      `${base}, ep.definido_em AS pin_definido_em ${filtro.replace('FROM employees e',
        'FROM employees e LEFT JOIN employee_pins ep ON ep.employee_id = e.id AND ep.company_id = e.company_id')}
       ORDER BY nome`,
      [req.params.id]
    ));
  } catch (e) {
    if (!semTabela(e)) throw e;
    pronto = false;
    ({ rows } = await db.query(`${base}, NULL::timestamptz AS pin_definido_em ${filtro} ORDER BY nome`, [req.params.id]));
  }
  const euId = req.user && req.user.id ? String(req.user.id) : null;
  res.json({
    pronto,
    pode_gerir: ehDono(req),
    vendedoras: rows.map((r) => {
      const eu = !!(euId && r.user_id && String(r.user_id) === euId);
      return {
        employee_id: r.id,
        nome: r.nome,
        eu,
        pode_mexer: eu || ehDono(req),
        tem_pin: !!r.pin_definido_em,
        pin_definido_em: r.pin_definido_em || null,
      };
    }),
  });
}));

router.put('/:employeeId', asyncHandler(async (req, res) => {
  const vendedora = await vendedoraQuePosso(req);
  const pin = req.body && req.body.pin;
  const problema = problemaDoPin(pin);
  if (problema === 'PIN_INVALIDO') throw new AppError('O PIN tem de ter 4 números.', 400, { code: problema });
  if (problema === 'PIN_FRACO') throw new AppError('Esse PIN é fácil demais de adivinhar. Escolha outro.', 400, { code: problema });
  const h = await gerarHash(pin);
  try {
    await db.query(
      `INSERT INTO employee_pins (employee_id, company_id, algoritmo, iteracoes, sal, hash, definido_em, definido_por)
       VALUES ($1, $2, $3, $4, $5, $6, now(), $7)
       ON CONFLICT (employee_id) DO UPDATE
         SET company_id = EXCLUDED.company_id, algoritmo = EXCLUDED.algoritmo, iteracoes = EXCLUDED.iteracoes,
             sal = EXCLUDED.sal, hash = EXCLUDED.hash, definido_em = now(), definido_por = EXCLUDED.definido_por`,
      [vendedora.id, req.params.id, h.algoritmo, h.iteracoes, h.sal, h.hash, req.user ? req.user.id : null]
    );
  } catch (e) {
    if (semTabela(e)) throw migrationPendente();
    throw e;
  }
  // A tabela existe: a descida volta a mandar o PIN já (sem esperar a
  // folga de 10 min de quando a migration 505 ainda não estava aplicada).
  _esquecerTabelaDePin();
  res.json({ employee_id: vendedora.id, tem_pin: true });
}));

router.delete('/:employeeId', asyncHandler(async (req, res) => {
  const vendedora = await vendedoraQuePosso(req);
  try {
    await db.query('DELETE FROM employee_pins WHERE employee_id = $1 AND company_id = $2', [vendedora.id, req.params.id]);
  } catch (e) {
    if (semTabela(e)) throw migrationPendente();
    throw e;
  }
  res.json({ employee_id: vendedora.id, tem_pin: false });
}));

// Erro com `code`, no mesmo molde de syncDevices.js.
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (!(err instanceof AppError)) return next(err);
  const code = err.details && err.details.code;
  res.status(err.statusCode).json({ error: err.message, ...(code ? { code } : {}), ...(err.details || {}) });
});

module.exports = router;
