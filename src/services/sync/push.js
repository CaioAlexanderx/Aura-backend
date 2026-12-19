// ============================================================
// AURA. — Subida do modo offline: POST /sync/push (ap-12a, migration 500)
//
// Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 2. Um lote de operações de
// UM aparelho, em ordem de device_seq. Resposta 200 sempre por operação:
//   aplicada | repetida | pendente | rejeitada  → sai da fila do aparelho
//   adiar                                        → fica; as seguintes também
//
// Idempotência: sync_ops (PK company_id + op_id) guarda cada operação
// concluída com o hash do conteúdo. Reenviar devolve o mesmo resultado
// (repetida + mesmo server_id); mesmo op_id com outro conteúdo é rejeitada
// OP_ID_REUSED. Na venda, o registro em sync_ops entra na mesma transação da
// venda (services/sync/vendaOffline.js); dois envios simultâneos da mesma
// venda batem no sales_pkey (sale_id) e o segundo vira repetida.
//
// Aplicadas: venda.criar (ap-12a), cliente.criar (ap-13a, clienteOffline.js,
// com a mesma idempotência: sync_ops na transação do cadastro) e, desde o
// ap-13b, caixa.abrir / caixa.sangria / caixa.suprimento (caixaOffline.js) e
// estoque.entrada / estoque.ajuste (estoqueOffline.js), no mesmo molde
// (transacaoDaOp.js). caixa.fechar não existe na fila (D7): TIPO_DESCONHECIDO.
// ============================================================
'use strict';

const crypto = require('crypto');
const db = require('../../config/database');
const AppError = require('../../errors/AppError');
const aparelhos = require('./aparelhos');
const vendaOffline = require('./vendaOffline');
const clienteOffline = require('./clienteOffline');
const caixaOffline = require('./caixaOffline');
const estoqueOffline = require('./estoqueOffline');

const DEVICE_ID = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_OPS = 100;
const MAX_BYTES = 1024 * 1024;
// Tipos do contrato (seção 3) que ainda não têm card no ar (`adiar` 3600 s).
// cliente.criar saiu daqui no ap-13a; caixa.* e estoque.* no ap-13b. Vazio
// hoje: fica o mecanismo para o próximo tipo do contrato.
const TIPOS_FUTUROS = {};

// ap-13b: tipos aplicados numa transação só (sync_ops junto), com o
// `registrar` e a resposta de envio simultâneo iguais aos do cliente.criar.
const APLICADORES = {
  'caixa.abrir': (ctx, op, o) => caixaOffline.abrir(ctx, op, o),
  'caixa.sangria': (ctx, op, o) => caixaOffline.movimentar(ctx, op, 'sangria', o),
  'caixa.suprimento': (ctx, op, o) => caixaOffline.movimentar(ctx, op, 'suprimento', o),
  'estoque.entrada': (ctx, op, o) => estoqueOffline.entrada(ctx, op, o),
  'estoque.ajuste': (ctx, op, o) => estoqueOffline.ajuste(ctx, op, o),
};

// ── migration 500 presente? (armadilha 1: o backend sobe antes dela) ──
let prontoAte = 0;
let pronto = false;
async function schemaPronto() {
  if (pronto) return true;
  if (Date.now() < prontoAte) return false;
  const { rows } = await db.query(
    `SELECT to_regclass('public.sync_ops') IS NOT NULL
        AND EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_name = 'sales' AND column_name = 'sync_device_id')
        AND EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_name = 'sync_devices' AND column_name = 'ultimo_seq') AS ok`
  );
  pronto = !!(rows[0] && rows[0].ok);
  if (!pronto) prontoAte = Date.now() + 60 * 1000;
  return pronto;
}

// JSON com as chaves em ordem: o mesmo conteúdo dá sempre o mesmo hash.
function canonico(v) {
  if (Array.isArray(v)) return '[' + v.map(canonico).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canonico(v[k])).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}

/** Hash do que a operação diz (não do device_seq, que é só a posição na fila). */
function hashDaOp(op) {
  return crypto.createHash('sha256').update(canonico({
    tipo: op.tipo, feito_em: op.feito_em, fuso: op.fuso, sessao_local_id: op.sessao_local_id,
    user_id: op.user_id, payload: op.payload,
  })).digest('hex');
}

function erroDoLote(msg, status, code, extra = {}) {
  return new AppError(msg, status, { code, ...extra });
}

/** Confere a forma do lote. Lote torto é 400 inteiro: a ordem não dá para confiar. */
function lerLote(body, { cabecalhoDevice, bytes }) {
  if (bytes && bytes > MAX_BYTES) throw erroDoLote('Lote acima de 1 MB.', 413, 'LOTE_GRANDE', { max_bytes: MAX_BYTES });
  const b = body || {};
  const deviceId = typeof b.device_id === 'string' ? b.device_id : '';
  if (!DEVICE_ID.test(deviceId)) throw erroDoLote('device_id inválido.', 400, 'LOTE_INVALIDO', { campo: 'device_id' });
  if (cabecalhoDevice && cabecalhoDevice !== deviceId) {
    throw erroDoLote('X-Aura-Device diferente do device_id do lote.', 400, 'LOTE_INVALIDO', { campo: 'X-Aura-Device' });
  }
  if (!Array.isArray(b.ops) || !b.ops.length) throw erroDoLote('Lote sem operações.', 400, 'LOTE_INVALIDO', { campo: 'ops' });
  if (b.ops.length > MAX_OPS) throw erroDoLote(`Até ${MAX_OPS} operações por lote.`, 413, 'LOTE_GRANDE', { max_ops: MAX_OPS });
  let anterior = null;
  for (const [i, op] of b.ops.entries()) {
    if (!op || typeof op !== 'object') throw erroDoLote('Operação inválida.', 400, 'LOTE_INVALIDO', { campo: `ops[${i}]` });
    if (!Number.isSafeInteger(op.device_seq) || op.device_seq <= 0) {
      throw erroDoLote('device_seq deve ser inteiro positivo.', 400, 'LOTE_INVALIDO', { campo: `ops[${i}].device_seq` });
    }
    if (anterior !== null && op.device_seq !== anterior + 1) {
      throw erroDoLote('Faltou operação no meio do lote.', 409, 'SEQ_GAP', { esperado_seq: anterior + 1 });
    }
    anterior = op.device_seq;
  }
  return { deviceId, ops: b.ops };
}

async function buscarAparelho(companyId, deviceId) {
  const { rows } = await db.query(
    'SELECT id, company_id, criado_em, revogado_em, ultimo_seq FROM sync_devices WHERE id = $1 AND company_id = $2',
    [deviceId, companyId]
  );
  if (!rows.length) throw erroDoLote('Aparelho não encontrado', 404, 'DEVICE_NOT_FOUND');
  if (rows[0].revogado_em) throw erroDoLote('Este aparelho foi bloqueado pelo dono da loja.', 403, 'DEVICE_REVOKED');
  return rows[0];
}

/** Resultado de uma operação já concluída antes (mesmo op_id). */
function resultadoGuardado(linha, hash) {
  if (linha.conteudo_hash !== hash) {
    return { status: 'rejeitada', erro: { code: 'OP_ID_REUSED', mensagem: 'Este op_id já foi usado com outro conteúdo.' } };
  }
  if (linha.status === 'rejeitada') return { status: 'rejeitada', erro: linha.erro || { code: 'REJEITADA' } };
  return { status: 'repetida', server_id: linha.server_id, pendencias: linha.pendencias || [] };
}

async function opGuardada(companyId, opId) {
  const { rows } = await db.query(
    'SELECT status, server_id, conteudo_hash, pendencias, erro FROM sync_ops WHERE company_id = $1 AND op_id = $2',
    [companyId, opId]
  );
  return rows[0] || null;
}

// O Postgres não aceita o caractere NUL (\u0000) em TEXT nem em JSONB. Uma
// rejeição que não consegue ser gravada derrubaria o lote em todo reenvio e
// travaria a fila do aparelho; por isso o que vai para sync_ops sai sem ele.
function semNul(v) {
  // Também tira metade de emoji solta (surrogate), que o JSONB recusa, e
  // limpa as chaves dos objetos, não só os valores.
  if (typeof v === 'string') return v.replace(/\u0000/g, '').toWellFormed();
  if (Array.isArray(v)) return v.map(semNul);
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [semNul(k), semNul(x)]));
  }
  return v === undefined ? null : v;
}

/**
 * Grava sync_ops e avança ultimo_seq do aparelho. `q` = client da transação ou db.
 * Devolve quantas linhas entraram (0 = op_id já registrado por outro envio).
 */
async function registrar(q, ctx, op, hash, r) {
  op = semNul(op);
  r = semNul(r);
  const ins = await q.query(
    `INSERT INTO sync_ops
       (company_id, op_id, device_id, device_seq, tipo, status, server_id, conteudo_hash,
        feito_em, sessao_local_id, user_id, enviado_por, pendencias, erro, op_crua, recebido_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb, $15::jsonb, $16)
     ON CONFLICT (company_id, op_id) DO NOTHING`,
    [
      ctx.companyId, op.op_id, ctx.aparelho.id, op.device_seq, String(op.tipo || '').slice(0, 60).toWellFormed(),
      r.status, r.server_id || null, hash, r.feito_em || null,
      typeof op.sessao_local_id === 'string' ? op.sessao_local_id.slice(0, 80).toWellFormed() : null,
      UUID_RE.test(String(op.user_id || '')) ? op.user_id : null,
      ctx.user && ctx.user.id ? ctx.user.id : null,
      JSON.stringify(r.pendencias || []),
      r.erro ? JSON.stringify(r.erro) : null,
      // Contrato, pergunta 7.2: a operação crua fica guardada só quando é
      // rejeitada, para o suporte ver o que o aparelho mandou.
      r.status === 'rejeitada' ? JSON.stringify(op) : null,
      ctx.agora,
    ]
  );
  await avancarSeq(q, ctx, op.device_seq);
  return ins.rowCount;
}

async function avancarSeq(q, ctx, seq) {
  await q.query(
    'UPDATE sync_devices SET ultimo_seq = GREATEST(COALESCE(ultimo_seq, 0), $2) WHERE id = $1',
    [ctx.aparelho.id, seq]
  );
}

/** O sale_id já existe: a mesma venda chegou por outro envio (ou outro op_id). */
async function resolverConflito(ctx, op, hash, saleId) {
  const mesma = await opGuardada(ctx.companyId, op.op_id);
  if (mesma) { await avancarSeq(db, ctx, op.device_seq); return resultadoGuardado(mesma, hash); }
  const { rows } = await db.query(
    `SELECT status, server_id, conteudo_hash, pendencias, erro FROM sync_ops
      WHERE company_id = $1 AND server_id = $2 AND tipo = 'venda.criar' LIMIT 1`,
    [ctx.companyId, saleId]
  );
  if (rows.length && rows[0].conteudo_hash === hash) {
    await avancarSeq(db, ctx, op.device_seq);
    return resultadoGuardado(rows[0], hash);
  }
  // Só rejeita se a venda existe mesmo. Se não existe, o conflito veio de
  // outro lugar: a venda fica na fila, porque rejeitar perderia a venda.
  const existe = await db.query('SELECT 1 FROM sales WHERE id = $1', [saleId]);
  if (!existe.rows.length) {
    return { status: 'adiar', erro: { code: 'TEMPORARIO', retry_after: 30 } };
  }
  const r = { status: 'rejeitada', erro: { code: 'SALE_ID_EM_USO', mensagem: 'Já existe outra venda com este sale_id.' } };
  await registrar(db, ctx, op, hash, r);
  return r;
}

async function processarOp(ctx, op) {
  if (typeof op.op_id !== 'string' || !UUID_RE.test(op.op_id)) {
    // Sem op_id não há como guardar: responde e segue a fila.
    await avancarSeq(db, ctx, op.device_seq);
    return { status: 'rejeitada', erro: { code: 'OP_INVALIDA', mensagem: 'op_id deve ser um UUID.' } };
  }
  op = { ...op, op_id: op.op_id.toLowerCase() };
  const hash = hashDaOp(op);
  const guardada = await opGuardada(ctx.companyId, op.op_id);
  // Já guardada: responde o mesmo e garante que a fila do aparelho anda,
  // mesmo que ele tenha renumerado a operação.
  if (guardada) { await avancarSeq(db, ctx, op.device_seq); return resultadoGuardado(guardada, hash); }

  let r;
  if (op.tipo === 'venda.criar') {
    r = await vendaOffline.aplicar(ctx, op, {
      registrar: async (client, resultado) => {
        // Dentro da transação da venda: se outro envio simultâneo já gravou
        // este op_id, desfaz esta venda (o reenvio responde "repetida").
        const n = await registrar(client, ctx, op, hash, resultado);
        if (!n) {
          const e = new Error('op_id já registrado por outro envio simultâneo');
          e.code = 'OP_CONCORRENTE';
          throw e;
        }
      },
    });
    if (r.conflito) return resolverConflito(ctx, op, hash, r.sale_id);
    // A venda já tinha entrado pela tentativa online (mesma chave): guarda a
    // operação como "repetida" para o reenvio responder igual.
    // (sync_ops só guarda aplicada/pendente/rejeitada: fica "aplicada", e o
    // reenvio lê como "repetida", igual a qualquer operação já gravada.)
    if (r.jaOnline) {
      const { jaOnline: _j, ...resultado } = r;
      await registrar(db, ctx, op, hash, { ...resultado, status: resultado.status === 'repetida' ? 'aplicada' : resultado.status });
      return resultado;
    }
    // aplicada/pendente: sync_ops já foi gravada dentro da transação da venda.
    if (r.status === 'aplicada' || r.status === 'pendente') return r;
  } else if (op.tipo === 'cliente.criar' || Object.prototype.hasOwnProperty.call(APLICADORES, op.tipo)) {
    const opcoes = { registrar: (client, resultado) => registrar(client, ctx, op, hash, resultado) };
    r = op.tipo === 'cliente.criar'
      ? await clienteOffline.aplicar(ctx, op, opcoes)
      : await APLICADORES[op.tipo](ctx, op, opcoes);
    if (r.concorrente) {
      // Outro envio simultâneo gravou este op_id: responde o que ele gravou.
      const g = await opGuardada(ctx.companyId, op.op_id);
      if (!g) return { status: 'adiar', erro: { code: 'TEMPORARIO', retry_after: 5 } };
      await avancarSeq(db, ctx, op.device_seq);
      return resultadoGuardado(g, hash);
    }
    // aplicada/pendente: sync_ops já foi gravada dentro da transação da operação.
    if (r.status === 'aplicada' || r.status === 'pendente') return r;
  } else if (typeof op.tipo === 'string' && Object.prototype.hasOwnProperty.call(TIPOS_FUTUROS, op.tipo)) {
    r = {
      status: 'adiar',
      erro: { code: 'TIPO_AINDA_NAO_SUPORTADO', mensagem: `${op.tipo} chega no ${TIPOS_FUTUROS[op.tipo]}.`, retry_after: 3600 },
    };
  } else {
    r = { status: 'rejeitada', erro: { code: 'TIPO_DESCONHECIDO', mensagem: `Tipo de operação desconhecido: ${String(op.tipo).slice(0, 60)}` } };
  }
  if (r.status === 'rejeitada') await registrar(db, ctx, op, hash, r);
  return r;
}

/**
 * Processa o lote. `user` = req.user (quem fez o push); `companyId` = empresa
 * da URL, já conferida pelo requireCompanyAccess. O aparelho tem de ser desta
 * empresa: a venda pertence à empresa do aparelho.
 */
async function processarLote({ companyId, user, body, cabecalhoDevice, appVersion, bytes, agora = new Date() }) {
  if (!(await schemaPronto())) {
    throw erroDoLote('A sincronização ainda não está pronta no servidor. Tente mais tarde.', 503, 'SYNC_NAO_PRONTO');
  }
  const { deviceId, ops } = lerLote(body, { cabecalhoDevice, bytes });
  const aparelho = await buscarAparelho(companyId, deviceId);
  // Contrato: 409 SEQ_GAP quando falta um device_seq anterior. ultimo_seq
  // NULL (primeiro push do aparelho) aceita qualquer começo.
  const ultimo = aparelho.ultimo_seq == null ? null : Number(aparelho.ultimo_seq);
  if (ultimo !== null && ops[0].device_seq > ultimo + 1) {
    throw erroDoLote('Faltou uma operação anterior. Reenvie a partir de esperado_seq.', 409, 'SEQ_GAP', { esperado_seq: ultimo + 1 });
  }

  const ctx = { companyId, user, aparelho, agora };
  const resultados = [];
  let parou = false;
  for (const op of ops) {
    const opId = typeof op.op_id === 'string' ? op.op_id : null;
    if (parou) {
      // Contrato: depois de um `adiar`, as seguintes do aparelho não são aplicadas.
      resultados.push({ op_id: opId, status: 'adiar', erro: { code: 'AGUARDA_ANTERIOR', retry_after: 30 } });
      continue;
    }
    const r = await processarOp(ctx, op);
    const { feito_em: _f, ...publico } = r;
    resultados.push({ op_id: opId, ...publico });
    if (r.status === 'adiar') parou = true;
  }

  // Toda resposta do push renova a licença (contrato, seção 1). Falha aqui
  // (plano sem Caixa, chave ausente) não desfaz o que foi gravado: licenca null.
  let licenca = null;
  try {
    licenca = (await aparelhos.renovar(companyId, deviceId, user && user.id, { agora, app_version: appVersion })).licenca;
  } catch (e) {
    console.warn('[sync/push] licença não renovada:', e.message);
  }
  return {
    resultados,
    licenca,
    pull_sugerido: resultados.some((r) => ['aplicada', 'pendente', 'repetida'].includes(r.status)),
  };
}

function _resetarParaTeste() { pronto = false; prontoAte = 0; }

module.exports = { processarLote, lerLote, hashDaOp, canonico, TIPOS_FUTUROS, _resetarParaTeste };
