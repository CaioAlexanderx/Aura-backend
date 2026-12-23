// ============================================================
// AURA. — Storefront Builder Service
// Monta o objeto de dados da loja (produtos, variantes, config)
//
// v2 (15/05/2026): expõe accent_color, dark_mode, font_family,
// card_style, banners[], announcement_bar, service_cards[] pro template novo.
// Cai em fallbacks pra empresas pré-migration 115/116.
//
// Fase 4 (18/05/2026): tentou trocar semantica de featured_product_ids
//   para "ordm de destaque" + adicionou hidden_product_ids para opt-out.
//
// Fase 4.1 (18/05/2026 — ROLLBACK): voltou ao modelo simples original.
//   featured_product_ids[] eh INCLUSION list:
//     - Vazio  => mostra TODOS os produtos ativos (default).
//     - Cheio  => mostra SO os listados, na ordem do array.
//   hidden_product_ids fica DORMENTE — parseHiddenIds segue exportado para
//   nao quebrar imports externos, mas e ignorado no storefront publico.
//
// tq-57 (29/10/2026): hidden_product_ids VOLTA a valer, como "ocultar".
//   A regra mora no fragmento NA_VITRINE (catalogoPaginado.js), que toda
//   consulta da vitrine ja usa: peca oculta some, peca nova entra sozinha.
//   featured cheio continua lista de inclusao (nenhuma loja muda o que
//   mostra); a conversao featured -> ocultos e por loja, com o script
//   scripts/vitrine-featured-para-ocultos.js.
//
// fix (20/05/2026): variantes ordenadas por tamanho numérico ASC (menor → maior).
//   Usa split_part(sku_suffix, '/', 1) para lidar com ranges tipo "25/26".
//
// Fase 5 (20/05/2026):
//   • Expõe pickup_address, pickup_eta_text, delivery_eta_text,
//     delivery_pricing_mode, delivery_free_above_amount, business_hours
//     no payload publico (template consome).
//   • NAO expõe delivery_distance_tiers (so via /shipping-quote).
//   • Adiciona is_open_now (bool) e next_open_text (string),
//     computados em timezone America/Sao_Paulo.
//
// Fase 2 (21/05/2026):
//   • Consulta companies_payment_gateways para expor has_card (gateway MP).
//   • has_pix agora inclui gateway MP (Pix automático) além da chave estática.
//
// Migration 121 (21/05/2026):
//   • has_card respeita config.card_enabled (toggle independente das credenciais).
//     Default true — lojas existentes mantêm comportamento.
//
// (22/05/2026): expõe storefront_url — custom domain quando ativo,
//   senão https://loja.getaura.com.br/<slug>. Consumido pelo aura-app
//   (TabMeuSite) para exibir o link correto ao operador.
//
// (23/05/2026): variantes expõem image_url. Template (products.js)
//   usa primeira variante com imagem como fallback quando produto pai
//   nao tem image_url; template (product_detail.js) troca a imagem
//   principal quando o usuario seleciona uma cor com imagem propria.
//   Migration 129 adicionou product_variants.image_url.
// ============================================================
'use strict';

const db = require('../config/database');
const mpGatewaySvc = require('./mpGateway');
const { nomeDaLoja: nomeDaLojaPelaRegra } = require('../utils/nomeDaLoja');
// 14/11/2026: nome da cor da variante, o mesmo do Caixa (CP2a da revisao de cores).
const { nomeDaCorDaVariante } = require('./nomeDaCor');
// p-85 (08/11/2026, migration 427): De/Por na vitrine.
const {
  camposDoProduto, camposDaVariante, colunasPromo, colunasPromoNulas, comColunasPromo,
} = require('./precoEfetivo');
// Aberta/fechada: uma regra so, compartilhada com o aviso do pedido feito com a loja fechada (19/10/2026).
const { estaAberta, momentoNoFuso, parseHHMM } = require('./horarioDaLoja');
// O rodape institucional e o MESMO nas duas lojas — ver o modulo.
const { montarRodape } = require('./rodapeInstitucional');
const { rastreadoresDaLoja } = require('./rastreadores');
const { montarRedes } = require('./redesSociais');
const { formasDaLoja } = require('./pagarNaEntrega');
// A tira de categorias da home: quem entra e regra unica das duas lojas.
const { montarTira } = require('./tiraDeCategorias');
// Redesign 09/2026: os blocos da home nascem do estoque e do Caixa. As
// regras (janela, minimo, limite) moram la, nao aqui nem no template.
const { montarHome, capasDasCategorias, ehNovo } = require('./homeDaLoja');
// Migration 323 — galeria por cor na peca aberta pela URL propria.
const { agruparGaleria } = require('./productImageGallery');
// Textos fixos da vitrine pela frente da conta (tq-58).
const { textosDaFrente } = require('./textosDaFrente');
// p-118 (14/11/2026, migration 451): campanha de Black Friday da loja e o
// sinal tem_promocao sobre o catalogo inteiro.
const { resumoDasPromocoes, chavesDoPayload } = require('./campanhaDaLoja');
// p-180 (loja unica 3.2b): o banner A da loja com personalizavel.
const { montarBanner: montarBannerPersonalizados } = require('./bannerPersonalizados');

/**
 * Os selos padrao, DERIVADOS do que a lojista ligou (decisao 7, 02/09/2026).
 *
 * O design trazia quatro selos fixos ("Envio para todo o Brasil", "Troca
 * facil — primeira troca gratis"...). Selo que afirma o que a loja nao faz
 * e pior que selo nenhum: a entrega da Aura e local, nao existe Correios,
 * e "primeira troca gratis" e promessa da lojista, nao da lei. Cada selo
 * aqui nasce de uma configuracao real; "Troca em 7 dias" nasce do CDC.
 * Ela pode reescrever tudo em service_cards.
 */
/**
 * tq-44: `{ pay_on_delivery_methods: [...] }` quando a loja usa pagar na
 * entrega com formas; `{}` nas outras — a chave nem aparece no payload.
 */
function formasNaEntregaNoPayload(config) {
  const formas = formasDaLoja(config);
  return formas.length ? { pay_on_delivery_methods: formas } : {};
}

function selosPadrao(cfg) {
  const c = cfg || {};
  const selos = [];
  if (c.has_pix || c.has_card) {
    selos.push({ icon: 'shield', title: 'Compra segura', body: [c.has_pix ? 'Pix' : null, c.has_card ? 'cartão' : null].filter(Boolean).join(' ou ') + ', pagamento protegido', enabled: true });
  } else if (c.pay_on_delivery_enabled) {
    selos.push({ icon: 'shield', title: 'Pague na entrega', body: 'Combinado direto com a loja', enabled: true });
  }
  selos.push({ icon: 'pkg', title: 'Troca em até 7 dias', body: 'Conforme o Código de Defesa do Consumidor', enabled: true });
  if (c.delivery_enabled) {
    const piso = Number(c.delivery_free_above_amount);
    selos.push({ icon: 'truck', title: 'Entrega', body: (Number.isFinite(piso) && piso > 0) ? 'Grátis acima de R$ ' + (Number.isInteger(piso) ? piso : piso.toFixed(2).replace('.', ',')) : (c.delivery_eta_text || 'Combinada com a loja'), enabled: true });
  } else if (c.pickup_enabled !== false) {
    selos.push({ icon: 'bag', title: 'Retire na loja', body: c.pickup_eta_text || 'Sem custo de envio', enabled: true });
  }
  if (c.whatsapp) {
    selos.push({ icon: 'user', title: 'Atendimento humano', body: 'WhatsApp direto com a loja', enabled: true });
  }
  return selos.slice(0, 4);
}

const ALLOWED_ICONS = ['truck','pkg','shield','sparkle','leaf','heart','star','pix','card','receipt','bag','user'];

const WEEK_KEYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sab'];
const WEEK_LABELS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

function parseFeaturedIds(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') {
    try { const p = JSON.parse(raw); return Array.isArray(p) ? p.map(String) : []; } catch { return []; }
  }
  return [];
}

function parseHiddenIds(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') {
    try { const p = JSON.parse(raw); return Array.isArray(p) ? p.map(String) : []; } catch { return []; }
  }
  return [];
}

function parseBanners(raw, fallbackCover, fallbackTagline, fallbackDesc) {
  let arr = [];
  if (Array.isArray(raw)) arr = raw;
  else if (typeof raw === 'string') {
    try { const p = JSON.parse(raw); if (Array.isArray(p)) arr = p; } catch {}
  }
  if (!arr.length && (fallbackCover || fallbackTagline)) {
    arr = [{
      kicker: '', headline: fallbackTagline || 'Bem-vindo à nossa loja',
      // Sem CTA no banner de fallback: os produtos estao logo abaixo e
      // um botao que rola 200px e ruido fingindo utilidade. CTA so
      // quando a lojista escreve um, no banner dela.
      body: fallbackDesc || '', cta: '',
      tone: 'split', tint: 'brand',
      image_url: fallbackCover || null, enabled: true,
    }];
  }
  return arr.slice(0, 3).map((b) => ({
    kicker:    typeof b?.kicker === 'string'    ? b.kicker    : '',
    headline:  typeof b?.headline === 'string'  ? b.headline  : '',
    body:      typeof b?.body === 'string'      ? b.body      : '',
    cta:       typeof b?.cta === 'string'       ? b.cta       : '',
    // CTA so com destino de verdade. "Ver produtos" que rola 200px ate a
    // grade que ja esta na tela e ruido fingindo utilidade — o mesmo
    // motivo do fallback acima, e ele vale pro banner escrito tambem.
    // Quando o painel mandar cta_url, o CTA vira link; sem destino, o
    // template nao desenha botao nenhum. So http(s): javascript: e
    // afins nao passam.
    // Redesign 09/2026: alem de http(s), o CTA pode apontar pra uma
    // categoria DA PROPRIA loja, no formato `#cat=/caminho`. E o destino
    // que o design pede ("Ver a colecao" -> Vestidos) e a loja resolve
    // sem sair da pagina — a sacola, que vive no navegador, sobrevive.
    cta_url:   destinoDoCta(b?.cta_url),
    tone:      ['split','editorial','centered'].includes(b?.tone) ? b.tone : 'split',
    tint:      ['brand','accent'].includes(b?.tint) ? b.tint : 'brand',
    image_url: typeof b?.image_url === 'string' && b.image_url ? b.image_url : null,
    // Redesign 09/2026, QA da Finesse: o banner 3:1 e cortado no centro
    // no celular e leva o texto da arte junto. A lojista pode subir uma
    // versao quadrada so pro celular; sem ela, a larga serve nos dois.
    image_url_mobile: typeof b?.image_url_mobile === 'string' && b.image_url_mobile ? b.image_url_mobile : null,
    enabled:   b?.enabled !== false,
  })).filter((b) => b.enabled && (b.headline || b.image_url || b.body || b.kicker));
}

/**
 * O texto de exemplo que o painel oferece como banner, nas duas versoes
 * que chegam gravadas: a do GET do painel (DEFAULT_BANNERS em
 * routes/digitalChannel.js, com corpo) e a do modelo da aba Design
 * (aura-app, TabDesign.tsx, com corpo vazio). Salvo sem edicao, ele nao
 * e um banner da lojista (decisao do PO, 28/09/2026).
 */
const BANNERS_DE_FABRICA = [
  { kicker: '', headline: 'Bem-vindo à nossa loja', body: 'Peças escolhidas a dedo pra você.', cta: 'Ver produtos' },
  { kicker: '', headline: 'Bem-vindo à nossa loja', body: '', cta: 'Ver produtos' },
];

const normalizarTextoDoBanner = (v) => (typeof v === 'string' ? v.trim().toLocaleLowerCase('pt-BR') : '');
const CAMPOS_DE_TEXTO_DO_BANNER = ['kicker', 'headline', 'body', 'cta'];

/**
 * Um banner (ja passado por parseBanners) e o de fabrica? Sem imagem
 * (larga nem de celular), sem destino, e com kicker, titulo, corpo e botao
 * iguais aos de um dos modelos, com trim e sem diferenca de caixa.
 */
function ehBannerDeFabrica(b) {
  if (!b || b.image_url || b.image_url_mobile || b.cta_url) return false;
  return BANNERS_DE_FABRICA.some((f) => CAMPOS_DE_TEXTO_DO_BANNER
    .every((c) => normalizarTextoDoBanner(b[c]) === normalizarTextoDoBanner(f[c])));
}

/**
 * A loja esta sem banner proprio, isto e, a vitrine usa os automaticos?
 *
 * Sim quando nada do que esta gravado sobrevive ao parse (lista vazia,
 * desligada ou sem conteudo) ou quando TUDO o que sobrevive e o banner de
 * fabrica (decisao do PO, 28/09/2026). Um banner proprio ao lado do de
 * fabrica basta para nao ser automatico. O parse aqui e SEM o fallback de
 * capa + tagline.
 *
 * A vitrine Studio (studioStorefront, `site.banners_automaticos`) e o GET
 * do painel (digitalChannel) leem daqui, para o painel nao dizer "Seu
 * banner esta no ar" quando a vitrine mostra outra coisa (QA 26/09/2026).
 * A loja comum nao usa esta funcao: ela continua desenhando o que
 * parseBanners devolve.
 */
function bannersAutomaticos(raw) {
  const lista = parseBanners(raw);
  return lista.length === 0 || lista.every(ehBannerDeFabrica);
}

/**
 * O que conta como destino de CTA: http(s) ou categoria da loja.
 *
 * `#cat=/vestidos` e o unico formato interno aceito — o caminho e o
 * `path` da arvore, o mesmo que a tira e a barra usam pra filtrar. Tudo
 * que nao for isso nem http(s) (javascript:, data:, caminho solto) vira
 * vazio, e sem destino o template nao desenha botao nenhum.
 */
function destinoDoCta(raw) {
  const u = typeof raw === 'string' ? raw.trim() : '';
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u;
  if (/^#cat=\/[a-z0-9][a-z0-9\-\/]*$/i.test(u)) return u;
  // Vistas da grade (10/09/2026): "Ver a colecao" e "Ver novidades" nao
  // sao categoria; sao a grade inteira numa ordem. Mesmo contrato do
  // painel (destinoDoCta.ts) e do botao da home curada.
  if (/^#vista=(todos|novidades|mais_vendidos)$/.test(u)) return u;
  // Vitrine Studio (Fase 5, 25/09/2026): "Pedir orcamento em lote" e um
  // destino da loja de encomenda — o banner "50 canecas para a formatura"
  // leva direto ao orcamento. A loja comum nao tem essa vista; o painel
  // so oferece este destino na loja Studio.
  if (u === '#vista=lote') return u;
  return '';
}

function listaCrua(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { const p = JSON.parse(raw); if (Array.isArray(p)) return p; } catch {}
  }
  return [];
}

function parseServiceCards(raw, cfg) {
  let arr = listaCrua(raw);
  if (!arr.length) arr = selosPadrao(cfg);
  return sanearSelos(arr);
}

/**
 * Os selos que o painel grava sozinho, sem a lojista escrever nada.
 *
 * O GET do painel devolve estes quatro quando a coluna esta vazia, e o
 * primeiro "salvar" na aba Design os grava como se fossem dela. Em
 * 25/09/2026 as duas lojas Studio (aura-qa e sheid-mania) tinham
 * exatamente este conjunto no banco — "Entrega rapida" e "Curadoria
 * editada" numa loja de encomenda que so faz retirada. Ver
 * DEFAULT_SERVICE_CARDS em routes/digitalChannel.js.
 */
const SELOS_DE_FABRICA = new Set([
  'Entrega rápida|Confirmação no WhatsApp',
  'Embalagem cuidadosa|Pronta pra presentear',
  'Pagamento seguro|Pix e demais opções',
  'Curadoria editada|Produtos selecionados',
  'Seleção da loja|Escolhidos a dedo',
]);

/**
 * Os selos que a LOJISTA escreveu, sanitizados como os da loja comum.
 *
 * Diferente de parseServiceCards, nao inventa selo nenhum: vazio e "a
 * lojista nao escreveu", e a vitrine Studio monta os automaticos DELA
 * (que dizem "Voce aprova antes", e nao "Troca em 7 dias"). O conjunto
 * de fabrica do painel, intacto, conta como vazio.
 */
function selosDaLojista(raw) {
  const arr = listaCrua(raw).filter((c) => c && c.enabled !== false);
  const deFabrica = arr.length > 0 && arr.every((c) =>
    SELOS_DE_FABRICA.has(`${typeof c.title === 'string' ? c.title : ''}|${typeof c.body === 'string' ? c.body : ''}`));
  if (deFabrica) return [];
  return sanearSelos(arr);
}

function sanearSelos(arr) {
  return arr.slice(0, 4).map((c) => {
    let title = typeof c?.title === 'string' ? c.title : '';
    let body  = typeof c?.body  === 'string' ? c.body  : '';
    // O padrao antigo do painel ("Curadoria editada") foi gravado em lojas
    // que nunca mexeram no selo — inclusive numa de calcados. Quem ainda
    // tem o par antigo intacto recebe o padrao novo (QA 08/09/2026).
    if (title === 'Curadoria editada' && body === 'Produtos selecionados') {
      title = 'Seleção da loja'; body = 'Escolhidos a dedo';
    }
    return {
      icon:    ALLOWED_ICONS.includes(c?.icon) ? c.icon : 'sparkle',
      title, body,
      enabled: c?.enabled !== false,
    };
  }).filter((c) => c.enabled && (c.title || c.body));
}

function parseBusinessHours(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { obj = null; }
  }
  if (!obj || typeof obj !== 'object') return {};
  return obj;
}

/**
 * A loja esta aberta agora? E, se nao, quando abre?
 *
 * O "aberta?" e de services/horarioDaLoja.js (estaAberta) — a mesma regra
 * que marca o pedido feito com a loja fechada em POST /storefront/:slug/order.
 * Aqui so moram os textos: "Abre ..." do selo e o "quando" do aviso.
 *
 * @param businessHours mapa dia -> { open, close, closed }.
 * @param alwaysOpen loja 24h (migration 310). Curto-circuita tudo: e um
 *   ESTADO declarado, nao um intervalo que por acaso cobre o dia. A
 *   tentativa de expressar 24h como 00:00–23:59 deixava a loja Fechada
 *   no ultimo minuto de todo dia; como 00:00–24:00, o parse rejeitava e
 *   ela ficava Fechada o dia INTEIRO. Aconteceu em producao (29/08/2026).
 * @param agora opcional: Date, ms ou { hour, minute, dayIndex } (teste).
 *   Sem ele usa o relogio de Sao Paulo.
 */
function computeOpenState(businessHours, alwaysOpen, agora) {
  const aberta = { is_open_now: true, next_open_text: '', next_open_when: '' };
  if (alwaysOpen === true) return aberta;
  const hours = parseBusinessHours(businessHours);
  if (estaAberta(hours, agora)) return aberta;

  const { hour, minute, dayIndex } = momentoNoFuso(agora);
  const nowMinutes = hour * 60 + minute;

  for (let i = 0; i < 7; i++) {
    const checkIdx = (dayIndex + i) % 7;
    const key = WEEK_KEYS[checkIdx];
    const day = hours[key];
    if (!day || day.closed) continue;
    const openM = parseHHMM(day.open);
    if (openM == null) continue;
    // next_open_when: o mesmo momento em texto corrido ("hoje às 18:00",
    // "amanhã às 18:00", "terça às 18:00") para o aviso da sacola e do
    // checkout — "será entregue a partir de <next_open_when>" (19/10/2026).
    if (i === 0 && nowMinutes < openM) {
      return {
        is_open_now: false,
        next_open_text: `Abre hoje às ${day.open}`,
        next_open_when: `hoje às ${day.open}`,
      };
    }
    if (i > 0) {
      const label = WEEK_LABELS[checkIdx];
      const prefix = i === 1 ? 'Abre amanhã' : `Abre ${label}`;
      const quando = i === 1 ? 'amanhã' : label.toLowerCase();
      return {
        is_open_now: false,
        next_open_text: `${prefix} às ${day.open}`,
        next_open_when: `${quando} às ${day.open}`,
      };
    }
  }

  return { is_open_now: false, next_open_text: '', next_open_when: '' };
}

/** 12.345.678/0001-90 — ou '' quando o CNPJ nao tem 14 digitos. */
function formatarCnpj(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length !== 14) return '';
  return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
}

function reais(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  const inteiro = Math.floor(n);
  return 'R$ ' + (n === inteiro ? String(inteiro) : n.toFixed(2).replace('.', ','));
}

/**
 * A barra de anuncio quando a lojista nao escreveu uma.
 *
 * Composta SO do que ela ligou: frete gratis acima de X (entrega ligada e
 * valor cadastrado), troca em ate 7 dias (e lei — art. 49 do CDC — e vale
 * pra toda loja) e o desconto do Pix (migration 309). O design trazia
 * "Frete gratis acima de R$ 299 · 5% off no Pix" fixo; decisao 16 de
 * 02/09/2026: texto comercial nasce da configuracao ou nao existe.
 */
function anuncioAutomatico({ delivery_enabled, delivery_free_above_amount, pix_discount_pct }) {
  const partes = [];
  const piso = Number(delivery_free_above_amount);
  if (delivery_enabled === true && Number.isFinite(piso) && piso > 0) {
    partes.push('Frete grátis acima de ' + reais(piso));
  }
  partes.push('Troca em até 7 dias');
  const pix = Number(pix_discount_pct);
  if (Number.isFinite(pix) && pix > 0) {
    partes.push((Number.isInteger(pix) ? String(pix) : String(pix).replace('.', ',')) + '% off no Pix');
  }
  return partes.join(' · ');
}

const DIA_CURTO = { dom: 'Dom', seg: 'Seg', ter: 'Ter', qua: 'Qua', qui: 'Qui', sex: 'Sex', sab: 'Sáb' };
const ORDEM_SEMANA = ['seg', 'ter', 'qua', 'qui', 'sex', 'sab', 'dom'];

function horaCurta(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return '';
  const h = String(parseInt(m[1], 10));
  return m[2] === '00' ? h + 'h' : h + 'h' + m[2];
}

/**
 * "Seg a sáb, 9h às 18h" — o horario num rodape, nao numa tabela.
 *
 * Agrupa dias CONSECUTIVOS com o mesmo horario; grupos diferentes viram
 * "Seg a sex, 9h às 18h · Sáb, 9h às 13h". 24h vira "Aberta 24 horas".
 * Sem horario cadastrado, ''. Horario ilegivel e ignorado (nao inventa).
 */
function resumoDeHorario(businessHours, alwaysOpen) {
  // "Sempre aberta" e a LOJA ONLINE recebendo pedido a qualquer hora, nao
  // uma boutique varando a madrugada. "Aberta 24 horas" embaixo de um
  // endereco fisico lia como isso (QA 08/09/2026, Finesse).
  if (alwaysOpen === true) return 'Pedidos online a qualquer hora';
  const h = parseBusinessHours(businessHours);
  if (!h || !Object.keys(h).length) return '';
  const grupos = [];
  for (const dia of ORDEM_SEMANA) {
    const d = h[dia];
    if (!d || d.closed) continue;
    const abre = horaCurta(d.open), fecha = horaCurta(d.close);
    if (!abre || !fecha) continue;
    const faixa = abre + ' às ' + fecha;
    const ultimo = grupos[grupos.length - 1];
    const idx = ORDEM_SEMANA.indexOf(dia);
    if (ultimo && ultimo.faixa === faixa && ultimo.fimIdx === idx - 1) {
      ultimo.fim = dia; ultimo.fimIdx = idx;
    } else {
      grupos.push({ inicio: dia, fim: dia, fimIdx: idx, faixa });
    }
  }
  if (!grupos.length) return '';
  return grupos.map((g) => {
    const dias = g.inicio === g.fim ? DIA_CURTO[g.inicio] : DIA_CURTO[g.inicio] + ' a ' + DIA_CURTO[g.fim].toLowerCase();
    return dias + ', ' + g.faixa;
  }).join(' · ');
}

function listVisibilityWhere(cidParam) {
  return `(company_id = ${cidParam} OR (
    is_group_shared = true
    AND company_id IN (
      SELECT id FROM companies
      WHERE COALESCE(NULLIF(billing_owner_company_id, id), id) = (
        SELECT COALESCE(NULLIF(billing_owner_company_id, id), id)
        FROM companies WHERE id = ${cidParam}
      )
    )
  ))`;
}

/**
 * Quantos produtos a loja TEM, nao quantos couberam no payload.
 *
 * O `LIMIT 500` abaixo e uma decisao de peso de pagina, nao de catalogo: a
 * Finesse tem 1302 produtos e a pagina ja sai com 419 KB nos 500. O
 * problema nao era o teto — era o silencio. Sem esta contagem a loja
 * afirmava "500 produtos" e 802 sumiam sem aviso, para a lojista e para a
 * cliente.
 */
// A pagina nasce com UMA pagina de produtos, nao com o catalogo. Antes
// eram 500 (419 KB na Finesse) pra desenhar 24. O resto chega pela rota
// /storefront/:slug/catalogo conforme a cliente navega.
const { POR_PAGINA, EM_ESTOQUE, COLUNA_ESTOQUE, PERSONALIZAVEL, COLUNA_PERSONALIZAVEL, NA_VITRINE, filtroDeFoto, contarPorCategoria, arvoreDeCategorias, facetasDoCatalogo, faixaDePreco } = require('./catalogoPaginado');
const LIMITE_DO_PAYLOAD = POR_PAGINA;

/**
 * Quantos produtos a loja tem, e se algum deles e personalizavel.
 *
 * `temPersonalizavel` (p-179, loja unica 3.2a): a loja mostra ao menos um
 * produto ativo com is_personalizable e customization_config, visivel na
 * vitrine (NA_VITRINE) e com foto quando a loja exige. E o que decide,
 * nas proximas partes (p-180, p-182), se a pagina leva o CSS e o JS do
 * personalizavel. Vai NA MESMA consulta da contagem, que ja percorre o
 * catalogo inteiro da loja: nenhuma ida a mais ao banco.
 *
 * Falhou, as duas respostas sao as seguras: contagem 0 (a loja abre sem
 * o aviso, como sempre) e sem personalizavel (a pagina de antes).
 */
async function contarProdutosDaLoja(cid, exigeFoto) {
  const sql = `
    SELECT COUNT(*)::int AS n,
           COALESCE(bool_or(${PERSONALIZAVEL}), false) AS tem_personalizavel
    FROM products
    WHERE ${listVisibilityWhere('$1')}
      AND is_active IS NOT FALSE
      AND ${EM_ESTOQUE}
      AND ${filtroDeFoto(exigeFoto)}
      AND ${NA_VITRINE}
  `;
  try {
    const { rows } = await db.query(sql, [cid]);
    const r = rows[0] || {};
    return { total: r.n || 0, temPersonalizavel: r.tem_personalizavel === true };
  } catch (e) {
    // Contagem e informativa: se falhar, a loja abre sem o aviso.
    return { total: 0, temPersonalizavel: false };
  }
}

/**
 * Variantes de um lote de produtos, no formato do payload publico.
 *
 * Extraido de buildStorefront em 23/08/2026 para a rota paginada usar a
 * MESMA montagem. Sem isso, a grade paginada receberia produto sem
 * `variants` e sem `in_stock`, e o cartao renderizaria diferente do
 * cartao da primeira pagina — que veio do payload embutido.
 */
async function fetchVariantesPorProduto(productIds) {
  const porProduto = {};
  if (!productIds || productIds.length === 0) return porProduto;

  // 23/05/2026: inclui pv.image_url no SELECT (Migration 129).
  // p-85 (427): promocao da variante + preco do produto (base da variante
  // sem preco proprio). Ver promoNaVitrine abaixo.
  const { rows: variantRows } = await comColunasPromo((com) => db.query(`
    SELECT pv.id, pv.product_id, pv.sku_suffix, pv.color_name,
           pv.price_override, pv.stock_qty, pv.is_active, pv.image_url, pv.image_thumb_url,
           ${com ? colunasPromo('pv') : colunasPromoNulas()},
           (SELECT p.price FROM products p WHERE p.id = pv.product_id) AS produto_price,
           COALESCE(
             json_agg(
               json_build_object('attribute', pvv.attribute_name, 'value', pvv.value)
               ORDER BY pvv.attribute_name
             ) FILTER (WHERE pvv.id IS NOT NULL),
             '[]'::json
           ) AS values
    FROM product_variants pv
    LEFT JOIN product_variant_values pvv ON pvv.variant_id = pv.id
    -- 17/12/2026 (Perfumaria fase 0, 515): o tester (nao_vende) nao aparece.
    WHERE pv.product_id = ANY($1::uuid[]) AND pv.is_active = true AND pv.nao_vende = false
    GROUP BY pv.id
    ORDER BY
      CAST(NULLIF(regexp_replace(split_part(pv.sku_suffix, '/', 1), '[^0-9]', '', 'g'), '') AS numeric) NULLS LAST,
      pv.sku_suffix ASC
  `, [productIds]));

  const agora = new Date();
  for (const v of variantRows) {
    if (!porProduto[v.product_id]) porProduto[v.product_id] = [];
    // So a promocao PROPRIA da variante muda o preco dela aqui; a que ela
    // herda do produto ja chega pelo `price` do produto (variante sem
    // preco proprio segue p.price no template).
    const promo = camposDaVariante(v, { price: v.produto_price }, agora);
    const propria = promo.em_promocao && v.promo_price !== null && v.promo_price !== undefined;
    const base = v.price_override !== null && v.price_override !== undefined
      ? parseFloat(v.price_override) : parseFloat(v.produto_price);
    porProduto[v.product_id].push({
      id: v.id, sku_suffix: v.sku_suffix,
      price_override: propria ? promo.preco_efetivo : (v.price_override !== null ? parseFloat(v.price_override) : null),
      stock_qty: parseFloat(v.stock_qty),
      image_url: v.image_url || null,
      thumb_url: v.image_thumb_url || null,
      values: v.values || [],
      // 14/11/2026 (decisao do Caio): a vitrine mostra o mesmo nome de cor do
      // Caixa, do cupom e da etiqueta (services/nomeDaCor.js). Sem cor: null.
      nome_da_cor: nomeDaCorDaVariante({ color_name: v.color_name, sku_suffix: v.sku_suffix, attributes: v.values || [] }),
      ...(propria ? { preco_de: base, em_promocao: true, promo_ends_at: promo.promo_ends_at } : {}),
    });
  }
  return porProduto;
}

/**
 * De/Por na vitrine (p-85, 08/11/2026, migration 427).
 *
 * O payload publico e lido so pelo template da loja (src/templates/
 * storefront), que soma o carrinho com `price` / `price_override`. Por
 * isso, na vitrine, PECA EM PROMOCAO sai com `price` = preco efetivo (o
 * que a cliente paga, o mesmo que o pedido cobra no servidor) e ganha
 * preco_de, em_promocao e promo_ends_at. Sem promocao o payload e
 * IDENTICO ao de antes (nenhuma chave nova), e o template nao mudou: as
 * fixtures byte a byte da vitrine seguem iguais. O "De" riscado no
 * cartao fica para um card proprio (muda o HTML de todas as lojas).
 */
function promoNaVitrine(p, mostrarPrecos) {
  if (!mostrarPrecos) return null;
  const promo = camposDoProduto(p);
  return promo.em_promocao ? promo : null;
}

/** Uma linha de produto no formato do payload publico. */
function montarProdutoPublico(p, { variantsByProduct, categoryById, primaryLinkByProduct, mostrarPrecos }) {
  const pvariants = variantsByProduct[p.id] || [];
  const hasVariants = pvariants.length > 0;
  const inStock = hasVariants ? pvariants.some(v => v.stock_qty > 0) : p.stock_qty > 0;
  const cat = categoryById[primaryLinkByProduct[p.id]] || null;
  const promo = promoNaVitrine(p, mostrarPrecos);
  return {
    id: p.id, name: p.name, description: p.description,
    price: promo ? promo.preco_efetivo : (mostrarPrecos ? parseFloat(p.price) : null),
    image_url: p.image_url,
    // Migration 317 — miniatura (ate 640px) pra grade, home e sacola.
    // NULL enquanto o job 001 nao passou; o template cai em image_url.
    thumb_url: p.image_thumb_url || null,
    gallery_urls: Array.isArray(p.gallery_urls) ? p.gallery_urls : [],
    category: p.category,
    // Migration 305 — ficha tecnica. NULL quando a lojista nao preencheu,
    // e ai a secao simplesmente nao aparece na loja.
    material: p.material || null,
    medidas:  p.medidas  || null,
    cuidados: p.cuidados || null,
    // Migration 323 — duracao do servico, em minutos. NULL pra quem nao e
    // servico; a loja so escreve "45 min" quando o numero existe.
    duration_minutes: p.duration_minutes === null || p.duration_minutes === undefined
      ? null : (parseInt(p.duration_minutes, 10) || 0),
    // Migration 323 — galeria por cor. So a peca aberta pela URL propria
    // carrega isso (produtoPublicoPorId): na GRADE seriam ate 4 fotos
    // vezes 4 cores vezes 500 pecas no mesmo payload, e o cartao da grade
    // desenha UMA foto. Quem precisar antes tem o GET /images do painel.
    // NULL = nao foi carregada; objeto, ainda que vazio = foi. Um objeto
    // vazio na grade seria indistinguivel de "esta peca nao tem galeria"
    // e a pagina buscaria de novo em toda peca do catalogo antigo.
    images: p.__galeria || null,
    category_id:   cat ? cat.id   : null,
    category_slug: cat ? cat.slug : null,
    category_path: cat ? cat.path : null,
    // Redesign 09/2026 — selo NOVO. Decidido por peca, a partir do
    // cadastro, na regra de homeDaLoja (14 dias). A vitrine Studio le a
    // mesma funcao.
    is_new: ehNovo(p.created_at),
    stock_qty: p.stock_qty, in_stock: inStock, variants: pvariants,
    ...(promo ? { preco_de: parseFloat(p.price), em_promocao: true, promo_ends_at: promo.promo_ends_at } : {}),
    // p-180: so na peca personalizavel (selo, "a partir de", botao
    // "Personalizar"). As outras nao ganham a chave: payload igual.
    ...(p.personalizavel === true ? { personalizavel: true } : {}),
  };
}

/**
 * UMA peca, no formato do payload publico, para a URL propria do produto
 * (`/<slug>/p/<id>`, 08/09/2026). Mesma regra de visibilidade da grade:
 * peca oculta, inativa, sem estoque ou sem foto (quando a loja exige)
 * devolve null — o link compartilhado de uma peca que saiu de linha abre
 * a loja, nao a peca.
 */
async function produtoPublicoPorId({ cid, id, exigeFoto, mostrarPrecos }) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return null;
  const sql = (com) => `
    SELECT id, name, description, price, image_url, image_thumb_url, gallery_urls, category, ${COLUNA_ESTOQUE}, created_at,
           material, medidas, cuidados, duration_minutes, ${com ? colunasPromo() : colunasPromoNulas()},
           ${COLUNA_PERSONALIZAVEL}
    FROM products
    WHERE ${listVisibilityWhere('$1')}
      AND id = $2
      AND is_active IS NOT FALSE
      AND ${EM_ESTOQUE}
      AND ${filtroDeFoto(exigeFoto)}
      AND ${NA_VITRINE}
    LIMIT 1
  `;
  const { rows } = await comColunasPromo((com) => db.query(sql(com), [cid, id]));
  if (!rows.length) return null;
  const p = rows[0];
  const [variantsByProduct, primaryLinkByProduct, categorias] = await Promise.all([
    fetchVariantesPorProduto([p.id]),
    // cid: num grupo, o vinculo aponta pra categoria da matriz e a loja e
    // da filial; com a empresa da loja o vinculo e traduzido pelo caminho
    // (fetchPrimaryCategoryLinks aprende isso no PR da fase 5).
    fetchPrimaryCategoryLinks([p.id], cid),
    fetchStorefrontCategories(cid),
  ]);
  const categoryById = {};
  categorias.forEach(c => { categoryById[c.id] = c; });
  // Migration 323 — a galeria por cor entra SO aqui, na peca aberta pela
  // URL propria: e a unica tela da loja que mostra mais de uma foto.
  p.__galeria = await galeriaDaPeca(p.id);
  return montarProdutoPublico(p, { variantsByProduct, categoryById, primaryLinkByProduct, mostrarPrecos });
}

/**
 * O que faz uma peca aparecer na vitrine STUDIO (e nao na loja comum).
 *
 * Personalizado nao tem estoque de prateleira nem passa pela lista de
 * destaque da loja comum: o que decide e ser personalizavel, ter o
 * configurador montado e a lojista nao ter ocultado a peca no Estoque
 * Studio. Mora aqui, ao lado de NA_VITRINE, para a lista da vitrine
 * (studioStorefront.js) e a previa do link (pecaDaVitrineStudio) lerem a
 * MESMA regra — previa de peca que a vitrine nao mostra seria um link
 * para lugar nenhum.
 */
const NA_VITRINE_STUDIO = `is_personalizable = true
          AND customization_config IS NOT NULL
          AND studio_storefront_visible IS NOT FALSE`;

/**
 * Por que a peca NAO aparece na vitrine Studio, em portugues, para o
 * Configurador do painel (QA 28/09/2026, LJ-17: o painel dizia 35 pecas
 * visiveis e a loja mostrava 31 — as quatro de fora nao tinham o
 * configurador montado, e ninguem dizia isso). `null` = aparece.
 *
 * E a leitura, peca a peca, das condicoes de NA_VITRINE_STUDIO acima,
 * de `is_active IS NOT FALSE` e da regra de foto (filtroDeFoto, migration
 * 308) que a lista da vitrine (studioStorefront.js) aplica. Mudou uma,
 * muda a outra — as duas moram aqui, lado a lado.
 *
 * @param {object} p  linha de products (is_active, is_personalizable,
 *                    customization_config, studio_storefront_visible,
 *                    image_url, gallery_urls)
 * @param {{ exigeFoto?: boolean }} [loja] require_product_image da loja
 */
function motivoOcultoNaLoja(p, { exigeFoto = false } = {}) {
  if (!p) return null;
  if (p.is_active === false) return 'Produto inativo';
  if (p.is_personalizable !== true) return 'Não é personalizável';
  if (p.studio_storefront_visible === false) return 'Oculto da loja por você';
  if (p.customization_config == null) return 'Sem campos de personalização';
  if (exigeFoto === true) {
    const temCapa = String(p.image_url || '').trim() !== '';
    const temGaleria = Array.isArray(p.gallery_urls) && p.gallery_urls.length > 0;
    if (!temCapa && !temGaleria) return 'Sem foto (a loja exige foto)';
  }
  return null;
}

/**
 * O minimo de UMA peca da vitrine Studio para a previa do link (BE-1,
 * 25/09/2026): nome, descricao, preco e fotos. `null` quando a peca nao
 * existe, e de outra loja ou a vitrine nao a mostra.
 *
 * Nao reusa produtoPublicoPorId de proposito: ele aplica a regra da loja
 * COMUM (estoque, NA_VITRINE), que esconderia a caneca personalizada sem
 * estoque — justamente o que a vitrine Studio vende — e ainda carrega
 * variantes, categorias e galeria, que a metatag nao usa. A visibilidade
 * (listVisibilityWhere) e a regra de foto (filtroDeFoto) sao as mesmas.
 */
async function pecaDaVitrineStudio({ cid, id, exigeFoto }) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return null;
  const { rows } = await db.query(
    `SELECT id, name, description, price, image_url, image_thumb_url, gallery_urls
       FROM products
      WHERE ${listVisibilityWhere('$1')}
        AND id = $2
        AND is_active IS NOT FALSE
        AND ${NA_VITRINE_STUDIO}
        AND ${filtroDeFoto(exigeFoto)}
      LIMIT 1`,
    [cid, id]
  );
  return rows[0] || null;
}

/**
 * O endereco publico da loja: o dominio proprio quando ativo, senao
 * loja.getaura.com.br/<slug>. Uma funcao so para o payload da loja comum
 * e para a casca da vitrine Studio — canonica diferente para a mesma
 * loja e o Google indexando duas.
 */
function urlDaLoja(config) {
  const c = config || {};
  return (c.custom_domain && c.custom_domain_status === 'active')
    ? `https://${c.custom_domain}`
    : `https://loja.getaura.com.br/${c.slug}`;
}

/**
 * `{ main: [...], by_color: {...} }` de UMA peca (migration 323).
 *
 * UMA query, sempre — inclusive com `cid`. A peca aberta pela grade
 * precisa da galeria depois que o payload ja saiu (a grade nao carrega
 * foto de cor: seriam 4 fotos x 4 cores x 500 pecas para um cartao que
 * desenha uma), e uma consulta por COR ali dentro seria uma cascata de
 * round-trips na pagina que mais converte da loja.
 *
 * Com `cid`, o EXISTS aplica a MESMA visibilidade da grade: peca de outra
 * empresa, inativa ou nao compartilhada devolve galeria vazia em vez de
 * 403 — quem chama e a loja aberta, e ali "nao tem foto extra" e a
 * resposta certa para tudo que a pessoa nao deveria estar vendo.
 *
 * Loja aberta e o lugar onde um erro custa venda: base sem a migration
 * (42P01) devolve a galeria vazia e a pagina abre com a foto de sempre.
 */
async function galeriaDaPeca(productId, cid) {
  const vazia = { main: [], by_color: {} };
  if (!/^[0-9a-f-]{36}$/i.test(String(productId || ''))) return vazia;
  // Dentro do EXISTS, `id`, `is_active` e `company_id` sao os de
  // `products` (escopo mais interno) — `product_images` tambem tem
  // company_id, e sem a subconsulta a coluna ficaria ambigua.
  const gate = cid
    ? `AND EXISTS (
         SELECT 1 FROM products
          WHERE id = $1 AND is_active IS NOT FALSE
            AND ${listVisibilityWhere('$2')}
       )`
    : '';
  try {
    const { rows } = await db.query(
      `SELECT id, color_hex, url, thumb_url, position
         FROM product_images
        WHERE product_id = $1
        ${gate}
        ORDER BY color_hex NULLS FIRST, position ASC, created_at ASC`,
      cid ? [productId, cid] : [productId]
    );
    return agruparGaleria(rows);
  } catch (e) {
    if (e.code !== '42P01') console.error('[storefront] galeria da peca:', e.message);
    return vazia;
  }
}

async function fetchStorefrontProducts(cid, featuredIds, _hiddenIds, exigeFoto) {
  const visibility = listVisibilityWhere('$1');
  // migration 308. Entra nos DOIS caminhos abaixo — o curado e o normal.
  // Aplicar so num deles faria a loja com destaques ignorar a regra.
  const comFoto = filtroDeFoto(exigeFoto);

  if (featuredIds && featuredIds.length > 0) {
    // NA_VITRINE ja diz QUEM aparece; o ANY aqui seria a mesma regra
    // escrita duas vezes. O array segue como ORDEM da curadoria.
    const sql = (com) => `
      SELECT id, name, description, price, image_url, image_thumb_url, gallery_urls, category, ${COLUNA_ESTOQUE}, created_at,
             material, medidas, cuidados, duration_minutes, ${com ? colunasPromo() : colunasPromoNulas()},
             ${COLUNA_PERSONALIZAVEL}
      FROM products
      WHERE ${visibility}
        AND is_active IS NOT FALSE
        AND ${EM_ESTOQUE}
        AND ${comFoto}
        AND ${NA_VITRINE}
      ORDER BY array_position($2, id::text)
      LIMIT ${LIMITE_DO_PAYLOAD}
    `;
    const { rows } = await comColunasPromo((com) => db.query(sql(com), [cid, featuredIds]));
    return rows;
  }

  const sql = (com) => `
    SELECT id, name, description, price, image_url, image_thumb_url, gallery_urls, category, ${COLUNA_ESTOQUE}, created_at,
           material, medidas, cuidados, duration_minutes, ${com ? colunasPromo() : colunasPromoNulas()},
           ${COLUNA_PERSONALIZAVEL}
    FROM products
    WHERE ${visibility}
      AND is_active IS NOT FALSE
      AND ${EM_ESTOQUE}
      AND ${comFoto}
      AND ${NA_VITRINE}
    ORDER BY created_at DESC
    LIMIT ${LIMITE_DO_PAYLOAD}
  `;
  const { rows } = await comColunasPromo((com) => db.query(sql(com), [cid]));
  return rows;
}

// ── D3 (18/08/2026): taxonomia no payload público ────────────
//
// REGRA INEGOCIÁVEL: ADICIONA, NUNCA REMOVE. O campo `category` (texto)
// continua em cada produto pelo mesmo princípio do dual-write da
// migration 259 -- consumidor que lê o payload hoje (template da
// vitrine, integração externa, app) não pode quebrar. Depreciação só
// quando a lista de leitores estiver vazia.
//
// Só categorias com is_visible_storefront entram: a árvore interna do
// lojista não é necessariamente a navegação que ele quer pública.
//
// O `slug` sai no payload de propósito -- é a semente das URLs
// canônicas por categoria da fase de vitrine.
//
// Defensivo: sem as migrations 257/258 (42P01/42703) devolve vazio e o
// payload sai idêntico ao de antes (CLAUDE.md, armadilhas 1 e 10).

async function fetchStorefrontCategories(cid) {
  try {
    const { rows } = await db.query(
      `SELECT id, name, slug, path, depth, parent_id, sort_order
         FROM product_categories
        WHERE company_id = $1
          AND type = 'product'
          AND is_visible_storefront IS NOT FALSE
        ORDER BY depth, sort_order NULLS LAST, name`,
      [cid]
    );
    return rows;
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') return [];
    throw e;
  }
}

// Vínculo PRIMÁRIO de cada produto. Secundárias ficam de fora do payload
// v1: navegação por faceta é da fase de vitrine, e mandar todos os
// vínculos agora inflaria o payload sem consumidor.
/**
 * @param cid  a empresa DA LOJA. Num grupo (Davi Calcados: matriz + Villa
 *   Branca) o produto compartilhado esta vinculado a categoria da MATRIZ,
 *   e a loja da filial so conhece as categorias dela — o vinculo nao
 *   casava com nada e a peca saia sem trilha ("Inicio / Chinelos", sem
 *   o genero; QA 08/09/2026). As arvores sao espelhadas: o vinculo e
 *   traduzido pra categoria da loja com o MESMO caminho quando ela
 *   existe; senao fica o id original (loja sem grupo nao muda nada).
 */
async function fetchPrimaryCategoryLinks(productIds, cid) {
  if (!productIds.length) return {};
  try {
    const { rows } = cid
      ? await db.query(
        `SELECT l.product_id, COALESCE(mesma.id, l.category_id) AS category_id
           FROM product_category_links l
           JOIN product_categories c ON c.id = l.category_id
           LEFT JOIN product_categories mesma
             ON mesma.company_id = $2 AND mesma.path = c.path AND mesma.type = c.type
          WHERE l.product_id = ANY($1::uuid[]) AND l.is_primary`,
        [productIds, cid]
      )
      : await db.query(
        `SELECT product_id, category_id
           FROM product_category_links
          WHERE product_id = ANY($1::uuid[]) AND is_primary`,
        [productIds]
      );
    const map = {};
    rows.forEach(r => { map[r.product_id] = r.category_id; });
    return map;
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') return {};
    throw e;
  }
}

async function buildStorefront(config) {
  const cid = config.company_id;
  const featuredIds = parseFeaturedIds(config.featured_product_ids);
  const hiddenIds   = parseHiddenIds(config.hidden_product_ids);

  // migration 308 — a lojista pode pedir que so pecas com foto
  // aparecam. O valor vem do SELECT * da rota; base sem a migration
  // devolve undefined, que filtroDeFoto trata como desligado.
  const exigeFoto = config.require_product_image === true;

  const products = await fetchStorefrontProducts(cid, featuredIds, hiddenIds, exigeFoto);
  const { total: catalogoTotal, temPersonalizavel } = await contarProdutosDaLoja(cid, exigeFoto);
  // Barra de categorias: vem do BANCO, nao dos produtos carregados. Ver
  // contarPorCategoria — com paginacao de 24, derivar da pagina mostrava
  // so as categorias que caiam nela.
  // A barra prefere a ARVORE. So cai no texto plano quando a loja nao
  // tem arvore povoada — hoje 4 das lojas em producao tem, e as outras
  // nao podem parar de funcionar por causa disso.
  let categoriasComTotal = [];
  let arvoreBarra = [];
  try {
    arvoreBarra = await arvoreDeCategorias({ cid, visibilityWhere: listVisibilityWhere('$1'), exigeFoto });
  } catch (e) {
    // GRITA. Este catch era mudo e escondeu um 42702 (company_id ambiguo)
    // por horas na Davi Calcados: a loja caiu na barra plana e nada no log
    // dizia por que. Cair na barra plana continua certo; cair em silencio,
    // nao. Mesmo motivo do catch de facetasDoCatalogo.
    console.error('[storefront] arvore de categorias indisponivel (' + e.code + '), barra plana:', e.message);
    arvoreBarra = [];
  }
  // Facetas de tamanho e cor. Vem do banco inteiro, nao da pagina 1: com
  // paginacao de 24, derivar dos produtos carregados daria um filtro que
  // muda de opcoes conforme a pessoa navega.
  let facetas = {};
  try {
    facetas = await facetasDoCatalogo({ cid, visibilityWhere: listVisibilityWhere('$1'), exigeFoto });
  } catch (e) {
    // Ver o catch de facetasDoCatalogo: silencio aqui ja escondeu dois
    // bugs de SQL em producao.
    console.error('[storefront] facetas indisponiveis:', e.message);
    facetas = {};
  }

  if (!arvoreBarra.length) {
    try {
      categoriasComTotal = await contarPorCategoria({ cid, visibilityWhere: listVisibilityWhere('$1'), exigeFoto });
    } catch (e) { categoriasComTotal = []; }
  }

  // D3: árvore + vínculo primário. Só categorias visíveis na vitrine
  // entram, e o produto só recebe categoria que esteja nesse conjunto --
  // produto compartilhado de outra empresa não pode arrastar a categoria
  // dela para o payload público desta loja.
  // Faixa de preco (redesign 09/2026): a pagina de categoria desenha as
  // faixas a partir do menor e do maior preco da loja. null = sem filtro.
  facetas.preco = await faixaDePreco({ cid, visibilityWhere: listVisibilityWhere('$1'), exigeFoto });

  const categories = await fetchStorefrontCategories(cid);
  const categoryById = {};
  categories.forEach(c => { categoryById[c.id] = c; });
  const primaryLinkByProduct = await fetchPrimaryCategoryLinks(products.map(p => p.id), cid);

  // Blocos da home (redesign 09/2026). As linhas vem cruas do servico e
  // passam por montarProdutoPublico com os MESMOS mapas da grade — o
  // cartao de "Mais vendidos" e o cartao da pagina 2 sao o mesmo cartao.
  // Os produtos dos blocos podem nao estar na pagina 1, entao as
  // variantes deles sao buscadas junto.
  const mostrarPrecos = config.show_prices !== false;
  const homeBruta = await montarHome({
    cid, visibilityWhere: listVisibilityWhere('$1'), exigeFoto,
  });
  const idsDaHome = []
    .concat(homeBruta.mais_vendidos, homeBruta.ultimas_unidades, homeBruta.novidades)
    .map(p => p.id);
  const idsComVariante = Array.from(new Set(products.map(p => p.id).concat(idsDaHome)));
  const variantsByProduct = await fetchVariantesPorProduto(idsComVariante);
  const linksDaHome = await fetchPrimaryCategoryLinks(idsDaHome, cid);

  const mapear = (p) => montarProdutoPublico(p, {
    variantsByProduct, categoryById,
    primaryLinkByProduct: Object.assign({}, linksDaHome, primaryLinkByProduct),
    mostrarPrecos,
  });
  const home = {
    mais_vendidos:    homeBruta.mais_vendidos.map(p => Object.assign(mapear(p), { vendidos: p.vendidos })),
    ultimas_unidades: homeBruta.ultimas_unidades.map(p => Object.assign(mapear(p), { restam: p.restam })),
    novidades:        homeBruta.novidades.map(mapear),
  };

  // Capa das categorias de topo: banner da lojista, ou a foto da peca
  // mais vendida da subarvore. A tira ja saia pronta; ganha `capa_url` e
  // continua mandando `banner_url` pra quem ja le.
  const tira = montarTira(arvoreBarra);
  if (tira.length) {
    let capas = {};
    try {
      capas = await capasDasCategorias({ cid, visibilityWhere: listVisibilityWhere('$1'), exigeFoto });
    } catch (e) {
      console.error('[home] capas de categoria falharam (' + e.code + '):', e.message);
    }
    for (const c of tira) {
      c.capa_url = c.banner_url || capas[c.caminho] || null;
      c.capa_origem = c.banner_url ? 'banner' : (capas[c.caminho] ? 'produto' : null);
    }
  }

  const { rows: companies } = await db.query(
    `SELECT trade_name, legal_name, logo_url, cnpj FROM companies WHERE id = $1`, [cid]);
  const company = companies[0] || {};

  // Fase 2 (21/05/2026): detecta gateway MP para expor has_card e corrigir has_pix
  // tq-94: conexão por OAuth que caiu não conta (services/mpGateway).
  const hasMpGateway = await mpGatewaySvc.temGatewayAtivo(db, cid);

  const hasStaticPix = !!(config.pix_key && String(config.pix_key).trim());
  const hasPix = hasStaticPix || hasMpGateway;
  // Migration 121: card_enabled toggle (default true se coluna não existe)
  const cardEnabled = config.card_enabled !== false;
  const payOnDeliveryEnabled = !!config.pay_on_delivery_enabled;

  const banners = parseBanners(config.banners, config.cover_url, config.tagline, config.description);
  // O que a lojista LIGOU: os selos padrao e a faixa do banner A (p-180)
  // leem do mesmo objeto.
  const cfgDosSelos = {
    has_pix: hasPix, has_card: hasMpGateway && cardEnabled, pay_on_delivery_enabled: payOnDeliveryEnabled,
    delivery_enabled: config.delivery_enabled || false,
    delivery_free_above_amount: config.delivery_free_above_amount,
    delivery_eta_text: config.delivery_eta_text || null,
    pickup_enabled: config.pickup_enabled !== false, pickup_eta_text: config.pickup_eta_text || null,
    whatsapp: config.whatsapp || null,
  };
  const serviceCards = parseServiceCards(config.service_cards, cfgDosSelos);
  // p-180: o banner A so existe na loja com personalizavel E com o modelo
  // escolhido no Meu Site (banner_personalizados.ativo). Sem isso, nenhuma
  // consulta a mais e nenhuma chave nova: a home de hoje.
  const bannerPersonalizado = temPersonalizavel
    ? await montarBannerPersonalizados({ config, cid, visibilityWhere: listVisibilityWhere('$1'), cfgDosSelos })
    : null;

  const businessHours = parseBusinessHours(config.business_hours);
  // always_open chega undefined enquanto a migration 310 nao rodou; o
  // `=== true` la dentro trata isso como "nao e 24h", que e o padrao.
  const alwaysOpen = config.always_open === true;
  const { is_open_now, next_open_text, next_open_when } = computeOpenState(businessHours, alwaysOpen);

  const nomeDaLoja = config.site_name || nomeDaLojaPelaRegra(company, 'Loja');

  // p-118: promocao no ar no catalogo INTEIRO (a pagina so carrega a
  // primeira pagina de pecas) e a campanha de Black Friday. As chaves so
  // entram quando valem: loja sem promocao no ar recebe o payload de antes.
  // Loja que esconde os precos nao mostra riscado nem faixa: nem pergunta.
  let chavesDaCampanha = {};
  if (mostrarPrecos) {
    try {
      const resumo = await resumoDasPromocoes({ cid, visibilidade: listVisibilityWhere('$1'), exigeFoto });
      chavesDaCampanha = chavesDoPayload(config, resumo, nomeDaLoja);
    } catch (e) {
      // A loja abre sem a faixa; o erro aparece no log.
      console.error('[storefront] resumo das promocoes (' + e.code + '):', e.message);
    }
  }

  return {
    site: {
      name:          nomeDaLoja,
      tagline:       config.tagline       || '',
      description:   config.description   || '',
      primary_color: config.primary_color || '#7c3aed',
      accent_color:  config.accent_color  || config.secondary_color || '#a78bfa',
      dark_mode:     !!config.dark_mode,
      font_family:   config.font_family   || 'classic',
      card_style:    config.card_style    || 'editorial',
      announcement_bar: config.announcement_bar || '',
      logo_url:      config.logo_url  || company.logo_url || null,
      cover_url:     config.cover_url || null,
      // Redesign 09/2026: o rodape em tres colunas mostra o CNPJ ao lado
      // do copyright, como todo e-commerce. Vem de companies, ja lido.
      cnpj:          company.cnpj || null,
      cnpj_formatado: formatarCnpj(company.cnpj),
      // GA4 e Pixel (04/09/2026) — gravados pelo painel desde a migration
      // 220 e nunca lidos por loja nenhuma. Ver services/rastreadores.js.
      rastreadores:  rastreadoresDaLoja(config),
      // Barra de anuncio composta do que a lojista LIGOU (fase 3). So
      // vale quando ela nao escreveu a dela. '' = sem barra.
      announcement_auto: anuncioAutomatico({
        delivery_enabled: config.delivery_enabled || false,
        delivery_free_above_amount: config.delivery_free_above_amount,
        pix_discount_pct: Number(config.pix_discount_pct) || 0,
      }),
      // "Seg a sáb, 9h às 18h" pro rodape. '' quando nao ha horario.
      horario_resumo: resumoDeHorario(businessHours, alwaysOpen),
      banners,
      service_cards: serviceCards,
      is_open_now,
      next_open_text,
      next_open_when,
    },
    contact: {
      phone:     config.phone     || '',
      whatsapp:  config.whatsapp  || '',
      instagram: config.instagram || '',
      address:   config.address   || '',
      pickup_address: config.pickup_address || null,
      // 02/09/2026 — Instagram, TikTok e Facebook no rodape. Ja normalizado
      // (o @ limpo e o endereco), pra que as duas lojas desenhem o mesmo
      // link sem cada uma refazer o parse. Vazio = a linha nao aparece.
      redes: montarRedes(config),
    },
    business_hours: businessHours,
    // Quem desenha a grade de horarios precisa saber que ela nao vale:
    // com always_open, business_hours fica no banco mas nao decide nada.
    always_open: alwaysOpen,
    settings: {
      show_prices:      config.show_prices !== false,
      show_stock:       config.show_stock  || false,
      pickup_enabled:   config.pickup_enabled   !== false,
      delivery_enabled: config.delivery_enabled || false,
      // migration 288 — retirada por app (cliente contrata Uber/99).
      // Default false: a modalidade so aparece depois que a lojista liga.
      courier_pickup_enabled: config.courier_pickup_enabled === true,
      delivery_fee:     parseFloat(config.delivery_fee) || 0,
      has_pix:                  hasPix,
      // Migration 121: has_card respeita card_enabled toggle
      has_card:                 hasMpGateway && cardEnabled,
      // Migration 301 — teto de parcelas declarado pela lojista. Sem
      // cartao nao ha o que parcelar, entao o campo so sai com has_card.
      card_max_installments: (hasMpGateway && cardEnabled)
        ? (config.card_max_installments || null)
        : null,
      pay_on_delivery_enabled:  payOnDeliveryEnabled,
      // tq-44: as formas de pagar na entrega (cash, card, pix) entram SO
      // quando a loja marcou alguma. Sem a chave, a pagina e o checkout das
      // outras lojas saem byte a byte iguais (ver formasNaEntregaNoPayload).
      ...formasNaEntregaNoPayload(config),
      pickup_eta_text:   config.pickup_eta_text   || null,
      delivery_eta_text: config.delivery_eta_text || null,
      delivery_pricing_mode: config.delivery_pricing_mode || 'flat',
      delivery_free_above_amount: config.delivery_free_above_amount != null
        ? parseFloat(config.delivery_free_above_amount)
        : null,
    },
    products: products.map(p => montarProdutoPublico(p, {
      variantsByProduct, categoryById, primaryLinkByProduct,
      mostrarPrecos,
    })),
    // Redesign 09/2026 — os blocos da home, ja no formato de produto da
    // grade: { mais_vendidos[], ultimas_unidades[] (com `restam`),
    // novidades[] (com `is_new`) }. Lista vazia = o bloco nao aparece.
    home,
    total_products: products.length,
    // Quantos a loja tem de verdade — ver contarProdutosDaLoja.
    catalog_total: catalogoTotal,
    payload_limit: LIMITE_DO_PAYLOAD,
    // [{ nome, total }] — ver contarPorCategoria.
    categorias_barra: categoriasComTotal,
    // [] quando a loja nao tem arvore — o cliente decide qual usar.
    categorias_arvore: arvoreBarra,
    // Tira de categorias da home: so o primeiro nivel, e so a partir de
    // tres. Vazia = a loja nao desenha nada, sem precisar saber do
    // limiar. Ver services/tiraDeCategorias.js.
    tira_de_categorias: tira,
    facetas,
    // Migration 309. 0 = nao mostra nada no cartao.
    pix_discount_pct: Number(config.pix_discount_pct) || 0,
    // Migration 306 — politica de troca do rodape. NULL faz o template
    // usar o texto padrao.
    politica_troca: config.politica_troca || null,
    // Migration 401 — titulo e texto do bloco do WhatsApp escritos pela
    // lojista. NULL = o texto de hoje ("Duvida sobre tamanho ou
    // modelo?"). Base sem a migration devolve undefined, que vira null.
    whats_bloco: {
      titulo: config.whats_bloco_titulo || null,
      texto: config.whats_bloco_texto || null,
    },
    // tq-58 — "Sobre esta peça" e "Dúvida sobre tamanho ou modelo?" sao
    // textos de loja de roupa. company_segment vem da rota da pagina
    // (JOIN companies); sem ele, os textos de roupa de sempre. Fica FORA
    // do storeData (o <script> copia campo a campo): a pagina recebe o
    // texto ja resolvido no servidor.
    textos_da_frente: textosDaFrente(config.company_segment),
    // Rodape institucional JA RESOLVIDO. A vitrine Studio nao remonta a
    // lista de formas nem repete o texto padrao: se repetisse, uma
    // correcao no texto valeria numa loja e nao na outra.
    rodape_institucional: montarRodape({
      has_pix: hasPix,
      has_card: hasMpGateway && cardEnabled,
      pay_on_delivery_enabled: payOnDeliveryEnabled,
    }, config.politica_troca),
    // D3: lista FLAT com parent_id -- o cliente deriva a hierarquia, mesmo
    // formato que o GET /product-categories já usa (contrato §10). Vazia
    // em base sem as migrations 257/258.
    categories: categories.map(c => ({
      id: c.id, name: c.name, slug: c.slug,
      path: c.path, depth: c.depth, parent_id: c.parent_id,
    })),
    // URL canônica da loja — custom domain quando ativo, senão loja.getaura.com.br/slug.
    // Consumida pelo aura-app (TabMeuSite) para exibir o link correto ao operador.
    storefront_url: urlDaLoja(config),
    // p-118: tem_promocao e campanha, so quando valem (services/campanhaDaLoja.js).
    ...chavesDaCampanha,
    // p-179: so na loja que mostra produto personalizavel (ver
    // contarProdutosDaLoja). Sem ele, a chave nao existe e o payload e a
    // pagina saem byte a byte iguais (lojaSemPersonalizavel.fixture.test.js).
    ...(temPersonalizavel ? { tem_personalizavel: true } : {}),
    // p-180: o banner A da home (bannerPersonalizados.js), so quando vale.
    ...(bannerPersonalizado ? { banner_personalizado: bannerPersonalizado } : {}),
  };
}

module.exports = {
  // parseHHMM so e exportado pra teste: ver __tests__/horario24h.test.js.
  // computeOpenState ja saia daqui embaixo.
  parseHHMM,
  // So pra teste (p-179): a contagem e o tem_personalizavel no banco de
  // verdade, em lojaTemPersonalizavel.banco.test.js.
  contarProdutosDaLoja,
  buildStorefront, parseFeaturedIds, parseHiddenIds, computeOpenState,
  formasNaEntregaNoPayload,
  // URL propria do produto (08/09/2026).
  produtoPublicoPorId,
  // Previa do link na vitrine Studio (BE-1, 25/09/2026): a peca, a regra
  // de quem aparece la e o endereco publico da loja.
  pecaDaVitrineStudio, NA_VITRINE_STUDIO, urlDaLoja,
  // Configurador (QA 28/09/2026): por que a peca nao esta na vitrine.
  motivoOcultoNaLoja,
  // Exportado pra teste: o formato interno `#cat=/caminho` e contrato
  // com o painel (aura-app, destinoDoCta.ts).
  destinoDoCta,
  // Fase 3: barra de anuncio composta, horario do rodape, CNPJ.
  anuncioAutomatico, resumoDeHorario, formatarCnpj, selosPadrao,
  // Vitrine Studio (Fase 5): os selos escritos pela lojista, sem os
  // padroes da loja comum — a vitrine Studio tem os automaticos dela.
  selosDaLojista, SELOS_DE_FABRICA,
  // Exportados em 19/08/2026 (S1) para o storefront do Studio montar a
  // MESMA arvore de categorias que a loja comum, em vez de uma segunda
  // implementacao. As duas regras que importam vivem aqui e valem para
  // os dois: so categoria com is_visible_storefront entra, e so o
  // vinculo primario sai no payload.
  fetchStorefrontCategories, fetchPrimaryCategoryLinks,
  // A regra de visibilidade mora AQUI e e exportada em vez de
  // reimplementada: duas versoes da mesma regra e como produto de outra
  // empresa vaza para a loja errada.
  listVisibilityWhere,
  LIMITE_DO_PAYLOAD,
  // Usados pela rota paginada, pra grade nao montar produto de um
  // jeito diferente do payload embutido.
  fetchVariantesPorProduto, montarProdutoPublico,
  // Migration 323 — a galeria por cor de UMA peca, com a visibilidade da
  // grade. A pagina do produto aberta pela grade busca por aqui.
  galeriaDaPeca,
  // So pra teste: a regra "CTA apenas com destino http(s) de verdade"
  // vive no parse, e o teste precisa exercita-la sem subir banco.
  parseBanners,
  // A regra de "sem banner proprio", lida pela vitrine Studio e pelo painel.
  bannersAutomaticos, ehBannerDeFabrica, BANNERS_DE_FABRICA,
};
