// ============================================================
// AURA — CONTADOR DE RESPOSTAS (E1a, 29/11/2026)
//
// A Meta cobra a resposta SEM template dentro da janela acima de 1.000 por mes por numero. Conta aqui
// TODA mensagem sem template que a Aura manda pela API (texto da fila, sessao, midia, produto, Pix):
// eco do celular, o que a cliente mandou e template nao contam.
//
// A reserva e ATOMICA e vem ANTES de chamar a Meta:
//   INSERT ... ON CONFLICT DO UPDATE ... WHERE qtd + n <= 980
// A linha e travada pelo proprio UPDATE, entao duas reservas na borda (979 -> 980) nunca passam
// juntas. Produto com N mensagens reserva N de uma vez (tudo ou nada) e devolve as que nao sairam.
//
// Devolve a vaga quando a Meta respondeu com erro ou a chamada nem saiu. Timeout ambiguo (nao se
// sabe se a Meta recebeu) NAO devolve: na duvida, conta. Retentativa reserva de novo.
//
// Freia (980) todas as lojas. So conta, sem frear: dojo/federacao e conta da equipe (pagoLiberado).
// Erro de banco ao contar: deixa passar e loga (nao derruba o atendimento).
// ============================================================
'use strict';

const FREIO = 980;
const LIMITE = 1000;
const PERTO = 900;
const CODE = 'LIMITE_RESPOSTAS';
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

function dbPadrao() { return require('../config/database'); }
function saldo() { return require('./waSaldo'); }

// Primeiro dia do mes em Sao Paulo (UTC-3, sem horario de verao).
function periodoDe(agora = new Date()) {
  const d = new Date(agora.getTime() - 3 * 3600000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}
function voltaEmDe(periodo) {
  const [y, m] = periodo.split('-').map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}
function mesNomeDe(periodo) { return MESES[Number(periodo.slice(5, 7)) - 1]; }

function mensagemLimite(periodo) {
  return `Você chegou ao limite de respostas pela Aura em ${mesNomeDe(periodo)}. Responda pelo WhatsApp do celular até o dia 1º; a conversa continua aparecendo aqui.`;
}

function nivelDe(usadas, conta) {
  if (!conta) return 'normal';
  if (usadas >= FREIO) return 'limite';
  if (usadas >= PERTO) return 'perto';
  return 'normal';
}

function montarResumo({ conta, periodo, usadas }) {
  return {
    conta: !!conta, mes: periodo, mes_nome: mesNomeDe(periodo), usadas, limite: LIMITE, freio: FREIO,
    restantes: Math.max(0, FREIO - usadas), nivel: nivelDe(usadas, conta), volta_em: voltaEmDe(periodo),
  };
}

async function lerNumero(db, companyId) {
  const { rows } = await db.query(
    `-- wa:respostas-numero
     SELECT wa_phone_number_id FROM companies WHERE id = $1 LIMIT 1`,
    [companyId]
  );
  return rows[0] && rows[0].wa_phone_number_id ? String(rows[0].wa_phone_number_id) : null;
}

// Loja que freia = quem nao e dojo/federacao nem conta da equipe. Erro de leitura: freia (padrao seguro).
async function freiaLoja(companyId, agora) {
  try { return !(await saldo().pagoLiberado(companyId, { agora })); } catch (_) { return true; }
}

// Resumo do mes para o app e para as rotas. Nunca lanca (erro = tudo zerado e conta=false).
async function resumo(companyId, { db = dbPadrao(), agora = new Date() } = {}) {
  const periodo = periodoDe(agora);
  try {
    const phone = await lerNumero(db, companyId);
    if (!phone) return montarResumo({ conta: false, periodo, usadas: 0 });
    const conta = await freiaLoja(companyId, agora);
    const { rows } = await db.query(
      'SELECT qtd FROM wa_respostas_mes WHERE phone_number_id = $1 AND periodo = $2::date', [phone, periodo]
    );
    return montarResumo({ conta, periodo, usadas: rows[0] ? Number(rows[0].qtd) : 0 });
  } catch (e) {
    console.error('[waRespostas] resumo falhou:', e.code || '', e.message);
    return montarResumo({ conta: false, periodo, usadas: 0 });
  }
}

// Mensagens de texto ainda na fila (nao contadas): entram na conta da recusa sincrona do reply.
async function pendentesNaFila(companyId, { db = dbPadrao() } = {}) {
  try {
    const { rows } = await db.query(
      `-- wa:respostas-pendentes
       SELECT COUNT(*)::int AS n FROM wa_outbox
        WHERE company_id = $1 AND kind = 'text' AND status IN ('pending', 'sending')`,
      [companyId]
    );
    return rows[0] ? Number(rows[0].n) : 0;
  } catch (e) {
    return 0;
  }
}

// Recusa sincrona (antes de gravar qualquer coisa): ja ha respostas demais, contando as da fila?
// Devolve null (pode) ou { code, error, respostas }. Erro de leitura: pode.
async function recusaSincrona(companyId, { db = dbPadrao(), agora = new Date(), extra = 1 } = {}) {
  try {
    const r = await resumo(companyId, { db, agora });
    if (!r.conta) return null;
    const fila = await pendentesNaFila(companyId, { db });
    if (r.usadas + fila + extra > FREIO) {
      return { code: CODE, error: mensagemLimite(r.mes), respostas: { ...r, restantes: Math.max(0, FREIO - r.usadas - fila) } };
    }
    return null;
  } catch (_) { return null; }
}

// ── Reserva atomica ──────────────────────────────────────────
async function reservar(companyId, n, { db = dbPadrao(), agora = new Date() } = {}) {
  const periodo = periodoDe(agora);
  try {
    const phone = await lerNumero(db, companyId);
    if (!phone) return { ok: true, contou: false, periodo };
    const freia = await freiaLoja(companyId, agora);
    if (freia && n > FREIO) return { ok: false, code: CODE, error: mensagemLimite(periodo), periodo, phone, conta: true };
    const r = await db.query(
      freia
        ? `-- wa:respostas-reservar-freia
           INSERT INTO wa_respostas_mes (phone_number_id, periodo, company_id, qtd) VALUES ($1, $2::date, $3, $4)
           ON CONFLICT (phone_number_id, periodo) DO UPDATE
              SET qtd = wa_respostas_mes.qtd + $4, company_id = EXCLUDED.company_id, updated_at = NOW()
            WHERE wa_respostas_mes.qtd + $4 <= ${FREIO}
           RETURNING qtd`
        : `-- wa:respostas-reservar-conta
           INSERT INTO wa_respostas_mes (phone_number_id, periodo, company_id, qtd) VALUES ($1, $2::date, $3, $4)
           ON CONFLICT (phone_number_id, periodo) DO UPDATE
              SET qtd = wa_respostas_mes.qtd + $4, company_id = EXCLUDED.company_id, updated_at = NOW()
           RETURNING qtd`,
      [phone, periodo, companyId, n]
    );
    if (!r.rows.length) {
      await avisarMarcos(db, { phone, periodo, companyId, freia, qtd: FREIO }).catch(() => {});
      return { ok: false, code: CODE, error: mensagemLimite(periodo), periodo, phone, conta: freia };
    }
    const qtd = Number(r.rows[0].qtd);
    await avisarMarcos(db, { phone, periodo, companyId, freia, qtd }).catch(() => {});
    return { ok: true, contou: true, qtd, phone, periodo, conta: freia };
  } catch (e) {
    console.error('[waRespostas] contagem falhou (deixa passar):', e.code || '', e.message);
    return { ok: true, contou: false, erro: e.code || 'ERRO', periodo };
  }
}

// Alerta interno (log) e sino da loja: uma vez por numero e mes, por marco.
async function avisarMarcos(db, { phone, periodo, companyId, freia, qtd }) {
  if (qtd < PERTO) return;
  const a = await db.query(
    `-- wa:respostas-alerta
     UPDATE wa_respostas_mes SET alerta_900_em = NOW()
      WHERE phone_number_id = $1 AND periodo = $2::date AND alerta_900_em IS NULL AND qtd >= ${PERTO} RETURNING 1`,
    [phone, periodo]
  );
  if (a.rows.length) {
    console.warn(JSON.stringify({ evt: 'wa_respostas_perto_do_limite', company_id: companyId, phone_number_id: phone, periodo, qtd, freio: FREIO, limite: LIMITE, freia }));
  }
  if (!freia) return;
  if (qtd >= FREIO) {
    const s = await db.query(
      `-- wa:respostas-sino-980
       UPDATE wa_respostas_mes SET sino_980_em = NOW(), sino_900_em = COALESCE(sino_900_em, NOW())
        WHERE phone_number_id = $1 AND periodo = $2::date AND sino_980_em IS NULL AND qtd >= ${FREIO} RETURNING 1`,
      [phone, periodo]
    );
    if (s.rows.length) sino(companyId, phone, periodo, 'limite', 0);
  } else {
    const s = await db.query(
      `-- wa:respostas-sino-900
       UPDATE wa_respostas_mes SET sino_900_em = NOW()
        WHERE phone_number_id = $1 AND periodo = $2::date AND sino_900_em IS NULL AND qtd >= ${PERTO} AND qtd < ${FREIO} RETURNING 1`,
      [phone, periodo]
    );
    if (s.rows.length) sino(companyId, phone, periodo, 'perto', FREIO - qtd);
  }
}

// Sino da loja (mesmo mecanismo do aviso de reconectar). Nunca lanca, nunca espera.
function sino(companyId, phone, periodo, nivel, faltam) {
  try {
    const p = require('./lojaEvents').emitLojaEvent('loja_wa_respostas_limite',
      { company_id: companyId, nivel, faltam, mes_nome: mesNomeDe(periodo) },
      { dedupeSuffix: `${phone}:${periodo}:${nivel}` });
    if (p && typeof p.catch === 'function') p.catch((e) => console.error('[waRespostas] sino falhou:', String((e && e.message) || e).slice(0, 120)));
  } catch (e) {
    console.error('[waRespostas] sino falhou:', String((e && e.message) || e).slice(0, 120));
  }
}

// Antes de gravar qualquer coisa (ex.: reservar uma peca e mandar o Pix): ha folga para `extra` mensagens?
// Lanca LIMITE_RESPOSTAS (409) se nao. Erro de leitura: deixa passar.
async function exigirFolga(companyId, extra = 1, opts = {}) {
  const r = await recusaSincrona(companyId, { ...opts, extra });
  if (r) {
    const e = new Error(r.error);
    e.code = CODE; e.status = 409; e.limiteRespostas = true; e.periodo = r.respostas.mes;
    throw e;
  }
}

async function devolverVagas(vaga, k, db = dbPadrao()) {
  if (!vaga || !vaga.contou || !vaga.phone || !(k > 0)) return;
  try {
    await db.query(
      `-- wa:respostas-devolver
       UPDATE wa_respostas_mes SET qtd = GREATEST(qtd - $3, 0), updated_at = NOW()
        WHERE phone_number_id = $1 AND periodo = $2::date`,
      [vaga.phone, vaga.periodo, k]
    );
  } catch (e) {
    console.error('[waRespostas] devolver falhou:', e.code || '', e.message);
  }
}

// A chamada a Meta falhou: sabemos que a mensagem NAO saiu? Resposta de erro da Meta, ou a conexao
// nem abriu (DNS, recusada). Timeout, reset e qualquer outra falha sao ambiguos: a Meta pode ter recebido.
const NEM_SAIU = new Set(['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'ERR_INVALID_URL']);
function ambiguo(e) {
  if (!e) return true;
  if (e.naoSaiu === true) return false;
  if (e.meta || (typeof e.httpStatus === 'number' && e.httpStatus >= 400)) return false;
  const codigos = [e.code, e.cause && e.cause.code].filter(Boolean);
  if (codigos.some((c) => NEM_SAIU.has(c))) return false;
  return true;
}

function erroLimite(v) {
  const e = new Error(v.error || mensagemLimite(v.periodo));
  e.code = CODE; e.status = 409; e.limiteRespostas = true; e.periodo = v.periodo;
  return e;
}

/**
 * Ponto unico de contagem. Reserva `n` vagas (tudo ou nada) ANTES de `fn`; sem vaga, lanca LIMITE_RESPOSTAS
 * (status 409) e `fn` nem roda. `fn(vaga)` faz a chamada a Meta; para varias mensagens, chame
 * `vaga.confirmar()` a cada uma que saiu. Falha em `fn`: devolve as vagas das que nao sairam, menos a
 * que ficou ambigua (timeout). Devolve o que `fn` devolve.
 */
async function comVaga({ companyId, n = 1, db, agora } = {}, fn) {
  const opts = { db: db || dbPadrao(), agora: agora || new Date() };
  const v = await reservar(companyId, n, opts);
  if (!v.ok) throw erroLimite(v);
  const vaga = { n, contou: v.contou, phone: v.phone, periodo: v.periodo, enviadas: 0, rastreia: false, confirmar() { this.rastreia = true; this.enviadas += 1; } };
  let out;
  try {
    out = await fn(vaga);
  } catch (e) {
    if (v.contou) await devolverVagas(vaga, n - vaga.enviadas - (ambiguo(e) ? 1 : 0), opts.db);
    throw e;
  }
  if (v.contou && vaga.rastreia && vaga.enviadas < n) await devolverVagas(vaga, n - vaga.enviadas, opts.db);
  return out;
}

module.exports = {
  FREIO, LIMITE, PERTO, CODE, periodoDe, voltaEmDe, mesNomeDe, mensagemLimite, nivelDe, montarResumo,
  resumo, pendentesNaFila, recusaSincrona, exigirFolga, reservar, devolverVagas, ambiguo, comVaga,
};
