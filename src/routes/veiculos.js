// ============================================================
// AURA. — Garagem do cliente (Mecanica e Autopecas fase 1, migration 521)
//
// Montado em private.js sob /companies/:id/veiculos (requireAuth e
// requireCompanyAccess na origem), junto de /service-orders e FORA de
// /customers: os mounts de /customers tem requirePlan no prefixo e dariam
// 403 ao Essencial. Sem requirePlan. Regras em services/veiculos.js.
//
//   GET    /                 lista (q, customer_id, sem_voltar_meses, limit); sem RENAVAM e chassi
//   GET    /catalogo         montadoras e modelos (mesmo formato da fase 2)
//   GET    /:vid             ficha: veiculo (com RENAVAM e chassi), cliente,
//                            garagem, historico de ordens (522), resumo, transferencias
//   POST   /                 cria (409 PLACA_JA_CADASTRADA)
//   PATCH  /:vid             edita (chave ausente = mantem)
//   POST   /:vid/transferir  { customer_id }: o carro mudou de dono
//   DELETE /:vid             arquiva
//
// Acesso: quem entra na loja le e grava, como o PATCH de clientes (o
// balcao cadastra o carro ao abrir a ordem). Transferir: so quem pode
// editar clientes (services/veiculos.podeEditarClientes, lido do banco).
//
// DADO PESSOAL: os erros sao tratados aqui (nunca next(err)), entao o
// corpo da requisicao nao vai para o Sentry; o log leva so o codigo do
// erro e a constraint, nunca a mensagem do banco nem o corpo.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const veiculos = require('../services/veiculos');
const aplicacoes = require('../services/aplicacoes');

const { ErroVeiculo, MSG } = veiculos;

function responderErro(res, err, leitura = false) {
  if (err instanceof ErroVeiculo) return res.status(err.status).json(err.body);
  // Montadora/modelo pelas regras da fase 2 (nome vazio depois de limpo, 503
  // sem a tabela): o status e o texto delas, nunca 500.
  if (err instanceof aplicacoes.ErroAplicacao) return res.status(err.status).json(err.body);
  // Sem err.message/err.detail: a mensagem do Postgres pode trazer a placa.
  console.error('[veiculos] erro:', (err && err.code) || 'sem_codigo', (err && err.constraint) || '');
  return res.status(500).json({ error: leitura ? MSG.ERRO_LEITURA : MSG.ERRO, code: 'VEICULO_ERRO' });
}

const userId = (req) => (req.user && req.user.id) || null;
// A ficha: loja, veiculo e quem pede (o historico so mostra as lojas que a
// pessoa acessa; equipe da Aura ve todas as do dono).
const quem = (req, vid) => ({
  companyId: req.params.id, vid, userId: userId(req), isStaff: !!(req.user && req.user.role === 'admin'),
});

router.get('/', async (req, res) => {
  try {
    const lista = await veiculos.listar(db, {
      lojasSql: veiculos.LOJAS_DO_DONO,
      lojasParams: [req.params.id],
      q: req.query.q,
      customerId: req.query.customer_id,
      limit: req.query.limit,
      semVoltarMeses: req.query.sem_voltar_meses,
    });
    return res.json({ veiculos: lista });
  } catch (err) {
    return responderErro(res, err, true);
  }
});

router.get('/catalogo', async (req, res) => {
  try {
    return res.json(await aplicacoes.catalogo(db, req.params.id));
  } catch (err) {
    return responderErro(res, err, true);
  }
});

router.get('/:vid', async (req, res) => {
  try {
    const f = await veiculos.ficha(db, quem(req, req.params.vid));
    if (!f) return res.status(404).json({ error: MSG.VEICULO_NAO_ENCONTRADO, code: 'VEICULO_NAO_ENCONTRADO' });
    return res.json(f);
  } catch (err) {
    return responderErro(res, err, true);
  }
});

router.post('/', async (req, res) => {
  try {
    const id = await veiculos.criar(db, { companyId: req.params.id, userId: userId(req), body: req.body || {} });
    const f = await veiculos.ficha(db, quem(req, id));
    return res.status(201).json(f);
  } catch (err) {
    return responderErro(res, err);
  }
});

router.patch('/:vid', async (req, res) => {
  try {
    const id = await veiculos.editar(db, { companyId: req.params.id, vid: req.params.vid, body: req.body || {} });
    return res.json(await veiculos.ficha(db, quem(req, id)));
  } catch (err) {
    return responderErro(res, err);
  }
});

router.post('/:vid/transferir', async (req, res) => {
  try {
    const pode = await veiculos.podeEditarClientes(db, {
      companyId: req.params.id, user: req.user, companyRole: req.companyRole,
    });
    if (!pode) {
      return res.status(403).json({ error: MSG.SEM_PERMISSAO_TRANSFERIR, code: 'VEICULO_SEM_PERMISSAO' });
    }
    const r = await veiculos.transferir(db, {
      companyId: req.params.id,
      vid: req.params.vid,
      paraCustomerId: req.body && req.body.customer_id,
      userId: userId(req),
    });
    const f = await veiculos.ficha(db, quem(req, req.params.vid));
    return res.json({ ...f, transferencia: r });
  } catch (err) {
    return responderErro(res, err);
  }
});

router.delete('/:vid', async (req, res) => {
  try {
    const id = await veiculos.arquivar(db, { companyId: req.params.id, vid: req.params.vid });
    return res.json({ ok: true, id });
  } catch (err) {
    return responderErro(res, err);
  }
});

module.exports = router;
