// Os 4 textos da conversa fechada para a lojista mandar pelo WhatsApp dela: sem a frase que manda responder.
'use strict';

const convites = require('../src/services/hubConvites');

const junta = (partes) => partes.map((p) => (typeof p === 'string' ? p : `{${p.campo}}`)).join('');

describe('partesSemInstrucao', () => {
  const por = (k) => junta(convites.partesSemInstrucao(convites.porChave(k).partes));
  it('chegou, orcamento e retirada perdem a frase final de responder', () => {
    expect(por('chegou')).toBe('Oi, {nome}. Chegou {produto} que você perguntou na {loja}. Guardo um para você até {ate}.');
    expect(por('orcamento')).toBe('Oi, {nome}. Seu orçamento na {loja} ficou pronto: {valor}, válido até {ate}.');
    expect(por('retirada')).toBe('Oi, {nome}. Seu pedido {pedido} está pronto para retirar na {loja}. Atendemos {horario}.');
  });
  it('pagamento mantem a frase (nao e so instrucao)', () => {
    expect(por('pagamento')).toContain('Se já pagou, pode ignorar esta mensagem.');
  });
  it('nenhum texto fala em responder esta mensagem nem em bastidor', () => {
    for (const c of convites.CATALOGO) {
      const t = junta(convites.partesSemInstrucao(c.partes)).toLowerCase();
      expect(t).not.toMatch(/responda esta|responder esta|template|modelo|\bapi\b|\bmeta\b|janela/);
    }
  });
  it('nao altera o catalogo aprovado', () => {
    expect(junta(convites.porChave('chegou').partes)).toContain('responder esta mensagem');
  });
});

describe('textosDaConversa', () => {
  it('conversa com id invalido = 404 (sem ir ao banco)', async () => {
    await expect(convites.textosDaConversa({ companyId: 'x', conversationId: 'nao-e-uuid' })).rejects.toMatchObject({ status: 404 });
  });
});
