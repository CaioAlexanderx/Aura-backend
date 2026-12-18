// ============================================================
// AURA. — Relatório de notas fiscais (18/12/2026)
// Mounted at: /companies/:id/notas/relatorio
//
//   GET /resumo?de&ate&tipos&status  → { periodo, total, por_tipo, por_status, sem_xml, limite_pdf }
//   GET /?de&ate&tipos&status&formato=pdf|xml
//       pdf → application/pdf, relatorio-notas-<de>_a_<ate>.pdf
//       xml → application/zip, relatorio-notas-<de>_a_<ate>-xml.zip
//             (o XML autorizado de cada nota + LEIA-ME.txt das que não têm)
//
// Acesso: requireAuth + requireCompanyAccess no mount de /companies/:id
// (private.js), como a lista de Notas (/nfce, /nfse). Só notas da empresa
// da rota (multi-CNPJ: cada loja vê as próprias). Gate do módulo Notas
// fiscais ("nfe") lido do BANCO. GET nunca grava. Regras e status em
// services/relatorioNotas.js.
// ============================================================
'use strict';

const express = require('express');
const router = express.Router({ mergeParams: true });
const db = require('../config/database');
const rel = require('../services/relatorioNotas');
const { gerarPdf, carregarLogo } = require('../services/relatorioNotasPdf');
const { gerarZip, LIMITE_ZIP } = require('../services/relatorioNotasZip');

const MSG_FALHA = 'Não foi possível gerar o relatório agora. Tente de novo em instantes.';

function responderErro(res, err, onde) {
  if (err instanceof rel.RelatorioErro) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  if (err && typeof db.isTransientConnError === 'function' && db.isTransientConnError(err)) {
    return res.status(503).json({ error: 'Instabilidade momentânea de conexão. Tente novamente.', code: 'DB_CONN_TRANSIENT' });
  }
  console.error(`[relatorioNotas ${onde}]`, err && err.message);
  return res.status(500).json({ error: MSG_FALHA, code: 'RELATORIO_FALHOU' });
}

router.get('/resumo', async (req, res) => {
  try {
    const filtros = rel.lerFiltros(req.query);
    await rel.carregarEmpresa(db, req.params.id);
    const notas = await rel.buscarNotas(db, req.params.id, filtros);
    res.set('Cache-Control', 'no-store');
    return res.json(rel.resumir(notas, filtros));
  } catch (err) {
    return responderErro(res, err, 'resumo');
  }
});

router.get('/', async (req, res) => {
  try {
    const filtros = rel.lerFiltros(req.query, { exigirFormato: true });
    const empresa = await rel.carregarEmpresa(db, req.params.id);
    // cada formato lê só até o próprio teto (PDF 5.000, ZIP 3.000): acima
    // dele, 422 RELATORIO_GRANDE com a mesma mensagem, sem montar nada
    const limite = filtros.formato === 'xml' ? LIMITE_ZIP : rel.LIMITE_PDF;
    const notas = await rel.buscarNotas(db, req.params.id, filtros, { limite });
    res.set('Cache-Control', 'no-store');

    if (filtros.formato === 'xml') {
      const zip = await gerarZip(db, { companyId: req.params.id, notas, filtros, empresa });
      res.set('Content-Type', 'application/zip');
      res.set('Content-Disposition', `attachment; filename="${rel.nomeDoArquivo(filtros, '-xml.zip')}"`);
      return res.send(zip.buffer);
    }

    const resumo = rel.resumir(notas, filtros);
    const logo = await carregarLogo(empresa.logo_url);
    const pdf = await gerarPdf({ empresa, filtros, notas, resumo, logo });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="${rel.nomeDoArquivo(filtros, '.pdf')}"`);
    return res.send(pdf);
  } catch (err) {
    return responderErro(res, err, 'arquivo');
  }
});

module.exports = router;
