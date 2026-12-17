// ============================================================
// AURA. — Salão: mesas da loja (Adegas e Bares, fase 1, migration 512)
//
// Montado em private.js sob /mesas (o /companies/:id e o
// requireCompanyAccess vem de la).
//
// GET    /mesas            → { mesas: [Mesa], balcao: [ComandaResumo] }
// POST   /mesas            → 201 { mesa }   ({ numero, nome?, lugares? })
// PATCH  /mesas/:mesaId    → { mesa }       ({ numero?, nome?, lugares? })
// DELETE /mesas/:mesaId    → { ok }         (desativa a mesa)
//
// Mesa = { id, numero, nome, lugares, comandas: [ComandaResumo], pessoas,
//          total, aberta_desde }. Mesa sem comanda aberta = livre (comandas
//          vazia, pessoas 0, total 0, aberta_desde null).
// ComandaResumo = { id, number, name, pessoas, subtotal, items_count,
//                   opened_at, couvert, couvert_total, couvert_pago }.
// `couvert` e o MESMO objeto das leituras da comanda ({ unit, pessoas,
// total, motivo, pago } ou null): e o que o app deve ler. couvert_total e
// couvert_pago ficam por compatibilidade (o app tambem aceita couvert_pago).
// subtotal e items_count sao o PENDENTE (sem item cobrado, 392, nem
// cancelado, 511), igual a lista de comandas. `total` da mesa = soma de
// subtotal + couvert_total das comandas dela, sem o couvert ja pago (o 10% e
// opcional e decidido na hora de cobrar: fica com o app).
//
// GATE (services/salao.js): modulo "salao" (plano Negocio ou superior, lido
// do banco). Na escrita, tambem comanda_enabled. Tudo pelo company_id da
// rota: mesa e comanda de uma loja nunca aparecem em outra (multi-CNPJ).
//
// Numero repetido entre as ativas: 409 MESA_NUMERO_EM_USO. Tirar mesa com
// comanda aberta: 409 MESA_COM_COMANDA (transfira ou cobre antes).
//
// BAR E COZINHA (513, fase 2, 17/12/2026): com a 513 o GET ganha, por mesa,
// `pronto_para_levar` (algum cartao pronto e nao entregue) e `atrasado`
// ('bar'|'cozinha'|null: o setor do cartao mais atrasado), e no topo
// `pedidos_saindo` (cartoes nao entregues da loja, os mesmos da tela Bar e
// cozinha). O ComandaResumo nao muda (o estado por comanda do balcao esta
// em GET /preparo e em GET /comandas/:number). Os cartoes vem de services/barCozinha.js. Sem a 513: igual a fase 1.
//
// NOITES (514, fase 3, 17/12/2026): o GET ganha no topo `noite_agora`
// ({ id, atracao, hora, couvert } ou null): a noite nao cancelada cuja janela
// (data 12:00 -> data+1 06:00, Brasilia) cobre agora, com ou sem couvert, so
// com o modulo "noites". E o selo "Ao vivo" da tela. services/noites.js.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const salao = require('../services/salao');
const { temItemVenda, temCancelamento, soValendo } = require('../services/comandaSaleHooks');
const barCozinha = require('../services/barCozinha');
const noitesSvc = require('../services/noites');

const round2 = (n) => Math.round(n * 100) / 100;
const { erro } = salao;

function falhar(res, err, contexto) {
  if (err && err.status) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  if (err && err.code === '23505') {
    return res.status(409).json({ error: 'Já existe uma mesa com esse número.', code: 'MESA_NUMERO_EM_USO' });
  }
  if (err && (err.code === '42P01' || err.code === '42703')) {
    return res.status(503).json({ error: 'O Salão ainda não está disponível. Tente de novo em instantes.', code: 'SALAO_UNAVAILABLE' });
  }
  console.error(`[mesas:${contexto}]`, err && err.message);
  return res.status(500).json({ error: 'Não deu para concluir agora. Tente de novo em instantes.' });
}

function numeroEmUso(numero) {
  return erro(409, `Já existe a mesa ${numero}. Escolha outro número.`, 'MESA_NUMERO_EM_USO');
}

function mesaInvalida() {
  return erro(404, 'Mesa não encontrada nesta loja.', 'MESA_NOT_FOUND');
}

// Campos do corpo. parcial = PATCH (so o que veio).
function lerCampos(body, parcial) {
  const b = body || {};
  const out = {};
  if (!parcial || b.numero !== undefined) {
    const n = salao.numeroDaMesa(b.numero);
    if (!n) throw erro(400, 'Informe o número da mesa (1 a 999).', 'MESA_NUMERO_INVALIDO');
    out.numero = n;
  }
  if (!parcial || b.nome !== undefined) out.nome = salao.nomeDaMesa(b.nome);
  if (!parcial || b.lugares !== undefined) {
    const l = salao.inteiroEntre(b.lugares, 1, 99);
    if (Number.isNaN(l)) throw erro(400, 'Informe de 1 a 99 lugares.', 'MESA_LUGARES_INVALIDO');
    out.lugares = l === undefined ? null : l;
  }
  return out;
}

// Das comandas da mesa, o setor do cartao mais atrasado (alem do limite).
function maisAtrasado(estados) {
  let melhor = null;
  for (const e of estados) {
    if (e && e.atrasado && (!melhor || e._excesso > melhor._excesso)) melhor = e;
  }
  return melhor ? melhor.atrasado : null;
}

// ─── GET /mesas ──────────────────────────────────────────────
router.get('/', async function (req, res) {
  const companyId = req.params.id;
  try {
    await salao.assertSalao(db, companyId);
    const comVenda = await temItemVenda(db);
    const valendo = soValendo(await temCancelamento(db), 'i');
    const pendente = comVenda ? `i.sale_id IS NULL${valendo}` : `TRUE${valendo}`;

    const { rows: mesas } = await db.query(
      `SELECT id, numero, nome, lugares FROM pdv_mesas
        WHERE company_id = $1 AND ativa
        ORDER BY numero ASC`,
      [companyId]
    );
    const { rows: comandas } = await db.query(
      `SELECT c.id, c.number, c.name, c.pessoas, c.opened_at, c.mesa_id,
              c.couvert_unit, c.couvert_pessoas, c.couvert_motivo, c.couvert_sale_id,
              COUNT(i.id) FILTER (WHERE ${pendente})::int AS items_count,
              COALESCE(SUM(i.quantity * i.unit_price) FILTER (WHERE ${pendente}), 0) AS subtotal
         FROM pdv_comandas c
         LEFT JOIN pdv_comanda_items i ON i.comanda_id = c.id
        WHERE c.company_id = $1 AND c.status = 'open'
        GROUP BY c.id
        ORDER BY c.opened_at ASC, c.number ASC
        LIMIT 500`,
      [companyId]
    );

    // 513: estado do bar/cozinha por comanda.
    const preparo = (await barCozinha.temBarCozinha(db))
      ? barCozinha.resumoDoSalao((await barCozinha.carregarCartoes(db, companyId)).cartoes)
      : null;

    const porMesa = new Map(mesas.map((m) => [m.id, []]));
    const balcao = [];
    for (const c of comandas) {
      const resumo = {
        id: c.id,
        number: Number(c.number),
        name: c.name || null,
        pessoas: c.pessoas == null ? null : Number(c.pessoas),
        subtotal: round2(Number(c.subtotal) || 0),
        items_count: Number(c.items_count) || 0,
        opened_at: c.opened_at,
        couvert: salao.couvertOut(c),
        couvert_total: salao.couvertTotal(c),
        // O couvert ja foi cobrado (uma venda em partes levou a linha).
        couvert_pago: !!c.couvert_sale_id,
      };
      // Comanda numa mesa que nao esta mais ativa (nao deveria acontecer: o
      // DELETE barra) aparece no balcao, para nao sumir da tela.
      if (c.mesa_id && porMesa.has(c.mesa_id)) porMesa.get(c.mesa_id).push(resumo);
      else balcao.push(resumo);
    }
    balcao.sort((a, b) => a.number - b.number);

    // 514: a noite de agora (selo "Ao vivo"); null sem noite, modulo ou 514.
    const noiteAgora = await noitesSvc.noiteAgoraDoSalao(db, companyId);

    res.json({
      noite_agora: noiteAgora,
      mesas: mesas.map((m) => {
        const cs = porMesa.get(m.id);
        const out = {
          ...salao.mesaOut(m),
          comandas: cs,
          pessoas: cs.reduce((s, c) => s + (c.pessoas || 0), 0),
          // So o couvert que falta cobrar entra no total da mesa.
          total: round2(cs.reduce((s, c) => s + c.subtotal + (c.couvert_pago ? 0 : c.couvert_total), 0)),
          aberta_desde: cs.length ? cs[0].opened_at : null,
        };
        if (preparo) {
          const estados = cs.map((c) => preparo.porComanda.get(c.id));
          out.pronto_para_levar = estados.some((e) => e && e.pronto_para_levar);
          out.atrasado = maisAtrasado(estados);
        }
        return out;
      }),
      balcao,
      ...(preparo ? { pedidos_saindo: preparo.pedidos_saindo } : {}),
    });
  } catch (err) {
    falhar(res, err, 'GET:lista');
  }
});

// ─── POST /mesas ─────────────────────────────────────────────
router.post('/', async function (req, res) {
  const companyId = req.params.id;
  try {
    await salao.assertSalao(db, companyId, { escrita: true });
    const campos = lerCampos(req.body, false);
    const { rows } = await db.query(
      `INSERT INTO pdv_mesas (company_id, numero, nome, lugares)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (company_id, numero) WHERE ativa DO NOTHING
       RETURNING id, numero, nome, lugares`,
      [companyId, campos.numero, campos.nome, campos.lugares]
    );
    if (!rows.length) throw numeroEmUso(campos.numero);
    res.status(201).json({ mesa: salao.mesaOut(rows[0]) });
  } catch (err) {
    falhar(res, err, 'POST');
  }
});

// ─── PATCH /mesas/:mesaId ────────────────────────────────────
router.patch('/:mesaId', async function (req, res) {
  const companyId = req.params.id;
  try {
    await salao.assertSalao(db, companyId, { escrita: true });
    if (!salao.UUID_RE.test(String(req.params.mesaId))) throw mesaInvalida();
    const campos = lerCampos(req.body, true);
    const chaves = Object.keys(campos);
    if (campos.numero) {
      const { rows: outra } = await db.query(
        'SELECT 1 FROM pdv_mesas WHERE company_id = $1 AND numero = $2 AND ativa AND id <> $3 LIMIT 1',
        [companyId, campos.numero, req.params.mesaId]
      );
      if (outra.length) throw numeroEmUso(campos.numero);
    }
    const { rows } = await db.query(
      chaves.length
        ? `UPDATE pdv_mesas SET ${chaves.map((k, i) => `${k} = $${i + 3}`).join(', ')}
            WHERE id = $1 AND company_id = $2 AND ativa
            RETURNING id, numero, nome, lugares`
        : `SELECT id, numero, nome, lugares FROM pdv_mesas WHERE id = $1 AND company_id = $2 AND ativa`,
      [req.params.mesaId, companyId, ...chaves.map((k) => campos[k])]
    );
    if (!rows.length) throw mesaInvalida();
    res.json({ mesa: salao.mesaOut(rows[0]) });
  } catch (err) {
    // Duas edicoes ao mesmo tempo: o indice unico das ativas pega o numero
    // repetido que passou pela conferencia acima.
    if (err && err.code === '23505') {
      return falhar(res, numeroEmUso(salao.numeroDaMesa((req.body || {}).numero)), 'PATCH');
    }
    falhar(res, err, 'PATCH');
  }
});

// ─── DELETE /mesas/:mesaId ───────────────────────────────────
// Desativa (o historico das comandas continua apontando para ela). Com
// comanda aberta: 409. A trava da linha da mesa segura um lancamento na
// mesma hora (o lancamento confere a mesa com FOR SHARE).
router.delete('/:mesaId', async function (req, res) {
  const companyId = req.params.id;
  let client = null;
  try {
    await salao.assertSalao(db, companyId, { escrita: true });
    if (!salao.UUID_RE.test(String(req.params.mesaId))) throw mesaInvalida();
    client = await db.connect();
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, numero FROM pdv_mesas WHERE id = $1 AND company_id = $2 AND ativa FOR UPDATE`,
      [req.params.mesaId, companyId]
    );
    if (!rows.length) throw mesaInvalida();
    const { rows: abertas } = await client.query(
      `SELECT number FROM pdv_comandas
        WHERE company_id = $1 AND mesa_id = $2 AND status = 'open'
        ORDER BY number LIMIT 1`,
      [companyId, req.params.mesaId]
    );
    if (abertas.length) {
      throw erro(409, `A mesa ${Number(rows[0].numero)} tem a comanda ${Number(abertas[0].number)} aberta. Cobre ou transfira a comanda antes de tirar a mesa.`, 'MESA_COM_COMANDA');
    }
    await client.query('UPDATE pdv_mesas SET ativa = FALSE WHERE id = $1', [req.params.mesaId]);
    await client.query('COMMIT');
    client.release();
    client = null;
    res.json({ ok: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    falhar(res, err, 'DELETE');
  } finally {
    if (client) client.release();
  }
});

module.exports = router;
