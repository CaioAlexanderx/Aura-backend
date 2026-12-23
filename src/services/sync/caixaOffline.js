// ============================================================
// AURA. — Caixa offline: caixa.abrir, caixa.sangria e caixa.suprimento do
// /sync/push (ap-13b; tabela sync_sessoes_caixa da migration 500)
//
// Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 3 (caixa.*). D7: fechar o
// caixa é só online (não existe caixa.fechar na fila).
//
// Mesmas peças do caixa online (services/caixaService.js): inserirSessao,
// funcionarioDaLoja, inserirMovimento, dinheiroEmCaixa. O que muda offline:
//   - a hora é a real do aparelho (feito_em): opened_at da sessão e
//     created_at da sangria/suprimento (RELOGIO como na venda);
//   - nada é recusado por regra de caixa (D5): vira pendência.
//
// caixa.abrir — UMA SESSÃO ABERTA POR EMPRESA (índice único da 093)
//   Trava por empresa (pg_advisory_xact_lock 'sync-caixa:<empresa>'): dois
//   aparelhos que abriram offline chegam um de cada vez.
//   1. sessao_local_id já no mapa (outro op_id do mesmo aparelho): a mesma
//      sessão, nada é criado;
//   2. sessao_local_id é o id de uma caixa_sessoes da empresa (caixa aberto
//      online antes de cair a internet): mapeia para ela;
//   3. há sessão ABERTA na empresa (aberta online ou por outro aparelho que
//      chegou antes): o aparelho JUNTA nela, mesmo que tenha sido aberta
//      depois ou em outro dia (o caixa pode ficar aberto quanto tempo a loja
//      quiser). Se a sessão não é deste aparelho, pendência CAIXA_JUNTADO com
//      o troco que o aparelho informou e o da sessão: o servidor não soma o
//      troco do 2º aparelho sozinho (se eram duas gavetas, a lojista lança
//      um suprimento; se era a mesma gaveta, somar duplicaria o troco);
//   4. nenhuma aberta: CRIA a sessão com opened_at = feito_em, troco =
//      valor_inicial, opened_by = user_id da operação (ou quem fez o push).
//      Se uma sessão FECHADA da empresa terminou depois do feito_em (outro
//      PC abriu e fechou online enquanto este estava offline), a nova abre
//      no fechamento dela, com pendência CAIXA_SOBREPOSTO: venda sem sessão
//      é contada pela janela de horário, e janelas sobrepostas contariam a
//      mesma venda nos dois fechamentos.
//   O mapa sessao_local_id → sessão (sync_sessoes_caixa) é o que a venda
//   offline usa (vendaOffline.sessaoDoCaixa) e o que a sangria usa aqui.
//
// caixa.sangria / caixa.suprimento
//   Sessão = a do sessao_local_id (mesma regra da venda). Nunca recusa por
//   regra de caixa:
//   - sessão fechada no meio do caminho: o movimento entra NELA (é onde o
//     dinheiro saiu/entrou), com pendência SESSAO_FECHADA; o snapshot do
//     fechamento não muda (a diferença dele é que a lojista confere);
//   - sangria maior que o dinheiro que o sistema vê na gaveta: entra, com
//     pendência SANGRIA_ACIMA_DO_CAIXA (online seria 422);
//   - sessao_local_id que o servidor não conhece: entra na sessão aberta da
//     empresa com pendência SESSAO_LOCAL_DESCONHECIDA; sem sessão aberta, não
//     há onde gravar (sessao_id é obrigatório): fica só a pendência
//     MOVIMENTO_SEM_SESSAO com tipo, valor, motivo e hora, sem server_id.
//   Só é rejeitada a operação com valor inválido (zero, negativo, não
//   número, acima de 1 milhão).
// ============================================================
'use strict';

const db = require('../../config/database');
const caixaService = require('../caixaService');
const vendaOffline = require('./vendaOffline');
const { naTransacao, adiar } = require('./transacaoDaOp');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ehUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const TROCO_MAXIMO = 1000000;

function rejeitar(code, mensagem, extra = {}) {
  return { status: 'rejeitada', erro: { code, mensagem, ...extra } };
}

/** sessao_local_id que o Postgres aceita (até 80, sem NUL nem emoji partido). */
function lerSessaoLocal(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 80 || s.includes('\u0000') || !s.isWellFormed()) return null;
  return s;
}

/** sessao_local_id do payload (contrato) ou do envelope da operação. */
function sessaoLocalDaOp(op) {
  const p = op.payload && typeof op.payload === 'object' ? op.payload : {};
  const doPayload = p.sessao_local_id != null ? lerSessaoLocal(p.sessao_local_id) : null;
  const doEnvelope = op.sessao_local_id != null ? lerSessaoLocal(op.sessao_local_id) : null;
  if (p.sessao_local_id != null && !doPayload) return { erro: 'payload.sessao_local_id' };
  if (doPayload && doEnvelope && doPayload !== doEnvelope) return { erro: 'sessao_local_id' };
  return { valor: doPayload || doEnvelope };
}

async function mapear(client, ctx, local, sessaoId) {
  await client.query(
    `INSERT INTO sync_sessoes_caixa (company_id, sessao_local_id, sessao_id, device_id)
     VALUES ($1, $2, $3, $4) ON CONFLICT (company_id, sessao_local_id) DO NOTHING`,
    [ctx.companyId, local, sessaoId, ctx.aparelho.id]
  );
}

/** Confere o payload do caixa.abrir sem banco. Pura. */
function lerAbertura(op) {
  const p = op.payload;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return rejeitar('PAYLOAD_INVALIDO', 'payload ausente.');
  const s = sessaoLocalDaOp(op);
  if (s.erro || !s.valor) return rejeitar('PAYLOAD_INVALIDO', 'sessao_local_id ausente ou inválido.', { campo: s.erro || 'sessao_local_id' });
  const pendencias = [];
  const bruto = p.valor_inicial !== undefined ? p.valor_inicial : p.troco_inicial;
  let troco = 0;
  if (bruto != null) {
    if (typeof bruto === 'number' && Number.isFinite(bruto) && bruto >= 0 && bruto <= TROCO_MAXIMO) troco = r2(bruto);
    else {
      // Troco torto não impede abrir: abre com 0 e avisa.
      pendencias.push({ tipo: 'CAIXA_DADO_INVALIDO', sessao_local_id: s.valor, campo: 'valor_inicial',
        valor: typeof bruto === 'number' || typeof bruto === 'string' ? String(bruto).slice(0, 40) : null });
    }
  }
  const operador = ehUuid(p.operador_id) ? p.operador_id.toLowerCase() : null;
  return { abertura: { local: s.valor, troco, operador }, pendencias };
}

/** operador_id do aparelho: employees.id, ou o usuário ligado a um funcionário ativo. */
async function funcionarioDoOperador(client, companyId, operador) {
  if (!operador) return null;
  const direto = await caixaService.funcionarioDaLoja(client, companyId, operador);
  if (direto) return direto;
  const { rows } = await client.query(
    `SELECT id FROM employees WHERE company_id = $1 AND user_id = $2 AND is_active = true LIMIT 1`,
    [companyId, operador]
  );
  return rows.length ? rows[0].id : null;
}

async function sessaoAberta(client, companyId) {
  const { rows } = await client.query(
    `SELECT id, opened_at, troco_inicial FROM caixa_sessoes
      WHERE company_id = $1 AND status = 'aberta' LIMIT 1`,
    [companyId]
  );
  return rows[0] || null;
}

async function juntar(client, ctx, abertura, aberta, pendencias) {
  const { rows } = await client.query(
    `SELECT 1 FROM sync_sessoes_caixa WHERE company_id = $1 AND sessao_id = $2 AND device_id = $3 LIMIT 1`,
    [ctx.companyId, aberta.id, ctx.aparelho.id]
  );
  if (!rows.length) {
    pendencias.push({
      tipo: 'CAIXA_JUNTADO', sessao_local_id: abertura.local, sessao_id: String(aberta.id),
      aberta_em: new Date(aberta.opened_at).toISOString(),
      troco_aparelho: abertura.troco, troco_sessao: r2(aberta.troco_inicial),
    });
  }
  await mapear(client, ctx, abertura.local, aberta.id);
  return { status: 'aplicada', server_id: String(aberta.id), pendencias, juntada: true };
}

/**
 * Aplica o caixa.abrir. `registrar(client, resultado)` grava sync_ops na
 * transação. Devolve o resultado, ou { concorrente: true }.
 */
async function abrir(ctx, op, { registrar }) {
  const feitoEm = vendaOffline.lerFeitoEm(op.feito_em);
  if (!feitoEm) return rejeitar('FEITO_EM_INVALIDO', 'feito_em precisa de data, hora e fuso (ex.: 2026-12-05T14:32:10-03:00).');
  const lida = lerAbertura(op);
  if (!lida.abertura) return lida;
  const { abertura } = lida;
  const { criadoEm, pendencias: doRelogio } = vendaOffline.horaDaVenda(feitoEm, { agora: ctx.agora, aparelhoCriadoEm: ctx.aparelho.criado_em });
  const padrao = ctx.user && ctx.user.id ? ctx.user.id : null;
  const userId = await vendaOffline.vendedorDaVenda([op.user_id], padrao);

  return naTransacao({
    nome: 'caixa.abrir',
    chave: `sync-caixa:${ctx.companyId}`,
    registrar: (client, resultado) => {
      const { juntada: _j, ...r } = resultado;
      return registrar(client, { ...r, feito_em: feitoEm.toISOString() });
    },
    corpo: async (client) => {
      const pendencias = [...doRelogio, ...lida.pendencias];
      // 1. mesmo sessao_local_id já mapeado
      const { rows: mapa } = await client.query(
        'SELECT sessao_id FROM sync_sessoes_caixa WHERE company_id = $1 AND sessao_local_id = $2',
        [ctx.companyId, abertura.local]
      );
      if (mapa.length) return { status: 'aplicada', server_id: String(mapa[0].sessao_id), pendencias };
      // 2. o id local é a própria sessão do servidor (aberta online)
      if (ehUuid(abertura.local)) {
        const { rows } = await client.query(
          'SELECT id FROM caixa_sessoes WHERE id = $1 AND company_id = $2', [abertura.local, ctx.companyId]
        );
        if (rows.length) {
          await mapear(client, ctx, abertura.local, rows[0].id);
          return { status: 'aplicada', server_id: String(rows[0].id), pendencias };
        }
      }
      // 3. já há sessão aberta: junta
      const aberta = await sessaoAberta(client, ctx.companyId);
      if (aberta) return juntar(client, ctx, abertura, aberta, pendencias);

      // 4. abre a sessão com a hora do aparelho
      const { rows: [cfg] } = await client.query(
        `SELECT pdv_settings->>'caixa_enabled' AS ligado,
                (SELECT MAX(closed_at) FROM caixa_sessoes WHERE company_id = $1 AND status = 'fechada') AS ultimo_fechamento
           FROM companies WHERE id = $1`,
        [ctx.companyId]
      );
      let abertoEm = criadoEm;
      if (cfg && cfg.ultimo_fechamento && new Date(cfg.ultimo_fechamento) > abertoEm) {
        abertoEm = new Date(cfg.ultimo_fechamento);
        pendencias.push({
          tipo: 'CAIXA_SOBREPOSTO', sessao_local_id: abertura.local,
          feito_em: feitoEm.toISOString(), aberta_em: abertoEm.toISOString(),
        });
      }
      if (cfg && cfg.ligado !== 'true') {
        // O caixa foi desligado na loja enquanto o aparelho estava offline:
        // a sessão abre igual (as vendas dela precisam de um fechamento).
        pendencias.push({ tipo: 'CAIXA_DESLIGADO', sessao_local_id: abertura.local });
      }
      const employeeId = await funcionarioDoOperador(client, ctx.companyId, abertura.operador);
      let sessao;
      await client.query('SAVEPOINT caixa_abrir');
      try {
        sessao = await caixaService.inserirSessao(client, {
          companyId: ctx.companyId, userId, trocoInicial: abertura.troco, employeeId, openedAt: abertoEm,
        });
        await client.query('RELEASE SAVEPOINT caixa_abrir');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT caixa_abrir');
        // Alguém abriu online no mesmo instante (o abrir online não usa a
        // trava daqui; o índice único segura): junta na dele.
        if (e.code !== '23505') throw e;
        const outra = await sessaoAberta(client, ctx.companyId);
        if (!outra) throw e;
        return juntar(client, ctx, abertura, outra, pendencias);
      }
      await mapear(client, ctx, abertura.local, sessao.id);
      return { status: 'aplicada', server_id: String(sessao.id), pendencias };
    },
  });
}

/** Confere o payload da sangria/suprimento sem banco. Pura. */
function lerMovimento(op, tipo) {
  const p = op.payload;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return rejeitar('PAYLOAD_INVALIDO', 'payload ausente.');
  const s = sessaoLocalDaOp(op);
  if (s.erro) return rejeitar('PAYLOAD_INVALIDO', 'sessao_local_id inválido.', { campo: s.erro });
  const v = p.valor;
  if (typeof v !== 'number' || !Number.isFinite(v) || r2(v) <= 0 || r2(v) > caixaService.MOVIMENTO_MAXIMO) {
    return rejeitar('PAYLOAD_INVALIDO', 'valor deve ser um número maior que zero.', { campo: 'valor' });
  }
  if (p.motivo != null && typeof p.motivo !== 'string') return rejeitar('PAYLOAD_INVALIDO', 'motivo deve ser texto.', { campo: 'motivo' });
  const motivo = p.motivo ? caixaService.limparMotivo(p.motivo.replace(/\u0000/g, '').toWellFormed()) || null : null;
  if (p.chave_online != null && !caixaService.lerChave(p.chave_online)) {
    return rejeitar('PAYLOAD_INVALIDO', 'chave_online deve ser um UUID.', { campo: 'chave_online' });
  }
  const chave = p.chave_online != null ? caixaService.lerChave(p.chave_online) : null;
  return { movimento: { tipo, local: s.valor, valor: r2(v), motivo, chave } };
}

/** Aplica caixa.sangria / caixa.suprimento (tipo = 'sangria' | 'suprimento'). */
async function movimentar(ctx, op, tipo, { registrar }) {
  const feitoEm = vendaOffline.lerFeitoEm(op.feito_em);
  if (!feitoEm) return rejeitar('FEITO_EM_INVALIDO', 'feito_em precisa de data, hora e fuso (ex.: 2026-12-05T14:32:10-03:00).');
  const lida = lerMovimento(op, tipo);
  if (!lida.movimento) return lida;
  const mov = lida.movimento;
  const { criadoEm, pendencias: doRelogio } = vendaOffline.horaDaVenda(feitoEm, { agora: ctx.agora, aparelhoCriadoEm: ctx.aparelho.criado_em });
  const padrao = ctx.user && ctx.user.id ? ctx.user.id : null;
  const userId = await vendaOffline.vendedorDaVenda([op.user_id], padrao);
  const doMapa = await vendaOffline.sessaoDoCaixa(ctx.companyId, mov.local);
  // ap-36b: fora da transação, descobre se a 533 está no banco (dentro dela
  // a coluna ausente abortaria tudo).
  if (mov.chave) await caixaService.movimentoDaChave(db, ctx.companyId, mov.chave);

  return naTransacao({
    nome: `caixa.${tipo}`,
    // Mesma trava do caixa.abrir: o movimento sem mapa procura a sessão aberta.
    chave: `sync-caixa:${ctx.companyId}`,
    registrar: (client, resultado) => registrar(client, { ...resultado, feito_em: feitoEm.toISOString() }),
    corpo: async (client) => {
      const pendencias = [...doRelogio];
      // ap-36b: a tentativa online desta sangria chegou a gravar (a resposta
      // se perdeu e o app guardou na fila): é a mesma, não grava de novo.
      if (mov.chave) {
        const repetido = await caixaService.movimentoDaChave(client, ctx.companyId, mov.chave);
        if (repetido) return { status: 'aplicada', server_id: String(repetido.id), pendencias: [] };
      }
      let sessaoId = doMapa;
      if (!sessaoId) {
        const aberta = await sessaoAberta(client, ctx.companyId);
        if (!aberta) {
          pendencias.push({
            tipo: 'MOVIMENTO_SEM_SESSAO', movimento: tipo, sessao_local_id: mov.local,
            valor: mov.valor, motivo: mov.motivo, feito_em: feitoEm.toISOString(),
          });
          return { status: 'pendente', server_id: null, pendencias };
        }
        sessaoId = aberta.id;
        pendencias.push({ tipo: 'SESSAO_LOCAL_DESCONHECIDA', movimento: tipo, sessao_local_id: mov.local, sessao_id: String(sessaoId) });
      }
      // FOR SHARE: um fechamento ao mesmo tempo espera este movimento.
      const { rows: [sessao] } = await client.query(
        `SELECT id, status, opened_at, closed_at, troco_inicial FROM caixa_sessoes
          WHERE id = $1 AND company_id = $2 FOR SHARE`,
        [sessaoId, ctx.companyId]
      );
      // Apagada entre a leitura do mapa e a transação: tenta de novo.
      if (!sessao) return adiar('TEMPORARIO', 5);
      if (sessao.status === 'fechada') {
        pendencias.push({
          tipo: 'SESSAO_FECHADA', movimento: tipo, sessao_id: String(sessao.id),
          fechada_em: new Date(sessao.closed_at).toISOString(), valor: mov.valor,
        });
      } else if (tipo === 'sangria') {
        const totais = await caixaService._calcularTotais(ctx.companyId, sessao.id, sessao.opened_at, null);
        const antes = await caixaService.calcularMovimentos(sessao.id);
        const emCaixa = caixaService.dinheiroEmCaixa(sessao.troco_inicial, totais, antes);
        if (mov.valor > emCaixa + 0.004) {
          pendencias.push({ tipo: 'SANGRIA_ACIMA_DO_CAIXA', sessao_id: String(sessao.id), valor: mov.valor, em_caixa: emCaixa });
        }
      }
      const linha = await caixaService.inserirMovimento(client, {
        companyId: ctx.companyId, sessaoId: sessao.id, tipo, valor: mov.valor, motivo: mov.motivo,
        userId, createdAt: criadoEm, chave: mov.chave,
      });
      return { status: 'aplicada', server_id: String(linha.id), pendencias };
    },
  });
}

module.exports = { abrir, movimentar, lerAbertura, lerMovimento, sessaoLocalDaOp };
