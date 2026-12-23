// ============================================================
// AURA. — Estoque offline: estoque.entrada e estoque.ajuste do /sync/push
// (ap-13b; o contrato chamava de ap-36)
//
// Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 3 (estoque.*). Sempre
// DELTA (princípio 2: o aparelho nunca manda "o saldo agora é 7").
//
// estoque.entrada — a mesma entrada de mercadoria do online
//   (POST /products/:pid/stock-entries → services/entradaDeMercadoria.js):
//   produtoVisivel + travarVariantes + darEntradaNoProduto, com custo médio,
//   fornecedor (só supplier_id que já existe) e lote/validade. O movimento
//   'in'/'entrada' leva created_at = feito_em e reference_id = op_id.
//
// estoque.ajuste — o mesmo ajuste sem piso da conferência de estoque
//   (services/conferenciaDeEstoque.js: travarLinhas, somarNoEstoque,
//   lancarMovimentos, calcularAjuste). O aparelho manda `delta`, ou
//   `contado` + `saldo_visto` (o saldo que ele via na hora da contagem): o
//   servidor aplica contado - saldo_visto sobre o saldo ATUAL (venda que
//   chegou no meio fica mantida). Movimento 'adjustment' com quantity
//   positiva (convenção da tabela), reference_type 'ajuste_offline',
//   reference_id = op_id e o sinal no texto ("Ajuste offline: -2").
//   Como na conferência, só produto DESTA loja (produto compartilhado de
//   outra loja do grupo tem o estoque lá).
//
// D5 — nunca recusa por estoque: saldo abaixo de zero depois da operação
// vira pendência ESTOQUE_NEGATIVO (mesmo formato da venda). O que mudou no
// servidor enquanto o aparelho estava offline não recusa: a operação fica
// gravada em sync_ops como `pendente`, SEM mexer no estoque, com uma
// pendência que diz o que não foi aplicado (a lojista lança online):
//   PRODUTO_APAGADO / PRODUTO_INDISPONIVEL / VARIANTE_APAGADA (mesma
//   conferência da venda offline), VARIANTE_INATIVA, GRADE_DIVERGENTE
//   (produto ganhou ou perdeu grade), PRODUTO_DE_OUTRA_LOJA e
//   SERVICO_SEM_ESTOQUE (ajuste). Cada uma leva `operacao` e `delta`.
// Fornecedor apagado na entrada: entra sem fornecedor + FORNECEDOR_APAGADO.
// Rejeitada: payload torto, produto de OUTRO dono (PRODUTO_INVALIDO),
// variante de outro produto (VARIANTE_INVALIDA).
//
// ACESSO (revisão do ap-13b): o /sync/push não dá ao login mais do que ele
// tem online. Vale quem fez o push (o token; `user_id` da operação é só
// atribuição, e o PIN não é login), com as MESMAS regras das rotas online:
//   - estoque.entrada: "estoque só consulta" não grava (403 em
//     POST /products/:pid/stock-entries, middleware/estoqueSoConsulta.js);
//   - estoque.ajuste: só quem mexe no estoque (podeMexer, como o aplicar da
//     conferência);
//   - custo_unit: quem não vê custo não grava custo (online o middleware
//     tira o unit_cost do corpo): a entrada entra SEM custo.
// Sem acesso a operação não é recusada nem perdida: fica `pendente`, sem
// mexer no estoque, com SEM_PERMISSAO_ESTOQUE (operacao, delta); o custo
// descartado vira CUSTO_NAO_APLICADO (sem o valor: a pendência é lida por
// quem não vê custo).
// ============================================================
'use strict';

const db = require('../../config/database');
const vendaOffline = require('./vendaOffline');
const entradaDeMercadoria = require('../entradaDeMercadoria');
const conferencia = require('../conferenciaDeEstoque');
const { naTransacao, adiar } = require('./transacaoDaOp');
const { ehSoConsulta, podeVerCusto } = require('../../middleware/estoqueSoConsulta');
const { podeMexer } = require('../transferenciaDeEstoque');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ehUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const QTD_MAX = 1e6;
const arred3 = (n) => Math.round(Number(n) * 1000) / 1000;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const texto = (v, max) => (typeof v === 'string' ? v.replace(/\u0000/g, '').toWellFormed().trim().slice(0, max) || null : null);

function rejeitar(code, mensagem, extra = {}) {
  return { status: 'rejeitada', erro: { code, mensagem, ...extra } };
}

/** Confere o payload sem banco. tipo = 'entrada' | 'ajuste'. Pura. */
function lerEstoque(payload, tipo) {
  const p = payload;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return rejeitar('PAYLOAD_INVALIDO', 'payload ausente.');
  if (!ehUuid(p.product_id)) return rejeitar('PAYLOAD_INVALIDO', 'product_id deve ser um UUID.', { campo: 'product_id' });
  if (p.variant_id != null && !ehUuid(p.variant_id)) return rejeitar('PAYLOAD_INVALIDO', 'variant_id deve ser um UUID.', { campo: 'variant_id' });
  if (p.nome != null && typeof p.nome !== 'string') return rejeitar('PAYLOAD_INVALIDO', 'nome deve ser texto.', { campo: 'nome' });
  if (p.motivo != null && typeof p.motivo !== 'string') return rejeitar('PAYLOAD_INVALIDO', 'motivo deve ser texto.', { campo: 'motivo' });
  const base = {
    product_id: p.product_id.toLowerCase(),
    variant_id: p.variant_id ? p.variant_id.toLowerCase() : null,
    nome: texto(p.nome, 200),
    motivo: texto(p.motivo, 200),
  };
  if (tipo === 'entrada') {
    // ap-36b: a chave da tentativa online que estourou o prazo (o app guardou
    // na fila a mesma entrada). Se ela chegou a gravar, a fila não soma.
    if (p.chave_online != null && !ehUuid(p.chave_online)) return rejeitar('PAYLOAD_INVALIDO', 'chave_online deve ser um UUID.', { campo: 'chave_online' });
    const q = num(p.delta !== undefined ? p.delta : p.quantidade);
    if (q === null || q <= 0 || q > QTD_MAX) return rejeitar('PAYLOAD_INVALIDO', 'delta (quantidade que chegou) deve ser maior que zero.', { campo: 'delta' });
    const custo = p.custo_unit == null ? null : num(p.custo_unit);
    if (p.custo_unit != null && (custo === null || custo < 0)) return rejeitar('PAYLOAD_INVALIDO', 'custo_unit inválido.', { campo: 'custo_unit' });
    if (p.supplier_id != null && !ehUuid(p.supplier_id)) return rejeitar('PAYLOAD_INVALIDO', 'supplier_id deve ser um UUID.', { campo: 'supplier_id' });
    for (const campo of ['nota', 'lote', 'validade']) {
      if (p[campo] != null && typeof p[campo] !== 'string') return rejeitar('PAYLOAD_INVALIDO', `${campo} deve ser texto.`, { campo });
    }
    return {
      item: {
        ...base, delta: arred3(q), custo, supplier_id: p.supplier_id ? p.supplier_id.toLowerCase() : null,
        nota: texto(p.nota, 40), lote: p.lote || null, validade: p.validade || null,
        atualizar_custo: p.atualizar_custo !== false,
        chave_online: p.chave_online ? p.chave_online.toLowerCase() : null,
      },
    };
  }
  let delta;
  if (p.delta !== undefined && p.delta !== null) {
    delta = num(p.delta);
    if (delta === null || Math.abs(delta) > QTD_MAX) return rejeitar('PAYLOAD_INVALIDO', 'delta inválido.', { campo: 'delta' });
  } else {
    const contado = num(p.contado);
    const visto = num(p.saldo_visto);
    if (contado === null || contado < 0 || contado > QTD_MAX) return rejeitar('PAYLOAD_INVALIDO', 'Informe delta, ou contado e saldo_visto.', { campo: 'contado' });
    if (visto === null || Math.abs(visto) > QTD_MAX) return rejeitar('PAYLOAD_INVALIDO', 'Informe delta, ou contado e saldo_visto.', { campo: 'saldo_visto' });
    // Mesma conta da conferência: contado - saldo do bipe, sobre o atual.
    delta = conferencia.calcularAjuste({ contado, estoqueNoBipe: visto, estoqueAtual: 0 }).diferenca;
  }
  return { item: { ...base, delta: arred3(delta) } };
}

const naoAplicada = (operacao, item, tipo, extra = {}) => ({
  tipo, operacao, product_id: item.product_id, variant_id: item.variant_id, nome: item.nome, delta: item.delta, ...extra,
});

/** Saldo de agora do item (variante ou produto) para ESTOQUE_NEGATIVO. */
async function saldoAgora(client, item) {
  const { rows } = item.variant_id
    ? await client.query('SELECT stock_qty FROM product_variants WHERE id = $1', [item.variant_id])
    : await client.query('SELECT stock_qty FROM products WHERE id = $1', [item.product_id]);
  return rows.length ? Number(rows[0].stock_qty) || 0 : null;
}

function negativo(item, depois, deltaAplicado) {
  if (depois === null || depois >= 0) return null;
  return {
    tipo: 'ESTOQUE_NEGATIVO', product_id: item.product_id, variant_id: item.variant_id, nome: item.nome,
    quantidade: deltaAplicado, saldo_antes: arred3(depois - deltaAplicado), saldo_depois: arred3(depois),
  };
}

/**
 * O que quem fez o push pode no estoque desta empresa, pelas regras das rotas
 * online (ver ACESSO no cabeçalho). Staff, dono e admin: tudo. A mesma
 * leitura do middleware estoqueSoConsulta (lerConsulta).
 */
async function acessoDeQuemEnviou(ctx) {
  const tudo = { entrada: true, ajuste: true, custo: true };
  const u = ctx.user;
  if (!u || !u.id || u.role === 'admin') return tudo;
  const { rows } = await db.query(
    `SELECT (c.owner_id = $2) AS is_owner, cm.role_label, cm.permissions
       FROM companies c
       LEFT JOIN company_members cm
         ON cm.company_id = c.id AND cm.user_id = $2
        AND cm.status = 'active' AND cm.is_active = true
      WHERE c.id = $1
      LIMIT 1`,
    [ctx.companyId, u.id]
  );
  const r = rows[0];
  if (!r) return tudo; // empresa conferida pelo requireCompanyAccess
  let permissions = r.permissions;
  if (typeof permissions === 'string') {
    try { permissions = JSON.parse(permissions); } catch (_) { permissions = null; }
  }
  const quem = { isOwner: r.is_owner === true, roleLabel: r.role_label, permissions: permissions || null };
  return { entrada: !ehSoConsulta(quem), ajuste: podeMexer(quem), custo: podeVerCusto(quem) };
}

/** Comum às duas: payload, hora, conferência do produto (fora da transação). */
async function preparar(ctx, op, tipo) {
  const feitoEm = vendaOffline.lerFeitoEm(op.feito_em);
  if (!feitoEm) return { r: rejeitar('FEITO_EM_INVALIDO', 'feito_em precisa de data, hora e fuso (ex.: 2026-12-05T14:32:10-03:00).') };
  const lida = lerEstoque(op.payload, tipo);
  if (!lida.item) return { r: lida };
  const item = lida.item;
  const operacao = `estoque.${tipo}`;
  const { criadoEm, pendencias } = vendaOffline.horaDaVenda(feitoEm, { agora: ctx.agora, aparelhoCriadoEm: ctx.aparelho.criado_em });
  // A mesma conferência da venda offline (visível, apagado, irmã, outro dono).
  const linha = { product_id: item.product_id, variant_id: item.variant_id, nome: item.nome, quantidade: item.delta };
  const conf = await vendaOffline.conferirProdutos(ctx.companyId, [linha]);
  if (conf.recusa) return { r: conf.recusa };
  if (linha.apagado) {
    // Nada para aplicar: guarda a operação com o que veio (não se perde).
    const pend = conf.pendencias.map((p) => ({ ...p, operacao, delta: item.delta }));
    return { r: { status: 'pendente', server_id: null, pendencias: [...pendencias, ...pend], feito_em: feitoEm.toISOString() }, semTransacao: true };
  }
  // Quem fez o push não grava estoque online: guarda a operação, sem aplicar.
  const acesso = await acessoDeQuemEnviou(ctx);
  if (!acesso[tipo]) {
    const pend = naoAplicada(operacao, item, 'SEM_PERMISSAO_ESTOQUE');
    return { r: { status: 'pendente', server_id: null, pendencias: [...pendencias, pend], feito_em: feitoEm.toISOString() }, semTransacao: true };
  }
  if (tipo === 'entrada' && item.custo != null && !acesso.custo) {
    // Como online: o custo sai do corpo e a entrada entra sem ele.
    item.custo = null;
    pendencias.push({ tipo: 'CUSTO_NAO_APLICADO', operacao, product_id: item.product_id, variant_id: item.variant_id, nome: item.nome });
  }
  return { feitoEm, criadoEm, item, operacao, pendencias };
}

async function entrada(ctx, op, { registrar }) {
  const prep = await preparar(ctx, op, 'entrada');
  if (prep.semTransacao) return gravarSemMudanca(prep.r, registrar);
  if (prep.r) return prep.r;
  const { feitoEm, criadoEm, item, operacao } = prep;
  const cid = ctx.companyId;
  // ap-36b: a coluna chave (533) lida fora da transação; sem ela, grava como antes.
  const comChave = !!item.chave_online && (await entradaDeMercadoria.colunaChaveNoEstoque());

  return naTransacao({
    nome: operacao,
    registrar: (client, resultado) => registrar(client, { ...resultado, feito_em: feitoEm.toISOString() }),
    corpo: async (client) => {
      if (item.chave_online) {
        // Só a gravada pela online: as outras linhas desta grade (da fila,
        // com a mesma chave) não fazem esta contar como repetida.
        const repetida = await entradaDeMercadoria.entradaDaChave(client, cid, item.chave_online, { doOnline: true });
        if (repetida) return { status: 'aplicada', server_id: repetida.movimento_id, pendencias: [] };
      }
      const pendencias = [...prep.pendencias];
      const produto = await entradaDeMercadoria.produtoVisivel(client, item.product_id, cid, true);
      if (!produto) return adiar('TEMPORARIO', 5); // sumiu agora: o reenvio vê como apagado
      const variantes = await entradaDeMercadoria.travarVariantes(client, item.product_id);
      const grade = desencontroDeGrade(item, variantes, operacao);
      if (grade) return { status: 'pendente', server_id: null, pendencias: [...pendencias, grade] };

      const corpo = {
        unit_cost: item.custo, invoice_number: item.nota, update_cost: item.atualizar_custo,
        ...(item.variant_id
          ? { items: [{ variant_id: item.variant_id, quantity: item.delta, lote: item.lote, validade: item.validade }] }
          : { quantity: item.delta, lote: item.lote, validade: item.validade }),
      };
      const lida = entradaDeMercadoria.lerEntrada(corpo);
      if (lida.erro) return rejeitar('PAYLOAD_INVALIDO', lida.erro);

      let fornecedor = null;
      if (item.supplier_id) {
        const f = await entradaDeMercadoria.achaOuCriaFornecedor(client, cid, { supplier_id: item.supplier_id });
        if (f.erro) pendencias.push({ tipo: 'FORNECEDOR_APAGADO', operacao, supplier_id: item.supplier_id, product_id: item.product_id });
        else fornecedor = f.fornecedor;
      }
      await entradaDeMercadoria.darEntradaNoProduto(client, {
        cid, produto, variantes, entrada: lida, fornecedor,
        offline: { referenceId: op.op_id, criadoEm: criadoEm.toISOString(), chave: comChave ? item.chave_online : null },
      });
      const neg = negativo(item, await saldoAgora(client, item), item.delta);
      if (neg) pendencias.push(neg);
      const { rows } = await client.query(
        `SELECT id FROM stock_movements WHERE reference_id = $1 AND reference_type = 'entrada' AND product_id = $2 LIMIT 1`,
        [op.op_id, item.product_id]
      );
      return { status: 'aplicada', server_id: rows.length ? String(rows[0].id) : null, pendencias };
    },
  });
}

async function ajuste(ctx, op, { registrar }) {
  const prep = await preparar(ctx, op, 'ajuste');
  if (prep.semTransacao) return gravarSemMudanca(prep.r, registrar);
  if (prep.r) return prep.r;
  const { feitoEm, criadoEm, item, operacao } = prep;
  const cid = ctx.companyId;

  return naTransacao({
    nome: operacao,
    registrar: (client, resultado) => registrar(client, { ...resultado, feito_em: feitoEm.toISOString() }),
    corpo: async (client) => {
      const pendencias = [...prep.pendencias];
      const { rows: [p] } = await client.query(
        `SELECT p.company_id, p.unit,
                EXISTS (SELECT 1 FROM product_variants x WHERE x.product_id = p.id AND x.is_active = true) AS tem_grade,
                COALESCE(NULLIF(p.weighted_avg_cost, 0), NULLIF(p.cost_price, 0)) AS custo
           FROM products p WHERE p.id = $1`,
        [item.product_id]
      );
      if (!p) return adiar('TEMPORARIO', 5);
      if (String(p.company_id).toLowerCase() !== String(cid).toLowerCase()) {
        return { status: 'pendente', server_id: null, pendencias: [...pendencias, naoAplicada(operacao, item, 'PRODUTO_DE_OUTRA_LOJA', { loja_dona: String(p.company_id) })] };
      }
      if (String(p.unit || '').toLowerCase() === 'srv') {
        return { status: 'pendente', server_id: null, pendencias: [...pendencias, naoAplicada(operacao, item, 'SERVICO_SEM_ESTOQUE')] };
      }
      const travadas = await conferencia.travarLinhas(client, cid, [item.product_id], item.variant_id ? [item.variant_id] : []);
      const variantesAtivas = item.variant_id && travadas.vars.get(item.variant_id) && travadas.vars.get(item.variant_id).is_active !== false
        ? [{ id: item.variant_id }] : [];
      const grade = p.tem_grade && !item.variant_id
        ? naoAplicada(operacao, item, 'GRADE_DIVERGENTE')
        : (item.variant_id && !variantesAtivas.length ? naoAplicada(operacao, item, 'VARIANTE_INATIVA') : null);
      if (grade) return { status: 'pendente', server_id: null, pendencias: [...pendencias, grade] };
      if (item.delta === 0) return { status: 'aplicada', server_id: null, pendencias };

      const aj = { product_id: item.product_id, variant_id: item.variant_id, efetiva: item.delta, custo: p.custo == null ? null : Number(p.custo) };
      await conferencia.somarNoEstoque(client, cid, [aj]);
      const sinal = item.delta > 0 ? `+${item.delta}` : String(item.delta);
      await conferencia.lancarMovimentos(client, {
        companyId: cid, countId: op.op_id, referenceType: 'ajuste_offline',
        notas: `Ajuste offline: ${sinal}${item.motivo ? ` · ${item.motivo}` : ''}`, ajustes: [aj],
      });
      const { rows } = await client.query(
        `UPDATE stock_movements SET created_at = $2
          WHERE reference_id = $1 AND reference_type = 'ajuste_offline' RETURNING id`,
        [op.op_id, criadoEm.toISOString()]
      );
      const neg = negativo(item, await saldoAgora(client, item), item.delta);
      if (neg) pendencias.push(neg);
      return { status: 'aplicada', server_id: rows.length ? String(rows[0].id) : null, pendencias };
    },
  });
}

/** Grade do produto x o que o aparelho mandou (entrada). null = confere. */
function desencontroDeGrade(item, variantes, operacao) {
  if (variantes.length && !item.variant_id) return naoAplicada(operacao, item, 'GRADE_DIVERGENTE');
  if (item.variant_id && !variantes.some((v) => String(v.id).toLowerCase() === item.variant_id)) {
    return naoAplicada(operacao, item, 'VARIANTE_INATIVA');
  }
  return null;
}

/** Operação que não mexe em nada (produto apagado): só a linha em sync_ops. */
async function gravarSemMudanca(resultado, registrar) {
  const { feito_em, ...r } = resultado;
  return naTransacao({
    nome: 'estoque',
    registrar: (client, x) => registrar(client, { ...x, feito_em }),
    corpo: async () => r,
  });
}

module.exports = { entrada, ajuste, lerEstoque, desencontroDeGrade };
