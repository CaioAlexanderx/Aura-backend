// ============================================================
// AURA DOJÔ — "Solicitação de Diplomas (Kyu)" da JKA-SP em Word
//
// Pedido da Sensei (08/12/2026): exportar o exame no MODELO da federação,
// sem alterar a formatação. O modelo fica em
// templates/jka-sp-solicitacao-kyu.docx (o arquivo que a Sensei enviou) e
// só word/document.xml é tocado; o resto do .docx sai byte a byte igual.
//
// Preenchimento:
//   Academia/Dojo      → COALESCE(trade_name, legal_name) do dojô
//   Professor(es)      → fichas marcadas como sensei (497); sem nenhuma,
//                        companies.sensei_name (cadastro da federação)
//   Supervisor Técnico → o campo da ficha de sensei
//   Examinador(es)     → exame.examiner_name
//   Data do exame      → exame.exam_date (dd/mm/aaaa)
//   Envio dos Correios → R$ 35 × aprovados + R$ 20 (regra da Sensei)
//   Seções de kyu      → um "- Nome" por APROVADO, sob o kyu de DESTINO.
//                        Kyu sem ninguém: a seção fica como no modelo
//                        (título e traços em branco), nunca é apagada.
//
// Preta (dan) não entra: o modelo é só de kyu.
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const db = require('../config/database');
const exams = require('./karateDojoBeltExamService');
const senseis = require('./karateDojoSenseiService');
const { readZip, writeZip } = require('../utils/docxZip');

const TEMPLATE_PATH = path.join(__dirname, '..', '..', 'templates', 'jka-sp-solicitacao-kyu.docx');
const POR_ALUNO = 35;
const TAXA_FIXA = 20;

const LABELS = [
  { key: 'dojo', re: /^Academia\/Dojo\s*:/i },
  { key: 'professores', re: /^Professor\(es\)\s*:/i },
  { key: 'supervisor', re: /^Supervisor T[ée]cnico\s*:/i },
  { key: 'examinadores', re: /^Examinador\(es\)\s*:/i },
  { key: 'data', re: /^Data do exame\s*:/i },
  { key: 'correios', re: /^Envio dos Correios\s*:/i },
];

const PARA_RE = /<w:p[ >][\s\S]*?<\/w:p>/g;
const textOf = (p) => (p.match(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g) || []).map((t) => t.replace(/<[^>]+>/g, '')).join('');

const escXml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function brl(n) {
  return 'R$ ' + Number(n).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function isoToBR(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}

/** Valor do correio: R$ 35 por aprovado + R$ 20 fixos. */
function valorCorreios(aprovados) {
  return POR_ALUNO * Math.max(0, aprovados) + TAXA_FIXA;
}

/** Acrescenta o valor no fim do parágrafo, com a formatação do último trecho (": "). */
function appendValue(para, value) {
  if (!value) return para;
  const runs = para.match(/<w:r(?: [^>]*)?>[\s\S]*?<\/w:r>/g) || [];
  const last = runs[runs.length - 1] || '';
  // Valor sempre SEM negrito (como o ": " de Academia/Dojo no modelo), mesmo
  // nos rótulos em que o ":" ficou dentro do trecho em negrito.
  const inner = ((last.match(/<w:rPr>([\s\S]*?)<\/w:rPr>/) || [])[1] || '')
    .replace(/<w:bCs?(?: [^>]*)?\/>/g, '')
    .replace(/<w:u(?: [^>]*)?\/>/g, '');
  const rPr = `<w:rPr><w:b w:val="0"/><w:bCs w:val="0"/>${inner}</w:rPr>`;
  const run = `<w:r>${rPr}<w:t xml:space="preserve">${escXml(value)}</w:t></w:r>`;
  return para.replace(/<\/w:p>$/, run + '</w:p>');
}

/** Cópia de um parágrafo "-" com o nome; sem os ids do Word (seriam duplicados). */
function dashWithName(para, name) {
  return para
    .replace(/ w14:paraId="[^"]*"/, '')
    .replace(/ w14:textId="[^"]*"/, '')
    .replace(/<w:t(?: [^>]*)?>-<\/w:t>/, `<w:t xml:space="preserve">- ${escXml(name)}</w:t>`);
}

/**
 * Preenche o document.xml do modelo (puro, testável).
 * data: { dojo, professores, supervisor, examinadores, data, correios, byKyu: { 9: [nomes], ... } }
 */
function fillDocumentXml(xml, data) {
  const byKyu = data.byKyu || {};
  const filled = {};
  let kyu = null;
  return xml.replace(PARA_RE, (para) => {
    const text = textOf(para).trim();
    const label = LABELS.find((l) => l.re.test(text));
    if (label) return appendValue(para, data[label.key]);
    const head = /(\d{1,2})\s*º\s*KYU/i.exec(text);
    if (head) {
      kyu = Number(head[1]);
      return para;
    }
    if (kyu != null && text === '-') {
      const names = byKyu[kyu] || [];
      if (!names.length) return para; // seção vazia: fica igual ao modelo
      if (filled[kyu]) return ''; // traços extras do modelo saem
      filled[kyu] = true;
      return names.map((n) => dashWithName(para, n)).join('');
    }
    return para;
  });
}

function buildDocx(templateBuf, data) {
  const entries = readZip(templateBuf);
  const doc = entries.find((e) => e.name === 'word/document.xml');
  if (!doc) throw new Error('Modelo sem word/document.xml');
  doc.data = Buffer.from(fillDocumentXml(doc.data.toString('utf8'), data), 'utf8');
  return writeZip(entries);
}

/** Junta os dados do exame no formato do modelo. */
async function loadData({ dojoId, examId }) {
  const { exam, results } = await exams.getExam({ dojoId, examId });
  const { rows } = await db.query(
    `-- f96:dojo-name
     SELECT COALESCE(trade_name, legal_name) AS name, sensei_name FROM companies WHERE id = $1`,
    [dojoId]
  );
  const company = (rows && rows[0]) || {};
  const list = (await senseis.listSenseis({ dojoId })).data;
  const professores = list.length ? list.map((s) => s.name).filter(Boolean) : [company.sensei_name].filter(Boolean);
  const supervisores = [...new Set(list.map((s) => s.technical_supervisor).filter(Boolean))];

  const aprovados = results.filter((r) => r.result === 'approved' && r.to_belt && r.to_belt.kyu != null);
  const byKyu = {};
  for (const r of aprovados) {
    const k = Number(r.to_belt.kyu);
    (byKyu[k] = byKyu[k] || []).push(r.name || '');
  }
  for (const k of Object.keys(byKyu)) byKyu[k].sort((a, b) => a.localeCompare(b, 'pt-BR', { sensitivity: 'base' }));

  return {
    exam,
    data: {
      dojo: company.name || '',
      professores: professores.join(', '),
      supervisor: supervisores.join(', '),
      examinadores: exam.examiner_name || '',
      data: isoToBR(exam.exam_date),
      correios: brl(valorCorreios(aprovados.length)),
      byKyu,
    },
    aprovados: aprovados.length,
  };
}

async function buildForExam({ dojoId, examId }) {
  const { exam, data, aprovados } = await loadData({ dojoId, examId });
  const buf = buildDocx(fs.readFileSync(TEMPLATE_PATH), data);
  const filename = `solicitacao_kyu_${exam.exam_date || 'exame'}.docx`;
  return { buf, filename, aprovados };
}

module.exports = { fillDocumentXml, buildDocx, loadData, buildForExam, valorCorreios, brl, TEMPLATE_PATH };
