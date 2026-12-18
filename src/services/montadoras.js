// ============================================================
// AURA. — Montadoras e modelos de veiculo (Mecanica, migrations 521/523)
//
// MODULO COMPARTILHADO entre a fase 1 (garagem do cliente, routes/veiculos.js)
// e a fase 2 (pecas por veiculo, services/aplicacoes.js reexporta). Quem
// mergear primeiro cria este arquivo; o outro importa. Nomes fixados nos dois
// contratos (mecanica-fase1-contrato.md e mecanica-fase2-contrato.md):
//
//   chaveDoNome(nome)                       nome sem acento, minusculo, espaco unico
//   lerCatalogo(db, companyId)              { montadoras:[{id,nome,apelidos,da_loja}],
//                                             modelos:[{id,montadora_id,nome}] }
//   acharMontadora(db, companyId, nome)     pela chave ou apelido (Aura + grupo); null se nao acha
//   acharOuCriarMontadora(db, companyId, nome)  { montadora, criada }
//   acharOuCriarModelo(db, companyId, montadoraId, nome)  { modelo, criado }
//
// Visibilidade: montadora da Aura (company_id NULL) para todos; montadora e
// modelo digitados pela loja para o grupo inteiro (companyGroupWhere). GET
// nunca cria: so as funcoes acharOuCriar* gravam, e so as rotas de escrita
// chamam.
// ============================================================
'use strict';

const { companyGroupWhere } = require('../utils/companyGroup');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOME_MAX = 60;

/** "  Citroën  C4 " -> "citroen c4". Hifen fica ("mercedes-benz"). */
function chaveDoNome(nome) {
  return String(nome == null ? '' : nome)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Nome como a loja digitou, sem espaco sobrando. '' quando vazio. */
function nomeLimpo(nome) {
  return String(nome == null ? '' : nome).replace(/\s+/g, ' ').trim();
}

function nomeValido(nome) {
  const n = nomeLimpo(nome);
  return n.length >= 1 && n.length <= NOME_MAX;
}

function semTabela(err) {
  return err && (err.code === '42P01' || err.code === '42703');
}

const VISIVEL_MONTADORA = (cid) => `(company_id IS NULL OR ${companyGroupWhere(cid)})`;

/**
 * Catalogo para a tela: montadoras da Aura + do grupo; modelos do grupo,
 * agrupados por (montadora_id, chave) — duas filiais podem ter criado o
 * mesmo modelo; fica o mais antigo. Tabela ausente: catalogo vazio.
 */
async function lerCatalogo(db, companyId) {
  try {
    const { rows: montadoras } = await db.query(
      `SELECT id, nome, apelidos, (company_id IS NOT NULL) AS da_loja
         FROM montadoras
        WHERE ${VISIVEL_MONTADORA('$1')}
        ORDER BY nome`,
      [companyId]
    );
    const { rows: modelos } = await db.query(
      `SELECT DISTINCT ON (montadora_id, chave) id, montadora_id, nome
         FROM veiculo_modelos
        WHERE ${companyGroupWhere('$1')}
        ORDER BY montadora_id, chave, criado_em, id`,
      [companyId]
    );
    modelos.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
    return {
      montadoras: montadoras.map((m) => ({ id: m.id, nome: m.nome, apelidos: m.apelidos || [], da_loja: m.da_loja === true })),
      modelos: modelos.map((m) => ({ id: m.id, montadora_id: m.montadora_id, nome: m.nome })),
    };
  } catch (err) {
    if (semTabela(err)) return { montadoras: [], modelos: [] };
    throw err;
  }
}

/** Montadora visivel pelo id. null se nao existe ou e de fora do grupo. */
async function montadoraPorId(db, companyId, id) {
  if (!UUID.test(String(id || ''))) return null;
  const { rows } = await db.query(
    `SELECT id, nome, company_id FROM montadoras WHERE id = $2 AND ${VISIVEL_MONTADORA('$1')}`,
    [companyId, id]
  );
  return rows[0] || null;
}

/** Modelo visivel pelo id (grupo). null se nao existe ou e de fora. */
async function modeloPorId(db, companyId, id) {
  if (!UUID.test(String(id || ''))) return null;
  const { rows } = await db.query(
    `SELECT id, nome, montadora_id FROM veiculo_modelos WHERE id = $2 AND ${companyGroupWhere('$1')}`,
    [companyId, id]
  );
  return rows[0] || null;
}

/**
 * Acha pela chave ou pelo apelido ("vw" acha Volkswagen). A da Aura vence a
 * do grupo. null se nao acha (nunca cria).
 */
async function acharMontadora(db, companyId, nome) {
  const chave = chaveDoNome(nome);
  if (!chave) return null;
  const { rows } = await db.query(
    `SELECT id, nome, company_id FROM montadoras
      WHERE ${VISIVEL_MONTADORA('$1')}
        AND (chave = $2 OR $2 = ANY(apelidos))
      ORDER BY (company_id IS NULL) DESC, (chave = $2) DESC, criado_em
      LIMIT 1`,
    [companyId, chave]
  );
  return rows[0] || null;
}

/** "Outra montadora": acha (Aura + grupo) ou cria na loja. */
async function acharOuCriarMontadora(db, companyId, nome) {
  const achada = await acharMontadora(db, companyId, nome);
  if (achada) return { montadora: achada, criada: false };
  const limpo = nomeLimpo(nome);
  const chave = chaveDoNome(limpo);
  const { rows } = await db.query(
    `INSERT INTO montadoras (company_id, nome, chave) VALUES ($1, $2, $3)
     ON CONFLICT (company_id, chave) WHERE company_id IS NOT NULL DO NOTHING
     RETURNING id, nome, company_id`,
    [companyId, limpo, chave]
  );
  if (rows[0]) return { montadora: rows[0], criada: true };
  // Corrida com outra requisicao da mesma loja: a linha ja existe.
  return { montadora: await acharMontadora(db, companyId, limpo), criada: false };
}

/** Modelo da montadora no grupo pela chave; null se nao acha. */
async function acharModelo(db, companyId, montadoraId, nome) {
  const chave = chaveDoNome(nome);
  if (!chave || !UUID.test(String(montadoraId || ''))) return null;
  const { rows } = await db.query(
    `SELECT id, nome, montadora_id FROM veiculo_modelos
      WHERE ${companyGroupWhere('$1')} AND montadora_id = $2 AND chave = $3
      ORDER BY criado_em, id LIMIT 1`,
    [companyId, montadoraId, chave]
  );
  return rows[0] || null;
}

/** Acha o modelo no grupo ou cria na loja (visivel ao grupo). */
async function acharOuCriarModelo(db, companyId, montadoraId, nome) {
  const achado = await acharModelo(db, companyId, montadoraId, nome);
  if (achado) return { modelo: achado, criado: false };
  const limpo = nomeLimpo(nome);
  const { rows } = await db.query(
    `INSERT INTO veiculo_modelos (company_id, montadora_id, nome, chave) VALUES ($1, $2, $3, $4)
     ON CONFLICT (company_id, montadora_id, chave) DO NOTHING
     RETURNING id, nome, montadora_id`,
    [companyId, montadoraId, limpo, chaveDoNome(limpo)]
  );
  if (rows[0]) return { modelo: rows[0], criado: true };
  return { modelo: await acharModelo(db, companyId, montadoraId, limpo), criado: false };
}

module.exports = {
  chaveDoNome,
  nomeLimpo,
  nomeValido,
  NOME_MAX,
  lerCatalogo,
  montadoraPorId,
  modeloPorId,
  acharMontadora,
  acharOuCriarMontadora,
  acharModelo,
  acharOuCriarModelo,
};
