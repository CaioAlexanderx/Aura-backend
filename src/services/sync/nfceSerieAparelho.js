// ============================================================
// AURA. — Série de NFC-e por computador (ap-54a, migration 526)
//
// Cada aparelho do modo offline (sync_devices) ganha uma série de NFC-e só
// dele, com contador próprio reservado no servidor em blocos. Assim dois
// computadores sem internet nunca emitem a mesma série+número. Contrato:
// docs/CONTRACT_SYNC_OFFLINE.md, seção 8.
//
// As regras duras (faixa 101–889, nunca reaproveitar, não colidir com a série
// da emissão online nem com o histórico, lock por empresa) moram nas funções
// do banco (nfce_atribuir_serie_aparelho / nfce_reservar_numeros_aparelho):
// o servidor só traduz os erros. A emissão online não passa por aqui.
//
// Defensivo: sem a migration 526 (42P01 tabela / 42883 função), a série sai
// null nas leituras e as rotas novas respondem 503 MIGRATION_PENDENTE. Cache
// de 10 minutos para não bater no erro a cada pedido.
// ============================================================
'use strict';

const db = require('../../config/database');
const AppError = require('../../errors/AppError');

const AUSENTE = new Set(['42P01', '42883']);
const REVER_EM_MS = 10 * 60 * 1000;
let ausenteAte = 0;

const ERROS = {
  DEVICE_NOT_FOUND: [404, 'Aparelho não encontrado.'],
  DEVICE_REVOKED: [403, 'Este aparelho foi bloqueado pelo dono da loja.'],
  SERIE_INVALIDA: [400, 'A série de um computador vai de 101 a 889 (as séries baixas ficam para a emissão online e para o que a loja já usou em outro sistema).'],
  SERIE_EM_USO: [409, 'Esta série já é usada pela emissão online ou por outro computador.'],
  SERIE_JA_ATRIBUIDA: [409, 'Este computador já tem série de NFC-e. A série de um computador não muda.'],
  SEM_SERIE_LIVRE: [409, 'Não há mais série livre para computadores nesta empresa.'],
  SEM_SERIE: [409, 'Este computador ainda não tem série de NFC-e.'],
  QUANTIDADE_INVALIDA: [400, 'Peça de 1 a 1000 números por vez.'],
  SERIE_ESGOTADA: [409, 'A numeração desta série chegou ao fim.'],
};

function migracaoAusente(e) { return !!e && AUSENTE.has(e.code); }
function marcarAusente() { ausenteAte = Date.now() + REVER_EM_MS; }
function pareceAusente() { return Date.now() < ausenteAte; }

function erroDoBanco(e) {
  if (migracaoAusente(e)) {
    marcarAusente();
    return new AppError('A série por computador ainda não está ligada no servidor.', 503, { code: 'MIGRATION_PENDENTE' });
  }
  if (e && e.code === 'P0001' && ERROS[e.message]) {
    const [status, msg] = ERROS[e.message];
    const extra = e.message === 'SERIE_JA_ATRIBUIDA' && e.detail ? { serie: Number(e.detail) } : {};
    return new AppError(msg, status, { code: e.message, ...extra });
  }
  return e;
}

function publico(linha) {
  if (!linha) return null;
  return {
    serie: Number(linha.serie),
    proximo_numero_livre: Number(linha.proximo_numero),
    ultimo_informado: linha.ultimo_informado == null ? null : Number(linha.ultimo_informado),
    atribuida_em: linha.atribuida_em,
  };
}

/** A empresa emite NFC-e? (nfce_config ativa). Sem config = não. */
async function emiteNfce(companyId) {
  const { rows } = await db.query('SELECT is_active FROM nfce_config WHERE company_id = $1', [companyId]);
  return !!(rows[0] && rows[0].is_active);
}

/** Map device_id → série (formato público) da empresa. Sem a 526: Map vazio. */
async function seriesDaEmpresa(companyId) {
  if (pareceAusente()) return new Map();
  try {
    const { rows } = await db.query('SELECT * FROM nfce_series_aparelho WHERE company_id = $1', [companyId]);
    return new Map(rows.map((r) => [r.device_id, publico(r)]));
  } catch (e) {
    if (migracaoAusente(e)) { marcarAusente(); return new Map(); }
    throw e;
  }
}

async function serieDoAparelho(companyId, deviceId) {
  if (pareceAusente()) return null;
  try {
    const { rows } = await db.query(
      'SELECT * FROM nfce_series_aparelho WHERE device_id = $1 AND company_id = $2', [deviceId, companyId]);
    return publico(rows[0]);
  } catch (e) {
    if (migracaoAusente(e)) { marcarAusente(); return null; }
    throw e;
  }
}

/** Atribui (ou devolve a que já existe). serie null = a menor livre. */
async function atribuir(companyId, deviceId, userId, serie = null) {
  try {
    const { rows } = await db.query(
      'SELECT * FROM nfce_atribuir_serie_aparelho($1, $2, $3, $4)',
      [companyId, deviceId, serie == null ? null : serie, userId || null]
    );
    return publico(rows[0]);
  } catch (e) { throw erroDoBanco(e); }
}

/**
 * Cadastro e renovação: se a empresa emite NFC-e e o aparelho ainda não tem
 * série, dá a próxima livre. Nunca derruba o cadastro nem a renovação.
 */
async function garantirSeEmite(companyId, deviceId, userId) {
  try {
    const atual = await serieDoAparelho(companyId, deviceId);
    if (atual || pareceAusente()) return atual;
    if (!(await emiteNfce(companyId))) return null;
    return await atribuir(companyId, deviceId, userId, null);
  } catch (e) {
    console.warn('[sync/nfce-serie] série não atribuída:', e.message);
    return null;
  }
}

function lerReserva(body = {}) {
  const quantidade = body.quantidade == null ? 200 : Number(body.quantidade);
  if (!Number.isInteger(quantidade) || quantidade < 1 || quantidade > 1000) {
    throw new AppError(ERROS.QUANTIDADE_INVALIDA[1], 400, { code: 'QUANTIDADE_INVALIDA' });
  }
  const pedidoId = String(body.pedido_id || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pedidoId)) {
    throw new AppError('Mande um pedido_id (UUID) para a reserva poder ser repetida sem gastar números.', 400, { code: 'PEDIDO_ID_INVALIDO' });
  }
  let ultimoUsado = null;
  if (body.ultimo_usado != null) {
    ultimoUsado = Number(body.ultimo_usado);
    if (!Number.isInteger(ultimoUsado) || ultimoUsado < 0 || ultimoUsado > 999999999) {
      throw new AppError('ultimo_usado inválido.', 400, { code: 'ULTIMO_USADO_INVALIDO' });
    }
  }
  return { quantidade, pedidoId, ultimoUsado };
}

/** Reserva um bloco de números da série do aparelho. Mesmo pedido_id = mesmo bloco. */
async function reservar(companyId, deviceId, body) {
  const { quantidade, pedidoId, ultimoUsado } = lerReserva(body);
  try {
    const { rows } = await db.query(
      'SELECT * FROM nfce_reservar_numeros_aparelho($1, $2, $3, $4, $5)',
      [companyId, deviceId, quantidade, pedidoId, ultimoUsado]
    );
    const r = rows[0];
    return { device_id: deviceId, serie: Number(r.serie), inicio: Number(r.inicio), fim: Number(r.fim), repetido: !!r.repetido };
  } catch (e) { throw erroDoBanco(e); }
}

// ─── Guia do termo no livro RUDFTO ───────────────────────────────────────

const FMT_DIA = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric' });
function dia(d) { return d ? FMT_DIA.format(new Date(d)) : null; }

// Diferenças por estado na NFC-e em contingência (parecer fiscal, 20/12/2026).
// Só SP foi lido na fonte oficial; os demais vêm de páginas oficiais lidas por
// pesquisa e precisam de confirmação. AL e PI: não ligar sem ler a regra.
const NOTA_POR_UF = {
  AP: 'No Amapá o prazo para transmitir é de 24 horas (tolerado até 168 horas) e o cupom sai em duas vias. Confirme com o seu contador.',
  BA: 'Na Bahia o cupom em contingência sai em duas vias e nunca na versão resumida. Confirme com o seu contador.',
  RO: 'Em Rondônia, por cautela, a nota sem internet deve ser transmitida em até 24 horas. Confirme com o seu contador.',
  RJ: 'O Rio de Janeiro segue a regra nacional. Confirme com o seu contador.',
  RS: 'O Rio Grande do Sul segue a regra nacional. Confirme com o seu contador.',
  MG: 'Minas Gerais segue a regra nacional. Confirme com o seu contador.',
  AL: 'Alagoas: a regra da venda sem internet ainda não foi confirmada. Não use a emissão offline antes de confirmar com o seu contador.',
  PI: 'Piauí: a regra da venda sem internet ainda não foi confirmada. Não use a emissão offline antes de confirmar com o seu contador.',
};

/**
 * Texto do guia, já com os dados da loja. Factual de propósito: cita a
 * orientação de SP (Resposta à Consulta 32727/2025, item 7) e manda confirmar
 * com o contador. Fora de SP: regra nacional + nota do estado.
 */
function montarGuia({ empresa, uf, aparelhos, seriesOnline, hoje = new Date() }) {
  const ufEfetiva = String(uf || 'SP').toUpperCase();
  const sp = ufEfetiva === 'SP';
  const nome = empresa ? (empresa.legal_name || empresa.trade_name || 'a empresa') : 'a empresa';
  const cnpj = (empresa && empresa.cnpj) || '[CNPJ]';
  const ie = (empresa && empresa.inscricao_estadual) || '[inscrição estadual]';
  const ativos = aparelhos.filter((a) => a.serie != null && !a.bloqueado);

  const online = seriesOnline.length ? seriesOnline.join(', ') : '[séries da emissão online]';

  // Um termo por série nova (Célia, 20/12/2026): em SP o que vai ao livro é o
  // INÍCIO de uso de cada série, uma vez por série. A contingência em si não
  // pede termo: motivo e hora vão dentro da própria nota (Ajuste SINIEF 19/16,
  // cláusula 11ª).
  const umTermo = (a) => [
    `TERMO DE OCORRÊNCIA — ${dia(hoje)}`,
    '',
    `${nome}, CNPJ ${cnpj}, inscrição estadual ${ie}, registra o início de uso de nova série da Nota Fiscal de Consumidor Eletrônica (NFC-e, modelo 65):`,
    '',
    `Série ${a.serie}, a partir do número ${a.primeiro_numero}, usada somente no computador "${a.nome}", no sistema Aura para PC, em vendas a consumidor, inclusive na emissão em contingência offline.`,
    '',
    seriesOnline.length === 1
      ? `A série ${online} continua em uso na emissão pelo sistema online.`
      : `As séries ${online} continuam em uso na emissão pelo sistema online.`,
    '',
    '[local], [data]. [assinatura do responsável]',
  ].join('\n');
  const termo = ativos.length
    ? ativos.map(umTermo).join('\n\n────────────\n\n')
    : umTermo({ serie: '[nº]', primeiro_numero: '[nº]', nome: '[nome do computador]' });

  const notaDoEstado = NOTA_POR_UF[ufEfetiva]
    || (sp ? null : `Sua loja está em ${ufEfetiva}: a regra deste estado para a venda sem internet ainda não foi lida. Confirme com o seu contador antes de usar a emissão offline.`);

  return {
    titulo: 'Como registrar no livro RUDFTO a série de cada computador',
    uf: ufEfetiva,
    confirmado_para_uf: sp,
    introducao: [
      'Cada computador do caixa com o app da Aura para PC tem uma série de NFC-e só dele, a partir da série 101. Assim, mesmo sem internet, dois computadores nunca emitem notas com o mesmo número.',
      sp
        ? 'Em São Paulo, a Resposta à Consulta Tributária 32727/2025 (item 7) da Secretaria da Fazenda orienta registrar no livro RUDFTO (Registro de Utilização de Documentos Fiscais e Termos de Ocorrências) o início de cada série nova, uma vez por série.'
        : 'A série por computador segue a regra nacional da NFC-e. O termo de série nova no livro RUDFTO é uma orientação de São Paulo.',
      'Vender em contingência (sem internet) não pede termo no livro: o motivo e a hora de início vão dentro da própria nota.',
    ],
    passos: [
      'Abra o livro RUDFTO da loja (em papel ou eletrônico, como o seu contador usa).',
      'Para cada computador com série nova, escreva um termo como o modelo abaixo: um termo por série, uma vez só.',
      'A primeira nota de cada série nova sai com internet: se a série já tiver sido usada em outro sistema, a Sefaz recusa na hora, e não depois de um dia de vendas.',
      'Cadastrou um computador novo? Ele ganha outra série: faça um termo novo para ele.',
      'Computador bloqueado não devolve a série: ela nunca é dada a outro computador.',
      'Guarde o livro na loja: a fiscalização pode pedir.',
    ],
    termo,
    avisos: [
      'O texto é um modelo. Confirme a redação com o seu contador antes de escrever no livro.',
      ...(sp ? ['A orientação de São Paulo se apoia numa portaria que já foi revogada (CAT 12/2015). É a orientação escrita mais recente da Fazenda, mas vale confirmar com o contador.'] : []),
      ...(notaDoEstado ? [notaDoEstado] : []),
      'Em todos os estados: a nota feita sem internet é transmitida até o primeiro dia útil seguinte, uma via do cupom fica guardada até a nota ser autorizada, e o número usado em contingência nunca é inutilizado nem reaproveitado.',
    ],
    aparelhos: aparelhos.filter((a) => a.serie != null).map((a) => ({
      device_id: a.device_id, nome: a.nome, serie: a.serie, primeiro_numero: a.primeiro_numero, bloqueado: a.bloqueado,
    })),
  };
}

async function guiaRudfto(companyId, { hoje = new Date() } = {}) {
  const [{ rows: emp }, { rows: cfg }, { rows: devs }] = await Promise.all([
    db.query('SELECT legal_name, trade_name, cnpj, inscricao_estadual FROM companies WHERE id = $1', [companyId]),
    db.query('SELECT uf, inscricao_estadual, serie_nfce FROM nfce_config WHERE company_id = $1', [companyId]),
    db.query('SELECT id, nome, revogado_em FROM sync_devices WHERE company_id = $1 ORDER BY criado_em', [companyId]),
  ]);
  if (!emp.length) throw new AppError('Empresa não encontrada', 404);
  const empresa = { ...emp[0] };
  if (!empresa.inscricao_estadual && cfg[0] && cfg[0].inscricao_estadual) empresa.inscricao_estadual = cfg[0].inscricao_estadual;

  let primeiros = new Map();
  let seriesOnline = [1, 2];
  try {
    const { rows } = await db.query(
      `SELECT a.device_id, a.serie, COALESCE(MIN(r.inicio), a.proximo_numero) AS primeiro
         FROM nfce_series_aparelho a
         LEFT JOIN nfce_series_aparelho_reservas r ON r.device_id = a.device_id
        WHERE a.company_id = $1
        GROUP BY a.device_id, a.serie, a.proximo_numero`, [companyId]);
    primeiros = new Map(rows.map((r) => [r.device_id, { serie: Number(r.serie), primeiro: Number(r.primeiro) }]));
    const { rows: on } = await db.query(
      `SELECT DISTINCT s FROM nfce_series_da_emissao_online($1) s
        WHERE s IS NOT NULL AND s NOT IN (SELECT serie FROM nfce_series_aparelho WHERE company_id = $1)
        ORDER BY s`, [companyId]);
    seriesOnline = on.map((r) => Number(r.s));
  } catch (e) {
    if (!migracaoAusente(e)) throw e;
    marcarAusente();
  }

  const aparelhos = devs.map((d) => {
    const p = primeiros.get(d.id);
    return { device_id: d.id, nome: d.nome, bloqueado: !!d.revogado_em, bloqueado_em: d.revogado_em,
      serie: p ? p.serie : null, primeiro_numero: p ? p.primeiro : null };
  });
  return montarGuia({ empresa, uf: cfg[0] && cfg[0].uf, aparelhos, seriesOnline, hoje });
}

function _resetarParaTeste() { ausenteAte = 0; }

module.exports = {
  emiteNfce, seriesDaEmpresa, serieDoAparelho, atribuir, garantirSeEmite, reservar,
  lerReserva, montarGuia, guiaRudfto, erroDoBanco, _resetarParaTeste,
};
