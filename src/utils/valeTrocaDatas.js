// ============================================================
// AURA. — Datas do vale-troca (E6, 29/11/2026)
//
// A MESMA regra do cupom do app (aura-app utils/valeTroca.ts): o prazo e o dia da venda em Brasilia + os dias da
// loja (pdv_settings.vale_troca_prazo_dias, utils/valeTrocaPrazo.js); o proprio dia do prazo ainda vale; o vale so
// existe com a loja tendo ligado `vale_troca_enabled === true`. O QR e `AURA-TROCA:<ID DA VENDA EM MAIUSCULAS>`.
// Funcoes puras.
// ============================================================
'use strict';

const { prazoDoValeEmDias } = require('./valeTrocaPrazo');

const PREFIXO = 'AURA-TROCA';
const BRASILIA_MS = 3 * 60 * 60 * 1000; // UTC-3 fixo (sem horario de verao desde 2019)

function diaEmBrasilia(quando) {
  if (quando === null || quando === undefined || quando === '') return null;
  const d = quando instanceof Date ? quando : new Date(quando);
  const t = d.getTime();
  if (!Number.isFinite(t)) return null;
  return new Date(t - BRASILIA_MS).toISOString().slice(0, 10);
}

function somarDias(dia, dias) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dia);
  if (!m) return dia;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + dias * 86400000).toISOString().slice(0, 10);
}

/** "AAAA-MM-DD" do ultimo dia para trocar, ou null se a data da venda nao vale. */
function prazoDoVale(vendaEm, prazoDias) {
  const dia = diaEmBrasilia(vendaEm);
  return dia ? somarDias(dia, prazoDoValeEmDias(prazoDias)) : null;
}

function valeVencido(prazoAte, hoje = new Date()) {
  const dia = diaEmBrasilia(hoje);
  return !!dia && dia > prazoAte;
}

function formatarDiaBR(dia) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dia || '');
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(dia || '');
}

/** "31/01" quando e do ano de `hoje`; senao "31/01/2027" (mesma regra do app). */
function formatarDiaCurto(dia, hoje = new Date()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dia || '');
  if (!m) return String(dia || '');
  return (diaEmBrasilia(hoje) || '').slice(0, 4) === m[1] ? `${m[3]}/${m[2]}` : `${m[3]}/${m[2]}/${m[1]}`;
}

function codigoDoVale(saleId) {
  return `${PREFIXO}:${String(saleId || '').trim().toUpperCase()}`;
}

/**
 * O vale desta venda: { disponivel, codigo ('desligado'|'vencido'|null), motivo, ate ('AAAA-MM-DD'|null) }.
 * `config` = companies.pdv_settings da loja da venda.
 */
function valeDaVenda({ vendaEm, config, hoje = new Date() }) {
  const ate = prazoDoVale(vendaEm, config && config.vale_troca_prazo_dias);
  if (!config || config.vale_troca_enabled !== true) {
    return { disponivel: false, codigo: 'desligado', motivo: 'O vale-troca está desligado nas Políticas do Caixa.', ate };
  }
  if (!ate) return { disponivel: false, codigo: 'desligado', motivo: 'Não foi possível calcular o prazo deste vale.', ate: null };
  if (valeVencido(ate, hoje)) {
    return { disponivel: false, codigo: 'vencido', motivo: `O prazo de troca acabou em ${formatarDiaCurto(ate, hoje)}`, ate };
  }
  return { disponivel: true, codigo: null, motivo: null, ate };
}

module.exports = { PREFIXO, diaEmBrasilia, somarDias, prazoDoVale, valeVencido, formatarDiaBR, formatarDiaCurto, codigoDoVale, valeDaVenda };
