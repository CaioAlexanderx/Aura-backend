// ============================================================
// AURA. — Limite de notas do Essencial (F1-4). Só leitura.
//
//   GET /companies/:id/notas/limite
//     { limite: 150|null, usadas, estado, mes: 'AAAA-MM', mes_anterior }
//     Acesso: requireAuth + requireCompanyAccess no mount de
//     /companies/:id (private.js), como a lista de Notas.
//
//   GET /me/notas/limite   (visão "Todas as lojas")
//     { mes, lojas: [{ company_id, nome, limite, usadas, estado, mes, mes_anterior }] }
//     Só as lojas do usuário (dono ou membro ativo) que têm limite. Cada
//     CNPJ com a sua conta: nada se soma.
//
// Sempre 200: falha na contagem devolve a resposta neutra (limite null) e o
// app esconde o aviso. Nada aqui trava emissão. Regras em
// services/limiteDeNotas.js.
// ============================================================
'use strict';

const express = require('express');
const db = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const svc = require('../services/limiteDeNotas');

const companyRouter = express.Router({ mergeParams: true });

companyRouter.get('/', async (req, res) => {
  const out = await svc.limiteDeNotas(db, req.params.id);
  res.set('Cache-Control', 'no-store');
  res.json(out);
});

const meRouter = express.Router();

meRouter.get('/notas/limite', requireAuth, async (req, res) => {
  const out = await svc.limiteDasLojas(db, req.user.id);
  res.set('Cache-Control', 'no-store');
  res.json(out);
});

module.exports = { companyRouter, meRouter };
