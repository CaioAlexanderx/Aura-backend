// ============================================================
// AURA — Respostas da Aura no WhatsApp da loja: regras PURAS (E4, 29/11/2026)
//
// Sem banco e sem relogio. Contrato: contrato-e4-e5.md (secao "E4 · Servidor" + "Ajustes da Nina").
// Quem le o banco, decide e envia mora em waRespostasAura.js; aqui so o que os testes de tabela provam:
//   - reconhecer o que a cliente pediu (palavras, sem IA, sem adivinhar);
//   - o "sim" curto que aceita a oferta do Pix;
//   - os textos que a cliente le (parcelas, Pix, horario, legenda do comprovante).
// Duvida = nao responde (a conversa fica para a lojista).
// ============================================================
'use strict';

const R = require('./waFilaRegras');
const { nomeNaFrase } = require('../utils/nomeDaLoja');

const MAX_LETRAS = 160;
const INTENCOES = Object.freeze(['parcelas', 'pix', 'comprovante', 'horario']);
const MAX_LINHAS_PARCELAS = 4;

/** minusculo, sem acento, so letras e numeros separados por um espaco. */
function normalizar(texto) {
  return String(texto == null ? '' : texto)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const tem = (n, frase) => ` ${n} `.includes(` ${frase} `);
const temAlguma = (n, frases) => frases.some((f) => tem(n, f));

// Duvida = nao responde: cada palavra e estreita de proposito (o falso positivo constrange a loja).
const PALAVRAS = Object.freeze({
  // "devo" so como pergunta de divida; "carne" sem acento so no masculino (carnê com acento vale em reconhecer()).
  parcelas: ['devendo', 'parcela', 'parcelas', 'quanto devo', 'quanto eu devo', 'devo quanto', 'o que devo', 'o que eu devo',
    'to devendo', 'estou devendo', 'quanto falta', 'falta pagar', 'em aberto', 'crediario', 'meu carne', 'o carne', 'do carne', 'no carne'],
  pix: ['pix', 'copia e cola'],
  comprovante: ['comprovante', 'recibo', 'cupom da compra'],
  // fecha/fecham e endereco/localizacao tem regra propria (ver horarioPedido)
  horario: ['que horas', 'horario', 'horarios', 'abre hoje', 'abrem hoje', 'aberto hoje', 'onde fica'],
});

// Quem manda comprovante, reclama ou quer trocar nao esta pedindo nada: parcelas/pix/comprovante ficam mudos.
const NEGATIVAS_FRASES = ['paguei', 'ja pago', 'mandei', 'enviei', 'segue', 'vou mandar'];
const NEGATIVAS_PREFIXOS = ['errad', 'reclam', 'cancel', 'estorn', 'troca', 'devol'];

function temNegativa(n) {
  if (temAlguma(n, NEGATIVAS_FRASES)) return true;
  return n.split(' ').some((t) => NEGATIVAS_PREFIXOS.some((p) => t.startsWith(p)));
}

// Perguntas sobre parcelamento de compra (nao sobre a divida): "parcela em quantas vezes?", "parcelam no cartao?"
function temVetoParcelamento(n) {
  if (/\bem \d+ vezes\b/.test(n) || temAlguma(n, ['quantas vezes', 'vezes', 'cartao', 'juros'])) return true;
  return n.split(' ').some((t) => ['parcelam', 'parcelar', 'parcelado', 'parcelo'].includes(t));
}
const temVetoPix = (n) => temAlguma(n, ['aceita', 'aceitam', 'desconto']);

// Horario so como pergunta da loja
function horarioPedido(n) {
  if (temAlguma(n, PALAVRAS.horario)) return true;
  if (temAlguma(n, ['fecha', 'fecham']) && temAlguma(n, ['hoje', 'amanha', 'as', 'que horas'])) return true;
  return temAlguma(n, ['qual o endereco', 'qual e o endereco', 'qual endereco', 'endereco da loja', 'endereco de voces',
    'me manda o endereco', 'me passa o endereco', 'manda o endereco', 'passa o endereco', 'localizacao da loja', 'localizacao de voces']);
}
function temVetoHorario(n) {
  return temAlguma(n, ['meu endereco', 'marcar']) || n.split(' ').some((t) => t.startsWith('entreg') || t.startsWith('agend'));
}

/**
 * O que a cliente pediu, pelas palavras.
 * { intencao: 'parcelas'|'pix'|'comprovante'|'horario'|null, motivo }
 *   parcelas + pix = pix; qualquer outra combinacao de duas ou mais = null; negativa tira parcelas/pix/comprovante.
 */
function reconhecer(texto) {
  const n = normalizar(texto);
  if (!n) return { intencao: null, motivo: 'VAZIO' };
  if (n.length > MAX_LETRAS) return { intencao: null, motivo: 'LONGO' };
  const comAcento = String(texto).normalize('NFC').toLowerCase().includes('carnê');
  const achadas = INTENCOES.filter((k) => {
    if (k === 'horario') return horarioPedido(n);
    if (k === 'parcelas') {
      // "devo" sozinho so quando a mensagem inteira e "devo"; "carnê" com acento vale
      return comAcento || n === 'devo' || temAlguma(n, PALAVRAS.parcelas);
    }
    return temAlguma(n, PALAVRAS[k]);
  });
  if (!achadas.length) return { intencao: null, motivo: 'SEM_PALAVRA' };
  let intencao = null;
  if (achadas.length === 1) intencao = achadas[0];
  else if (achadas.length === 2 && achadas.includes('parcelas') && achadas.includes('pix')) intencao = 'pix';
  else return { intencao: null, motivo: 'AMBIGUA' };
  if (intencao === 'horario') return temVetoHorario(n) ? { intencao: null, motivo: 'VETO_HORARIO' } : { intencao, motivo: null };
  if (temNegativa(n)) return { intencao: null, motivo: 'NEGATIVA' };
  if ((achadas.includes('parcelas') || achadas.includes('pix')) && temVetoParcelamento(n)) return { intencao: null, motivo: 'VETO_PARCELAMENTO' };
  if (achadas.includes('pix') && temVetoPix(n)) return { intencao: null, motivo: 'VETO_PIX' };
  return { intencao, motivo: null };
}

// A mensagem INTEIRA e o sim: "ok" vale, "ok obrigada" nao.
const ACEITES = Object.freeze(['quero', 'sim', 'pode', 'manda', 'pode mandar', 'ok', 'isso', 'por favor']);
function ehAceite(texto) {
  const n = normalizar(texto);
  return !!n && ACEITES.includes(n);
}

// ── textos ───────────────────────────────────────────────────
const reais = R.reais;

function linhaDaParcela(p, hoje) {
  const dia = R.dataCurta(p.due_iso);
  const cmp = String(p.due_iso).slice(0, 10);
  const quando = cmp < hoje ? `venceu em ${dia}` : (cmp === hoje ? 'vence hoje' : `vence em ${dia}`);
  return `· Parcela ${p.installment_number} de ${p.total_installments}, ${reais(p.saldo)}, ${quando}`;
}

/**
 * "Oi, Maria. No seu crediario da Loja estao em aberto:" + ate 4 linhas + "e mais N" + oferta do Pix (parcela mais antiga).
 * parcelas ja ordenadas da mais antiga para a mais nova. `oferecePix` = Pix ligado e loja com chave Pix.
 */
function textoParcelas({ nome, loja, parcelas, hoje, oferecePix }) {
  const linhas = [`Oi, ${R.primeiroNome(nome)}. No seu crediário da ${loja} estão em aberto:`];
  for (const p of parcelas.slice(0, MAX_LINHAS_PARCELAS)) linhas.push(linhaDaParcela(p, hoje));
  const mais = parcelas.length - MAX_LINHAS_PARCELAS;
  if (mais > 0) linhas.push(`e mais ${mais} ${mais === 1 ? 'parcela' : 'parcelas'}`);
  if (oferecePix && parcelas.length) linhas.push(`Quer o Pix da parcela ${parcelas[0].installment_number}?`);
  return linhas.join('\n');
}

/** O Pix em UMA mensagem (uma vaga): "Pix da parcela 3 de 5 · R$ 89,90" + copia e cola. */
function textoPix({ numero, total, valor, comEncargos, codigo }) {
  return `Pix da parcela ${numero} de ${total} · ${reais(valor)}${comEncargos ? ' (com os encargos do atraso)' : ''}
Pix copia e cola:
${codigo}`;
}

function legendaComprovante({ quando, loja }) {
  const iso = R.dataBRT(quando);
  return `Comprovante da sua compra de ${iso ? R.dataCurta(iso) : ''} na ${nomeNaFrase(loja)}.`;
}

// ── horario ──────────────────────────────────────────────────
const DIAS_ORDEM = ['seg', 'ter', 'qua', 'qui', 'sex', 'sab', 'dom'];
const DIA_CURTO = { seg: 'seg', ter: 'ter', qua: 'qua', qui: 'qui', sex: 'sex', sab: 'sáb', dom: 'dom' };
const DIA_LONGO = { seg: 'segunda', ter: 'terça', qua: 'quarta', qui: 'quinta', sex: 'sexta', sab: 'sábado', dom: 'domingo' };
const DIA_FEMININO = new Set(['seg', 'ter', 'qua', 'qui', 'sex']);

function hora(min) {
  const h = Math.floor(min / 60); const m = min % 60;
  return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`;
}

function juntar(partes) {
  if (partes.length <= 1) return partes.join('');
  return `${partes.slice(0, -1).join(', ')} e ${partes[partes.length - 1]}`;
}

// Dias consecutivos viram "seg a sex" (3 ou mais) ou "seg e ter" (2); soltos entram em lista.
function rotuloDosDias(indices) {
  const corridas = [];
  for (const i of indices) {
    const ult = corridas[corridas.length - 1];
    if (ult && ult[ult.length - 1] === i - 1) ult.push(i); else corridas.push([i]);
  }
  const partes = [];
  for (const c of corridas) {
    const nome = (i) => DIA_CURTO[DIAS_ORDEM[i]];
    if (c.length >= 3) partes.push(`${nome(c[0])} a ${nome(c[c.length - 1])}`);
    else c.forEach((i) => partes.push(nome(i)));
  }
  return juntar(partes);
}

/**
 * business_hours (do Canal digital) em frase agrupada por dias iguais:
 * "seg a sex, 9h às 18h; sáb, 9h às 13h; domingo fechado". null = sem dado valido (nao responde).
 * Dia ausente = fechado (mesma regra da vitrine); dia aberto com hora ilegivel ou igual = sem dado valido.
 */
function resumoDoHorario(bruto) {
  const horario = require('./horarioDaLoja');
  const h = horario.lerHorarios(bruto);
  if (!Object.keys(h).length) return null;
  const grupos = new Map();
  for (let i = 0; i < DIAS_ORDEM.length; i++) {
    const exp = horario.expedienteDoDia(h[DIAS_ORDEM[i]]);
    if (exp && exp.ilegivel) return null;
    const chave = exp ? `${exp.abre}-${exp.fecha}` : 'fechado';
    if (!grupos.has(chave)) grupos.set(chave, { exp, dias: [] });
    grupos.get(chave).dias.push(i);
  }
  if (grupos.size === 1 && grupos.has('fechado')) return null;
  const abertos = [...grupos.values()].filter((g) => g.exp);
  if (abertos.length === 1 && abertos[0].dias.length === DIAS_ORDEM.length) {
    return `todos os dias, ${hora(abertos[0].exp.abre)} às ${hora(abertos[0].exp.fecha)}`;
  }
  const frases = [...grupos.values()].map((g) => {
    if (g.exp) return `${rotuloDosDias(g.dias)}, ${hora(g.exp.abre)} às ${hora(g.exp.fecha)}`;
    if (g.dias.length === 1) {
      const k = DIAS_ORDEM[g.dias[0]];
      return `${DIA_LONGO[k]} ${DIA_FEMININO.has(k) ? 'fechada' : 'fechado'}`;
    }
    return `${rotuloDosDias(g.dias)} fechados`;
  });
  return frases.join('; ');
}

/** "Oi! A {loja} abre {horario}. Fica na {endereco}." (sem endereco, a ultima frase some). null = sem horario valido. */
function textoHorario({ loja, horarios, endereco }) {
  const resumo = resumoDoHorario(horarios);
  if (!resumo) return null;
  const fim = String(endereco == null ? '' : endereco).replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '').slice(0, 200);
  return `Oi! A ${loja} abre ${resumo}.${fim ? ` Fica na ${fim}.` : ''}`;
}

module.exports = {
  MAX_LETRAS, INTENCOES, MAX_LINHAS_PARCELAS, ACEITES,
  normalizar, reconhecer, ehAceite, temNegativa,
  linhaDaParcela, textoParcelas, textoPix, legendaComprovante, resumoDoHorario, textoHorario, hora,
};
