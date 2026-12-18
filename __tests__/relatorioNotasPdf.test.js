// ============================================================
// AURA. — Relatório de notas fiscais: o PDF (18/12/2026)
// Sai sempre: com logo, sem logo, logo que não baixa, lista vazia, nomes
// longos e muitas páginas. Dados fictícios.
// ============================================================
'use strict';

const rel = require('../src/services/relatorioNotas');
const { gerarPdf, carregarLogo, nomeDoPeriodo, iniciais, enderecoDe } = require('../src/services/relatorioNotasPdf');

const EMPRESA = {
  legal_name: 'LOJA FICTÍCIA DE TESTES LTDA', trade_name: 'Loja Fictícia', cnpj: '11222333000181',
  inscricao_estadual: '111.222.333.444', inscricao_municipal: '1.234.567-8',
  address_street: 'Rua das Acácias', address_number: '100', address_district: 'Centro',
  address_city: 'São Paulo', address_state: 'SP', address_zip: '01001000',
};
const F = rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31' });
const AGORA = new Date('2026-12-18T17:30:00Z');

// PNG 1x1 válido
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function notas(qtd) {
  const tipos = ['nfce', 'nfe', 'nfse'];
  const status = ['autorizada', 'autorizada', 'cancelada', 'rejeitada', 'pendente'];
  return Array.from({ length: qtd }, (_, i) => ({
    id: `id-${i}`, tipo: tipos[i % 3], numero: String(1000 + i), serie: '1',
    chave: i % 5 === 4 ? null : '3'.repeat(tipos[i % 3] === 'nfse' ? 50 : 44),
    codigo_verificacao: i % 5 === 4 ? 'ABC123' : null,
    status: status[i % 5], status_original: status[i % 5],
    data: new Date(Date.UTC(2026, 11, 1 + (i % 28), 13, i % 60)),
    destinatario_nome: i % 2 ? 'Nome Muito Comprido de Um Cliente Fictício Para Testar o Corte & <Reticências> "Ltda"' : '',
    destinatario_doc: i % 2 ? '11222333000181' : '',
    valor: 10 + i, iss: tipos[i % 3] === 'nfse' ? 0.5 : null, iss_retido: tipos[i % 3] === 'nfse' ? i % 2 === 0 : null,
    tem_xml_guardado: true, tem_protocolo: true, tem_xml_url: false,
  }));
}

const ehPdf = (buf) => Buffer.isBuffer(buf) && buf.slice(0, 5).toString() === '%PDF-';
const paginas = (buf) => (buf.toString('latin1').match(/\/Type \/Page\b/g) || []).length;

describe('gerarPdf', () => {
  test('com logo: Buffer que começa com %PDF', async () => {
    const lista = notas(30);
    const buf = await gerarPdf({ empresa: EMPRESA, filtros: F, notas: lista, resumo: rel.resumir(lista, F), logo: PNG, agora: AGORA });
    expect(ehPdf(buf)).toBe(true);
  });

  test('sem logo (loja sem logo_url): sai com as iniciais', async () => {
    const lista = notas(5);
    const buf = await gerarPdf({ empresa: { ...EMPRESA, logo_url: null }, filtros: F, notas: lista, resumo: rel.resumir(lista, F), logo: null, agora: AGORA });
    expect(ehPdf(buf)).toBe(true);
  });

  test('logo corrompida não derruba o PDF', async () => {
    const lista = notas(3);
    const buf = await gerarPdf({ empresa: EMPRESA, filtros: F, notas: lista, resumo: rel.resumir(lista, F), logo: Buffer.from('não é imagem'), agora: AGORA });
    expect(ehPdf(buf)).toBe(true);
  });

  test('lista vazia (período sem notas): uma página, sem tabelas', async () => {
    const buf = await gerarPdf({ empresa: EMPRESA, filtros: F, notas: [], resumo: rel.resumir([], F), logo: null, agora: AGORA, compress: false });
    expect(ehPdf(buf)).toBe(true);
    expect(paginas(buf)).toBe(1);
  });

  test('muitas notas: várias páginas (cabeçalho da tabela repetido) e rodapé em todas', async () => {
    const lista = notas(400);
    const buf = await gerarPdf({ empresa: EMPRESA, filtros: F, notas: lista, resumo: rel.resumir(lista, F), logo: null, agora: AGORA, compress: false });
    expect(ehPdf(buf)).toBe(true);
    expect(paginas(buf)).toBeGreaterThan(5);
  });

  test('assinatura da Aura no cabeçalho e no rodapé de toda página, com link para o site', async () => {
    const lista = notas(400);
    const buf = await gerarPdf({ empresa: EMPRESA, filtros: F, notas: lista, resumo: rel.resumir(lista, F), logo: null, agora: AGORA, compress: false });
    const n = paginas(buf);
    const bruto = buf.toString('latin1');
    const links = (bruto.match(/https:\/\/www\.getaura\.com\.br/g) || []).length;
    // cabeçalho (1) + rodapé de cada página (n)
    expect(links).toBe(n + 1);
  });

  test('empresa só com CPF, sem endereço e sem inscrições', async () => {
    const lista = notas(2);
    const buf = await gerarPdf({
      empresa: { legal_name: 'Fulana Fictícia', cpf: '12345678909' }, filtros: F, notas: lista, resumo: rel.resumir(lista, F), agora: AGORA,
    });
    expect(ehPdf(buf)).toBe(true);
  });

  test('só NFS-e e só autorizadas', async () => {
    const f = rel.lerFiltros({ de: '2025-12-20', ate: '2026-01-10', tipos: 'nfse', status: 'autorizada' });
    const lista = notas(30).filter((n) => n.tipo === 'nfse' && n.status === 'autorizada')
      .map((n, i) => ({ ...n, data: new Date(Date.UTC(i % 2 ? 2025 : 2026, i % 2 ? 11 : 0, 5, 12)) }));
    const buf = await gerarPdf({ empresa: EMPRESA, filtros: f, notas: lista, resumo: rel.resumir(lista, f), agora: AGORA });
    expect(ehPdf(buf)).toBe(true);
  });
});

describe('carregarLogo', () => {
  test('sem url, http ou protocolo estranho: null sem buscar', async () => {
    const fetchImpl = jest.fn();
    expect(await carregarLogo(null, { fetchImpl })).toBeNull();
    expect(await carregarLogo('http://exemplo.invalid/logo.png', { fetchImpl })).toBeNull();
    expect(await carregarLogo('file:///etc/passwd', { fetchImpl })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('download que falha ou responde erro: null', async () => {
    expect(await carregarLogo('https://exemplo.invalid/a.png', { fetchImpl: jest.fn().mockRejectedValue(new Error('caiu')) })).toBeNull();
    expect(await carregarLogo('https://exemplo.invalid/a.png', { fetchImpl: jest.fn().mockResolvedValue({ ok: false }) })).toBeNull();
  });

  test('download que não responde: desiste no tempo-limite', async () => {
    const fetchImpl = jest.fn((url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('abortado')));
    }));
    const inicio = Date.now();
    expect(await carregarLogo('https://exemplo.invalid/a.png', { fetchImpl, timeoutMs: 50 })).toBeNull();
    expect(Date.now() - inicio).toBeLessThan(2000);
  });

  test('PNG baixado volta como imagem que o pdfkit lê', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => PNG });
    const logo = await carregarLogo('https://exemplo.invalid/a.png', { fetchImpl });
    expect(Buffer.isBuffer(logo)).toBe(true);
    expect(logo.slice(1, 4).toString()).toBe('PNG');
  });

  test('data:image em base64 também serve', async () => {
    const logo = await carregarLogo(`data:image/png;base64,${PNG.toString('base64')}`);
    expect(Buffer.isBuffer(logo)).toBe(true);
  });

  test('bytes que não são imagem: null', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => Buffer.from('<html>oi</html>') });
    expect(await carregarLogo('https://exemplo.invalid/a.png', { fetchImpl })).toBeNull();
  });
});

describe('peças do cabeçalho', () => {
  test('nome do período', () => {
    expect(nomeDoPeriodo('2026-12-01', '2026-12-31')).toBe('Dezembro de 2026');
    expect(nomeDoPeriodo('2026-12-18', '2026-12-18')).toBe('18 de dezembro de 2026');
    expect(nomeDoPeriodo('2026-10-01', '2026-12-31')).toBe('Outubro a dezembro de 2026');
    expect(nomeDoPeriodo('2025-12-01', '2026-01-31')).toBe('Dezembro de 2025 a janeiro de 2026');
  });
  test('iniciais pulam "de", "ltda"', () => {
    expect(iniciais('Loja de Exemplo LTDA')).toBe('LE');
    expect(iniciais('')).toBe('A');
  });
  test('endereço montado, com o texto livre de reserva', () => {
    expect(enderecoDe(EMPRESA)).toBe('Rua das Acácias, 100 · Centro · São Paulo/SP · CEP 01001-000');
    expect(enderecoDe({ address: 'Rua Fictícia, 1' })).toBe('Rua Fictícia, 1');
  });
});

