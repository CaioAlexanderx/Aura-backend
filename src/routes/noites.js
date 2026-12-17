// ============================================================
// AURA. — Noites: agenda de musica ao vivo (migration 514)
// Adegas e Bares, fase 3 (16/12/2026). Contrato: fase3-contrato.md.
//
// Montado em private.js sob /noites (o /companies/:id e o
// requireCompanyAccess vem de la).
//
// GET    /noites?de=YYYY-MM-DD&ate=YYYY-MM-DD → {noites} (sem as canceladas;
//                                    sem parametros: de hoje ate +60 dias)
// GET    /noites/agenda-texto        → {texto} (proximas noites, uma por
//                                    linha, para colar no WhatsApp)
// POST   /noites                     → 201 {noite}
// PATCH  /noites/:noiteId            → {noite}
// DELETE /noites/:noiteId            → {ok, noite, comandas_sem_couvert} (cancela:
//                                    grava cancelada_em e tira o couvert
//                                    automatico das comandas abertas dela)
// GET    /noites/:noiteId/resultado  → {noite, couvert_cobrado, pessoas_couvert,
//                                    couvert_retirado_pessoas, cache, saldo,
//                                    consumo, pessoas, consumo_por_pessoa,
//                                    taxa_servico} (ver services/noites.js)
//
// GATE (leitura e escrita): o modulo "noites" (plano Negocio ou superior, ou
// override do ClientsAdmin) E comanda_enabled em companies.pdv_settings,
// lidos do BANCO (o JWT nunca revalida).
// Plano sem noites: 403 NOITES_PLANO. Comanda desligada: 403
// COMANDA_DISABLED (mesmo codigo de routes/comandas.js), menos no DELETE.
// Com a comanda desligada a agenda publica (endpoint e vitrine) some.
//
// Sem a 514 (deploy antes da migration): a lista e a agenda saem vazias e o
// resto responde 503 NOITES_UNAVAILABLE.
//
// Multi-CNPJ: tudo pelo company_id da rota; noite de uma loja nunca aparece
// (nem e alterada) por outra.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const noites = require('../services/noites');
const { COLUNAS_DO_PLANO } = require('../services/salao');
const { temSalao } = require('../services/comandaSaleHooks');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function erro(status, message, code, extra) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  if (extra) e.extra = extra;
  return e;
}

function semTabela(err) {
  return !!err && (err.code === '42P01' || err.code === '42703');
}

function falhar(res, err, contexto) {
  if (err && err.status) {
    return res.status(err.status).json({ error: err.message, code: err.code, ...(err.extra || {}) });
  }
  if (semTabela(err)) {
    return res.status(503).json({ error: 'As noites ainda não estão disponíveis. Tente de novo em instantes.', code: 'NOITES_UNAVAILABLE' });
  }
  console.error(`[noites:${contexto}]`, err && err.message);
  return res.status(500).json({ error: 'Não deu para concluir agora. Tente de novo em instantes.' });
}

// `exigeComanda: false` so no DELETE: com a comanda desligada a loja ainda
// precisa tirar a noite da agenda (revisao do PR #1258).
async function assertNoitesLiberadas(companyId, { exigeComanda = true } = {}) {
  const { rows } = await db.query(
    `SELECT ${COLUNAS_DO_PLANO}, pdv_settings->>'comanda_enabled' AS comanda FROM companies c WHERE id = $1`,
    [companyId]
  );
  if (!rows.length) throw erro(404, 'Empresa não encontrada');
  const plan = rows[0].plan || 'essencial';
  if (!noites.planoTemNoites(plan, rows[0].module_overrides)) {
    throw erro(403, 'As noites fazem parte do plano Negócio.', 'NOITES_PLANO', {
      required_plans: noites.PLANOS_COM_NOITES, current_plan: plan,
    });
  }
  if (exigeComanda && rows[0].comanda !== 'true') {
    throw erro(403, 'Ligue "Comandas" em Configurações › Caixa para usar as noites.', 'COMANDA_DISABLED');
  }
}

function quemFez(req) {
  return req.user && UUID_RE.test(String(req.user.id || '')) ? req.user.id : null;
}

async function carregarNoite(companyId, noiteId) {
  if (!UUID_RE.test(String(noiteId || ''))) return null;
  const { rows } = await db.query(
    `SELECT ${noites.COLUNAS_DA_NOITE} FROM pdv_noites WHERE id = $1 AND company_id = $2`,
    [noiteId, companyId]
  );
  return rows[0] || null;
}

function naoAchou(res) {
  return res.status(404).json({ error: 'Noite não encontrada.', code: 'NOITE_NOT_FOUND' });
}

// ─── GET /noites ─────────────────────────────────────────────
router.get('/', async function (req, res) {
  try {
    await assertNoitesLiberadas(req.params.id);
    const q = req.query || {};
    const de = q.de ? noites.dataValida(String(q.de)) : null;
    const ate = q.ate ? noites.dataValida(String(q.ate)) : null;
    if ((q.de && !de) || (q.ate && !ate)) {
      return res.status(400).json({ error: 'Datas no formato AAAA-MM-DD.' });
    }
    if (de && ate && ate < de) {
      return res.status(400).json({ error: 'A data final vem antes da inicial.' });
    }
    const rows = await noites.listarNoites(db, req.params.id, { de, ate });
    res.json({ noites: rows.map(noites.noiteOut) });
  } catch (err) {
    if (semTabela(err)) return res.json({ noites: [] });
    falhar(res, err, 'GET:lista');
  }
});

// ─── GET /noites/agenda-texto ────────────────────────────────
// Antes de /:noiteId. As proximas noites (de hoje ate +60 dias), todas as nao
// canceladas: e a loja que copia e escolhe onde colar.
router.get('/agenda-texto', async function (req, res) {
  try {
    await assertNoitesLiberadas(req.params.id);
    const rows = await noites.listarNoites(db, req.params.id);
    res.json({ texto: noites.textoDaAgenda(rows) });
  } catch (err) {
    if (semTabela(err)) return res.json({ texto: '' });
    falhar(res, err, 'GET:agenda-texto');
  }
});

// ─── POST /noites ────────────────────────────────────────────
router.post('/', async function (req, res) {
  try {
    await assertNoitesLiberadas(req.params.id);
    const v = noites.validarNoite(req.body, false);
    if (v.error) return res.status(400).json({ error: v.error, code: 'NOITE_INVALIDA' });
    const c = v.campos;
    const { rows } = await db.query(
      `INSERT INTO pdv_noites
         (company_id, data, hora, atracao, couvert, cache, observacao, publicar_na_loja, created_by)
       VALUES ($1, $2::date, $3::time, $4, $5, $6, $7, $8, $9)
       RETURNING ${noites.COLUNAS_DA_NOITE}`,
      [req.params.id, c.data, c.hora, c.atracao, c.couvert, c.cache, c.observacao, c.publicar_na_loja, quemFez(req)]
    );
    res.status(201).json({ noite: noites.noiteOut(rows[0]) });
  } catch (err) {
    falhar(res, err, 'POST');
  }
});

// ─── PATCH /noites/:noiteId ──────────────────────────────────
// Mesmos campos do POST, so os que vierem. Noite cancelada nao muda (409).
const COLUNA_DO_CAMPO = {
  data: 'data = $X::date',
  hora: 'hora = $X::time',
  atracao: 'atracao = $X',
  couvert: 'couvert = $X',
  cache: 'cache = $X',
  observacao: 'observacao = $X',
  publicar_na_loja: 'publicar_na_loja = $X',
};

router.patch('/:noiteId', async function (req, res) {
  const companyId = req.params.id;
  try {
    await assertNoitesLiberadas(companyId);
    if (!UUID_RE.test(String(req.params.noiteId))) return naoAchou(res);
    const v = noites.validarNoite(req.body, true);
    if (v.error) return res.status(400).json({ error: v.error, code: 'NOITE_INVALIDA' });
    const sets = [];
    const params = [req.params.noiteId, companyId];
    for (const [campo, valor] of Object.entries(v.campos)) {
      params.push(valor);
      sets.push(COLUNA_DO_CAMPO[campo].replace('$X', `$${params.length}`));
    }
    const { rows } = await db.query(
      `UPDATE pdv_noites SET ${sets.join(', ')}
        WHERE id = $1 AND company_id = $2 AND cancelada_em IS NULL
        RETURNING ${noites.COLUNAS_DA_NOITE}`,
      params
    );
    if (!rows.length) {
      const atual = await carregarNoite(companyId, req.params.noiteId);
      if (!atual) return naoAchou(res);
      return res.status(409).json({ error: 'Esta noite foi cancelada e não pode mais ser alterada.', code: 'NOITE_CANCELADA' });
    }
    res.json({ noite: noites.noiteOut(rows[0]) });
  } catch (err) {
    falhar(res, err, 'PATCH');
  }
});

// ─── DELETE /noites/:noiteId ─────────────────────────────────
// Cancela (a linha fica, com cancelada_em). Cancelar de novo devolve a mesma.
// Na MESMA transacao, as comandas abertas ligadas a noite com o couvert
// automatico intacto (nao pago, sem ajuste manual) perdem o couvert e a
// noite: `comandas_sem_couvert` diz quantas. As ajustadas a mao ficam.
// Funciona com a comanda desligada (so o modulo e exigido).
router.delete('/:noiteId', async function (req, res) {
  const companyId = req.params.id;
  let client = null;
  try {
    await assertNoitesLiberadas(companyId, { exigeComanda: false });
    if (!UUID_RE.test(String(req.params.noiteId))) return naoAchou(res);
    // Sondada antes do BEGIN: um 42703 dentro da transacao a abortaria.
    const comSalao = await temSalao(db);
    client = await db.connect();
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE pdv_noites SET cancelada_em = COALESCE(cancelada_em, NOW())
        WHERE id = $1 AND company_id = $2
        RETURNING ${noites.COLUNAS_DA_NOITE}`,
      [req.params.noiteId, companyId]
    );
    if (!rows.length) {
      await client.query('ROLLBACK');
      return naoAchou(res);
    }
    const limpas = await noites.tirarCouvertAutomatico(client, companyId, rows[0].id, comSalao);
    await client.query('COMMIT');
    res.json({ ok: true, noite: noites.noiteOut(rows[0]), comandas_sem_couvert: limpas });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    falhar(res, err, 'DELETE');
  } finally {
    if (client) client.release();
  }
});

// ─── GET /noites/:noiteId/resultado ──────────────────────────
router.get('/:noiteId/resultado', async function (req, res) {
  const companyId = req.params.id;
  try {
    await assertNoitesLiberadas(companyId);
    const noite = await carregarNoite(companyId, req.params.noiteId);
    if (!noite) return naoAchou(res);
    const resultado = await noites.resultadoDaNoite(db, companyId, noite);
    res.json({ noite: noites.noiteOut(noite), ...resultado });
  } catch (err) {
    falhar(res, err, 'GET:resultado');
  }
});

module.exports = router;
