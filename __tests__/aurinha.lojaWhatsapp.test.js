// ============================================================
// AURA — Aurinha nas conversas de WhatsApp das LOJAS (10/12/2026)
//
// Cobertura (banco fake por marcador, modelo mockado):
//  (1) piloto por loja: AURINHA_LOJAS_LIBERADAS libera só as lojas da
//      lista (uuid), sem ligar a trava geral.
//  (2) tenantDaLoja: só atende com o interruptor da loja ligado E a loja
//      liberada; senão a conversa nasce "precisa de você", como antes.
//  (3) responderNoHub: conversa de loja usa a persona da loja (nunca o
//      suporte da Aura nem o texto fixo do Caio); falha = conversa vai
//      para a lojista, sem texto.
//  (4) responderLoja: prompt de WhatsApp, histórico do hub, resposta
//      do JSON; escalar marca precisa_humano.
//  (5) prompt: canal WhatsApp troca o texto; o padrão segue Instagram.
// ============================================================
'use strict';

jest.mock('../src/config/database');
jest.mock('../src/services/claudeClient', () => ({ callClaude: jest.fn() }));
jest.mock('../src/services/appNotifications', () => ({ notifyCompany: jest.fn() }));

const db = require('../src/config/database');
const { callClaude } = require('../src/services/claudeClient');
const aurinhaLiberada = require('../src/services/aurinhaLiberada');
const hubWhatsapp = require('../src/services/hubWhatsapp');
const aurinhaAgent = require('../src/services/aurinhaAgent');
const { buildSystemPrompt } = require('../src/services/aurinhaPrompt');

const AURA = '11111111-1111-4111-8111-111111111111';
const LOJA = '22222222-2222-4222-8222-222222222222';
const OUTRA = '33333333-3333-4333-8333-333333333333';

function banco({ settings = null, sandbox = false, historico = [], extra = null } = {}) {
  const escritas = [];
  db.query.mockImplementation(async (sql, params = []) => {
    const s = String(sql);
    if (extra) { const r = extra(s, params); if (r) return r; }
    if (s.includes('-- hubwa:loja-settings')) return { rows: settings ? [settings] : [] };
    if (s.includes('SELECT is_sandbox FROM companies')) return { rows: [{ is_sandbox: sandbox }] };
    if (s.includes('FROM hub_agent_settings WHERE company_id')) return { rows: settings ? [settings] : [] };
    if (s.includes('-- suporte:historico')) return { rows: historico.slice().reverse() };
    if (s.includes('FROM companies WHERE id')) return { rows: [{ trade_name: 'Loja Teste' }] };
    if (s.includes('FROM digital_channel_config')) return { rows: [] };
    escritas.push({ s, params });
    return { rows: [] };
  });
  return escritas;
}

beforeEach(() => {
  delete process.env.AURINHA_WA_LIBERADA;
  delete process.env.AURINHA_LOJAS_LIBERADAS;
  process.env.AURA_COMPANY_ID = AURA;
  db.query.mockReset();
  callClaude.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => { console.error.mockRestore(); });

describe('(1) piloto por loja', () => {
  test('lista libera só as lojas dela; id que não é uuid é ignorado', async () => {
    banco();
    process.env.AURINHA_LOJAS_LIBERADAS = ` ${LOJA.toUpperCase()} , nao-e-uuid,`;
    expect(aurinhaLiberada.lojasDoPiloto()).toEqual([LOJA]);
    expect(await aurinhaLiberada.permitida(LOJA)).toBe(true);
    expect(await aurinhaLiberada.permitida(OUTRA)).toBe(false);
    expect(aurinhaLiberada.ligada()).toBe(false);
  });
  test('lista vazia: ninguém além da Aura e do sandbox', async () => {
    banco();
    expect(await aurinhaLiberada.permitida(LOJA)).toBe(false);
    expect(await aurinhaLiberada.permitida(AURA)).toBe(true);
  });
});

describe('(2) tenantDaLoja', () => {
  test('interruptor da loja desligado: precisa de você, sem Aurinha', async () => {
    banco({ settings: { enabled: false, plantao: null } });
    process.env.AURINHA_LOJAS_LIBERADAS = LOJA;
    const t = await hubWhatsapp.tenantDaLoja(LOJA);
    expect(t).toMatchObject({ aurinha: false, statusAberto: 'precisa_humano', enabled: false });
  });
  test('interruptor ligado mas loja fora do piloto: sem Aurinha', async () => {
    banco({ settings: { enabled: true, plantao: null } });
    const t = await hubWhatsapp.tenantDaLoja(LOJA);
    expect(t.aurinha).toBe(false);
    expect(t.statusAberto).toBe('precisa_humano');
  });
  test('ligado e no piloto: conversa nasce ia, com o plantão da loja; registrarInbound só grava', async () => {
    banco({ settings: { enabled: true, plantao: { espera_minutos: 5 } } });
    process.env.AURINHA_LOJAS_LIBERADAS = LOJA;
    const t = await hubWhatsapp.tenantDaLoja(LOJA);
    expect(t).toMatchObject({ aurinha: true, statusAberto: 'ia', plantao: { espera_minutos: 5 }, enabled: false });
  });
  test('sandbox com o interruptor ligado também atende (loja de teste)', async () => {
    banco({ settings: { enabled: true, plantao: null }, sandbox: true });
    expect((await hubWhatsapp.tenantDaLoja(LOJA)).aurinha).toBe(true);
  });
  test('tabela ausente (migration pendente): sem Aurinha, sem lançar', async () => {
    db.query.mockRejectedValue(Object.assign(new Error('x'), { code: '42P01' }));
    expect((await hubWhatsapp.tenantDaLoja(LOJA)).aurinha).toBe(false);
  });
});

describe('(3) responderNoHub em conversa de loja', () => {
  const noite = new Date(Date.UTC(2026, 11, 10, 3, 0)); // 00:00 em Brasília
  const conv = (over = {}) => ({
    id: 'conv-loja', company_id: LOJA, external_id: '5511999990000', status: 'ia',
    last_inbound_at: new Date(noite.getTime() - 60 * 1000), ultima_mensagem_humana_em: null, ...over,
  });

  test('usa a persona da LOJA: a resposta do modelo é o texto', async () => {
    banco({
      settings: { enabled: true, approval_mode: true, model: null, extra_instructions: null },
      historico: [{ direction: 'inbound', author: 'cliente', content: 'tem blusa preta M?' }],
    });
    callClaude.mockResolvedValueOnce({
      stopReason: 'end_turn', content: [], toolUses: [],
      text: '{"resposta":"Tem sim! Quer o link?","categoria":"produto","escalar":false}',
      inputTokens: 1, outputTokens: 1, model: 'm',
    });
    const texto = await hubWhatsapp.responderNoHub(conv(), { agora: noite });
    expect(texto).toBe('Tem sim! Quer o link?');
    const { system } = callClaude.mock.calls[0][0];
    expect(system).toContain('no WhatsApp');
    expect(system).toContain('Loja Teste');
    expect(system).not.toContain('Aurinha, da Aura. Anotei');
  });

  test('modelo fora do ar: nada de texto fixo; a conversa vai para a lojista', async () => {
    const escritas = banco({
      settings: { enabled: true },
      historico: [{ direction: 'inbound', author: 'cliente', content: 'oi' }],
    });
    callClaude.mockRejectedValueOnce(new Error('overloaded'));
    const texto = await hubWhatsapp.responderNoHub(conv(), { agora: noite });
    expect(texto).toBeNull();
    expect(escritas.some((e) => e.s.includes('-- hubwa:loja-falhou'))).toBe(true);
  });

  test('conversa da Aura segue com o suporte (não chama a persona da loja)', async () => {
    banco();
    const spy = jest.spyOn(aurinhaAgent, 'responderSuporte').mockResolvedValueOnce({ texto: 'suporte' });
    const loja = jest.spyOn(aurinhaAgent, 'responderLoja');
    const texto = await hubWhatsapp.responderNoHub(conv({ company_id: AURA }), { agora: noite });
    expect(texto).toBe('suporte');
    expect(loja).not.toHaveBeenCalled();
    spy.mockRestore(); loja.mockRestore();
  });
});

describe('(4) responderLoja', () => {
  test('escalar: precisa_humano e o acolhimento volta como texto', async () => {
    const escritas = banco({
      settings: { enabled: true },
      historico: [{ direction: 'inbound', author: 'cliente', content: 'veio com defeito!!' }],
    });
    callClaude.mockResolvedValueOnce({
      stopReason: 'end_turn', content: [], toolUses: [],
      text: '{"resposta":"Sinto muito! A equipe já vai te ajudar.","categoria":"reclamacao","escalar":{"motivo":"defeito"}}',
      inputTokens: 1, outputTokens: 1, model: 'm',
    });
    const r = await aurinhaAgent.responderLoja({ companyId: LOJA, conversa: { id: 'c1', category: null } });
    expect(r.escalada).toBe(true);
    expect(r.texto).toBe('Sinto muito! A equipe já vai te ajudar.');
    expect(escritas.some((e) => e.s.includes("SET status = 'precisa_humano'"))).toBe(true);
  });

  test('interruptor desligado ou última fala não é da cliente: não chama o modelo', async () => {
    banco({ settings: { enabled: false } });
    expect((await aurinhaAgent.responderLoja({ companyId: LOJA, conversa: { id: 'c1' } })).texto).toBeNull();
    banco({
      settings: { enabled: true },
      historico: [
        { direction: 'inbound', author: 'cliente', content: 'oi' },
        { direction: 'outbound', author: 'humano', content: 'oi! já te ajudo' },
      ],
    });
    expect((await aurinhaAgent.responderLoja({ companyId: LOJA, conversa: { id: 'c1' } })).texto).toBeNull();
    expect(callClaude).not.toHaveBeenCalled();
  });
});

describe('(5) prompt por canal', () => {
  test('padrão segue Instagram; whatsapp troca o canal', () => {
    const ig = buildSystemPrompt({ company: { trade_name: 'X' } });
    const wa = buildSystemPrompt({ company: { trade_name: 'X' }, canal: 'whatsapp' });
    expect(ig).toContain('no Instagram');
    expect(wa).toContain('no WhatsApp');
    expect(wa).not.toContain('Instagram');
  });
});
