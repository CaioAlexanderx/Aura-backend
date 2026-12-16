// ============================================================
// AURA. — Pendências do modo offline: tela Para conferir (ap-34)
//
// O que o /sync/push gravou em sync_ops com algo para o lojista olhar:
//   - status 'pendente': a operação foi gravada, com pendencias (jsonb) —
//     ESTOQUE_NEGATIVO, PRODUTO_APAGADO, PAGAMENTO_DIVERGENTE,
//     LIMITE_CREDIARIO, CREDIARIO_SEM_CLIENTE... (contrato, seções 3 e 5);
//   - status 'rejeitada': o servidor não pôde gravar ("Não enviadas"). A
//     lista mostra o erro e um resumo da operação crua (op_crua).
// Nada daqui muda a venda: a tela só pede que alguém confira, e o
// "Conferido" grava quem e quando (migration 510).
//
// Quem vê: dono, admin (papel ou equipe Aura) e membro com Estoque, Vendas ou
// Financeiro (as mesmas chaves que mostram a tela no app). Quem marca
// "Conferido": dono, admin e quem tem Estoque (decisão do mockup v2
// aprovado). "Estoque só consulta" não vê valores, então não entra.
//
// Multi-CNPJ: tudo é por empresa (:id). O consolidado do app chama uma vez
// por loja; o aparelho e a venda são sempre de uma empresa só.
//
// Defensivo (CLAUDE.md, armadilha 1): sem a 500 (42P01) a lista volta vazia
// com pronto:false; sem a 510 (42703) a lista sai sem o "conferido" (tudo
// aberto) e o POST responde 503 MIGRATION_PENDENTE.
// ============================================================
'use strict';

const db = require('../../config/database');
const AppError = require('../../errors/AppError');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVICE_RE = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
const LIMITE_PADRAO = 50;
const LIMITE_MAX = 200;

// Cache module-level: a 510 aplicada não "desaplica". Só guarda o "tem".
let temConferencia = null;

function _limparCache() { temConferencia = null; }

function lerPermissoes(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch (_) { return null; }
}

/**
 * Regra pura. `papel` = req.companyRole ('owner', 'admin' ou o role_label do
 * membro); `permissions` = company_members.permissions do membro.
 */
function regras({ papel, permissions }) {
  if (papel === 'owner' || papel === 'admin') return { podeVer: true, podeConferir: true };
  const p = lerPermissoes(permissions) || {};
  const estoque = p.estoque === true;
  const consulta = p.estoque_consulta === true;
  // "Estoque só consulta" não vê valores (a lista traz o total da venda): só
  // entra se tiver também Vendas ou Financeiro.
  const podeVer = (estoque && !consulta) || p.vendas === true || p.financeiro === true;
  return { podeVer, podeConferir: estoque && !consulta };
}

/** O que esta pessoa pode nesta empresa (1 SELECT só para membro). */
async function acessoDe(companyId, user, companyRole) {
  if (companyRole === 'owner' || companyRole === 'admin') return regras({ papel: companyRole });
  if (!user || !user.id) return { podeVer: false, podeConferir: false };
  const { rows } = await db.query(
    `SELECT role_label, permissions FROM company_members
      WHERE company_id = $1 AND user_id = $2 AND status = 'active' AND is_active = true LIMIT 1`,
    [companyId, user.id]
  );
  if (!rows.length) return { podeVer: false, podeConferir: false };
  return regras({ papel: rows[0].role_label, permissions: rows[0].permissions });
}

/** Resumo de uma operação rejeitada: total pago e itens, sem expor o resto da op crua. */
function resumoDaOpCrua(op) {
  const payload = op && typeof op === 'object' ? op.payload : null;
  if (!payload || typeof payload !== 'object') return null;
  const pagamentos = Array.isArray(payload.pagamentos) ? payload.pagamentos : [];
  let centavos = 0;
  for (const p of pagamentos) {
    const v = Number(p && p.value);
    if (Number.isFinite(v)) centavos += Math.round(v * 100);
  }
  const itens = (Array.isArray(payload.itens) ? payload.itens : []).slice(0, 20).map((it) => ({
    nome: it && typeof it.nome === 'string' ? it.nome.slice(0, 120) : null,
    product_id: it && UUID_RE.test(String(it.product_id || '')) ? it.product_id : null,
    quantidade: Number.isFinite(Number(it && it.quantidade)) ? Number(it.quantidade) : null,
  }));
  return { total: pagamentos.length ? centavos / 100 : null, itens };
}

/** As pendências de uma linha de sync_ops, no formato da tela. Pura. */
function pendenciasDaLinha(linha) {
  if (linha.status === 'rejeitada') {
    const erro = linha.erro && typeof linha.erro === 'object' ? linha.erro : {};
    return [{ tipo: 'REJEITADA', code: erro.code || null, mensagem: erro.mensagem || erro.message || null }];
  }
  const lista = Array.isArray(linha.pendencias) ? linha.pendencias : [];
  return lista.filter((p) => p && typeof p === 'object' && typeof p.tipo === 'string');
}

function idsDe(itens, campo) {
  const s = new Set();
  for (const it of itens) {
    for (const p of it.pendencias) {
      if (UUID_RE.test(String(p[campo] || ''))) s.add(String(p[campo]).toLowerCase());
    }
    if (it.resumo && campo === 'product_id') {
      for (const i of it.resumo.itens) if (i.product_id) s.add(i.product_id.toLowerCase());
    }
  }
  return [...s];
}

/** Nomes atuais de clientes e produtos citados nas pendências (o que ainda existe). */
async function nomesCitados(itens) {
  const clientes = idsDe(itens, 'customer_id');
  const produtos = idsDe(itens, 'product_id');
  const out = { clientes: {}, produtos: {} };
  if (clientes.length) {
    const { rows } = await db.query('SELECT id, name FROM customers WHERE id = ANY($1::uuid[])', [clientes]);
    for (const r of rows) out.clientes[r.id] = r.name || null;
  }
  if (produtos.length) {
    const { rows } = await db.query('SELECT id, name FROM products WHERE id = ANY($1::uuid[])', [produtos]);
    for (const r of rows) out.produtos[r.id] = r.name || null;
  }
  return out;
}

const US = '(EXTRACT(EPOCH FROM o.recebido_em) * 1000000)::bigint';

/** "<microssegundos>_<op_id>" (o `proximo` da página anterior) → { us, opId } ou null. */
function lerCursor(v) {
  const m = /^(\d{1,19})_([0-9a-f-]{36})$/i.exec(String(v || ''));
  if (!m || !UUID_RE.test(m[2])) return null;
  return { us: m[1], opId: m[2].toLowerCase() };
}

function sqlDaLista(comConferencia) {
  const conf = comConferencia
    ? 'o.conferido_em, uc.full_name AS conferido_por_nome'
    : 'NULL::timestamptz AS conferido_em, NULL::text AS conferido_por_nome';
  const joinConf = comConferencia ? 'LEFT JOIN users uc ON uc.id = o.conferido_por' : '';
  return { conf, joinConf };
}

/**
 * Lista as operações para conferir de uma empresa.
 * filtros: situacao 'aberta' (padrão) | 'conferida'; device_id; limit; antes (o `proximo` da página anterior).
 */
async function listar(companyId, filtros = {}) {
  const situacao = filtros.situacao === 'conferida' ? 'conferida' : 'aberta';
  const deviceId = DEVICE_RE.test(String(filtros.device_id || '')) ? String(filtros.device_id) : null;
  const n = Number.parseInt(filtros.limit, 10);
  const limite = Number.isFinite(n) && n > 0 ? Math.min(n, LIMITE_MAX) : LIMITE_PADRAO;
  const antes = lerCursor(filtros.antes);

  async function rodar(comConferencia) {
    const { conf, joinConf } = sqlDaLista(comConferencia);
    const params = [companyId];
    const onde = [`o.company_id = $1`, `o.status IN ('pendente', 'rejeitada')`];
    if (comConferencia) onde.push(situacao === 'aberta' ? 'o.conferido_em IS NULL' : 'o.conferido_em IS NOT NULL');
    else if (situacao === 'conferida') return { itens: [], abertas: null, contagem: {}, aparelhos: [] };
    if (deviceId) { params.push(deviceId); onde.push(`o.device_id = $${params.length}`); }
    const ondeBase = onde.join(' AND ');
    const paramsBase = params.slice();
    // Cursor (recebido_em em microssegundos, op_id): as operações de um mesmo
    // lote do /sync/push têm o mesmo recebido_em, então só a hora não basta.
    if (antes) {
      params.push(antes.us, antes.opId);
      onde.push(`(${US} < $${params.length - 1} OR (${US} = $${params.length - 1} AND o.op_id > $${params.length}))`);
    }
    params.push(limite + 1);

    const { rows } = await db.query(
      `SELECT o.op_id, o.tipo, o.status, o.recebido_em, o.feito_em, o.device_id, o.server_id,
              o.pendencias, o.erro, o.op_crua, ${US}::text AS cursor_us,
              d.nome AS aparelho_nome,
              ue.full_name AS enviado_por_nome,
              s.id AS sale_id, s.sale_number, s.total_amount, s.status AS sale_status,
              cu.name AS cliente_nome,
              ${conf}
         FROM sync_ops o
         LEFT JOIN sync_devices d ON d.id = o.device_id
         LEFT JOIN users ue ON ue.id = COALESCE(o.user_id, o.enviado_por)
         LEFT JOIN sales s ON o.tipo = 'venda.criar' AND s.id = o.server_id AND s.company_id = o.company_id
         LEFT JOIN customers cu ON cu.id = s.customer_id
         ${joinConf}
        WHERE ${onde.join(' AND ')}
        ORDER BY o.recebido_em DESC, o.op_id
        LIMIT $${params.length}`,
      params
    );

    // Contagens e aparelhos só na 1ª página das abertas (as abas e o chip "N abertos").
    let abertas = null;
    const contagem = {};
    let aparelhos = [];
    if (!antes && situacao === 'aberta') {
      const c = await db.query(
        `SELECT p.tipo, COUNT(DISTINCT o.op_id)::int AS n
           FROM sync_ops o
           CROSS JOIN LATERAL (
             SELECT x->>'tipo' AS tipo FROM jsonb_array_elements(
               CASE WHEN o.status = 'rejeitada' THEN '[{"tipo":"REJEITADA"}]'::jsonb
                    WHEN jsonb_typeof(o.pendencias) = 'array' THEN o.pendencias ELSE '[]'::jsonb END) x
           ) p
          WHERE ${ondeBase}
          GROUP BY p.tipo`,
        paramsBase
      );
      for (const r of c.rows) if (r.tipo) contagem[r.tipo] = r.n;
      const t = await db.query(`SELECT COUNT(*)::int AS n FROM sync_ops o WHERE ${ondeBase}`, paramsBase);
      abertas = t.rows[0] ? t.rows[0].n : 0;
      const a = await db.query(
        `SELECT DISTINCT d.id, d.nome FROM sync_ops o JOIN sync_devices d ON d.id = o.device_id
          WHERE o.company_id = $1 AND o.status IN ('pendente', 'rejeitada') ORDER BY d.nome`,
        [companyId]
      );
      aparelhos = a.rows.map((r) => ({ device_id: r.id, nome: r.nome }));
    }
    return { rows, abertas, contagem, aparelhos };
  }

  let r;
  let pronto = true;
  try {
    if (temConferencia === false) throw Object.assign(new Error('sem 510'), { code: '42703' });
    r = await rodar(true);
    temConferencia = true;
  } catch (e) {
    if (e && e.code === '42P01') return { pronto: false, itens: [], abertas: 0, contagem: {}, aparelhos: [], proximo: null };
    if (!(e && e.code === '42703')) throw e;
    temConferencia = false;
    r = await rodar(false);
    pronto = 'sem_conferencia';
  }
  if (!r.rows) return { pronto, itens: [], abertas: null, contagem: {}, aparelhos: [], proximo: null };

  const temMais = r.rows.length > limite;
  const linhas = temMais ? r.rows.slice(0, limite) : r.rows;
  const itens = linhas.map((l) => ({
    op_id: l.op_id,
    tipo: l.tipo,
    status: l.status,
    recebido_em: l.recebido_em,
    feito_em: l.feito_em,
    aparelho: { device_id: l.device_id, nome: l.aparelho_nome || null },
    enviado_por_nome: l.enviado_por_nome || null,
    venda: l.sale_id
      ? {
        id: l.sale_id,
        numero: l.sale_number == null ? null : Number(l.sale_number),
        total: l.total_amount == null ? null : Number(l.total_amount),
        status: l.sale_status || null,
        cliente_nome: l.cliente_nome || null,
      }
      : null,
    pendencias: pendenciasDaLinha(l),
    resumo: l.status === 'rejeitada' ? resumoDaOpCrua(l.op_crua) : null,
    conferido_em: l.conferido_em || null,
    conferido_por_nome: l.conferido_por_nome || null,
  }));

  // Nome atual do que as pendências citam (cliente da LIMITE_CREDIARIO, produto apagado...).
  const nomes = await nomesCitados(itens);
  for (const it of itens) {
    for (const p of it.pendencias) {
      if (p.customer_id && nomes.clientes[String(p.customer_id).toLowerCase()] !== undefined) {
        p.cliente_nome = nomes.clientes[String(p.customer_id).toLowerCase()];
      }
      if (!p.nome && p.product_id && nomes.produtos[String(p.product_id).toLowerCase()]) {
        p.nome = nomes.produtos[String(p.product_id).toLowerCase()];
      }
    }
    if (it.resumo) {
      for (const i of it.resumo.itens) {
        if (!i.nome && i.product_id && nomes.produtos[i.product_id.toLowerCase()]) i.nome = nomes.produtos[i.product_id.toLowerCase()];
      }
    }
  }

  const ultimo = linhas[linhas.length - 1];
  return {
    pronto,
    itens,
    abertas: r.abertas,
    contagem: r.contagem,
    aparelhos: r.aparelhos,
    proximo: temMais && ultimo ? `${ultimo.cursor_us}_${ultimo.op_id}` : null,
  };
}

/** Só o número de abertas (o contador do menu). */
async function contarAbertas(companyId) {
  try {
    const { rows } = await db.query(
      `SELECT COUNT(*)::int AS n FROM sync_ops
        WHERE company_id = $1 AND status IN ('pendente', 'rejeitada') AND conferido_em IS NULL`,
      [companyId]
    );
    return { pronto: true, abertas: rows[0] ? rows[0].n : 0 };
  } catch (e) {
    if (e && e.code === '42P01') return { pronto: false, abertas: 0 };
    if (e && e.code === '42703') {
      const { rows } = await db.query(
        `SELECT COUNT(*)::int AS n FROM sync_ops WHERE company_id = $1 AND status IN ('pendente', 'rejeitada')`,
        [companyId]
      );
      return { pronto: 'sem_conferencia', abertas: rows[0] ? rows[0].n : 0 };
    }
    throw e;
  }
}

/**
 * Marca a operação como conferida. Idempotente: a 2ª vez devolve o mesmo
 * conferido_em e quem marcou primeiro (ja_estava: true).
 */
async function conferir(companyId, opId, userId) {
  if (!UUID_RE.test(String(opId || ''))) throw new AppError('Pendência não encontrada', 404, { code: 'PENDENCIA_NAO_ENCONTRADA' });
  let rows;
  try {
    ({ rows } = await db.query(
      `UPDATE sync_ops SET conferido_em = now(), conferido_por = $3
        WHERE company_id = $1 AND op_id = $2 AND status IN ('pendente', 'rejeitada') AND conferido_em IS NULL
        RETURNING op_id, conferido_em`,
      [companyId, opId, userId || null]
    ));
  } catch (e) {
    if (e && (e.code === '42703' || e.code === '42P01')) {
      throw new AppError('A conferência ainda não está disponível. Tente de novo em alguns minutos.', 503, { code: 'MIGRATION_PENDENTE' });
    }
    throw e;
  }
  temConferencia = true;
  const { rows: atual } = await db.query(
    `SELECT o.op_id, o.conferido_em, u.full_name AS conferido_por_nome
       FROM sync_ops o LEFT JOIN users u ON u.id = o.conferido_por
      WHERE o.company_id = $1 AND o.op_id = $2 AND o.status IN ('pendente', 'rejeitada')`,
    [companyId, opId]
  );
  if (!atual.length) throw new AppError('Pendência não encontrada', 404, { code: 'PENDENCIA_NAO_ENCONTRADA' });
  return {
    op_id: atual[0].op_id,
    conferido_em: atual[0].conferido_em,
    conferido_por_nome: atual[0].conferido_por_nome || null,
    ja_estava: rows.length === 0,
  };
}

module.exports = {
  listar, contarAbertas, lerCursor, conferir, acessoDe, regras, resumoDaOpCrua, pendenciasDaLinha, _limparCache,
};
