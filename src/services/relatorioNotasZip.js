// ============================================================
// AURA. — Relatório de notas fiscais: ZIP com o XML de cada nota
// (18/12/2026; contrato revisado após a revisão da Nina)
//
// formato=xml devolve um .zip com o XML AUTORIZADO que já está guardado,
// nunca um XML montado a partir das colunas:
//   - NFS-e: nfse.xml_nfse (emissor nacional, com a mesma trava do
//     GET /nfse/:nid/xml — podeServirNota: só autorizada/cancelada e nunca a
//     NFS-e de outro emissor); sem ele, o xml_url do provedor antigo.
//     Cancelamento: nfse.cancel_event_xml.
//   - NFC-e / NF-e: o nfeProc (NFe assinada + protNFe), igual ao "Baixar
//     XML" da NF-e 55 (services/nfe55Documentos.js → sefazSp/nfeProc.js):
//     xml_signed + o <protNFe> que a SEFAZ devolveu (metadata.prot_xml);
//     nota anterior à gravação do protNFe usa o protocolo gravado, como lá.
//     Sem xml_signed (provedor antigo), o xml_url. Cancelamento da NF-e 55:
//     metadata.cancelamento.xml (procEventoNFe gravado pelo nfe55Eventos).
// Nota sem XML (pendente, rejeitada, autorizada sem XML guardado, download
// que falhou) nunca some: vai para o LEIA-ME.txt dentro do zip. Nota com o
// protNFe remontado (sem o arquivo da SEFAZ guardado) também leva o LEIA-ME,
// com o aviso MSG_ZIP.remontado (revisão do be#1268). Nenhuma
// nota com XML → 422 SEM_XML. Mais de 3.000 notas → 422 RELATORIO_GRANDE.
// Downloads de xml_url: 5 por vez, com tempo-limite por arquivo.
// ============================================================
'use strict';

const { criarZip } = require('../utils/zipMinimo');
const { nomeDaLoja, razaoSocialDaLoja } = require('../utils/nomeDaLoja');
const { montarNfeProc } = require('./sefazSp/nfeProc');
const { podeServirNota } = require('./nfseNacional/notaDaAura');
const {
  RelatorioErro, MSG, ROTULO_TIPO, ROTULO_GRUPO, emBrasilia, dataBr, formatarDoc,
} = require('./relatorioNotas');

const LIMITE_ZIP = 3000;
const CONCORRENCIA = 5;
const TEMPO_LIMITE_MS = 8000;
const TAMANHO_MAX = 5 * 1024 * 1024;

const MSG_ZIP = {
  semXml: 'Nenhuma das notas filtradas tem XML autorizado guardado.',
  rejeitada: 'A nota não foi autorizada, então não existe XML autorizado.',
  pendente: 'A nota ainda não foi autorizada (aguardando o retorno da SEFAZ ou da prefeitura).',
  naoGuardado: 'O XML autorizado desta nota não está guardado na Aura.',
  download: 'Não foi possível baixar o XML desta nota no provedor. Tente de novo mais tarde.',
  incompleto: 'O XML guardado desta nota está incompleto (sem o protocolo de autorização).',
  // texto exato pedido na revisão (be#1268)
  remontado: 'NFC-e e NF-e: o protocolo de autorização foi remontado com o número e a data guardados na Aura '
    + '(verAplic AURA), porque a SEFAZ não devolveu o arquivo do protocolo para guardarmos. '
    + 'A nota e a assinatura são as originais.',
};

const SQL_XML_EMISSOES = `SELECT id, xml_signed, NULLIF(btrim(xml_url), '') AS xml_url, protocolo, authorized_at, metadata
  FROM nfce_emissions
 WHERE company_id = $1 AND id = ANY($2::uuid[])`;

const SQL_XML_NFSE = `SELECT id, status, provider, xml_nfse, xml_dps, error_codes, rejection_reason,
       NULLIF(btrim(xml_url), '') AS xml_url, cancel_event_xml
  FROM nfse
 WHERE company_id = $1 AND id = ANY($2::uuid[])`;

function metadataDe(row) {
  const m = row && row.metadata;
  if (!m) return {};
  if (typeof m === 'string') { try { return JSON.parse(m) || {}; } catch (_) { return {}; } }
  return m;
}

const limpo = (v) => String(v == null ? '' : v).replace(/[^0-9A-Za-z]/g, '');

function nomeBase(n) {
  const chave = limpo(n.chave) || limpo(String(n.id).slice(0, 8));
  const num = limpo(n.numero) || 'sn';
  if (n.tipo === 'nfse') return `nfse/NFSe-${num}-${chave}`;
  const serie = limpo(n.serie) || '0';
  return n.tipo === 'nfe' ? `nfe/NFe-${serie}-${num}-${chave}` : `nfce/NFCe-${serie}-${num}-${chave}`;
}

/** Baixa um XML remoto (https), com tempo-limite e teto de tamanho. null em qualquer falha. */
async function baixarXml(url, { fetchImpl = globalThis.fetch, timeoutMs = TEMPO_LIMITE_MS } = {}) {
  try {
    if (!/^https:\/\//i.test(String(url || '')) || typeof fetchImpl !== 'function') return null;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(url, { signal: ctrl.signal, redirect: 'follow' });
      if (!resp || !resp.ok) return null;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (!buf.length || buf.length > TAMANHO_MAX) return null;
      const txt = buf.toString('utf8').replace(/^﻿/, '');
      return /^\s*</.test(txt) ? txt : null;
    } finally {
      clearTimeout(t);
    }
  } catch (_) {
    return null;
  }
}

async function emLotes(itens, n, fn) {
  let i = 0;
  const trabalhadores = Array.from({ length: Math.min(n, itens.length) }, async () => {
    while (i < itens.length) {
      const k = i++;
      await fn(itens[k], k);
    }
  });
  await Promise.all(trabalhadores);
}

function motivoSemXml(n) {
  if (n.status === 'rejeitada') return MSG_ZIP.rejeitada;
  if (n.status === 'pendente') return MSG_ZIP.pendente;
  return MSG_ZIP.naoGuardado;
}

function textoLeiaMe({ empresa, f, notas, faltando, arquivos, remontados = 0, agora }) {
  const g = emBrasilia(agora);
  // título com o nome da loja; razão social + CNPJ na linha fiscal abaixo
  const nome = String(nomeDaLoja(empresa) || '').trim();
  const razao = String(razaoSocialDaLoja(empresa) || '').trim();
  const doc = empresa.cnpj ? `CNPJ ${formatarDoc(empresa.cnpj)}` : (empresa.cpf ? `CPF ${formatarDoc(empresa.cpf)}` : '');
  const linhas = [
    'Relatório de notas fiscais - XML autorizados',
    nome,
    [razao ? `Razão social: ${razao}` : '', doc].filter(Boolean).join(' · '),
    `Período: ${dataBr(f.de)} a ${dataBr(f.ate)}`,
    `Gerado em: ${g.data} às ${g.hhmm}`,
    '',
    `${notas.length} ${notas.length === 1 ? 'nota' : 'notas'} no filtro: ${arquivos} com XML neste arquivo e ${faltando.length} sem XML`
      + (faltando.length ? ' (lista abaixo).' : '.'),
  ];
  if (remontados) {
    linhas.push('', `PROTOCOLO REMONTADO (${remontados} ${remontados === 1 ? 'nota' : 'notas'})`, '', MSG_ZIP.remontado);
  }
  if (faltando.length) linhas.push('', 'NOTAS SEM XML', '');
  for (const { nota: n, motivo } of faltando) {
    const quando = n.data ? emBrasilia(n.data) : null;
    const num = n.numero ? `nº ${n.numero}` : 'sem número';
    const serie = n.serie ? ` (série ${n.serie})` : '';
    linhas.push(`${ROTULO_TIPO[n.tipo]} ${num}${serie} · ${quando ? `${quando.data} ${quando.hhmm}` : 'sem data'} · ${ROTULO_GRUPO[n.status]}`);
    linhas.push(`  Motivo: ${motivo}`);
  }
  linhas.push('', 'Datas e horas no horário de Brasília.');
  // BOM: o Bloco de Notas antigo lê os acentos certos
  return '﻿' + linhas.join('\r\n') + '\r\n';
}

/**
 * Monta o zip.
 * @returns {Promise<{ buffer: Buffer, arquivos: number, sem_xml: number }>}
 */
async function gerarZip(db, { companyId, notas, filtros: f, empresa, fetchImpl, agora = new Date() }) {
  if (notas.length > LIMITE_ZIP) throw new RelatorioErro(422, 'RELATORIO_GRANDE', MSG.grande);

  const candidatas = notas.filter((n) => n.status === 'autorizada' || n.status === 'cancelada');
  const idsEmissoes = candidatas.filter((n) => n.tipo !== 'nfse').map((n) => n.id);
  const idsNfse = candidatas.filter((n) => n.tipo === 'nfse').map((n) => n.id);
  const [rEm, rNs] = await Promise.all([
    idsEmissoes.length ? db.query(SQL_XML_EMISSOES, [companyId, idsEmissoes]) : { rows: [] },
    idsNfse.length ? db.query(SQL_XML_NFSE, [companyId, idsNfse]) : { rows: [] },
  ]);
  const xmlPorId = new Map();
  for (const row of (rEm.rows || [])) xmlPorId.set(`e:${row.id}`, row);
  for (const row of (rNs.rows || [])) xmlPorId.set(`s:${row.id}`, row);

  // resultado por nota: { xml, cancelamento } | { motivo }
  const resultado = new Map();
  const remotos = [];
  for (const n of notas) {
    if (n.status !== 'autorizada' && n.status !== 'cancelada') {
      resultado.set(n, { motivo: motivoSemXml(n) });
      continue;
    }
    if (n.tipo === 'nfse') {
      const row = xmlPorId.get(`s:${n.id}`);
      if (!row) { resultado.set(n, { motivo: MSG_ZIP.naoGuardado }); continue; }
      const cancelamento = n.status === 'cancelada' && row.cancel_event_xml ? row.cancel_event_xml : null;
      if (row.xml_nfse) {
        const pode = podeServirNota(row);
        resultado.set(n, pode.ok ? { xml: row.xml_nfse, cancelamento } : { motivo: pode.message });
      } else if (row.xml_url) {
        remotos.push({ n, url: row.xml_url, cancelamento });
      } else {
        resultado.set(n, { motivo: MSG_ZIP.naoGuardado });
      }
      continue;
    }
    const row = xmlPorId.get(`e:${n.id}`);
    if (!row) { resultado.set(n, { motivo: MSG_ZIP.naoGuardado }); continue; }
    const meta = metadataDe(row);
    const cancelamento = n.status === 'cancelada' && meta.cancelamento && meta.cancelamento.xml
      ? meta.cancelamento.xml : null;
    if (row.xml_signed) {
      const protXml = meta.prot_xml || (meta.nfe55_venda && meta.nfe55_venda.prot_xml) || null;
      try {
        const proc = montarNfeProc(row.xml_signed, { protXml, protocolo: row.protocolo, dhRecbto: row.authorized_at });
        // protOrigem 'reconstruido': protNFe remontado (verAplic AURA) → avisa no LEIA-ME
        resultado.set(n, { xml: proc.xml, cancelamento, remontado: proc.protOrigem === 'reconstruido' });
        continue;
      } catch (_) {
        if (!row.xml_url) { resultado.set(n, { motivo: MSG_ZIP.incompleto }); continue; }
      }
    }
    if (row.xml_url) remotos.push({ n, url: row.xml_url, cancelamento });
    else resultado.set(n, { motivo: MSG_ZIP.naoGuardado });
  }

  await emLotes(remotos, CONCORRENCIA, async ({ n, url, cancelamento }) => {
    const xml = await baixarXml(url, { fetchImpl });
    resultado.set(n, xml ? { xml, cancelamento } : { motivo: MSG_ZIP.download });
  });

  const arquivos = [];
  const usados = new Set();
  const nomeLivre = (base, sufixo) => {
    let nome = `${base}${sufixo}.xml`;
    for (let i = 2; usados.has(nome); i++) nome = `${base}-${i}${sufixo}.xml`;
    usados.add(nome);
    return nome;
  };
  const faltando = [];
  let comXml = 0;
  let remontados = 0;
  for (const n of notas) {
    const r = resultado.get(n);
    if (r && r.xml) {
      comXml += 1;
      if (r.remontado) remontados += 1;
      const base = nomeBase(n);
      arquivos.push({ nome: nomeLivre(base, ''), conteudo: r.xml });
      if (r.cancelamento) arquivos.push({ nome: nomeLivre(base, '-cancelamento'), conteudo: r.cancelamento });
    } else {
      faltando.push({ nota: n, motivo: (r && r.motivo) || MSG_ZIP.naoGuardado });
    }
  }

  if (!comXml) throw new RelatorioErro(422, 'SEM_XML', MSG_ZIP.semXml);
  // LEIA-ME sempre que alguma nota ficou de fora OU teve o protocolo remontado
  if (faltando.length || remontados) {
    arquivos.push({ nome: 'LEIA-ME.txt', conteudo: textoLeiaMe({ empresa, f, notas, faltando, arquivos: comXml, remontados, agora }) });
  }
  return { buffer: criarZip(arquivos, { data: agora }), arquivos: comXml, sem_xml: faltando.length, remontados };
}

module.exports = {
  gerarZip, baixarXml, nomeBase, textoLeiaMe, LIMITE_ZIP, CONCORRENCIA, TEMPO_LIMITE_MS, MSG_ZIP,
  _sql: { SQL_XML_EMISSOES, SQL_XML_NFSE },
};
