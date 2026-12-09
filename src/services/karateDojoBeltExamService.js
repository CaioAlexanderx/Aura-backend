// ============================================================
// AURA DOJÔ — F8.1: O EXAME DE FAIXA DO DOJÔ (lógica)
//
// ── A REGRA DE NEGÓCIO, CORRIGIDA PELO DONO DO PRODUTO (31/07/2026) ──
//
//   "No exame de faixa (branca até marrom) é o SENSEI que realiza; ele
//    apenas envia o resultado dos aprovados para a federação emitir o
//    certificado. A federação usa banca apenas para exame de faixa preta."
//
// O sistema inteiro assumia o contrário. O cabeçalho de
// src/routes/karateDojoFederativo.js diz literalmente "O DOJÔ NUNCA
// GRADUA" — e isso está CERTO para o dan e ERRADO para os kyus. Este
// service é o lado que faltava: o dojô gradua até o 1º kyu (Marrom 1º
// kyu) e a federação continua sendo a única a homologar faixa preta.
//
// O QUE NÃO MUDA (e este arquivo não toca):
//   karateDojoFederativo.js POST /dojo/belt-exams/:examId/candidates —
//   o dojô SUBMETE candidatos à banca da federação, a banca lança o
//   resultado por karateExams.js. Fluxo de DAN, intocado.
//
// ── ESCALA: UMA SÓ ─────────────────────────────────────────
// Tudo que ordena, rotula ou deduz grau vem de src/utils/karateBeltScale.js
// (F8.0, PR #451). Nenhum mapa de faixa nasce aqui — mapa novo em arquivo
// novo é exatamente a regressão que a F8.0 fechou.
//
// ── ONDE A GRADUAÇÃO É GRAVADA ─────────────────────────────
//   SEMPRE  karate_dojo_belt_exam_results  (migration 264) — ancorado em
//           karate_dojo_students, para o aluno NÃO FEDERADO também ser
//           graduado.
//   SEMPRE  karate_dojo_students.belt_label / belt_order — a faixa do
//           aluno passa a ser CONSEQUÊNCIA da graduação, não um campo
//           que alguém digita.
//   SÓ SE FEDERADO  karate_belt_history com source='exam_dojo' +
//           source_dojo_id — é isto que faz a federação enxergar a
//           graduação e o certificado ficar disponível. Aluno sem
//           practitioner_id não tem a quem a federação emitiria nada;
//           a resposta DIZ isso (federated:false + reason), nunca pula
//           em silêncio.
//
// ── IDEMPOTÊNCIA (karate_belt_history NÃO tem UNIQUE) ──────
// Relançar o resultado do mesmo exame não pode criar uma segunda
// graduação. Duas travas, nesta ordem:
//   1ª  karate_dojo_belt_exam_results tem UNIQUE (exam_id, student_id).
//       O relançamento faz UPDATE da MESMA linha, e se ela já carrega
//       belt_history_id a graduação é REUSADA (nada é inserido).
//   2ª  Se a linha existe sem belt_history_id (primeira execução morreu
//       entre o INSERT do histórico e o UPDATE do resultado), procura-se
//       o gêmeo pela CHAVE NATURAL — (praticante, federação, cor, data do
//       exame, source='exam_dojo', dojô) — e ele é reusado.
// Só depois das duas é que se insere. ON CONFLICT não resolveria: o
// conflito estaria em karate_belt_history, que não tem constraint única
// (e criar uma agora invalidaria as 13.781 linhas históricas, onde
// re-graduação legítima na mesma data existe).
//
// ── TRANSAÇÃO ──────────────────────────────────────────────
// TUDO que pode ser recusado por regra de produto é validado ANTES do
// BEGIN, em leitura pura. Dentro do BEGIN só entram escritas que não têm
// como falhar por motivo de negócio — assim não existe try/catch
// best-effort dentro da transação (tx-poison) nem SAVEPOINT para remendar.
// O pedido de certificado acontece DEPOIS do COMMIT: createOrder usa o
// POOL (db.query), não o client da transação, e já dispara e-mail —
// prendê-lo ao BEGIN transformaria o primeiro DUPLICATE_ORDER em veneno
// para o lote inteiro (mesma decisão de createCertOrdersBatch, F5b).
//
// ── ÂNCORAS DE MOCK ────────────────────────────────────────
// Toda SQL deste arquivo começa com um comentário `-- f81:<nome>`. Os
// testes despacham por ELE (regex), nunca por posição na fila de
// mockResolvedValueOnce — fila posicional já derrubou o CI deste repo
// quatro vezes. Renomear uma âncora é mudar contrato de teste.
//
// ── F10 (04/08/2026) — OS TRÊS QUESITOS (Kihon, Kata, Kumite) ──────
// A ficha de graduação real (Areikan Karatê-Dô, Shotokan Tradicional)
// avalia os três quesitos SEPARADAMENTE, com o sistema japonês
// tradicional de marcação visual: 〇 círculo > △ triângulo > □ quadrado
// (hierarquia confirmada pelo dono do produto). Ver QUESITO_RANK abaixo —
// fonte ÚNICA da hierarquia, no mesmo espírito de karateBeltScale.js
// (F8.0): nenhum relatório ou ordenação futuro deve reinventar um mapa
// próprio. Os três campos são OPCIONAIS (dado faltante é neutro) e
// NENHUM deles deriva ou restringe `result` — aprovação continua decisão
// explícita do sensei. Colunas em migration 272, mesmo mecanismo de probe
// (RESULT_OPTIONAL_COLS/resultCols) que certificate_requested já usava.
// ============================================================
'use strict';

const db = require('../config/database');
const scale = require('../utils/karateBeltScale');
const { createOrder } = require('./karateCertificateService');
const { isDojoLinked } = require('./karateDojoLinkStatus');

const MAX_RESULTS = 200;
const MAX_LIST_PAGE = 200;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const EXAM_STATUS = ['draft', 'completed', 'cancelled'];

// ============================================================
// F10 — OS TRÊS QUESITOS: sistema japonês tradicional de marcação
//
// Hierarquia CONFIRMADA pelo dono do produto (04/08/2026), do melhor
// para o pior:
//
//   〇 círculo   >   △ triângulo   >   □ quadrado
//
// Gravado como VALOR NOMEADO ('circulo'|'triangulo'|'quadrado'), NUNCA o
// caractere Unicode — o símbolo é APRESENTAÇÃO (o app decide como
// desenhar 〇/△/□), o dado é o CONCEITO. QUESITO_RANK é a ÚNICA fonte da
// hierarquia: relatório e ordenação futuros devem ler DAQUI, nunca
// reinventar um mapa novo — este produto já teve 7 representações
// divergentes da escala de faixas espalhadas pelo código (ver o
// cabeçalho de src/utils/karateBeltScale.js, F8.0); os quesitos não
// repetem o erro.
//
// Os três campos são OPCIONAIS: dado faltante é NEUTRO, nunca pendência
// (princípio deste produto). O `result` (aprovado/reprovado) CONTINUA
// sendo decisão EXPLÍCITA do sensei — nunca derivado de média ou nota
// mínima dos quesitos. Nenhuma regra deste arquivo cruza quesito com
// aprovação: reprovado também pode ter os três marcados (é onde mais
// importa — explica O QUE faltou).
// ============================================================
// ── 493 (#1492, 08/12/2026): ESCALA OFICIAL da folha de exame ──────────
// Substitui a escala 〇 △ □ acima. Da maior para a menor:
//   'circulo_duplo'   ◎  Ótimo
//   'circulo'         〇 Bom
//   'triangulo_plus'  △° Regular +   (pedido do Caio; nome a confirmar com a Sensei)
//   'triangulo'       △  Regular
//   'triangulo_traco' △— Insuficiente
//   'xis'             ⊗  Reprovado
// DECISÃO da Sensei (08/12/2026): NADA é aprovado ou reprovado
// automaticamente pelas notas — nem como sugestão. O `result` é sempre
// escolha explícita de quem examina ("deixe para o crivo do Sensei").
// Regra da folha (Sensei, 08/12/2026), só como referência/aviso no app:
// reprova com ⊗ em algum quesito ou △— em 2+ quesitos; um △— só não reprova.
const QUESITO_VALUES = Object.freeze([
  'circulo_duplo',
  'circulo',
  'triangulo_plus',
  'triangulo',
  'triangulo_traco',
  'xis',
]);
const QUESITO_FIELDS = Object.freeze(['kihon', 'kata', 'kumite']);

// Maior = melhor. Ausente (null) NÃO tem rank — é desconhecido.
const QUESITO_RANK = Object.freeze({
  circulo_duplo: 6,
  circulo: 5,
  triangulo_plus: 4,
  triangulo: 3,
  triangulo_traco: 2,
  xis: 1,
});

function normalizeQuesito(v) {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  return s === '' ? null : s;
}

function quesitoRankOf(v) {
  const n = normalizeQuesito(v);
  return n && Object.prototype.hasOwnProperty.call(QUESITO_RANK, n) ? QUESITO_RANK[n] : null;
}

function serviceError(status, code, message, extra) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  e.isServiceError = true;
  if (extra) Object.assign(e, extra);
  return e;
}

function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v.trim());
}

function isValidDateStr(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function trimOrNull(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

// ============================================================
// Colunas opcionais — probe ÚNICO, fora de qualquer transação
//
// karate_belt_history.source / source_dojo_id nascem na 262 e
// belt_kyu/belt_dan na 264. Um deploy pode ir à frente do banco. Descobrir
// isso por 42703 DENTRO do BEGIN envenenaria a transação; por isso a
// pergunta é feita ANTES, uma vez, ao information_schema.
//
// O cache guarda só o resultado COMPLETO. Enquanto faltar coluna a sonda
// repete — assim o processo se cura sozinho no minuto em que a migration
// rodar, sem restart e sem cadeia de retry.
// ============================================================
const BELT_HISTORY_OPTIONAL_COLS = ['source', 'source_dojo_id', 'belt_kyu', 'belt_dan'];
let _beltHistoryColsCache = null;

async function beltHistoryCols() {
  if (_beltHistoryColsCache) return _beltHistoryColsCache;
  let found = [];
  try {
    const { rows } = await db.query(
      `-- f81:probe-belt-history-cols
       SELECT column_name
         FROM information_schema.columns
        WHERE table_name = 'karate_belt_history'
          AND column_name = ANY($1::text[])`,
      [BELT_HISTORY_OPTIONAL_COLS]
    );
    found = (rows || []).map((r) => r.column_name);
  } catch (e) {
    // information_schema não falha em banco sadio; se falhar, degradar para
    // "nenhuma coluna opcional" é mais seguro que derrubar a graduação.
    console.warn('[karateDojoBeltExam] probe de colunas falhou (segue sem as opcionais):', e && e.message);
    found = [];
  }
  const out = {
    source: found.includes('source'),
    source_dojo_id: found.includes('source_dojo_id'),
    belt_kyu: found.includes('belt_kyu'),
    belt_dan: found.includes('belt_dan'),
  };
  if (BELT_HISTORY_OPTIONAL_COLS.every((c) => out[c])) _beltHistoryColsCache = out;
  return out;
}

// Mesma mecânica para as colunas que a 265 acrescenta ao RESULTADO — e
// agora também para os três quesitos da 272 (F10): mesmo probe, mesma
// query, mesma degradação por coluna. Uma coluna faltando não derruba as
// outras (cada chave do `out` é independente).
const RESULT_OPTIONAL_COLS = [
  'certificate_requested',
  'certificate_order_id',
  'kihon',
  'kata',
  'kumite',
  // 495 (08/12/2026): faixa preta com dan no exame do dojô, só controle.
  'to_belt_dan',
];
let _resultColsCache = null;

async function resultCols() {
  if (_resultColsCache) return _resultColsCache;
  let found = [];
  try {
    const { rows } = await db.query(
      `-- f81:probe-result-cols
       SELECT column_name
         FROM information_schema.columns
        WHERE table_name = 'karate_dojo_belt_exam_results'
          AND column_name = ANY($1::text[])`,
      [RESULT_OPTIONAL_COLS]
    );
    found = (rows || []).map((r) => r.column_name);
  } catch (e) {
    console.warn('[karateDojoBeltExam] probe de colunas do resultado falhou:', e && e.message);
    found = [];
  }
  const out = {
    certificate_requested: found.includes('certificate_requested'),
    certificate_order_id: found.includes('certificate_order_id'),
    kihon: found.includes('kihon'),
    kata: found.includes('kata'),
    kumite: found.includes('kumite'),
    to_belt_dan: found.includes('to_belt_dan'),
  };
  if (RESULT_OPTIONAL_COLS.every((c) => out[c])) _resultColsCache = out;
  return out;
}

// 493: karate_dojo_belt_exams.location. Mesma mecânica: só cacheia o "sim".
let _examHasLocation = false;
// 494: convocados (karate_dojo_belt_exam_roster). Só cacheia o "sim" —
// depois de aplicar a migration o próximo request já enxerga.
let _hasRoster = false;
async function hasRosterTable() {
  if (_hasRoster) return true;
  try {
    const { rows } = await db.query(
      `-- f81:probe-roster
       SELECT to_regclass('public.karate_dojo_belt_exam_roster') IS NOT NULL AS ok`
    );
    _hasRoster = Boolean(rows && rows[0] && rows[0].ok);
  } catch (e) {
    console.warn('[karateDojoBeltExam] probe da tabela de convocados falhou:', e && e.message);
  }
  return _hasRoster;
}

async function examHasLocation() {
  if (_examHasLocation) return true;
  try {
    const { rows } = await db.query(
      `-- f81:probe-exam-cols
       SELECT column_name
         FROM information_schema.columns
        WHERE table_name = 'karate_dojo_belt_exams'
          AND column_name = 'location'`
    );
    _examHasLocation = Boolean(rows && rows.length);
  } catch (e) {
    console.warn('[karateDojoBeltExam] probe de colunas do exame falhou:', e && e.message);
  }
  return _examHasLocation;
}

// Exposto só para o teste poder reencenar um banco sem as migrations.
function __resetColumnCache() {
  _beltHistoryColsCache = null;
  _resultColsCache = null;
  _examHasLocation = false;
  _hasRoster = false;
}

// ============================================================
// A escada — leitura da escala canônica, nunca um mapa novo
// ============================================================

// Rank linear 1..20 (10 kyus + 10 dans) de um degrau da escada FPKT.
// Grau desconhecido degrada para o degrau MAIS BAIXO da cor:
//   • faixa preta sem dan → Preta 1º dan (ainda acima de qualquer kyu);
//   • Marrom sem grau     → Marrom 3º kyu.
// Isso é deliberado e vale para a faixa ATUAL do aluno: recusar a
// graduação porque o GRAU dele é desconhecido transformaria dado faltante
// em pendência — e é justamente o buraco que a 264 deixou marcado para a
// F8.1 fechar PERGUNTANDO ao sensei (762 "Marrom" sem grau em produção).
function ladderRank(level, kyu, dan) {
  const l = scale.normalizeBeltLevel(level);
  if (!l) return null;
  if (l === 'preta') {
    const d = Number.isInteger(dan) && dan >= 1 && dan <= scale.MAX_DAN ? dan : 1;
    const step = scale.FPKT_LADDER.find((s) => s.level === 'preta' && s.dan === d);
    return step ? step.rank : null;
  }
  const color = scale.colorOf(l);
  if (!color || !color.kyus.length) return null;
  const k = color.kyus.indexOf(kyu) !== -1 ? kyu : color.kyus[0];
  const step = scale.FPKT_LADDER.find((s) => s.level === l && s.kyu === k);
  return step ? step.rank : null;
}

// Lê "Marrom 3º kyu" / "Azul Claro" / "azul_claro" / "Preta 2º dan".
// karate_dojo_students.belt_label é TEXTO LIVRE (migration 242, sem CHECK):
// é o que o app grava hoje, e é uma das fontes da faixa atual.
function parseBeltLabel(label) {
  const empty = { level: null, kyu: null, dan: null };
  const raw = trimOrNull(label);
  if (!raw) return empty;

  const norm = (s) =>
    String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[\s_-]+/g, ' ').trim();
  const n = norm(raw);

  // Prefixo mais LONGO que casa — "Azul Escuro" não pode cair em "Azul".
  let color = null;
  for (const c of scale.COLOR_SCALE) {
    const cl = norm(c.label);
    if (n === cl || n.startsWith(cl)) {
      if (!color || norm(color.label).length < cl.length) color = c;
    }
  }
  if (!color) color = scale.colorOf(scale.normalizeBeltLevel(raw));
  if (!color) return empty;

  const deg = scale.parseDegreeFromName(color.level, raw);
  const kyu = deg.kyu != null ? deg.kyu : scale.kyuFromColor(color.level, scale.BELT_SCHEMA_FPKT);
  return { level: color.level, kyu: kyu != null ? kyu : null, dan: deg.dan };
}

function beltView(level, kyu, dan) {
  if (!level) return null;
  return {
    level,
    kyu: kyu != null ? kyu : null,
    dan: dan != null ? dan : null,
    label: scale.beltLabel(level, { kyu, dan }),
    order: scale.levelRankOf(level),
    rank: ladderRank(level, kyu, dan),
  };
}

// ============================================================
// Leituras
// ============================================================

async function loadExam(dojoId, examId) {
  if (!isUuid(examId)) return null;
  const loc = (await examHasLocation()) ? 'location' : 'NULL::text AS location';
  const { rows } = await db.query(
    `-- f81:load-exam
     SELECT id, dojo_id, federation_id, exam_date::text AS exam_date, title,
            examiner_name, ${loc}, notes, status, created_by, created_by_name,
            created_at, updated_at
       FROM karate_dojo_belt_exams
      WHERE id = $1 AND dojo_id = $2
      LIMIT 1`,
    [examId, dojoId]
  );
  return (rows && rows[0]) || null;
}

function publicExam(row, extra) {
  if (!row) return null;
  return Object.assign(
    {
      id: row.id,
      dojo_id: row.dojo_id,
      federation_id: row.federation_id || null,
      exam_date: row.exam_date || null,
      title: row.title || null,
      examiner_name: row.examiner_name || null,
      location: row.location || null,
      notes: row.notes || null,
      status: row.status,
      created_by_name: row.created_by_name || null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    },
    extra || {}
  );
}

// ── createExam ─────────────────────────────────────────────
async function createExam({ dojoId, federationId, body, createdBy, createdByName }) {
  const b = body || {};
  const errors = [];

  const examDate = trimOrNull(b.exam_date);
  if (!examDate) errors.push('exam_date é obrigatório (YYYY-MM-DD)');
  else if (!isValidDateStr(examDate.slice(0, 10))) errors.push('exam_date inválida (use YYYY-MM-DD)');

  const title = trimOrNull(b.title);
  const examiner = trimOrNull(b.examiner_name);
  const notes = trimOrNull(b.notes);
  const location = trimOrNull(b.location);

  if (errors.length) throw serviceError(422, 'VALIDATION_ERROR', errors[0], { errors });

  const hasLoc = await examHasLocation();
  const vals = [
    dojoId,
    federationId || null,
    examDate.slice(0, 10),
    title,
    examiner,
    notes,
    createdBy || null,
    createdByName || null,
  ];
  if (hasLoc) vals.push(location);
  const { rows } = await db.query(
    `-- f81:insert-exam
     INSERT INTO karate_dojo_belt_exams
       (dojo_id, federation_id, exam_date, title, examiner_name, notes, status, created_by, created_by_name${hasLoc ? ', location' : ''})
     VALUES ($1, $2, $3::date, $4, $5, $6, 'draft', $7, $8${hasLoc ? ', $9' : ''})
     RETURNING id, dojo_id, federation_id, exam_date::text AS exam_date, title,
               examiner_name, ${hasLoc ? 'location' : 'NULL::text AS location'}, notes, status,
               created_by_name, created_at, updated_at`,
    vals
  );
  return publicExam(rows[0], { results_count: 0, approved_count: 0 });
}

// ── updateExam — editável em QUALQUER estado (diretriz do Caio) ─────────
// Até 08/12/2026 só rascunho era editável. Agora o exame concluído também
// é: corrigir data, título, examinador ou local de um fato que já
// aconteceu é exatamente o que a Sensei precisa (#1484). Para a data não
// divergir do que já foi gravado, mudar exam_date de um exame concluído
// leva junto o graduated_at das graduações que ESTE exame criou na
// federação (source='exam_dojo', ligadas por belt_history_id).
async function updateExam({ dojoId, examId, body }) {
  const exam = await loadExam(dojoId, examId);
  if (!exam) throw serviceError(404, 'EXAME_NAO_ENCONTRADO', 'Exame não encontrado neste dojô');

  const b = body || {};
  const sets = [];
  const vals = [];
  const errors = [];
  let newDate = null;

  if (b.exam_date !== undefined) {
    const v = trimOrNull(b.exam_date);
    if (!v || !isValidDateStr(v.slice(0, 10))) errors.push('exam_date inválida (use YYYY-MM-DD)');
    else {
      newDate = v.slice(0, 10);
      vals.push(newDate);
      sets.push(`exam_date = $${vals.length}::date`);
    }
  }
  const editable = ['title', 'examiner_name', 'notes'];
  if (await examHasLocation()) editable.push('location');
  for (const col of editable) {
    if (b[col] === undefined) continue;
    vals.push(trimOrNull(b[col]));
    sets.push(`${col} = $${vals.length}`);
  }
  if (errors.length) throw serviceError(422, 'VALIDATION_ERROR', errors[0], { errors });
  if (!sets.length) return getExam({ dojoId, examId });

  sets.push('updated_at = now()');
  vals.push(examId, dojoId);
  await db.query(
    `-- f81:update-exam
     UPDATE karate_dojo_belt_exams SET ${sets.join(', ')}
      WHERE id = $${vals.length - 1} AND dojo_id = $${vals.length}`,
    vals
  );

  if (newDate && exam.status === 'completed' && newDate !== exam.exam_date) {
    try {
      await db.query(
        `-- f81:update-exam-history-date
         UPDATE karate_belt_history h
            SET graduated_at = $1::date
           FROM karate_dojo_belt_exam_results r
          WHERE r.exam_id = $2 AND r.dojo_id = $3
            AND r.belt_history_id = h.id`,
        [newDate, examId, dojoId]
      );
    } catch (e) {
      // Histórico da federação é acessório aqui: a data do exame já mudou.
      console.error('[karateDojoBeltExam] não consegui mover graduated_at do histórico:', e && e.code, e && e.message);
    }
  }
  return getExam({ dojoId, examId });
}

// ── cancelExam ─────────────────────────────────────────────
// Cancelar NÃO desfaz graduação: karate_belt_history é append-only e a
// faixa do aluno já subiu. Por isso só cancela exame em rascunho — anular
// uma graduação é ato da federação, nunca efeito colateral de um clique.
async function cancelExam({ dojoId, examId }) {
  const exam = await loadExam(dojoId, examId);
  if (!exam) throw serviceError(404, 'EXAME_NAO_ENCONTRADO', 'Exame não encontrado neste dojô');
  if (exam.status === 'completed') {
    throw serviceError(
      409,
      'EXAME_CONCLUIDO',
      'Exame já concluído: cancelar não desfaz graduação. Para desfazer, exclua o exame (as faixas voltam para a anterior).'
    );
  }
  await db.query(
    `-- f81:cancel-exam
     UPDATE karate_dojo_belt_exams SET status = 'cancelled', updated_at = now()
      WHERE id = $1 AND dojo_id = $2`,
    [examId, dojoId]
  );
  return getExam({ dojoId, examId });
}

// ── listExams ──────────────────────────────────────────────
async function listExams(dojoId, params) {
  const p = params || {};
  const loc = (await examHasLocation()) ? 'e.location' : 'NULL::text AS location';
  const roster = (await hasRosterTable())
    ? '(SELECT count(*) FROM karate_dojo_belt_exam_roster c WHERE c.exam_id = e.id)::int AS roster_count'
    : '0 AS roster_count';
  const status = EXAM_STATUS.includes(p.status) ? p.status : null;
  const page = Math.max(parseInt(p.page, 10) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(p.pageSize, 10) || 50, 1), MAX_LIST_PAGE);

  const vals = [dojoId];
  let where = 'e.dojo_id = $1';
  if (status) {
    vals.push(status);
    where += ` AND e.status = $${vals.length}`;
  }
  vals.push(pageSize, (page - 1) * pageSize);

  const { rows } = await db.query(
    `-- f81:list-exams
     SELECT e.id, e.dojo_id, e.federation_id, e.exam_date::text AS exam_date, e.title,
            e.examiner_name, ${loc}, e.notes, e.status, e.created_by_name, e.created_at, e.updated_at,
            (SELECT count(*) FROM karate_dojo_belt_exam_results r WHERE r.exam_id = e.id)::int
              AS results_count,
            (SELECT count(*) FROM karate_dojo_belt_exam_results r
              WHERE r.exam_id = e.id AND r.result = 'approved')::int AS approved_count,
            (SELECT count(*) FROM karate_dojo_belt_exam_results r
              WHERE r.exam_id = e.id AND r.result = 'failed')::int AS failed_count,
            ${roster}
       FROM karate_dojo_belt_exams e
      WHERE ${where}
      ORDER BY e.exam_date DESC, e.created_at DESC
      LIMIT $${vals.length - 1} OFFSET $${vals.length}`,
    vals
  );

  return {
    data: (rows || []).map((r) =>
      publicExam(r, {
        results_count: Number(r.results_count) || 0,
        approved_count: Number(r.approved_count) || 0,
        failed_count: Number(r.failed_count) || 0,
        // 494: convocados ainda sem resultado (rascunho).
        roster_count: Number(r.roster_count) || 0,
      })
    ),
    page,
    pageSize,
  };
}

// ── getExam — ficha do exame com os resultados ─────────────
async function getExam({ dojoId, examId }) {
  const exam = await loadExam(dojoId, examId);
  if (!exam) throw serviceError(404, 'EXAME_NAO_ENCONTRADO', 'Exame não encontrado neste dojô');

  const cols = await resultCols();
  const certSelect = cols.certificate_requested
    ? 'r.certificate_requested, r.certificate_order_id'
    : 'false AS certificate_requested, NULL::uuid AS certificate_order_id';
  // F10: mesmo degrade-por-coluna do certSelect acima — cada quesito é
  // independente (um deploy pode ter certificado migrado e quesito não).
  const quesitoSelect =
    (cols.kihon ? 'r.kihon' : 'NULL::text AS kihon') +
    ', ' +
    (cols.kata ? 'r.kata' : 'NULL::text AS kata') +
    ', ' +
    (cols.kumite ? 'r.kumite' : 'NULL::text AS kumite') +
    ', ' +
    (cols.to_belt_dan ? 'r.to_belt_dan' : 'NULL::int AS to_belt_dan');

  const { rows } = await db.query(
    `-- f81:list-results
     SELECT r.id, r.student_id, r.practitioner_id,
            r.from_belt_level, r.from_belt_kyu, r.from_belt_dan,
            r.to_belt_level, r.to_belt_name, r.to_belt_kyu,
            r.result, r.notes, r.belt_history_id, r.created_at,
            ${certSelect}, ${quesitoSelect},
            s.full_name AS student_name
       FROM karate_dojo_belt_exam_results r
       LEFT JOIN karate_dojo_students s ON s.id = r.student_id
      WHERE r.exam_id = $1 AND r.dojo_id = $2
      ORDER BY s.full_name ASC NULLS LAST`,
    [examId, dojoId]
  );

  const results = (rows || []).map((r) => ({
    id: r.id,
    student_id: r.student_id,
    name: r.student_name || null,
    practitioner_id: r.practitioner_id || null,
    federated: Boolean(r.practitioner_id),
    result: r.result,
    from_belt: beltView(r.from_belt_level, r.from_belt_kyu, r.from_belt_dan),
    // Para o REPROVADO isto é a faixa PRETENDIDA (a coluna é NOT NULL no
    // schema da 264 e guarda o que ele tentou), não uma graduação.
    to_belt: r.to_belt_level ? beltView(r.to_belt_level, r.to_belt_kyu, r.to_belt_dan != null ? Number(r.to_belt_dan) : null) : null,
    to_belt_name: r.to_belt_name || null,
    notes: r.notes || null,
    belt_history_id: r.belt_history_id || null,
    // F10: os três quesitos — sempre os três juntos, nunca implícito. NULL
    // é "não avaliado", nunca "pior valor possível".
    quesitos: {
      kihon: r.kihon || null,
      kata: r.kata || null,
      kumite: r.kumite || null,
    },
    certificate: {
      requested: r.certificate_requested === true,
      order_id: r.certificate_order_id || null,
    },
    created_at: r.created_at,
  }));

  return {
    exam: publicExam(exam, {
      results_count: results.length,
      approved_count: results.filter((r) => r.result === 'approved').length,
    }),
    results,
  };
}

// ============================================================
// A faixa ATUAL do aluno — três fontes, vence a MAIS ALTA
//
// Por que três: o aluno pode ter subido pelo dojô (resultado de exame
// anterior), pela federação (karate_current_belt, que inclui import
// histórico e banca) ou ter só o rótulo digitado na ficha (belt_label).
// Ignorar qualquer uma abriria a porta para "graduar de novo para a mesma
// faixa" por caminho diferente do que foi usado da última vez.
//
// Nenhuma fonte = DESCONHECIDA, e desconhecida NÃO bloqueia (ausente é
// neutro). O primeiro exame do dojô sobre um cadastro sem faixa precisa
// funcionar — é literalmente o caso de estreia do recurso.
// ============================================================
async function resolveCurrentBelt(student, federationId) {
  const candidates = [];

  const fromLabel = parseBeltLabel(student.belt_label);
  if (fromLabel.level) candidates.push(Object.assign({ source: 'student_label' }, fromLabel));

  // Último APROVADO do próprio dojô — precisão máxima (cor + grau).
  try {
    const { rows } = await db.query(
      `-- f81:last-dojo-result
       SELECT to_belt_level, to_belt_kyu
         FROM karate_dojo_belt_exam_results
        WHERE student_id = $1 AND result = 'approved'
        ORDER BY created_at DESC
        LIMIT 1`,
      [student.id]
    );
    if (rows && rows.length && rows[0].to_belt_level) {
      candidates.push({
        source: 'dojo_exam',
        level: scale.normalizeBeltLevel(rows[0].to_belt_level),
        kyu: rows[0].to_belt_kyu != null ? Number(rows[0].to_belt_kyu) : null,
        dan: null,
      });
    }
  } catch (e) {
    if (e && e.code !== '42P01' && e.code !== '42703') throw e;
  }

  // Federação: a view canônica. belt_kyu/belt_dan podem não existir ainda
  // (264 pendente) — por isso o grau sai do NOME via karateBeltScale, que
  // implementa exatamente as mesmas regras das funções SQL da 264.
  if (student.practitioner_id && federationId) {
    try {
      const { rows } = await db.query(
        `-- f81:current-belt
         SELECT belt_level, belt_name, belt_schema
           FROM karate_current_belt
          WHERE student_id = $1 AND federation_id = $2
          LIMIT 1`,
        [student.practitioner_id, federationId]
      );
      if (rows && rows.length && rows[0].belt_level) {
        const deg = scale.resolveDegree(rows[0].belt_level, rows[0].belt_name, rows[0].belt_schema);
        candidates.push({
          source: 'federation',
          level: scale.normalizeBeltLevel(rows[0].belt_level),
          kyu: deg.kyu,
          dan: deg.dan,
        });
      }
    } catch (e) {
      if (e && e.code !== '42P01' && e.code !== '42703') throw e;
    }
  }

  let best = null;
  for (const c of candidates) {
    const rank = ladderRank(c.level, c.kyu, c.dan);
    if (rank == null) continue;
    if (!best || rank > best.rank) best = Object.assign({ rank }, c);
  }
  return best; // null = faixa atual desconhecida (não bloqueia)
}

// Destino gravado para quem NÃO passou. to_belt_level é NOT NULL na 264 e
// o CHECK karate_dojo_exam_results_no_black_belt_check proíbe preta em
// QUALQUER linha — inclusive na de um reprovado. Então: usa a faixa que
// ele tentou; se o sensei não informou, cai na faixa ATUAL dele; e se a
// atual for preta (ou desconhecida), Branca. Nunca preta, nunca nulo.
function fallbackTarget(from) {
  if (from && from.level && !scale.isBlackBelt(from.level) && !scale.isLegacyOnlyLevel(from.level)) {
    const kyu = from.dan == null ? from.kyu : null;
    const label = scale.beltLabel(from.level, { kyu });
    if (label) return { level: from.level, kyu: kyu != null ? kyu : null, label };
  }
  return { level: 'branca', kyu: scale.kyuFromColor('branca', scale.BELT_SCHEMA_FPKT), label: 'Branca' };
}

// A faixa de partida gravada numa linha de resultado (null = desconhecida).
function previousFrom(row) {
  if (!row || !row.from_belt_level) return null;
  const level = scale.normalizeBeltLevel(row.from_belt_level);
  if (!level) return null;
  const kyu = row.from_belt_kyu != null ? Number(row.from_belt_kyu) : null;
  const dan = row.from_belt_dan != null ? Number(row.from_belt_dan) : null;
  return { source: 'exam_row', level, kyu, dan, rank: ladderRank(level, kyu, dan) };
}

function rowToLabel(row) {
  return row.to_belt_name || scale.beltLabel(row.to_belt_level, { kyu: row.to_belt_kyu, dan: row.to_belt_dan });
}

// ── Desfazer uma graduação deste exame (correção ou exclusão) ───────────
// A faixa do aluno só volta se AINDA for a que este exame deu: se ele já
// subiu de novo depois (outro exame, edição na ficha), não se mexe — e a
// resposta diz o motivo.
async function revertStudentBelt(q, dojoId, studentId, row) {
  const toLabel = rowToLabel(row);
  const from = previousFrom(row);
  if (!from) return { reverted: false, reason: 'FAIXA_ANTERIOR_DESCONHECIDA' };
  // #1529: grava no formato da federação; casa a faixa atual nas DUAS
  // grafias (exames antigos gravaram "Marrom 1º kyu").
  const fromLabel = scale.storedBeltName(from.level, { kyu: from.kyu, dan: from.dan });
  const toStored = scale.storedBeltName(row.to_belt_level, { kyu: row.to_belt_kyu, dan: row.to_belt_dan });
  const toLabels = [...new Set([toLabel, toStored].filter(Boolean))];
  const r = await q.query(
    `-- f81:revert-student-belt
     UPDATE karate_dojo_students
        SET belt_label = $1, belt_order = $2, updated_at = now()
      WHERE id = $3 AND dojo_id = $4 AND belt_label = ANY($5::text[])`,
    [fromLabel, scale.beltDisplayRank(from.level, { kyu: from.kyu, dan: from.dan }), studentId, dojoId, toLabels]
  );
  return r && r.rowCount ? { reverted: true, belt_label: fromLabel } : { reverted: false, reason: 'FAIXA_JA_MUDOU' };
}

// Solta a graduação que ESTE exame espelhou na federação. Só apaga linha de
// karate_belt_history com source='exam_dojo' (nunca import/banca); sem a
// coluna source (262 pendente) só desliga o vínculo.
async function dropExamHistory(q, row, cols, resCols) {
  const sets = ['belt_history_id = NULL'];
  if (resCols && resCols.certificate_requested) sets.push('certificate_requested = false', 'certificate_order_id = NULL');
  await q.query(
    `-- f81:unlink-result-history
     UPDATE karate_dojo_belt_exam_results SET ${sets.join(', ')} WHERE id = $1`,
    [row.id]
  );
  if (!row.belt_history_id || !cols || !cols.source) return false;
  const del = await q.query(
    `-- f81:delete-exam-history
     DELETE FROM karate_belt_history WHERE id = $1 AND source = 'exam_dojo'`,
    [row.belt_history_id]
  );
  return Boolean(del && del.rowCount);
}

// ============================================================
// Planejamento do lançamento — VALIDAÇÃO PURA, antes do BEGIN
//
// Um item inválido derruba o LOTE INTEIRO (422 com a lista completa de
// erros), em vez de virar "skipped". Isto é deliberado e diverge do idioma
// de lote da F5b (createCertOrdersBatch/enrollBatch), por dois motivos:
//   1. lá o motivo do skip é CIRCUNSTANCIAL e do aluno (não federado, já
//      inscrito) — o sensei não tem o que corrigir no ato;
//   2. aqui o motivo é uma DECISÃO do sensei que ele consegue corrigir na
//      hora (faixa de destino), e concluir o exame pela metade deixaria
//      metade da turma graduada e o exame marcado como concluído.
// Além disso o CHECK do banco (destino ≠ preta) recusaria a linha DENTRO
// da transação, que é exatamente onde não se pode falhar.
// ============================================================
async function planResults({ dojoId, federationId, examId, items }) {
  const resCols = await resultCols();
  const exam = await loadExam(dojoId, examId);
  if (!exam) throw serviceError(404, 'EXAME_NAO_ENCONTRADO', 'Exame não encontrado neste dojô');
  if (exam.status === 'cancelled') {
    throw serviceError(409, 'EXAME_CANCELADO', 'Este exame foi cancelado — não é possível lançar resultado');
  }

  const list = Array.isArray(items) ? items : [];
  if (!list.length) {
    throw serviceError(422, 'VALIDATION_ERROR', 'Informe results: [{ student_id, result, to_belt_level }]');
  }
  if (list.length > MAX_RESULTS) {
    throw serviceError(422, 'VALIDATION_ERROR', `Máximo de ${MAX_RESULTS} alunos por exame`);
  }

  const errors = [];
  const parsed = [];
  const seen = new Set();

  for (const raw of list) {
    const it = raw || {};
    const sid = it.student_id != null ? String(it.student_id).trim() : '';
    if (!isUuid(sid)) {
      errors.push({ student_id: it.student_id || null, code: 'ID_INVALIDO', message: 'student_id inválido' });
      continue;
    }
    if (seen.has(sid)) {
      errors.push({ student_id: sid, code: 'ALUNO_DUPLICADO', message: 'O mesmo aluno aparece duas vezes no lote' });
      continue;
    }
    seen.add(sid);

    const result = it.result != null ? String(it.result).trim().toLowerCase() : '';
    if (result !== 'approved' && result !== 'failed') {
      errors.push({
        student_id: sid,
        code: 'RESULTADO_INVALIDO',
        message: "result deve ser 'approved' ou 'failed'",
      });
      continue;
    }

    const entry = {
      student_id: sid,
      result,
      notes: trimOrNull(it.notes),
      // Reprovado nunca pede certificado (o CHECK da 265 diz o mesmo).
      certificate_requested:
        result === 'approved' && (it.request_certificate === true || it.request_certificate === 'true'),
      // F10: os três quesitos — OPCIONAIS e INDEPENDENTES de `result`.
      // Reprovado também pode ter os três marcados (ver cabeçalho).
      kihon: null,
      kata: null,
      kumite: null,
      to: null,
    };

    // F10: cada quesito é lido SÓ se veio no corpo (dado faltante é
    // neutro — não vira erro, não vira default). Valor fora da escala
    // oficial derruba o LOTE inteiro, igual a qualquer outro campo
    // inválido deste service.
    let quesitoInvalidField = null;
    for (const field of QUESITO_FIELDS) {
      if (it[field] === undefined) continue;
      const v = normalizeQuesito(it[field]);
      if (v !== null && QUESITO_VALUES.indexOf(v) === -1) {
        quesitoInvalidField = field;
        break;
      }
      entry[field] = v;
    }
    if (quesitoInvalidField) {
      errors.push({
        student_id: sid,
        code: 'QUESITO_INVALIDO',
        message: `${quesitoInvalidField}: use ${QUESITO_VALUES.map((v) => `'${v}'`).join(', ')} (ou omita — quesito é opcional)`,
      });
      continue;
    }

    // A faixa PRETENDIDA. Obrigatória para quem passou; opcional para quem
    // não passou — mas, quando vem, passa pelas MESMAS travas: o CHECK do
    // banco proíbe preta em qualquer linha de resultado do dojô.
    const hasTarget = it.to_belt_level != null && String(it.to_belt_level).trim() !== '';
    if (result === 'approved' && !hasTarget) {
      errors.push({
        student_id: sid,
        code: 'FAIXA_DESTINO_OBRIGATORIA',
        message: 'Informe to_belt_level (faixa de destino) para quem foi aprovado',
      });
      continue;
    }

    if (hasTarget) {
      const level = scale.normalizeBeltLevel(it.to_belt_level);
      if (!level) {
        errors.push({
          student_id: sid,
          code: 'FAIXA_DESCONHECIDA',
          message: 'Faixa de destino fora da escala oficial da federação',
        });
        continue;
      }
      if (scale.isBlackBelt(level)) {
        // 495 — decisão da Sensei (08/12/2026): Preta (com dan) entra no
        // exame do dojô SÓ PARA CONTROLE (referência de tempo e ajuste da
        // faixa no dojô). A homologação continua sendo da banca da
        // federação: nada de espelho em karate_belt_history nem certificado.
        if (!resCols.to_belt_dan) {
          errors.push({
            student_id: sid,
            code: 'PRETA_PENDENTE',
            message: 'Faixa preta no exame do dojô ainda não está disponível (migration 495 pendente)',
          });
          continue;
        }
        const dan = it.to_belt_dan != null && it.to_belt_dan !== '' ? Number(it.to_belt_dan) : null;
        if (!Number.isInteger(dan) || dan < 1 || dan > scale.MAX_DAN) {
          errors.push({
            student_id: sid,
            code: 'GRAU_OBRIGATORIO',
            message: `Informe o dan da faixa preta (to_belt_dan, de 1 a ${scale.MAX_DAN})`,
          });
          continue;
        }
        entry.certificate_requested = false;
        entry.to = {
          level,
          kyu: null,
          dan,
          label: scale.beltLabel(level, { dan }),
          rank: ladderRank(level, null, dan),
          control_only: true,
        };
        parsed.push(entry);
        continue;
      }
      const color = scale.colorOf(level);
      if (!color || !color.kyus.length || scale.isLegacyOnlyLevel(level)) {
        errors.push({
          student_id: sid,
          code: 'FAIXA_DESCONHECIDA',
          message: 'Faixa de destino fora da escala oficial da federação',
        });
        continue;
      }

      let kyu = it.to_belt_kyu != null && it.to_belt_kyu !== '' ? Number(it.to_belt_kyu) : null;
      if (kyu == null) kyu = scale.kyuFromColor(level, scale.BELT_SCHEMA_FPKT);
      if (kyu == null) {
        // Só cai aqui a Marrom: três kyus na MESMA cor. Adivinhar qual
        // seria inventar a graduação de alguém.
        errors.push({
          student_id: sid,
          code: 'GRAU_OBRIGATORIO',
          message: `${color.label} tem ${color.kyus.length} kyus (${color.kyus.join('º, ')}º) — informe to_belt_kyu`,
        });
        continue;
      }
      if (!Number.isInteger(kyu) || color.kyus.indexOf(kyu) === -1) {
        errors.push({
          student_id: sid,
          code: 'GRAU_INVALIDO',
          message: `to_belt_kyu inválido para ${color.label}. Use: ${color.kyus.join(', ')}`,
        });
        continue;
      }
      if (!scale.canDojoGrant({ level, kyu })) {
        errors.push({
          student_id: sid,
          code: 'TETO_DO_SENSEI',
          message: `O dojô gradua até ${scale.DOJO_CEILING.label}. ${scale.DOJO_CEILING_REASON}`,
        });
        continue;
      }

      entry.to = { level, kyu, label: scale.beltLabel(level, { kyu }), rank: ladderRank(level, kyu, null) };
    }

    parsed.push(entry);
  }

  // Carrega os alunos DO DOJÔ numa query só (nunca N+1), sempre escopada
  // pelo dojo_id do TOKEN — aluno de outro dojô não volta e vira erro.
  const ids = parsed.map((p) => p.student_id);
  const studentsById = new Map();
  if (ids.length) {
    const { rows } = await db.query(
      `-- f81:load-students
       SELECT id, full_name, practitioner_id, belt_label, belt_order, status
         FROM karate_dojo_students
        WHERE dojo_id = $1 AND id = ANY($2::uuid[])`,
      [dojoId, ids]
    );
    for (const r of rows || []) studentsById.set(r.id, r);
  }

  // Relançar/corrigir um aluno que JÁ tem resultado neste exame (exame
  // concluído agora é editável — #1484). A faixa "de onde ele partiu" é a
  // que ficou gravada na linha, NUNCA a atual: a atual já é a que este
  // mesmo exame deu, e compará-las recusaria toda correção como
  // FAIXA_NAO_SUPERIOR.
  const previousByStudent = new Map();
  if (ids.length) {
    try {
      const { rows } = await db.query(
        `-- f81:previous-results
         SELECT id, student_id, result, from_belt_level, from_belt_kyu, from_belt_dan,
                to_belt_level, to_belt_kyu, to_belt_name, belt_history_id
           FROM karate_dojo_belt_exam_results
          WHERE exam_id = $1 AND dojo_id = $2 AND student_id = ANY($3::uuid[])`,
        [examId, dojoId, ids]
      );
      for (const r of rows || []) previousByStudent.set(r.student_id, r);
    } catch (e) {
      if (e && e.code !== '42P01' && e.code !== '42703') throw e;
    }
  }

  const plan = [];
  for (const entry of parsed) {
    const student = studentsById.get(entry.student_id);
    if (!student) {
      errors.push({
        student_id: entry.student_id,
        code: 'ALUNO_NAO_ENCONTRADO',
        message: 'Aluno não encontrado neste dojô',
      });
      continue;
    }

    const previous = previousByStudent.get(entry.student_id) || null;
    const from = previous ? previousFrom(previous) : await resolveCurrentBelt(student, federationId);

    if (entry.result === 'approved' && from && entry.to.rank != null && entry.to.rank <= from.rank) {
      errors.push({
        student_id: entry.student_id,
        code: 'FAIXA_NAO_SUPERIOR',
        message:
          `${student.full_name}: a faixa de destino (${entry.to.label}) não é superior à faixa atual ` +
          `(${scale.beltLabel(from.level, { kyu: from.kyu, dan: from.dan })}). Graduação é sempre para cima.`,
      });
      continue;
    }

    plan.push(Object.assign({}, entry, { student, from, previous }));
  }

  return { exam, plan, errors };
}

// ============================================================
// Aplicação — UMA transação, só escrita
// ============================================================
async function applyResults({ dojoId, federationId, exam, plan, cols, resCols }) {
  const client = await db.connect();
  const applied = [];
  try {
    await client.query('BEGIN');

    for (const entry of plan) {
      const isApproved = entry.result === 'approved';
      const practitionerId = entry.student.practitioner_id || null;
      const from = entry.from;
      // Aprovado: o destino é a graduação. Reprovado: é a faixa pretendida
      // (informada ou deduzida) — nunca preta, nunca nula.
      const to = entry.to || fallbackTarget(from);

      // Correção de quem já estava APROVADO neste exame: se agora reprovou
      // ou mudou de faixa de destino, a graduação antiga sai ANTES do
      // UPSERT (os CHECKs failed_has_no_history / cert_only_approved
      // recusariam a linha com o vínculo antigo pendurado).
      const prev = entry.previous;
      let reverted = null;
      if (prev && prev.result === 'approved') {
        const prevKyu = prev.to_belt_kyu != null ? Number(prev.to_belt_kyu) : null;
        const sameTarget =
          isApproved &&
          scale.normalizeBeltLevel(prev.to_belt_level) === to.level &&
          prevKyu === (to.kyu != null ? to.kyu : null) &&
          (!prev.to_belt_name || prev.to_belt_name === to.label);
        if (!sameTarget) {
          await dropExamHistory(client, prev, cols, resCols);
          if (!isApproved) reverted = await revertStudentBelt(client, dojoId, entry.student_id, prev);
        }
      }

      // 1) O RESULTADO. UNIQUE (exam_id, student_id) da 264 é a 1ª trava de
      //    idempotência: relançar faz UPDATE da mesma linha.
      const certCol = resCols.certificate_requested ? ', certificate_requested' : '';
      const certSet = resCols.certificate_requested
        ? ', certificate_requested = EXCLUDED.certificate_requested'
        : '';
      const params = [
        exam.id,
        dojoId,
        entry.student_id,
        practitionerId,
        from ? from.level : null,
        from && from.dan == null ? from.kyu : null,
        from ? from.dan : null,
        to.level,
        to.label,
        to.kyu,
        scale.BELT_SCHEMA_FPKT,
        entry.result,
        entry.notes,
      ];
      let certVal = '';
      if (resCols.certificate_requested) {
        params.push(entry.certificate_requested);
        certVal = `, $${params.length}`;
      }

      // F10: os três quesitos entram como BLOCO (mesma migration, mesmo
      // probe) — se um existe, os três existem. Placeholders calculados a
      // partir de params.length (nunca hardcoded) para não depender de
      // certCol/certVal terem entrado antes.
      let quesitoCol = '';
      let quesitoVal = '';
      let quesitoSet = '';
      const hasQuesitoCols = resCols.kihon && resCols.kata && resCols.kumite;
      if (hasQuesitoCols) {
        params.push(entry.kihon, entry.kata, entry.kumite);
        const n = params.length;
        quesitoCol = ', kihon, kata, kumite';
        quesitoVal = `, $${n - 2}, $${n - 1}, $${n}`;
        quesitoSet = ', kihon = EXCLUDED.kihon, kata = EXCLUDED.kata, kumite = EXCLUDED.kumite';
      }

      // 495: dan do destino (só faixa preta de controle).
      let danCol = '';
      let danVal = '';
      let danSet = '';
      if (resCols.to_belt_dan) {
        params.push(to.dan != null ? to.dan : null);
        danCol = ', to_belt_dan';
        danVal = `, $${params.length}`;
        danSet = ', to_belt_dan = EXCLUDED.to_belt_dan';
      }

      const upsert = await client.query(
        `-- f81:upsert-result
         INSERT INTO karate_dojo_belt_exam_results
           (exam_id, dojo_id, student_id, practitioner_id,
            from_belt_level, from_belt_kyu, from_belt_dan,
            to_belt_level, to_belt_name, to_belt_kyu,
            belt_schema, result, notes${certCol}${quesitoCol}${danCol})
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13${certVal}${quesitoVal}${danVal})
         ON CONFLICT (exam_id, student_id) DO UPDATE
            SET practitioner_id = EXCLUDED.practitioner_id,
                from_belt_level = EXCLUDED.from_belt_level,
                from_belt_kyu   = EXCLUDED.from_belt_kyu,
                from_belt_dan   = EXCLUDED.from_belt_dan,
                to_belt_level   = EXCLUDED.to_belt_level,
                to_belt_name    = EXCLUDED.to_belt_name,
                to_belt_kyu     = EXCLUDED.to_belt_kyu,
                belt_schema     = EXCLUDED.belt_schema,
                result          = EXCLUDED.result,
                notes           = EXCLUDED.notes${certSet}${quesitoSet}${danSet}
         RETURNING id, belt_history_id`,
        params
      );
      const resultRow = upsert.rows[0];

      const out = {
        result_id: resultRow.id,
        student_id: entry.student_id,
        name: entry.student.full_name,
        practitioner_id: practitionerId,
        federated: Boolean(practitionerId),
        result: entry.result,
        from_belt: from ? beltView(from.level, from.kyu, from.dan) : null,
        to_belt: beltView(to.level, to.kyu, to.dan != null ? to.dan : null),
        belt_history_id: resultRow.belt_history_id || null,
        belt_history: null, // 'created' | 'reused' | null
        belt_history_skipped_reason: null,
        student_belt_updated: false,
        // Correção aprovado → reprovado: a faixa voltou? (null = não se aplica)
        student_belt_reverted: reverted,
        // F10: eco do que foi REALMENTE gravado — se a 272 ainda não rodou
        // (colunas ausentes), a resposta é null: nunca finge que persistiu
        // um valor que na verdade não foi escrito no banco.
        quesitos: hasQuesitoCols
          ? { kihon: entry.kihon || null, kata: entry.kata || null, kumite: entry.kumite || null }
          : { kihon: null, kata: null, kumite: null },
        certificate: {
          requested: entry.certificate_requested,
          created: false,
          order_id: null,
          reason: null,
          message: null,
        },
      };

      if (!isApproved) {
        applied.push(out);
        continue;
      }

      // 2) A FAIXA DO ALUNO É CONSEQUÊNCIA DA GRADUAÇÃO.
      //    belt_order recebe o rank de EXIBIÇÃO grade-aware (beltDisplayRank,
      //    escala 10..100), a MESMA que o IMPORTADOR grava. É crucial usarem a
      //    MESMA escala: a pirâmide agrupa/ordena por (belt_label, belt_order)
      //    — se o exame gravasse levelRankOf (1..9) e o import beltDisplayRank
      //    (82 p/ Marrom 1º kyu), o mesmo "Marrom 1º kyu" viraria DUAS linhas
      //    na pirâmide e a ordem quebraria. O grau (to.kyu) alimenta o rank.
      await client.query(
        `-- f81:update-student-belt
         UPDATE karate_dojo_students
            SET belt_label = $1, belt_order = $2, updated_at = now()
          WHERE id = $3 AND dojo_id = $4`,
        // #1529: nome no formato da federação ("Marrom 1°kyu", "Preta 1°").
        [scale.storedBeltName(to.level, { kyu: to.kyu, dan: to.dan }) || to.label,
          scale.beltDisplayRank(to.level, { kyu: to.kyu, dan: to.dan }), entry.student_id, dojoId]
      );
      out.student_belt_updated = true;

      // 495: preta de controle não espelha na federação (a banca homologa).
      if (to.control_only) {
        out.belt_history_skipped_reason = 'PRETA_SO_CONTROLE';
        applied.push(out);
        continue;
      }

      // 3) O ESPELHO NA FEDERAÇÃO — só para quem é federado.
      if (!practitionerId) {
        out.belt_history_skipped_reason = 'ALUNO_NAO_FEDERADO';
        applied.push(out);
        continue;
      }
      if (!federationId) {
        out.belt_history_skipped_reason = 'SEM_FEDERACAO';
        applied.push(out);
        continue;
      }

      if (resultRow.belt_history_id) {
        // 1ª trava: já graduado por este exame.
        out.belt_history_id = resultRow.belt_history_id;
        out.belt_history = 'reused';
        applied.push(out);
        continue;
      }

      // 2ª trava: gêmeo pela chave natural (ver cabeçalho).
      const twinConds = [
        'student_id = $1',
        'federation_id = $2',
        'lower(belt_level) = lower($3)',
        'graduated_at = $4::date',
      ];
      const twinVals = [practitionerId, federationId, to.level, exam.exam_date];
      if (cols.source) twinConds.push("source = 'exam_dojo'");
      if (cols.source_dojo_id) {
        twinVals.push(dojoId);
        twinConds.push(`source_dojo_id = $${twinVals.length}`);
      }
      const twin = await client.query(
        `-- f81:belt-history-twin
         SELECT id FROM karate_belt_history WHERE ${twinConds.join(' AND ')} LIMIT 1`,
        twinVals
      );

      let historyId;
      if (twin.rows && twin.rows.length) {
        historyId = twin.rows[0].id;
        out.belt_history = 'reused';
      } else {
        // exam_id fica NULL de propósito: aquela coluna aponta para
        // karate_belt_exams (o exame DA FEDERAÇÃO). O exame do dojô mora em
        // outra tabela, e o vínculo inverso é
        // karate_dojo_belt_exam_results.belt_history_id.
        const hCols = [
          'student_id',
          'federation_id',
          'belt_level',
          'belt_name',
          'belt_schema',
          'graduated_at',
          'notes',
          'created_by',
        ];
        const hVals = [
          practitionerId,
          federationId,
          to.level,
          scale.storedBeltName(to.level, { kyu: to.kyu, dan: to.dan }) || to.label, // #1529
          scale.BELT_SCHEMA_FPKT,
          exam.exam_date,
          entry.notes || `Exame do dojô${exam.title ? ': ' + exam.title : ''}`,
          exam.created_by || null,
        ];
        if (cols.source) {
          hVals.push('exam_dojo');
          hCols.push('source');
        }
        if (cols.source_dojo_id) {
          hVals.push(dojoId);
          hCols.push('source_dojo_id');
        }
        if (cols.belt_kyu) {
          hVals.push(to.kyu);
          hCols.push('belt_kyu');
        }
        const ph = hCols.map((c, i) => (c === 'graduated_at' ? `$${i + 1}::date` : `$${i + 1}`));
        const ins = await client.query(
          `-- f81:insert-belt-history
           INSERT INTO karate_belt_history (${hCols.join(', ')})
           VALUES (${ph.join(', ')})
           RETURNING id`,
          hVals
        );
        historyId = ins.rows[0].id;
        out.belt_history = 'created';
      }

      await client.query(
        `-- f81:link-result-history
         UPDATE karate_dojo_belt_exam_results SET belt_history_id = $1 WHERE id = $2`,
        [historyId, resultRow.id]
      );
      out.belt_history_id = historyId;
      applied.push(out);
    }

    // Concluir é idempotente e NÃO remexe completed_at de um exame que já
    // estava concluído (COALESCE) — relançar não reescreve a data original.
    await client.query(
      `-- f81:complete-exam
       UPDATE karate_dojo_belt_exams
          SET status = 'completed', completed_at = COALESCE(completed_at, now()), updated_at = now()
        WHERE id = $1 AND dojo_id = $2`,
      [exam.id, dojoId]
    );

    await client.query('COMMIT');
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      /* conexão já perdida — o pool descarta */
    }
    throw e;
  } finally {
    client.release();
  }
  return applied;
}

// ============================================================
// Certificados — DEPOIS do COMMIT, um por vez, nunca em transação
//
// DECISÃO: o exame CRIA O PEDIDO DE VERDADE, não uma "intenção pendente".
// A fila de aptos (karateDojoFederativeService.listAptos) é DERIVADA:
// graduação sem pedido ativo. Se o exame só marcasse intenção, o aluno
// apareceria ao mesmo tempo como apto e como "já pedido" — duas verdades
// para a mesma pergunta. Criando o pedido, ele sai da fila sozinho
// (NOT EXISTS) e quem o sensei NÃO marcou continua lá, pedível pela tela
// que já existe. Zero conceito novo, zero mudança em listAptos.
//
// createOrder já faz o dup check por (praticante, faixa) e grava o
// histórico do pedido — é o MESMO caminho de POST /dojo/cert-orders.
// ============================================================
async function requestCertificates({
  dojoId,
  federationId,
  exam,
  applied,
  delivery,
  createdBy,
  createdByName,
  resCols,
}) {
  const wanted = applied.filter((a) => a.certificate.requested);
  if (!wanted.length) return applied;

  // Certificado é ato FEDERATIVO: não existe para dojô sem conexão. Mesma
  // regra do gate de POST /dojo/cert-orders — mas aqui ela não pode
  // derrubar a GRADUAÇÃO (que é interna e já foi commitada), então vira
  // motivo por aluno em vez de 409 do lote.
  let linked = true;
  try {
    linked = await isDojoLinked(dojoId);
  } catch (e) {
    console.warn('[karateDojoBeltExam] isDojoLinked falhou (segue como conectado):', e && e.message);
  }

  const d = delivery || {};
  for (const a of wanted) {
    if (!a.federated) {
      a.certificate.reason = 'ALUNO_NAO_FEDERADO';
      a.certificate.message =
        'Certificado é emitido pela federação para um PRATICANTE. Este aluno não tem vínculo federativo confirmado — federe-o (número de matrícula) e peça o certificado pela fila de aptos.';
      continue;
    }
    if (!a.belt_history_id) {
      a.certificate.reason = 'SEM_GRADUACAO_FEDERATIVA';
      a.certificate.message =
        'A graduação não pôde ser registrada na federação — o certificado não foi solicitado.';
      continue;
    }
    if (!linked) {
      a.certificate.reason = 'DOJO_NAO_CONECTADO';
      a.certificate.message =
        'Conecte seu dojô à federação para solicitar certificados. A graduação está registrada e o aluno aparecerá na fila de aptos.';
      continue;
    }

    try {
      const order = await createOrder({
        federationId,
        dojoId, // SEMPRE do token
        practitionerId: a.practitioner_id,
        beltLevel: a.to_belt.level,
        beltName: a.to_belt.label,
        examDate: exam.exam_date,
        examRef: exam.title || 'Exame do dojô',
        nomeImpresso: a.name,
        deliveryType: d.delivery_type === 'mail' ? 'mail' : 'pickup',
        addrCep: d.addr_cep || null,
        addrLogradouro: d.addr_logradouro || null,
        addrNumero: d.addr_numero || null,
        addrComplemento: d.addr_complemento || null,
        addrCidade: d.addr_cidade || null,
        observacao: d.observacao || null,
        createdBy: createdBy || null,
        createdByName: createdByName || null,
      });
      a.certificate.created = true;
      a.certificate.order_id = order.id;

      if (resCols.certificate_order_id) {
        await db
          .query(
            `-- f81:link-result-cert-order
             UPDATE karate_dojo_belt_exam_results SET certificate_order_id = $1 WHERE id = $2`,
            [order.id, a.result_id]
          )
          .catch((e) => console.error('[karateDojoBeltExam] link certificate_order_id:', e && e.message));
      }
    } catch (e) {
      if (e && e.code === 'DUPLICATE_ORDER') {
        a.certificate.reason = 'JA_SOLICITADO';
        a.certificate.message = 'Já existe pedido ativo de certificado para esta graduação.';
        continue;
      }
      if (e && (e.code === 'TABLE_MISSING' || e.code === '42P01')) {
        a.certificate.reason = 'SCHEMA_PENDING';
        a.certificate.message = 'Pedidos de certificado indisponíveis no momento (migration 182 pendente).';
        continue;
      }
      console.error('[karateDojoBeltExam] createOrder falhou:', e && e.code, e && e.message);
      a.certificate.reason = 'ERRO';
      a.certificate.message =
        'Não foi possível registrar o pedido de certificado. A graduação está registrada.';
    }
  }
  return applied;
}

// ── submitResults — o ato completo ─────────────────────────
async function submitResults({ dojoId, federationId, examId, body, createdBy, createdByName }) {
  const b = body || {};
  const { exam, plan, errors } = await planResults({
    dojoId,
    federationId,
    examId,
    items: b.results,
  });

  if (errors.length) {
    throw serviceError(422, 'VALIDATION_ERROR', errors[0].message, { errors });
  }

  const cols = await beltHistoryCols();
  const resCols = await resultCols();

  const applied = await applyResults({ dojoId, federationId, exam, plan, cols, resCols });
  await requestCertificates({
    dojoId,
    federationId,
    exam,
    applied,
    delivery: b.delivery,
    createdBy,
    createdByName,
    resCols,
  });

  const approved = applied.filter((a) => a.result === 'approved');
  const out = {
    exam: publicExam(Object.assign({}, exam, { status: 'completed' })),
    completed: true,
    results: applied,
    summary: {
      total: applied.length,
      approved: approved.length,
      failed: applied.length - approved.length,
      not_federated: approved.filter((a) => !a.federated).length,
      belt_history_created: applied.filter((a) => a.belt_history === 'created').length,
      belt_history_reused: applied.filter((a) => a.belt_history === 'reused').length,
      certificates_requested: applied.filter((a) => a.certificate.requested).length,
      certificates_created: applied.filter((a) => a.certificate.created).length,
    },
  };
  // Aviso de topo: o front não precisa varrer a lista para saber que o
  // lado federativo (ou os quesitos, F10) saiu degradado por migration
  // pendente.
  if (!cols.source || !resCols.certificate_requested || !resCols.kihon || !resCols.kata || !resCols.kumite) {
    out.schema_degraded = true;
  }
  return out;
}

// ── beltLadder — o que o sensei pode escolher ──────────────
// A UI de graduação precisa da lista de destinos possíveis COM grau.
// Deriva de FPKT_LADDER (F8.0): a preta vem marcada como não concedível,
// com o motivo — melhor a UI mostrar e explicar do que esconder e o
// sensei achar que é bug.
function beltLadder() {
  return {
    schema: scale.BELT_SCHEMA_FPKT,
    ceiling: scale.DOJO_CEILING,
    ceiling_reason: scale.DOJO_CEILING_REASON,
    data: scale.FPKT_LADDER.map((s) => ({
      level: s.level,
      color_label: s.color_label,
      kyu: s.kyu,
      dan: s.dan,
      label: s.label,
      rank: s.rank,
      order: scale.levelRankOf(s.level),
      // 495 (decisão da Sensei, 08/12/2026): a preta entra no exame do
      // dojô só para controle — selecionável, sem espelho na federação.
      grantable_by_dojo: s.grantable_by_dojo || scale.isBlackBelt(s.level),
      control_only: scale.isBlackBelt(s.level),
    })),
  };
}

// ============================================================
// Excluir — resultado de UM aluno, ou o exame inteiro (#1484)
//
// Diretriz do Caio: todo dado editável e deletável. Mesmo padrão do #1207:
// histórico não BLOQUEIA a exclusão do exame; pede confirmação listando o
// que vai junto (409 HAS_HISTORY + impact) e só apaga com confirm=true.
// Graduação desfeita: a faixa do aluno volta para a de partida (se ainda
// for a que o exame deu) e a linha espelhada na federação com
// source='exam_dojo' sai junto.
// ============================================================
async function loadExamResultRows(q, dojoId, examId, resultId) {
  const vals = [examId, dojoId];
  let extra = '';
  if (resultId) {
    vals.push(resultId);
    extra = ' AND r.id = $3';
  }
  const { rows } = await q.query(
    `-- f81:load-results-for-delete
     SELECT r.id, r.student_id, r.result, r.from_belt_level, r.from_belt_kyu, r.from_belt_dan,
            r.to_belt_level, r.to_belt_kyu, r.to_belt_name, r.belt_history_id,
            s.full_name AS student_name
       FROM karate_dojo_belt_exam_results r
       LEFT JOIN karate_dojo_students s ON s.id = r.student_id
      WHERE r.exam_id = $1 AND r.dojo_id = $2${extra}
      ORDER BY s.full_name ASC NULLS LAST`,
    vals
  );
  return rows || [];
}

function impactOf(rows) {
  return {
    results: rows.length,
    approved: rows.filter((r) => r.result === 'approved').length,
    students: rows.map((r) => {
      const from = previousFrom(r);
      return {
        student_id: r.student_id,
        name: r.student_name || null,
        result: r.result,
        to_belt: rowToLabel(r),
        // Para quem foi aprovado: a faixa para onde ele VOLTA.
        reverts_to:
          r.result === 'approved' && from ? scale.beltLabel(from.level, { kyu: from.kyu, dan: from.dan }) : null,
      };
    }),
  };
}

async function undoRows(client, dojoId, rows) {
  const cols = await beltHistoryCols();
  const resCols = await resultCols();
  const out = [];
  for (const r of rows) {
    if (r.result !== 'approved') {
      out.push({ student_id: r.student_id, reverted: null, history_deleted: false });
      continue;
    }
    const historyDeleted = await dropExamHistory(client, r, cols, resCols);
    const rev = await revertStudentBelt(client, dojoId, r.student_id, r);
    out.push({ student_id: r.student_id, reverted: rev, history_deleted: historyDeleted });
  }
  return out;
}

async function deleteResult({ dojoId, examId, resultId }) {
  if (!isUuid(resultId)) throw serviceError(404, 'RESULTADO_NAO_ENCONTRADO', 'Resultado não encontrado neste exame');
  const exam = await loadExam(dojoId, examId);
  if (!exam) throw serviceError(404, 'EXAME_NAO_ENCONTRADO', 'Exame não encontrado neste dojô');

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const rows = await loadExamResultRows(client, dojoId, examId, resultId);
    if (!rows.length) throw serviceError(404, 'RESULTADO_NAO_ENCONTRADO', 'Resultado não encontrado neste exame');
    const undone = await undoRows(client, dojoId, rows);
    await client.query(
      `-- f81:delete-result
       DELETE FROM karate_dojo_belt_exam_results WHERE id = $1 AND dojo_id = $2`,
      [resultId, dojoId]
    );
    await client.query('COMMIT');
    return { deleted: true, result_id: resultId, student: undone[0] };
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      /* conexão perdida */
    }
    throw e;
  } finally {
    client.release();
  }
}

async function deleteExam({ dojoId, examId, confirm }) {
  const exam = await loadExam(dojoId, examId);
  if (!exam) throw serviceError(404, 'EXAME_NAO_ENCONTRADO', 'Exame não encontrado neste dojô');

  const preview = await loadExamResultRows(db, dojoId, examId);
  if (preview.length && !confirm) {
    throw serviceError(
      409,
      'HAS_HISTORY',
      `Este exame tem ${preview.length} resultado(s). Confirme para excluir junto.`,
      { impact: impactOf(preview) }
    );
  }

  const client = await db.connect();
  let undone = [];
  try {
    await client.query('BEGIN');
    const rows = await loadExamResultRows(client, dojoId, examId);
    undone = await undoRows(client, dojoId, rows);
    await client.query(
      `-- f81:delete-exam
       DELETE FROM karate_dojo_belt_exams WHERE id = $1 AND dojo_id = $2`,
      [examId, dojoId]
    );
    await client.query('COMMIT');
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      /* conexão perdida */
    }
    throw e;
  } finally {
    client.release();
  }
  return {
    deleted: true,
    exam_id: examId,
    results_deleted: undone.length,
    belts_reverted: undone.filter((u) => u.reverted && u.reverted.reverted).length,
    students: undone,
  };
}

module.exports = {
  MAX_RESULTS,
  deleteResult,
  deleteExam,
  createExam,
  updateExam,
  cancelExam,
  listExams,
  getExam,
  loadExam,
  planResults,
  submitResults,
  beltLadder,
  // exportados para teste/reuso interno
  parseBeltLabel,
  ladderRank,
  fallbackTarget,
  resolveCurrentBelt,
  beltHistoryCols,
  resultCols,
  __resetColumnCache,
  // F10 — os três quesitos (constante nomeada, fonte única da hierarquia)
  QUESITO_VALUES,
  QUESITO_FIELDS,
  QUESITO_RANK,
  normalizeQuesito,
  quesitoRankOf,
};
