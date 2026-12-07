// ============================================================
// AURA. — App da Aura no ChatGPT: quem pode conectar e o que pode ler
// (07/12/2026, regra fechada da v1)
//
// Conferido no aprovar E em toda chamada de ferramenta (o plano e o papel
// no JWT ficam velhos; aqui tudo vem do banco):
//
// QUEM PODE (por empresa; a cobrança é da pagadora, billing_owner_company_id)
//   - billing_status 'active'                         -> pode
//   - 'overdue' antes de billing_pause_screens_on     -> pode
//     (mesma conta do /auth/me: datasDoAtraso, services/cobrancaAssinatura)
//   - 'overdue' a partir da pausa das telas           -> bloqueio "pausa"
//   - 'overdue' de quem nunca pagou                   -> bloqueio "teste"
//   - qualquer outro estado: já pagou alguma vez      -> "pausa"; nunca -> "teste"
//   - sandbox (loja ou pagadora) e equipe Aura (is_staff ou @getaura.com.br)
//     passam sempre.
//
// EMPRESAS QUE A PESSOA ALCANÇA: a mesma regra do /auth/my-permissions
// (routes/myPermissions.js, MEMBER_SELECT): dona OU membro ativo, empresa
// ativa. Permissões: as da linha de membro (null = sem restrição); dono vê
// tudo; em "todas", a interseção (intersectPermissions).
//
// ESCOPO "todas": só com 2+ empresas aptas e dona de todas elas (regra da
// v1: vendedor escolhe entre as lojas em que trabalha, sem "todas").
//
// ITENS (o que aparece no consentimento e o que cada ferramenta exige), pelas
// chaves de permissão do app (hooks/useVisibleModules.ts, PERM_TO_MODULES):
//   vendas              permissão vendas
//   produtos            permissão estoque (e não ser "estoque só consulta")
//   estoque             permissão estoque ou estoque_consulta
//   clientes            permissão clientes + plano Negócio (o ranking de
//                       clientes do app é requirePlan negocio/expansao)
//   fiscal              permissão financeiro (módulo nfe) ou vendas (o
//                       detalhe da venda mostra a nota)
//   financeiro          permissão financeiro
//   contas_a_receber    permissão financeiro + plano Negócio (crediário)
//   relatorio           permissão financeiro (relatório gerencial)
//
// `motivo` do item que fica de fora: a chave da permissão que falta (ex.:
// 'financeiro'), ou 'plano' quando é o plano que não inclui.
// ============================================================
'use strict';

const db = require('../../config/database');
const { datasDoAtraso, hojeBrt } = require('../cobrancaAssinatura');
const perm = require('../../routes/myPermissions');
const { podeVerCusto, ehSoConsulta } = require('../../middleware/estoqueSoConsulta');

const PLANOS_COMPLETOS = ['negocio', 'expansao'];

const ITENS = [
  { chave: 'vendas', perm: 'vendas', nome: 'Vendas', descricao: 'resumo e histórico', modulo: 'as Vendas',
    ferramentas: ['get_sales_summary', 'get_sales_history'],
    libera: (p) => perm.allows(p, 'vendas') },
  { chave: 'produtos', perm: 'estoque', nome: 'Produtos', descricao: 'o que vende mais e o que vende menos', modulo: 'os Produtos',
    ferramentas: ['get_product_performance'],
    libera: (p, ctx) => perm.allows(p, 'estoque') && !ctx.soConsulta },
  { chave: 'estoque', perm: 'estoque', nome: 'Estoque', descricao: 'o que tem e o que está acabando', modulo: 'o Estoque',
    ferramentas: ['get_inventory_status'],
    libera: (p) => perm.allows(p, 'estoque') || !!(p && p.estoque_consulta === true) },
  { chave: 'clientes', perm: 'clientes', nome: 'Clientes', descricao: 'nome e histórico de compras', modulo: 'os Clientes',
    ferramentas: ['get_customer_insights'], planoCompleto: true,
    libera: (p) => perm.allows(p, 'clientes') },
  { chave: 'fiscal', perm: 'financeiro', nome: 'Notas fiscais', descricao: 'conferência das notas emitidas', modulo: 'as Notas fiscais',
    ferramentas: ['audit_fiscal_documents'],
    libera: (p) => perm.allows(p, 'financeiro') || perm.allows(p, 'vendas') },
  { chave: 'financeiro', perm: 'financeiro', nome: 'Financeiro', descricao: 'resumo de entradas e saídas', modulo: 'o Financeiro',
    ferramentas: ['get_financial_summary'],
    libera: (p) => perm.allows(p, 'financeiro') },
  { chave: 'contas_a_receber', perm: 'financeiro', nome: 'Contas a receber e crediário', descricao: 'quem deve e quanto', modulo: 'o Financeiro',
    ferramentas: ['get_accounts_receivable'], planoCompleto: true,
    libera: (p) => perm.allows(p, 'financeiro') },
  { chave: 'relatorio', perm: 'financeiro', nome: 'Relatório gerencial', descricao: 'o retrato do mês', modulo: 'o Financeiro',
    ferramentas: ['generate_management_report'],
    libera: (p) => perm.allows(p, 'financeiro') },
];

const ITEM_DA_FERRAMENTA = {};
for (const it of ITENS) for (const f of it.ferramentas) ITEM_DA_FERRAMENTA[f] = it;

function textoDoBloqueio(tipo, cliente = 'ChatGPT') {
  if (tipo === 'pausa') {
    return 'A conta da loja está com uma mensalidade em aberto, por isso não consigo ler os dados agora. '
      + 'Os dados continuam guardados: assim que a mensalidade for paga na Aura, é só perguntar de novo.';
  }
  return `A conexão da Aura com o ${cliente} faz parte dos planos pagos. `
    + 'Depois de escolher o plano na Aura, é só perguntar de novo.';
}

function textoSemPermissao(item) {
  return `Seu acesso na equipe não inclui ${item.modulo}. Se precisar, peça para quem cuida da loja liberar.`;
}

function textoSemPlano(item) {
  return `${item.nome} faz parte do plano Negócio. Dá para mudar de plano em Configurações › Plano e conta.`;
}

function ehEquipeAura(usuario) {
  if (!usuario) return false;
  if (usuario.is_staff === true) return true;
  return /@getaura\.com\.br$/i.test(String(usuario.email || '').trim());
}

/** Bloqueio de uma empresa: null (pode) | 'teste' | 'pausa'. */
async function bloqueioDaEmpresa(e, { equipe = false, now = Date.now(), client = db } = {}) {
  if (equipe || e.sandbox === true) return null;
  const st = String(e.billing_status || '').toLowerCase();
  if (st === 'active') return null;
  if (st === 'overdue') {
    const d = await datasDoAtraso({ db: client, companyId: e.id, billingStatus: 'overdue', now });
    if (!d.billing_overdue_since) return null;       // sem atraso medido: como o app, segue liberado
    if (!d.billing_pause_screens_on) return 'teste'; // nunca pagou: regra do teste
    return hojeBrt(now) < d.billing_pause_screens_on ? null : 'pausa';
  }
  return e.ja_pagou ? 'pausa' : 'teste';
}

const SQL_EMPRESAS = `
  SELECT DISTINCT ON (m.company_id)
         m.company_id AS id, m.plan, m.is_company_owner, m.role_label, m.permissions,
         COALESCE(c.trade_name, c.legal_name) AS nome,
         c.is_primary, c.created_at,
         (COALESCE(c.is_sandbox, false) OR COALESCE(p.is_sandbox, false)) AS sandbox,
         CASE WHEN p.id IS NOT NULL THEN p.billing_status ELSE c.billing_status END AS billing_status,
         (CASE WHEN p.id IS NOT NULL THEN p.last_payment_date ELSE c.last_payment_date END) IS NOT NULL AS ja_pagou
    FROM (${perm.MEMBER_SELECT}) m
    JOIN companies c ON c.id = m.company_id
    LEFT JOIN companies p ON p.id = c.billing_owner_company_id AND p.id <> c.id
   ORDER BY m.company_id, m.is_company_owner DESC`;

/**
 * Tudo o que a pessoa alcança agora, com o bloqueio de cada empresa.
 * { usuario, equipe, empresas: [{ id, nome, plan, is_owner, role_label, permissions, bloqueio }] }
 */
async function avaliarUsuario(userId, { now = Date.now(), client = db } = {}) {
  const u = await client.query(
    'SELECT id, email, full_name, is_staff, is_active FROM users WHERE id = $1',
    [userId]
  );
  const usuario = u.rows[0] || null;
  if (!usuario || usuario.is_active === false) return { usuario: null, equipe: false, empresas: [] };
  const equipe = ehEquipeAura(usuario);
  const { rows } = await client.query(SQL_EMPRESAS, [userId]);
  rows.sort((a, b) => {
    if (a.is_primary && !b.is_primary) return -1;
    if (!a.is_primary && b.is_primary) return 1;
    return new Date(a.created_at) - new Date(b.created_at);
  });
  const empresas = [];
  for (const r of rows) {
    const isOwner = perm.isOwnerRow(r);
    empresas.push({
      id: r.id,
      nome: r.nome || 'Loja',
      plan: r.plan || null,
      is_owner: isOwner,
      role_label: r.role_label || null,
      permissions: isOwner ? null : perm.parsePermissions(r.permissions),
      bloqueio: await bloqueioDaEmpresa(
        { id: r.id, sandbox: r.sandbox, billing_status: r.billing_status, ja_pagou: r.ja_pagou },
        { equipe, now, client }
      ),
    });
  }
  return { usuario, equipe, empresas };
}

/** Permissões efetivas de um conjunto de empresas (null = sem restrição). */
function permissoesDoEscopo(empresas) {
  if (!empresas.length) return {};
  if (empresas.length === 1) return empresas[0].is_owner ? null : empresas[0].permissions;
  return perm.intersectPermissions(empresas.map((e) => (e.is_owner ? null : e.permissions)));
}

function quem(e) {
  return { isOwner: e.is_owner, roleLabel: e.role_label, permissions: e.permissions };
}

/** O que a pessoa pode ler num escopo: permissões, custo, itens. */
function capacidadesDoEscopo(empresas) {
  const permissions = permissoesDoEscopo(empresas);
  const soConsulta = empresas.some((e) => ehSoConsulta(quem(e)));
  const veCusto = empresas.length > 0 && empresas.every((e) => podeVerCusto(quem(e)));
  const planoCompleto = empresas.some((e) => PLANOS_COMPLETOS.includes(String(e.plan || '').toLowerCase()));
  const ctx = { soConsulta };
  const itens = ITENS.map((it) => {
    if (!empresas.length || !it.libera(permissions, ctx)) {
      return { chave: it.chave, nome: it.nome, descricao: it.descricao, liberado: false,
        motivo: it.perm, mensagem: textoSemPermissao(it) };
    }
    if (it.planoCompleto && !planoCompleto) {
      return { chave: it.chave, nome: it.nome, descricao: it.descricao, liberado: false,
        motivo: 'plano', mensagem: textoSemPlano(it) };
    }
    return { chave: it.chave, nome: it.nome, descricao: it.descricao, liberado: true };
  });
  return { permissions, soConsulta, veCusto, planoCompleto, itens };
}

/**
 * O que a tela de consentimento mostra antes da escolha da loja.
 * lojas = empresas aptas; "todas" só com 2+ aptas e dona de todas.
 */
function resumoParaConsentimento(avaliacao) {
  const aptas = avaliacao.empresas.filter((e) => !e.bloqueio);
  let bloqueio = null;
  if (!aptas.length) {
    const tipo = avaliacao.empresas.some((e) => e.bloqueio === 'pausa') ? 'pausa' : 'teste';
    bloqueio = { tipo, mensagem: textoDoBloqueio(tipo) };
  }
  const podeConsolidado = aptas.length >= 2 && aptas.every((e) => e.is_owner);
  return {
    aptas,
    bloqueio,
    pode_consolidado: podeConsolidado,
    loja_fixa: aptas.length === 1 ? { id: aptas[0].id, nome: aptas[0].nome } : null,
    // Antes da escolha: o que vale em todas as lojas aptas (o mais restrito).
    capacidades: capacidadesDoEscopo(aptas),
  };
}

/**
 * Resolve o escopo escolhido no aprovar. Devolve { company_id, todas } ou
 * lança erro com statusCode 400/403.
 */
function escolherEscopo(resumo, escopo) {
  const falha = (status, mensagem, code) => Object.assign(new Error(mensagem), { statusCode: status, code });
  if (escopo === 'todas') {
    if (!resumo.pode_consolidado) {
      throw falha(403, 'Todas as lojas fica disponível para quem é dono de duas ou mais lojas. Escolha uma loja.', 'ESCOPO_TODAS_NEGADO');
    }
    return { company_id: null, todas: true };
  }
  const loja = resumo.aptas.find((e) => e.id === escopo);
  if (!loja) throw falha(400, 'Escolha uma das lojas da lista.', 'ESCOPO_INVALIDO');
  return { company_id: loja.id, todas: false };
}

/**
 * Escopo vivo de uma conexão (toda chamada de ferramenta).
 * { erro?: { tipo, mensagem }, empresas: [aptas no escopo], fora: [bloqueadas], ...capacidades }
 */
async function escopoDaConexao(conexao, { now = Date.now(), client = db } = {}) {
  const avaliacao = await avaliarUsuario(conexao.user_id, { now, client });
  const cliente = conexao.cliente || 'ChatGPT';
  if (!avaliacao.usuario) {
    return { erro: { tipo: 'sem_acesso', mensagem: 'Esta conexão não vale mais. Conecte a Aura de novo pelo ChatGPT.' } };
  }
  let doEscopo;
  if (conexao.todas) {
    doEscopo = avaliacao.empresas;
  } else {
    doEscopo = avaliacao.empresas.filter((e) => e.id === conexao.company_id);
  }
  if (!doEscopo.length) {
    return { erro: { tipo: 'sem_acesso', mensagem: 'Você não tem mais acesso a esta loja na Aura. Para continuar, conecte de novo escolhendo outra loja.' } };
  }
  const aptas = doEscopo.filter((e) => !e.bloqueio);
  const fora = doEscopo.filter((e) => e.bloqueio).map((e) => ({ id: e.id, nome: e.nome, bloqueio: e.bloqueio }));
  if (!aptas.length) {
    const tipo = doEscopo.some((e) => e.bloqueio === 'pausa') ? 'pausa' : 'teste';
    return { erro: { tipo, mensagem: textoDoBloqueio(tipo, cliente) } };
  }
  return { usuario: avaliacao.usuario, empresas: aptas, fora, ...capacidadesDoEscopo(aptas) };
}

/** Confere se a ferramenta está liberada no escopo. null = pode; senão o texto. */
function recusaDaFerramenta(escopo, ferramenta) {
  const it = ITEM_DA_FERRAMENTA[ferramenta];
  if (!it) return 'Não conheço essa consulta.';
  const item = escopo.itens.find((x) => x.chave === it.chave);
  if (!item || item.liberado) return null;
  return item.mensagem;
}

module.exports = {
  ITENS,
  ITEM_DA_FERRAMENTA,
  PLANOS_COMPLETOS,
  avaliarUsuario,
  bloqueioDaEmpresa,
  capacidadesDoEscopo,
  resumoParaConsentimento,
  escolherEscopo,
  escopoDaConexao,
  recusaDaFerramenta,
  textoDoBloqueio,
  ehEquipeAura,
};
