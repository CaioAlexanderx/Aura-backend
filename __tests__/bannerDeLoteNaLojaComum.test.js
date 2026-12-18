// O banner "#vista=lote" veio da vitrine de Personalizados; a loja comum não
// tem essa tela, então o botão abre o WhatsApp da loja (14/12/2026).
'use strict';

const buildStorefrontPage = require('../src/templates/storefrontPage');

const banner = {
  headline: 'Várias peças', body: 'Lista de nomes.', cta: 'Pedir orçamento em lote',
  cta_url: '#vista=lote', enabled: true,
};
const pagina = (whatsapp) => buildStorefrontPage(
  { site: { name: 'Loja', banners: [banner] }, contact: { whatsapp }, products: [] }, 'loja');

describe('banner de orçamento em lote na loja comum', () => {
  test('abre o WhatsApp da loja, em outra aba', () => {
    const html = pagina('(12) 99999-0000');
    expect(html).toContain('href="https://wa.me/5512999990000?text=Ol%C3%A1');
    expect(html).not.toContain('href="#vista=lote"');
  });

  test('sem número, o banner fica sem botão', () => {
    const html = pagina('');
    expect(html).not.toContain('href="#vista=lote"');
    expect(html).not.toContain('Pedir orçamento em lote<span');
  });
});
