// ============================================================
// AURA — Comprovante em imagem (E4, 29/11/2026)
//
// PNG feito com sharp + fonte OFL dentro do repo (o container pode nao ter fonte nenhuma). Largura 720, altura pelo
// conteudo, fundo branco, menos de 1 MB, ate 30 itens, texto escapado, nome longo quebra linha.
// ============================================================
'use strict';

const fs = require('fs');
const sharp = require('sharp');
const C = require('../src/services/waComprovanteImagem');

const item = (n, nome = `Produto ${n}`) => ({ nome, qtd: 1, unit: 10 + n, total: 10 + n });
const base = (extra = {}) => ({
  loja: 'Lume Moda', quando: '2026-11-30T18:42:00Z', itens: [item(1)], subtotal: 11, desconto: 0, total: 11,
  formas: [{ rotulo: 'Pix', valor: 11 }], ...extra,
});

describe('fonte dentro do repo', () => {
  it('Regular e Bold estaticos existem e a licenca OFL vai junto', () => {
    expect(fs.statSync(C.FONTE_REGULAR).size).toBeGreaterThan(10000);
    expect(fs.statSync(C.FONTE_BOLD).size).toBeGreaterThan(10000);
    const lic = fs.readFileSync(require('path').join(__dirname, '..', 'assets', 'fonts', 'OFL-ZenKakuGothicNew.txt'), 'utf8');
    expect(lic).toMatch(/SIL OPEN FONT LICENSE/);
  });
});

describe('gerar', () => {
  it('PNG de 720 px, fundo branco, menos de 1 MB, altura conforme o conteudo', async () => {
    const r = await C.gerar(base());
    expect(r.buffer.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(r.buffer.length).toBeLessThan(1024 * 1024);
    const meta = await sharp(r.buffer).metadata();
    expect(meta.width).toBe(720);
    expect(meta.height).toBe(r.height);
    const { data, info } = await sharp(r.buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect([data[0], data[1], data[2]]).toEqual([255, 255, 255]);             // canto superior esquerdo
    const ult = (info.width * info.height - 1) * info.channels;
    expect([data[ult], data[ult + 1], data[ult + 2]]).toEqual([255, 255, 255]); // canto inferior direito
    // ha tinta de verdade (o texto saiu: a fonte carregou)
    let escuros = 0;
    for (let i = 0; i < data.length; i += 3) if (data[i] < 120) escuros++;
    expect(escuros).toBeGreaterThan(500);
  });

  it('mais itens, imagem mais alta; ate 30 itens, depois "e mais N itens" (altura nao cresce)', async () => {
    const h = async (n) => (await C.gerar(base({ itens: Array.from({ length: n }, (_, i) => item(i + 1)) }))).height;
    const h1 = await h(1); const h5 = await h(5); const h30 = await h(30);
    expect(h5).toBeGreaterThan(h1);
    expect(h30).toBeGreaterThan(h5);
    const h31 = await h(31); const h80 = await h(80);
    expect(h31).toBeGreaterThan(h30);   // entra a linha "e mais 1 item"
    expect(h80).toBe(h31);              // 50 itens a mais nao mudam nada: so a mesma linha
    const r = await C.gerar(base({ itens: Array.from({ length: 80 }, (_, i) => item(i + 1)) }));
    expect(r.buffer.length).toBeLessThan(1024 * 1024);
  });

  it('nome longo quebra linha em vez de cortar ou estourar a largura', async () => {
    const curto = await C.gerar(base());
    const longo = await C.gerar(base({ itens: [item(1, 'Vestido midi de linho com botões frontais e faixa removível na cintura, estampa floral exclusiva da coleção de verão')] }));
    expect(longo.height).toBeGreaterThan(curto.height + 30);
    expect(longo.width).toBe(720);
    // palavra sem espaco que nao cabe tambem quebra
    const semEspaco = await C.gerar(base({ itens: [item(1, 'X'.repeat(200))] }));
    expect(semEspaco.height).toBeGreaterThan(curto.height + 30);
    expect((await sharp(semEspaco.buffer).metadata()).width).toBe(720);
  });

  it('texto com & < > aspas nao quebra a marcacao nem lanca', async () => {
    expect(C.esc(`<b>"A" & 'B'</b>`)).toBe('&lt;b&gt;&quot;A&quot; &amp; &apos;B&apos;&lt;/b&gt;');
    const r = await C.gerar(base({ loja: 'Lume & Filhas <Moda>', itens: [item(1, 'Cinto <couro> & "fivela" \'ouro\'')] }));
    expect(r.buffer.length).toBeGreaterThan(1000);
  });

  it('com desconto, troca e devolvidos, varias formas: gera sem lancar', async () => {
    const r = await C.gerar(base({
      troca: true, subtotal: 120, desconto: 20, total: 100,
      itens: [{ nome: 'Blusa', detalhe: 'Azul · M', qtd: 2, unit: 60, total: 100, desconto: 20 }],
      devolvidos: [{ nome: 'Calça', qtd: 1, valor: 80 }],
      formas: [{ rotulo: 'Pix', valor: 40 }, { rotulo: 'Crediário', valor: 60 }],
    }));
    expect(r.height).toBeGreaterThan(400);
  });

  it('sem formas de pagamento (papel com QR de venda no crediario): o bloco some', async () => {
    const com = await C.gerar(base());
    const sem = await C.gerar(base({ formas: [] }));
    expect(sem.height).toBeLessThan(com.height);
  });
});
