// ============================================================
// AURA. — Template da vitrine pública v2 (ASSEMBLER)
// Exporta: buildStorefrontPage(data, slug) → string HTML
// Módulos: storefrontStyles | storefrontHtml | storefrontScript
//
// v2 (15/05/2026):
//  • passa accent_color, dark_mode, font_family ao CSS builder
//  • passa banners[] + announcement_bar + service_cards[] ao HTML builder
//  • aplica classes no <body>: sf-dark, card-style-{editorial|minimal|image-heavy}
//  • injeta JS pra auto-rotação do banner-stage
//
// v3 (18/05/2026 — Fase 3 PR A):
//  • banner_rotation_seconds (3–15s, default 7s) lido de site.banner_rotation_seconds
//  • touchstart/touchend no stage pausa rotação (espelha mouseenter/leave)
//
// Fase 5 (20/05/2026):
//  • passa is_open_now + next_open_text pro buildHtmlBody (badge topbar)
//
// (22/05/2026):
//  • favicon: injeta <link rel="icon"> com logo_url quando disponível
// ============================================================
const buildStyles   = require('./storefrontStyles');
const { textoSobre } = require('./storefrontContraste');
// GA4, Pixel e Open Graph (04/09/2026) — ver services/rastreadores.js.
const { scriptsDoHead, metatagsDeSeo } = require('../services/rastreadores');
const { linkDeFontes } = require('./storefrontTypography');
const buildHtmlBody = require('./storefrontHtml');
const buildScript   = require('./storefrontScript');
// p-119b: faixa de Black Friday (so com payload.campanha no ar).
const campanhaDaLoja = require('./storefront/parts/campanha');
const { temPromocaoNoPayload } = require('./storefront/parts/promocao');
// p-180: o produto personalizavel e o banner A (so com tem_personalizavel).
const personalizavelDaLoja = require('./storefront/parts/personalizavel');
// p-182: o quadro do personalizador e a sacola mista (so com tem_personalizavel).
const quadroDaLoja = require('./storefront/parts/quadro');
// p-183: o personalizado no checkout (so com tem_personalizavel).
const pedidoPzDaLoja = require('./storefront/parts/pedido_personalizado');
// Noites (fase 3, migration 514): a secao "Agenda" (so com noites).
const agendaDaLoja = require('./storefront/parts/agenda');
// tq-61: o numero do wa.me com o 55 — uma regra so (services/whatsappDaLoja.js).
const { numeroDoWhatsapp, linkDoWhatsapp } = require('../services/whatsappDaLoja');

// Lido a cada pagina, e nao uma vez no load do modulo: trocar a variavel
// no ambiente passa a valer no proximo boot sem depender da ordem em que
// os modulos foram carregados. Mesma fonte do CSP (routes/storefront.js).
const { enderecoDaApi } = require('../config/enderecoDaApi');

function escHtml(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function escJs(s)   { return String(s||'').replace(/\\/g,'\\\\').replace(/'/g,"\\'").replace(/[\n\r]/g,' '); }

// `opcoes.noites` ou `data.noites_da_agenda` (16/12/2026): as proximas noites publicas da loja
// (services/noites.js#noitesDaVitrine). Sem noites, a pagina de sempre.
function buildStorefrontPage(data, slug, opcoes = {}) {
  const site = data.site || {};
  const primary  = site.primary_color || '#7c3aed';
  const accent   = site.accent_color  || primary;
  const dark     = !!site.dark_mode;
  const font     = site.font_family   || 'classic';
  const cardStyle = site.card_style   || 'editorial';
  const siteName = escHtml(site.name);
  const tagline  = escHtml(site.tagline || site.description || '');
  const logoUrl  = site.logo_url  ? escHtml(site.logo_url)  : '';
  const coverUrl = site.cover_url ? escHtml(site.cover_url) : '';
  const announcementBar = site.announcement_bar ? escHtml(site.announcement_bar) : '';
  // O painel grava "(12) 98136-5134"; o wa.me precisa de 5512981365134.
  const whatsNum = numeroDoWhatsapp(data.contact?.whatsapp);
  const addrText = escHtml(data.contact?.address || '');

  // Fase 5: open state. Quando o builder nao computou (config sem
  // business_hours), is_open_now vem undefined e o template skipa o badge.
  const isOpenNow = (typeof site.is_open_now === 'boolean') ? site.is_open_now : undefined;
  const nextOpenText = site.next_open_text || '';

  // Banner rotation — site.banner_rotation_seconds em [3, 15], default 7s.
  // Valores fora do range ou inválidos caem no default. Convertemos pra ms
  // pra passar pro setInterval no script inline.
  const rotSec = parseInt(site.banner_rotation_seconds, 10);
  const rotateMs = (Number.isFinite(rotSec) && rotSec >= 3 && rotSec <= 15)
    ? rotSec * 1000
    : 7000;

  // "#vista=lote" é o destino de banner da antiga vitrine de Personalizados.
  // A loja comum não tem a tela de lote: o botão abre o WhatsApp da loja,
  // como o link /orcamento na loja única (D12). Sem número, sem botão.
  const conversa = linkDoWhatsapp(data.contact?.whatsapp);
  const linkDoLote = conversa
    ? `${conversa}?text=${encodeURIComponent('Olá! Quero um orçamento para várias peças.')}`
    : '';
  const destinoDoBanner = (url) => (url === '#vista=lote' ? linkDoLote : url);

  // banners e service_cards — escape de XSS reforçado
  const banners = (site.banners || []).map((b) => ({
    kicker: escHtml(b.kicker || ''),
    headline: escHtml(b.headline || ''),
    body: escHtml(b.body || ''),
    cta: escHtml(b.cta || ''),
    // Validado (http/https apenas) no parseBanners. O re-map copia campo
    // a campo — sem esta linha o destino do CTA morreria aqui, como ja
    // aconteceu com catalog_total.
    cta_url: b.cta_url ? escHtml(destinoDoBanner(b.cta_url)) : '',
    tone: b.tone || 'split',
    tint: b.tint || 'brand',
    image_url: b.image_url ? escHtml(b.image_url) : null,
    // Versao quadrada pro celular (02/09/2026). O re-map copia campo a
    // campo — sem esta linha a foto do celular morreria aqui, como o
    // cta_url quase morreu.
    image_url_mobile: b.image_url_mobile ? escHtml(b.image_url_mobile) : null,
  }));
  const serviceCards = (site.service_cards || []).map((c) => ({
    icon: c.icon || 'sparkle',
    title: escHtml(c.title || ''),
    body: escHtml(c.body || ''),
  }));

  const storeData = JSON.stringify({
    slug,
    site:     site,
    contact:  data.contact,
    settings: data.settings,
    products: data.products,
    // Quantos produtos a loja TEM. O builder ja calculava e a grade ja
    // sabia usar, mas o storeData copia campo a campo — a chave parava
    // aqui e o aviso "500 de 1302" nunca aparecia.
    catalog_total: data.catalog_total,
    // A barra de categorias precisa da lista do BANCO, nao dos produtos
    // da pagina 1 — ver contarPorCategoria.
    categorias_barra: data.categorias_barra,
    categorias_arvore: data.categorias_arvore,
    // A tira sai pronta do builder; a pagina so repassa.
    tira_de_categorias: data.tira_de_categorias,
    facetas: data.facetas,
    pix_discount_pct: data.pix_discount_pct,
    // Redesign 09/2026 — os blocos da home. Copiado campo a campo como
    // tudo aqui: sem esta linha o builder calcula e a pagina nunca ve.
    home: data.home,
    // A politica de troca ja resolvida (uma fonte so): a pagina do produto
    // mostra o mesmo texto do rodape (fase 5).
    rodape_institucional: data.rodape_institucional,
    // URL propria do produto (08/09/2026): a peca da rota /p/<id>, ja no
    // formato do payload, e o aviso de que ela nao esta mais na loja.
    produto_inicial: data.produto_inicial || null,
    produto_ausente: !!data.produto_ausente,
  });

  // Titulo e metatags da pagina de UMA peca: nome e foto da peca, com o
  // nome da loja como site. O WhatsApp e o Instagram leem daqui.
  const peca = data.produto_inicial || null;
  const tituloDaPagina = peca ? `${escHtml(peca.name)} · ${siteName}` : siteName;
  const descricaoDaPagina = peca ? escHtml(peca.description || `${peca.name} na ${site.name || ''}`.trim()) : tagline;
  // O builder devolve storefront_url na RAIZ do payload (22/05/2026); o
  // template lia site.storefront_url e a canonica nunca saia (QA 08/09).
  const urlDaLoja = data.storefront_url || site.storefront_url || '';
  const urlDaPagina = peca && urlDaLoja
    ? `${String(urlDaLoja).replace(/\/+$/, '')}/p/${encodeURIComponent(peca.id)}`
    : urlDaLoja;
  const imagemDaPagina = (peca && peca.image_url) ? escHtml(peca.image_url) : (coverUrl || logoUrl);

  // O <img> quebrado SAI do DOM (remove(), nao display:none): o CSS usa
  // .topbar-logo:has(img) pra decidir entre a caixa quadrada da inicial
  // e a caixa livre do logo, e um img invisivel ainda casaria o :has().
  // O object-fit dos dois e "contain" (no CSS): cover cortava qualquer
  // logo que nao fosse quadrado — o da Finesse e retangular, com texto.
  // A inicial fica sobre a cor da loja: preta ou branca pelo contraste (tq-56).
  const corDaInicial = textoSobre(primary);
  const logoInTopbar = logoUrl
    ? `<img src="${logoUrl}" alt="" onerror="this.remove();var s=document.getElementById('logoInitial');if(s){s.style.display='flex';}"><span id="logoInitial" style="display:none;width:100%;height:100%;align-items:center;justify-content:center;font-size:15px;font-weight:400;color:${corDaInicial};font-family:inherit;"></span>`
    : `<span id="logoInitial" style="display:flex;width:100%;height:100%;align-items:center;justify-content:center;font-size:15px;font-weight:400;color:${corDaInicial};font-family:inherit;"></span>`;
  // (O hero antigo com logo e capa saiu na fase 3: o hero e full-bleed e a
  // capa da loja foi aposentada — decisao 4/18 de 02/09/2026.)

  // O bloco do WhatsApp e desenhado em buildHtmlBody a partir do numero.
  const contactBar = '';

  // Logo grande no rodape (220x64). Sem imagem, o nome em display.
  const logoNoRodape = logoUrl
    ? `<img src="${logoUrl}" alt="${siteName}" onerror="this.outerHTML='<span class=&quot;site-footer-nome serif&quot;>${siteName}</span>'">`
    : '';

  // Barra de anuncio: o texto da lojista, ou o que o builder compos do que
  // ela LIGOU (frete gratis, troca, Pix). Nunca uma frase inventada.
  const announcementFinal = announcementBar || escHtml(site.announcement_auto || '');

  // p-180 (loja unica 3.2b): tem_personalizavel so existe no payload da
  // loja que mostra peca personalizavel (p-179). Sem ele: nenhum CSS, JS ou
  // HTML novo, e a pagina sai byte a byte igual
  // (__tests__/lojaSemPersonalizavel.fixture.test.js).
  const comPersonalizavel = data.tem_personalizavel === true;
  const heroPersonalizado = comPersonalizavel && data.banner_personalizado
    ? personalizavelDaLoja.bannerHtml(data.banner_personalizado, { urlDaLoja: data.storefront_url || site.storefront_url || '' })
    : '';
  const cssDoPersonalizavel = comPersonalizavel
    ? `<style>${personalizavelDaLoja.cssDe({ primary, comBanner: !!heroPersonalizado })}${quadroDaLoja.CSS}${pedidoPzDaLoja.CSS}</style>
`
    : '';

  const css    = buildStyles(primary, accent, dark, font);
  const body   = buildHtmlBody({
    siteName, tagline, logoInTopbar, logoNoRodape, contactBar,
    addrText, horarioTexto: site.horario_resumo || '', cnpjTexto: site.cnpj_formatado || '',
    announcementBar: announcementFinal, banners, serviceCards,
    isOpenNow, nextOpenText, whatsNum,
    // Titulo e texto do bloco do WhatsApp escritos pela lojista
    // (migration 401). Fora do storeData de proposito: o <script> das
    // lojas que nao escreveram nada nao muda.
    whatsBloco: data.whats_bloco || null,
    // tq-58: titulo padrao do bloco pela frente da conta. Loja de roupa
    // (ou payload sem o campo) recebe o texto de sempre, byte a byte.
    textosDaFrente: data.textos_da_frente || null,
    // Formas de pagamento vem do que a lojista LIGOU, nao de lista fixa.
    pagamentos: {
      pix:  data.settings && data.settings.has_pix === true,
      card: data.settings && data.settings.has_card === true,
      na_entrega: data.settings && data.settings.pay_on_delivery_enabled === true,
    },
    politicaTroca: data.politica_troca,
    // Instagram, TikTok e Facebook do rodape — ja normalizados pelo
    // builder (services/redesSociais.js).
    redes: (data.contact && data.contact.redes) || [],
    ...(heroPersonalizado ? { heroPronto: heroPersonalizado } : {}),
  });
  // tq-44: o checkout com a escolha da forma de pagar na entrega so entra
  // na loja que marcou as formas (a chave so existe nela).
  const formasNaEntrega = data.settings && data.settings.pay_on_delivery_methods;
  // p-119b: a campanha so existe no payload com a campanha ligada E
  // promocao no ar (p-118). Sem ela, corpo, CSS e script saem byte a byte
  // iguais (parts/campanha.js).
  const campanha = campanhaDaLoja.campanhaNoAr(data);
  const script = buildScript(storeData, escJs(slug), enderecoDaApi(), data.textos_da_frente || null, {
    naEntrega: Array.isArray(formasNaEntrega) && formasNaEntrega.length > 0,
    campanha,
    // p-119a: o "De" riscado so entra na loja com promocao no ar. Sem
    // promocao a pagina sai byte a byte igual (parts/promocao.js).
    // tem_promocao vem do servidor sobre o catalogo inteiro (p-118): a
    // pagina so carrega a primeira pagina de pecas, e uma peca em promocao
    // que chega depois pela paginacao tambem precisa do riscado.
    promocao: data.tem_promocao === true || temPromocaoNoPayload(data),
    personalizavel: comPersonalizavel,
  });
  const corpoDaCampanha = campanha ? campanhaDaLoja.aplicarNoCorpo(body, campanha) : body;
  // Agenda das noites: sem noite, nenhum HTML nem CSS novo (byte a byte).
  const noitesDaAgenda = agendaDaLoja.noitesDaAgenda((opcoes && opcoes.noites) || (data && data.noites_da_agenda));
  const corpo = noitesDaAgenda.length ? agendaDaLoja.aplicarNoCorpo(corpoDaCampanha, noitesDaAgenda) : corpoDaCampanha;
  const cssDaAgenda = noitesDaAgenda.length ? `<style>${agendaDaLoja.CSS}</style>
` : '';
  const cssDaCampanha = campanha ? `<style>${campanhaDaLoja.cssDe(campanha)}</style>\n` : '';

  const bodyClasses = [
    dark ? 'sf-dark' : 'sf-light',
    `card-style-${cardStyle}`,
    `font-${font}`,
    // Modo home (fase 3): os blocos aparecem ate a pessoa escolher
    // categoria, busca ou filtro. O JS reavalia a cada render da grade.
    'home',
  ].join(' ');

  const inlineHelpers = `
<script>
(function(){
  var ROTATE_MS = ${rotateMs};
  var slides = document.querySelectorAll('#bannerStage .banner-slide');
  var dots = document.querySelectorAll('#bannerDots .banner-dot');
  var idx = 0, timer = null, paused = false;
  function show(n){
    idx = (n + slides.length) % slides.length;
    slides.forEach(function(el, i){ el.classList.toggle('active', i===idx); });
    dots.forEach(function(el, i){ el.classList.toggle('active', i===idx); });
  }
  window.goBanner = function(n){ show(n); restart(); };
  function tick(){ if (!paused) show(idx + 1); }
  function restart(){ if (timer) clearInterval(timer); timer = setInterval(tick, ROTATE_MS); }
  var stage = document.getElementById('bannerStage');
  if (stage && slides.length > 1){
    stage.addEventListener('mouseenter', function(){ paused = true; });
    stage.addEventListener('mouseleave', function(){ paused = false; });
    // Touch: pausa enquanto o usuário interage (swipe/tap) e retoma ao soltar.
    stage.addEventListener('touchstart', function(){ paused = true; }, { passive: true });
    stage.addEventListener('touchend',   function(){ paused = false; }, { passive: true });
    stage.addEventListener('touchcancel',function(){ paused = false; }, { passive: true });
    restart();
  }
  // O helper de rolar-ate-a-grade saiu junto com o CTA que so rolava a
  // pagina: o CTA do banner agora e um <a> com destino real (cta_url)
  // ou nao existe.
})();
</script>`;

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${tituloDaPagina}</title>
<meta name="description" content="${descricaoDaPagina}">
${metatagsDeSeo({ titulo: tituloDaPagina, descricao: descricaoDaPagina, url: urlDaPagina, imagem: imagemDaPagina, tipo: peca ? 'product' : 'website', nomeDaLoja: siteName })}
${scriptsDoHead(site.rastreadores || {})}
${logoUrl ? `<link rel="icon" href="${logoUrl}" type="image/png">` : ''}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="${linkDeFontes(font)}">
<style>
${css}
</style>
${cssDaCampanha}${cssDoPersonalizavel}${cssDaAgenda}</head>
<body class="${bodyClasses}">

${corpo}

${script}
${inlineHelpers}
</body>
</html>`;
}

module.exports = buildStorefrontPage;
