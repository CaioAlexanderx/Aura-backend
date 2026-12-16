// ============================================================
// AURA. — App da Aura no ChatGPT: regras puras (sem banco)
// Máscara de dado pessoal, hosts do redirect, período e limite por minuto.
// ============================================================
'use strict';

const { mascararDocumento, mascararTelefone, mascararEmail } = require('../src/services/mcp/mascara');
const { clienteDoRedirect } = require('../src/services/mcp/oauth');
const { lerPeriodo, reais } = require('../src/services/mcp/ferramentas');
const { dentroDoLimite, zerarLimites } = require('../src/services/mcp/servidor');

describe('máscara', () => {
  test('CPF e CNPJ mostram só o meio', () => {
    expect(mascararDocumento('123.456.789-09')).toBe('***.456.789-**');
    expect(mascararDocumento('11222333000181')).toBe('**.222.333/0001-**');
    expect(mascararDocumento('MG-12.345')).toBe('***');
    expect(mascararDocumento('')).toBeNull();
  });
  test('telefone só com os 4 últimos; e-mail com a primeira letra', () => {
    expect(mascararTelefone('(11) 98888-7766')).toBe('****-7766');
    expect(mascararTelefone('12')).toBe('****');
    expect(mascararTelefone(null)).toBeNull();
    expect(mascararEmail('maria@example.test')).toBe('m***@example.test');
    expect(mascararEmail('sem-arroba')).toBe('***');
  });
});

describe('hosts do redirect', () => {
  test('lista fechada, só https, nome pelo host', () => {
    expect(clienteDoRedirect('https://chatgpt.com/connector_platform_oauth_redirect')).toBe('ChatGPT');
    expect(clienteDoRedirect('https://chat.openai.com/aip/x/oauth/callback')).toBe('ChatGPT');
    expect(clienteDoRedirect('https://platform.openai.com/cb')).toBe('ChatGPT');
    expect(clienteDoRedirect('https://claude.ai/api/mcp/auth_callback')).toBe('Claude');
    expect(clienteDoRedirect('http://chatgpt.com/cb')).toBeNull();
    expect(clienteDoRedirect('https://evil.chatgpt.com.example/cb')).toBeNull();
    expect(clienteDoRedirect('https://x.chatgpt.com/cb')).toBeNull();
    expect(clienteDoRedirect('https://user:pw@chatgpt.com/cb')).toBeNull();
    expect(clienteDoRedirect('nao e url')).toBeNull();
  });
});

describe('período', () => {
  const agora = Date.parse('2026-12-07T15:00:00Z');
  test('padrão: últimos 30 dias até hoje (Brasília)', () => {
    expect(lerPeriodo({}, agora)).toMatchObject({ de: '2026-11-08', ate: '2026-12-07', dias: 30 });
  });
  test('recusas em português', () => {
    expect(() => lerPeriodo({ de: '07/12/2026' }, agora)).toThrow(/AAAA-MM-DD/);
    expect(() => lerPeriodo({ ate: '2026-12-08' }, agora)).toThrow(/depois de hoje/);
    expect(() => lerPeriodo({ de: '2026-12-05', ate: '2026-12-01' }, agora)).toThrow(/inicial vem depois/);
    expect(() => lerPeriodo({ de: '2025-01-01', ate: '2026-12-01' }, agora)).toThrow(/366 dias/);
  });
  test('reais sem ICU', () => {
    expect(reais(1234567.891)).toBe('R$ 1.234.567,89');
    expect(reais(-5)).toBe('-R$ 5,00');
  });
});

describe('limite por conexão', () => {
  test('60 por minuto, a 61ª espera', () => {
    zerarLimites();
    const t0 = 1_000_000;
    for (let i = 0; i < 60; i += 1) expect(dentroDoLimite('cx', t0 + i).ok).toBe(true);
    const r = dentroDoLimite('cx', t0 + 100);
    expect(r.ok).toBe(false);
    expect(r.esperarS).toBeGreaterThan(0);
    expect(dentroDoLimite('outra', t0 + 100).ok).toBe(true);
    // passado o minuto, libera
    expect(dentroDoLimite('cx', t0 + 60001).ok).toBe(true);
  });
});
