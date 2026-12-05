// ============================================================
// AURA. — Cupom: modulo comum servidor x aparelho (ap-24b, 05/12/2026)
//
// src/shared/cupom/receiptHtml.js e o mesmo arquivo que o app instalado
// copia para imprimir a venda offline. Os .html em fixtures/cupom/ foram
// gerados pelo receiptHTML de routes/print.js ANTES da extracao: este teste
// garante que o modulo comum (e a rota, que agora usa ele) sai identico,
// byte a byte. O app roda os mesmos arquivos contra a copia dele.
//
// Para regenerar depois de mudar o cupom de proposito:
//   ATUALIZAR_CUPOM=1 npx jest __tests__/cupom.moduloComum.test.js
// e leve casos.json e os .html novos ao aura-app (lib/cupom/fixtures).
// ============================================================
const fs = require('fs');
const path = require('path');
const { criarCupom } = require('../src/shared/cupom/receiptHtml');
const { qrInlineSvg } = require('../src/utils/qrInline');
const { nomeDaLoja } = require('../src/utils/nomeDaLoja');
const { autoPrintScript } = require('../src/utils/autoPrintScript');

const DIR = path.join(__dirname, 'fixtures', 'cupom');
const casos = require('./fixtures/cupom/casos.json');
const cupom = criarCupom({ qrSvg: qrInlineSvg, nomeDaLoja, autoPrintScript });

describe('cupom: modulo comum igual ao de antes, byte a byte', () => {
  for (const [nome, dados] of Object.entries(casos)) {
    test(nome, () => {
      const html = cupom.receiptHTML(JSON.parse(JSON.stringify(dados)));
      const arq = path.join(DIR, `${nome}.html`);
      if (process.env.ATUALIZAR_CUPOM === '1') fs.writeFileSync(arq, html);
      expect(html).toBe(fs.readFileSync(arq, 'utf8'));
    });
  }
});

describe('cupom: modulo comum nao depende do servidor', () => {
  test('o arquivo nao usa require (vai copiado para o app)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'shared', 'cupom', 'receiptHtml.js'), 'utf8');
    expect(src).not.toMatch(/\brequire\s*\(/);
    expect(src).not.toMatch(/\bprocess\.env\b/);
  });

  test('sem as dependencias, falha cedo e com motivo', () => {
    expect(() => criarCupom({})).toThrow(/qrSvg, nomeDaLoja e autoPrintScript/);
  });

  test('a rota /print usa o modulo comum (mesmo HTML para o mesmo dado)', () => {
    const print = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'print.js'), 'utf8');
    expect(print).toMatch(/require\('\.\.\/shared\/cupom\/receiptHtml'\)/);
    expect(print).not.toMatch(/^function receiptHTML\(/m);
  });
});
