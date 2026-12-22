// ============================================================
// Crédito da Aura no pé dos impressos da nota de serviço (22/12/2026).
// Uma linha fora da borda, na margem de baixo, 5,5 pt cinza; o quadro do
// v2.1 sobe só a faixa do rodapé, tirada das Informações complementares.
// Chave no código nasce ligada; rodapeAura:false desliga.
// ============================================================
'use strict';

const { gerarDanfsePdf } = require('../../src/services/nfseNacional/danfseLocal');
const { ALT_RODAPE_AURA } = require('../../src/services/nfseNacional/danfseV21');
const { RODAPE_AURA, RODAPE_AURA_LIGADO, rodapeAuraLigado } = require('../../src/services/nfseNacional/rodapeAura');
const { textoDoPdf } = require('../helpers/textoDoPdf');
const fx = require('../fixtures/nfseDanfseV21');
const fx101 = require('../fixtures/nfseDanfseLocal');

const CM = 72 / 2.54;
const A4_H = 841.89;
const MARGEM = 0.2 * CM;
const TEXTO = 'Nota emitida pela Aura · www.getaura.com.br';

// retângulos "x y w h re" do conteúdo da página (sem compressão)
function retangulos(pdf) {
  const s = pdf.toString('latin1');
  return [...s.matchAll(/([\d.-]+) ([\d.-]+) ([\d.-]+) ([\d.-]+) re/g)].map((m) => m.slice(1, 5).map(Number));
}
const paginas = (pdf) => (pdf.toString('latin1').match(/\/Type \/Page\b/g) || []).length;
// a borda é o único retângulo com a largura da folha menos as margens e o topo na margem
function borda(pdf) {
  const larg = 595.28 - 2 * MARGEM;
  return retangulos(pdf).filter(([x, , w]) => Math.abs(x - MARGEM) < 0.01 && Math.abs(w - larg) < 0.01)
    .sort((a, b) => Math.abs(b[3]) - Math.abs(a[3]))[0];
}

describe('chave', () => {
  test('nasce ligada; a opção da chamada vence', () => {
    expect(RODAPE_AURA_LIGADO).toBe(true);
    expect(rodapeAuraLigado(undefined)).toBe(true);
    expect(rodapeAuraLigado(false)).toBe(false);
    expect(RODAPE_AURA.texto).toBe(TEXTO);
    expect(RODAPE_AURA.tamanho).toBeGreaterThanOrEqual(5);
    expect(RODAPE_AURA.tamanho).toBeLessThanOrEqual(6);
  });
});

describe('DANFSe v2.1 (nota do 1.02)', () => {
  test('sai a linha, uma página só; desligada, não sai', async () => {
    const com = await gerarDanfsePdf(fx.nfseXml(), { compress: false });
    const sem = await gerarDanfsePdf(fx.nfseXml(), { compress: false, rodapeAura: false });
    expect(textoDoPdf(com)).toContain(TEXTO);
    expect(textoDoPdf(sem)).not.toContain(TEXTO);
    expect(paginas(com)).toBe(1);
    expect(paginas(sem)).toBe(1);
  });

  test('a borda sobe só a faixa do rodapé; nada mais do quadro muda de lugar', async () => {
    const com = await gerarDanfsePdf(fx.nfseXml(), { compress: false });
    const sem = await gerarDanfsePdf(fx.nfseXml(), { compress: false, rodapeAura: false });
    const bCom = borda(com);
    const bSem = borda(sem);
    expect(Math.abs(bSem[3]) - Math.abs(bCom[3])).toBeCloseTo(ALT_RODAPE_AURA, 2);
    // os outros retângulos (células, faixas cinza) ficam iguais, menos a borda
    const chave = (r) => r.map((n) => n.toFixed(2)).join(' ');
    const resto = (pdf, b) => retangulos(pdf).filter((r) => chave(r) !== chave(b)).map(chave).sort();
    expect(resto(com, bCom)).toEqual(resto(sem, bSem));
  });

  test('a linha fica fora da borda, na margem de baixo', async () => {
    const pdf = await gerarDanfsePdf(fx.nfseXml(), { compress: false });
    // o PDFKit desenha de cima para baixo (matriz invertida no início da página)
    const b = borda(pdf);
    const yFim = A4_H - MARGEM - ALT_RODAPE_AURA;
    expect(b[1] + b[3]).toBeCloseTo(yFim, 2);
    // a fonte de 5,5 pt só aparece com o crédito
    const sem = await gerarDanfsePdf(fx.nfseXml(), { compress: false, rodapeAura: false });
    expect(pdf.toString('latin1')).toMatch(/ 5\.5 Tf/);
    expect(sem.toString('latin1')).not.toMatch(/ 5\.5 Tf/);
  });
});

describe('impresso da nota do 1.01', () => {
  test('ganha a linha abaixo do rodapé de sempre, sem página a mais', async () => {
    const com = await gerarDanfsePdf(fx101.nfseXml(), { compress: false });
    const sem = await gerarDanfsePdf(fx101.nfseXml(), { compress: false, rodapeAura: false });
    const t = textoDoPdf(com);
    expect(t).toContain(TEXTO);
    expect(t).toContain('Gerado pela Aura a partir do XML autorizado');
    expect(textoDoPdf(sem)).not.toContain(TEXTO);
    expect(paginas(com)).toBe(paginas(sem));
  });
});

describe('logomarca oficial da NFS-e no cabeçalho do v2.1 (2.4.3)', () => {
  const fs = require('fs');
  const path = require('path');
  const arq = path.join(__dirname, '../../src/services/nfseNacional/assets/logo-nfse-horizontal.png');

  test('o arquivo oficial está no repositório e é PNG', () => {
    const b = fs.readFileSync(arq);
    expect(b.subarray(1, 4).toString('latin1')).toBe('PNG');
    expect(b.readUInt32BE(16)).toBe(960);
    expect(b.readUInt32BE(20)).toBe(195);
  });

  test('o cabeçalho leva a imagem no lugar do texto "NFS-e"', async () => {
    const pdf = await gerarDanfsePdf(fx.nfseXml(), { compress: false });
    expect(pdf.toString('latin1')).toMatch(/\/Subtype \/Image/);
    expect(textoDoPdf(pdf).split('\n').map((l) => l.trim())).not.toContain('NFS-e');
  });
});
