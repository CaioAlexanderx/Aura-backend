// ============================================================
// AURA. — Nenhuma soma de receita conta o vale-presente vendido (22/12/2026)
//
// O dinheiro do vale entra no Financeiro como lançamento de entrada, mas não é
// receita (parecer fiscal, condições 4 e 6): vira receita quando o vale é
// usado. Quem escrever uma soma nova de type='income' usa SEM_VALE
// (utils/valePresenteTexto.js) ou entra na lista abaixo, com o motivo.
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
const arquivos = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
  const p = path.join(dir, d.name);
  return d.isDirectory() ? arquivos(p) : d.name.endsWith('.js') ? [p] : [];
});

// O vale nasce sempre 'confirmed': soma só de pendentes ("a receber") não o alcança.
const SEM_FILTRO_COM_MOTIVO = {
  'routes/aiInsights.js': 1, // contas a receber vencidas (pending)
  'routes/dre.js': 1, // a receber (pending)
  'services/aiContext.js': 1, // a receber (pending)
  'services/relatorioBlocos.js': 2, // contas dos próximos 7 dias (pending)
  'services/resultadoDoPeriodo.js': 2, // só a categoria "Troca - Venda"
  'services/caixaService.js': 2, // sinal de pedido e venda de outra data, cada um pela sua chave
};
// Dinheiro da própria Aura, da federação e do consultório: não vendem vale.
const FORA = /(karate|dental)/i;

test('toda soma de entradas tira o vale vendido, ou diz por que não precisa', () => {
  const achados = {};
  for (const p of arquivos(SRC)) {
    const nome = path.relative(SRC, p).replace(/\\/g, '/');
    if (FORA.test(nome)) continue;
    const s = fs.readFileSync(p, 'utf8');
    for (const m of s.matchAll(/type\s*=\s*'income'/g)) {
      const linha = s.slice(s.lastIndexOf('\n', m.index) + 1, m.index).trim();
      if (linha.startsWith('//') || linha.startsWith('*')) continue;
      const perto = s.slice(Math.max(0, m.index - 250), m.index + 350);
      if (/SEM_VALE|semValePresente|pdv-vale-presente|INSERT INTO/.test(perto)) continue;
      achados[nome] = (achados[nome] || 0) + 1;
    }
  }
  expect(achados).toEqual(SEM_FILTRO_COM_MOTIVO);
});

test('o filtro tira o vale e guarda o resto, inclusive o lançamento sem chave', () => {
  const { semValePresente, SEM_VALE, eValePresenteVendido, chaveDoLancamento } = require('../src/utils/valePresenteTexto');
  expect(SEM_VALE).toBe(semValePresente());
  expect(semValePresente('t')).toBe("(t.idempotency_key IS NULL OR t.idempotency_key NOT LIKE 'pdv-vale-presente-%')");
  expect(eValePresenteVendido({ idempotency_key: chaveDoLancamento('x') })).toBe(true);
  expect(eValePresenteVendido({ idempotency_key: 'pdv-sale-x' })).toBe(false);
  expect(eValePresenteVendido({})).toBe(false);
});
