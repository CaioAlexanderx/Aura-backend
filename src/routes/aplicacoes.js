// ============================================================
// AURA. — Em que carro a peca serve (Mecanica e Autopecas, fase 2,
// migrations 523 e 524, 18/12/2026)
//
// Regras em services/aplicacoes.js. Contrato:
// mecanica-autopecas-16-12/mecanica-fase2-contrato.md.
//
// companyRouter, montado em private.js sob /companies/:id/aplicacoes
// (requireAuth e requireCompanyAccess na origem; somenteLeituraEmConsulta
// nas escritas):
//   GET    /catalogo              montadoras (Aura + grupo) e modelos do grupo
//   POST   /montadoras            "Outra montadora" { nome }
//   GET    /indice                indice da tela e da busca (?montadora_id=
//                                 quando a loja passa do teto)
//   GET    /produtos/:pid         a ficha da peca
//   PUT    /produtos/:pid         troca a lista inteira (chave ausente = mantem)
//   GET    /pecas                 "pecas para este carro" (a porta da fase 1)
//   GET    /serve                 "serve neste carro?" (aviso, nunca trava)
//   POST   /importar              planilha, uma linha por veiculo
//   DELETE /importacoes/:batch    desfaz a planilha
//
// meRouter, montado em /me:
//   GET    /aplicacoes/indice     o indice das lojas onde a pessoa ve o
//                                 Estoque (visao "Todas as lojas"); so leitura
//
// Acesso: ler = quem ve o Estoque (inclusive "so consulta"); gravar =
// dono, admin ou membro que mexe no estoque (a regra dos Kits e do mapa
// olfativo: services/transferenciaDeEstoque.podeMexer).
//
// PLANO: sem requirePlan (Essencial). A frente 'mecanica' e gate de tela no
// app; a API responde para qualquer loja.
// ============================================================
'use strict';

const express = require('express');
const zlib = require('zlib');
const db = require('../config/database');
const aplicacoes = require('../services/aplicacoes');
const { podeMexer } = require('../services/transferenciaDeEstoque');
const { requireAuth } = require('../middleware/auth');

const NEGADO = { error: 'Seu acesso não permite mexer no estoque.', code: 'APLICACAO_SEM_PERMISSAO' };

function responderErro(res, err, onde) {
  if (err instanceof aplicacoes.ErroAplicacao) return res.status(err.status).json(err.body);
  console.error(`[aplicacoes] ${onde}:`, err && err.message);
  return res.status(500).json({ error: 'Não foi possível concluir agora. Tente de novo.', code: 'APLICACAO_ERRO' });
}

async function podeEscreverNoEstoque(req) {
  if (!req.user) return false;
  if (req.user.role === 'admin' || req.companyRole === 'owner' || req.companyRole === 'admin') return true;
  const { rows } = await db.query(
    `SELECT (c.owner_id = $2) AS is_owner, cm.role_label, cm.permissions
       FROM companies c
       LEFT JOIN company_members cm
         ON cm.company_id = c.id AND cm.user_id = $2
        AND cm.status = 'active' AND cm.is_active = true
      WHERE c.id = $1`,
    [req.params.id, req.user.id]
  );
  const r = rows[0];
  if (!r) return false;
  let permissions = r.permissions;
  if (typeof permissions === 'string') {
    try { permissions = JSON.parse(permissions); } catch (_) { permissions = null; }
  }
  return podeMexer({ isOwner: r.is_owner, roleLabel: r.role_label, permissions });
}

const userId = (req) => (req.user && req.user.id) || null;

/**
 * O indice passa de 1 MB numa loja grande (20.000 pecas com 10 veiculos
 * cada: ~6 MB de JSON, ~1,3 MB em gzip, medido em 18/12/2026) e o servidor
 * nao comprime as respostas. Aqui o gzip e feito na rota, quando o
 * navegador aceita.
 */
function enviarJson(req, res, corpo) {
  const texto = JSON.stringify(corpo);
  const aceita = String(req.headers['accept-encoding'] || '');
  if (texto.length < 32 * 1024 || !/\bgzip\b/.test(aceita)) return res.json(corpo);
  zlib.gzip(texto, { level: 6 }, (err, buf) => {
    if (err) return res.json(corpo);
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.set('Content-Encoding', 'gzip');
    res.set('Vary', 'Accept-Encoding');
    return res.end(buf);
  });
}

// ─── /companies/:id/aplicacoes ───────────────────────────────
const companyRouter = express.Router({ mergeParams: true });

companyRouter.get('/catalogo', async (req, res) => {
  try {
    return res.json(await aplicacoes.catalogo(db, req.params.id));
  } catch (err) {
    return responderErro(res, err, 'catalogo');
  }
});

companyRouter.post('/montadoras', async (req, res) => {
  try {
    if (!(await podeEscreverNoEstoque(req))) return res.status(403).json(NEGADO);
    const r = await aplicacoes.criarMontadora(db, req.params.id, (req.body || {}).nome);
    return res.status(r.criada ? 201 : 200).json({ montadora: r.montadora });
  } catch (err) {
    return responderErro(res, err, 'montadora');
  }
});

companyRouter.get('/indice', async (req, res) => {
  try {
    const montadoraId = typeof req.query.montadora_id === 'string' && req.query.montadora_id ? req.query.montadora_id : null;
    if (montadoraId && !/^[0-9a-f-]{36}$/i.test(montadoraId)) return res.status(400).json({ error: 'Montadora inválida.', code: 'APLICACAO_INVALIDA' });
    const corpo = await aplicacoes.indice(db, { companyId: req.params.id, montadoraId });
    return enviarJson(req, res, corpo);
  } catch (err) {
    return responderErro(res, err, 'indice');
  }
});

companyRouter.get('/produtos/:pid', async (req, res) => {
  try {
    return res.json(await aplicacoes.abrirPeca(db, { companyId: req.params.id, productId: req.params.pid }));
  } catch (err) {
    return responderErro(res, err, 'ficha');
  }
});

companyRouter.put('/produtos/:pid', async (req, res) => {
  try {
    if (!(await podeEscreverNoEstoque(req))) return res.status(403).json(NEGADO);
    const ficha = await aplicacoes.gravarPeca(db, {
      companyId: req.params.id, productId: req.params.pid, body: req.body, userId: userId(req),
    });
    return res.json(ficha);
  } catch (err) {
    return responderErro(res, err, 'gravar');
  }
});

companyRouter.get('/pecas', async (req, res) => {
  try {
    return res.json(await aplicacoes.pecasParaOCarro(db, req.params.id, req.query || {}));
  } catch (err) {
    return responderErro(res, err, 'pecas do carro');
  }
});

companyRouter.get('/serve', async (req, res) => {
  try {
    return res.json(await aplicacoes.serve(db, req.params.id, req.query || {}));
  } catch (err) {
    return responderErro(res, err, 'serve');
  }
});

companyRouter.post('/importar', async (req, res) => {
  try {
    if (!(await podeEscreverNoEstoque(req))) return res.status(403).json(NEGADO);
    const b = req.body || {};
    return res.json(await aplicacoes.importar(db, {
      companyId: req.params.id, linhas: b.linhas, userId: userId(req), batchId: b.batch_id,
    }));
  } catch (err) {
    return responderErro(res, err, 'importar');
  }
});

companyRouter.delete('/importacoes/:batch', async (req, res) => {
  try {
    if (!(await podeEscreverNoEstoque(req))) return res.status(403).json(NEGADO);
    return res.json(await aplicacoes.desfazerImportacao(db, req.params.id, req.params.batch));
  } catch (err) {
    return responderErro(res, err, 'desfazer');
  }
});

// ─── /me/aplicacoes ──────────────────────────────────────────
const meRouter = express.Router();
meRouter.use('/aplicacoes', requireAuth);

meRouter.get('/aplicacoes/indice', async (req, res) => {
  try {
    const { lojasDoUsuario } = require('../services/estoquePorLoja');
    const lojas = await lojasDoUsuario(req.user.id);
    const ids = lojas.map((l) => l.id);
    if (ids.length === 0) return res.json({ versao: 1, completo: true, total_aplicacoes: 0, montadoras: [], modelos: [], pecas: [] });
    return enviarJson(req, res, await aplicacoes.indice(db, { companyIds: ids }));
  } catch (err) {
    return responderErro(res, err, 'indice das lojas');
  }
});

module.exports = { companyRouter, meRouter };
