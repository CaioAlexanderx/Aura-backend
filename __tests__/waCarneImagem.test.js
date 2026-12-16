// ============================================================
// AURA — Carne em imagem (E6): parcela vencida leva "venceu" em ambar escuro (nunca vermelho), parcela em dia nao;
// ate 24 linhas; rodape com a nota de multa e juros.
// ============================================================
'use strict';

const sharp = require('sharp');
const carne = require('../src/services/waCarneImagem');

const QUANDO = new Date('2026-11-29T15:00:00Z'); // 29/11 em Sao Paulo
const P = (n, venc) => ({ numero: n, total: 3, vencimento: venc, valor: 100 });

async function contar(buffer) {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let ambar = 0; let vermelho = 0;
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
    if (r > 140 && r < 215 && g > 55 && g < 120 && b < 60) ambar += 1;
    if (r > 190 && g < 70 && b < 70) vermelho += 1;
  }
  return { ambar, vermelho, altura: info.height };
}

describe('carne em imagem', () => {
  it('parcela vencida (antes de hoje em Sao Paulo) ganha "venceu" ambar; sem vermelho', async () => {
    const venc = await carne.gerar({ loja: 'Lume Moda', quando: QUANDO, parcelas: [P(1, '2026-11-28'), P(2, '2026-12-28')] });
    const c = await contar(venc.buffer);
    expect(c.ambar).toBeGreaterThan(40);
    expect(c.vermelho).toBe(0);
  });

  it('vence hoje e parcelas futuras NAO levam o aviso', async () => {
    const dia = await carne.gerar({ loja: 'Lume Moda', quando: QUANDO, parcelas: [P(1, '2026-11-29'), P(2, '2026-12-28')] });
    expect((await contar(dia.buffer)).ambar).toBe(0);
  });

  it('o aviso acompanha cada parcela vencida (mais vencidas, mais ambar)', async () => {
    const uma = await carne.gerar({ loja: 'L', quando: QUANDO, parcelas: [P(1, '2026-11-01'), P(2, '2026-12-28'), P(3, '2027-01-28')] });
    const tres = await carne.gerar({ loja: 'L', quando: QUANDO, parcelas: [P(1, '2026-09-01'), P(2, '2026-10-01'), P(3, '2026-11-01')] });
    expect((await contar(tres.buffer)).ambar).toBeGreaterThan((await contar(uma.buffer)).ambar * 2);
  });

  it('30 parcelas: 24 linhas e a imagem continua com 720 px de largura', async () => {
    const lista = Array.from({ length: 30 }, (_, i) => ({ numero: i + 1, total: 30, vencimento: '2027-01-10', valor: 50 }));
    const img = await carne.gerar({ loja: 'L', quando: QUANDO, parcelas: lista });
    expect(img.width).toBe(720);
    expect(carne.MAX_LINHAS).toBe(24);
  });
});
