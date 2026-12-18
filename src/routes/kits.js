// ============================================================
// AURA. — Kits e presentes (Perfumaria fase 2, migration 517, 18/12/2026)
//
// Montado em private.js sob /companies/:id/kits (requireAuth e
// requireCompanyAccess na origem). Regras e contas em services/kits.js.
//
//   GET    /kits                  lista
//   GET    /kits/:kitId           um kit, com os itens
//   POST   /kits                  cria (produto com kit_modo + itens)
//   PUT    /kits/:kitId           edita (troca os itens)
//   DELETE /kits/:kitId           desfaz o kit (apaga ou arquiva, como produto)
//   POST   /kits/:kitId/montar    { quantidade } — so kit pronto
//   POST   /kits/:kitId/desmontar { quantidade } — so kit pronto
//
// Acesso: ler = quem ve o Estoque (estoque_consulta inclusive, sem custo);
// escrever = dono, admin ou membro que mexe no estoque (mesma regra da
// transferencia: services/transferenciaDeEstoque.podeMexer). A chave
// pdv_settings.kits so esconde o menu no app: a API responde sempre (os kits
// criados continuam vendendo com a chave desligada).
//
// Preco e sempre da lojista: o POST/PUT sem preco e 400 "Digite o preco do kit.".
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const kits = require('../services/kits');
const { podeMexer } = require('../services/transferenciaDeEstoque');
const { vendaSemEstoqueLiberada } = require('../utils/vendaSemEstoque');
const { excluirProdutoComHistorico } = require('../services/excluirProduto');

function responderErro(res, err) {
  if (err instanceof kits.ErroDoKit) return res.status(err.status).json(err.body);
  if (err && err.code === '23505') {
    return res.status(409).json({ error: 'Este código já está em outro produto da loja.', code: 'KIT_CODIGO_REPETIDO' });
  }
  console.error('[kits] erro:', err && err.message);
  return res.status(500).json({ error: 'Não foi possível salvar o kit agora. Tente de novo.', code: 'KIT_ERRO' });
}

const NEGADO = { error: 'Seu acesso não permite mexer no estoque.', code: 'KIT_SEM_PERMISSAO' };

async function podeEscrever(req) {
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

function exigirEscrita(fn) {
  return async (req, res) => {
    try {
      if (!(await podeEscrever(req))) return res.status(403).json(NEGADO);
      return await fn(req, res);
    } catch (err) {
      return responderErro(res, err);
    }
  };
}

// ─── leitura ─────────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const lista = await kits.listarKits(db, req.params.id);
    return res.json({ kits: lista });
  } catch (err) {
    return responderErro(res, err);
  }
});

router.get('/:kitId', async (req, res) => {
  try {
    const kit = await kits.abrirKit(db, { companyId: req.params.id, kitId: req.params.kitId });
    if (!kit) return res.status(404).json({ error: 'Kit não encontrado.', code: 'KIT_NAO_ENCONTRADO' });
    return res.json({ kit });
  } catch (err) {
    return responderErro(res, err);
  }
});

// ─── escrita ─────────────────────────────────────────────────
async function naTransacao(fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* conexao ja caiu */ }
    throw err;
  } finally {
    client.release();
  }
}

router.post('/', exigirEscrita(async (req, res) => {
  const companyId = req.params.id;
  const pedido = kits.lerPedido(req.body);
  const kitId = await naTransacao(async (client) => {
    const componentes = await kits.conferirComponentes(client, { companyId, itens: pedido.itens });
    const custo = kits.custoDoKit(componentes);
    const { rows } = await client.query(
      `INSERT INTO products (company_id, name, price, cost_price, barcode, stock_qty, kit_modo, unit, is_active)
       VALUES ($1, $2, $3, $4, $5, 0, $6, 'un', true) RETURNING id`,
      [companyId, pedido.nome, pedido.preco, custo, pedido.barcode, pedido.kit_modo]
    );
    await kits.gravarItens(client, { companyId, kitId: rows[0].id, componentes });
    return rows[0].id;
  });
  const kit = await kits.abrirKit(db, { companyId, kitId });
  return res.status(201).json({ kit });
}));

router.put('/:kitId', exigirEscrita(async (req, res) => {
  const companyId = req.params.id;
  const pedido = kits.lerPedido(req.body);
  await naTransacao(async (client) => {
    const atual = await kits.lerKit(client, { companyId, kitId: req.params.kitId, travar: true });
    if (!atual) throw new kits.ErroDoKit(404, 'KIT_NAO_ENCONTRADO', 'Kit não encontrado.');
    if (atual.kit_modo === 'pronto' && pedido.kit_modo === 'na_hora' && Number(atual.stock_qty) > 0) {
      throw new kits.ErroDoKit(409, 'KIT_COM_ESTOQUE',
        'Desmonte os kits prontos antes de mudar para montar na hora.', { estoque: Number(atual.stock_qty) });
    }
    const componentes = await kits.conferirComponentes(client, { companyId, kitId: atual.id, itens: pedido.itens });
    await client.query(
      `UPDATE products SET name = $1, price = $2, cost_price = $3, barcode = $4, kit_modo = $5, updated_at = NOW()
        WHERE id = $6`,
      [pedido.nome, pedido.preco, kits.custoDoKit(componentes), pedido.barcode, pedido.kit_modo, atual.id]
    );
    await kits.gravarItens(client, { companyId, kitId: atual.id, componentes });
  });
  const kit = await kits.abrirKit(db, { companyId, kitId: req.params.kitId });
  return res.json({ kit });
}));

router.delete('/:kitId', exigirEscrita(async (req, res) => {
  const companyId = req.params.id;
  const atual = await kits.lerKit(db, { companyId, kitId: req.params.kitId });
  if (!atual) return res.status(404).json({ error: 'Kit não encontrado.', code: 'KIT_NAO_ENCONTRADO' });
  if (atual.kit_modo === 'pronto' && Number(atual.stock_qty) > 0) {
    return res.status(409).json({
      error: 'Desmonte os kits prontos antes de desfazer o kit.', code: 'KIT_COM_ESTOQUE', estoque: Number(atual.stock_qty),
    });
  }
  // Kit com historico (venda, baixa de componente, kit aberto gravado): so
  // arquiva. Apagar zeraria sale_items.product_id e a venda antiga perderia
  // o kit: o cancelamento nao devolveria os componentes e a reemissao da
  // NFC-e nao abriria o kit.
  const { rows: [hist] } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM sale_items WHERE product_id = $1)
         OR EXISTS (SELECT 1 FROM stock_movements WHERE kit_product_id = $1)
         OR EXISTS (SELECT 1 FROM sale_item_kit_components WHERE kit_product_id = $1) AS tem`,
    [atual.id]
  );
  if (hist && hist.tem) {
    await db.query(
      `UPDATE products SET is_active = false, updated_at = NOW() WHERE id = $1 AND company_id = $2`,
      [atual.id, companyId]
    );
    return res.json({ deleted: true, id: atual.id, archived: true });
  }
  // Sem historico: apaga (os itens do kit vao junto).
  const r = await excluirProdutoComHistorico(db, {
    pid: atual.id, cid: companyId, whereVisivel: 'id = $1 AND company_id = $2',
  });
  if (!r.found) return res.status(404).json({ error: 'Kit não encontrado.', code: 'KIT_NAO_ENCONTRADO' });
  return res.json({ deleted: true, id: atual.id, ...(r.archived ? { archived: true } : {}) });
}));

router.post('/:kitId/montar', exigirEscrita(async (req, res) => {
  const companyId = req.params.id;
  const quantidade = kits.lerQuantidadeDeKits(req.body);
  await naTransacao((client) => kits.montar(client, {
    companyId, kitId: req.params.kitId, quantidade,
    vendaSemEstoque: () => vendaSemEstoqueLiberada(client, companyId),
  }));
  const kit = await kits.abrirKit(db, { companyId, kitId: req.params.kitId });
  return res.json({ kit });
}));

router.post('/:kitId/desmontar', exigirEscrita(async (req, res) => {
  const companyId = req.params.id;
  const quantidade = kits.lerQuantidadeDeKits(req.body);
  await naTransacao((client) => kits.desmontar(client, { companyId, kitId: req.params.kitId, quantidade }));
  const kit = await kits.abrirKit(db, { companyId, kitId: req.params.kitId });
  return res.json({ kit });
}));

module.exports = router;
