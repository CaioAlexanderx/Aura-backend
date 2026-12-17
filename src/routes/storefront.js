// ============================================================
// AURA. — Storefront Público (sem auth)
// GET  /storefront/:slug                     — JSON API
// GET  /storefront/:slug/page                — HTML renderizado (vitrine pública)
// GET  /storefront/:slug/produto/:id/fotos  — Galeria por cor de uma peca (323)
// GET  /storefront/:slug/shipping-quote      — Calcula frete por CEP (Fase 5b)
// POST /storefront/:slug/sacola/precos       — Preco de agora dos itens da sacola (p-124)
// POST /storefront/:slug/order               — Cria pedido (Pix, cartão, ou na entrega)
// POST /storefront/:slug/order/:oid/upload-proof — Cliente envia comprovante de Pix
// POST /storefront/:slug/order/:oid/mark-as-paid — Cliente avisa que pagou
// GET  /storefront/:slug/order/:oid          — Poll status do pedido
// GET  /storefront/:slug/{c/:cat,sacola,finalizar,pedido/:token,orcamento,
//      acompanhar/:token,aprovacao/:token} — casca da vitrine Studio (BE-1);
//      loja comum: 302 para a home
//
// MP Fase 2 (21/05/2026): CheckoutPro para pagamento com cartão.
// payment_method=card cria preferência MP e retorna init_point para
// redirect do cliente ao hosted checkout do MP.
//
// Patch (21/05/2026): JOIN companies pra obter trade_name; passa cpfNorm
// + company_display_name à createMpPreference.
//
// Migration 121 (21/05/2026): hasCard respeita config.card_enabled.
// Lojista pode pausar cartão sem deletar credenciais MP.
//
// Custom domain (22/05/2026): back_urls usam custom_domain quando configurado
// e active; corrigido prefixo /api/v1/ que faltava no backBase.
//
// fix (22/05/2026): notifyPaymentConfirmed chamado diretamente para on_delivery
// (pedido já nasce confirmed). notifyNewOrder removido — era no-op.
// Pix/Cartão recebem notificações apenas após confirmação via webhook MP ou approve-payment.
// ============================================================
'use strict';

const router              = require('express').Router();
const db                  = require('../config/database');
const notify              = require('../services/digitalOrderNotifications');
const buildStorefrontPage = require('../templates/storefrontPage');
const { noitesDaVitrine } = require('../services/noites');
const { PAGINA_LOJA_NAO_ENCONTRADA } = require('../templates/lojaNaoEncontrada');
const {
  buildStorefront, listVisibilityWhere,
  // A pagina 2 monta o produto com o MESMO codigo da pagina 1.
  fetchVariantesPorProduto, montarProdutoPublico,
  fetchStorefrontCategories, fetchPrimaryCategoryLinks, parseFeaturedIds,
  // URL propria do produto (08/09/2026).
  produtoPublicoPorId,
  // Galeria por cor de UMA peca (migration 323), com a visibilidade da grade.
  galeriaDaPeca,
  // Previa do link da vitrine Studio (BE-1, 25/09/2026).
  pecaDaVitrineStudio, urlDaLoja,
  // Pedido com a loja fechada (19/10/2026): o mesmo calculo do selo.
  computeOpenState,
} = require('../services/storefrontBuilder');
// Empresa em modo Studio: este endereco serve a vitrine de
// personalizados, nao a loja comum. Ver services/vitrineStudioShell.js.
const {
  ehLojaStudio, ehLojaUnica, montarVitrineStudio, cspDaVitrineStudio, metatagsDaVitrineStudio,
  // p-182: o personalizador no quadro da loja comum.
  cspDoQuadro, montarQuadroDoPersonalizador, paginaDoQuadroIndisponivel,
} = require('../services/vitrineStudioShell');
// Loja comum que recebe um endereco da vitrine Studio volta para a home
// pelo mesmo host por onde chegou (BE-1).
const { caminhoDaHomeDaLoja } = require('../middleware/customDomain');
// Fotos pelo r2.getaura.com.br em vez do r2.dev (tq-65) — ver o servico.
const { fotosPeloDominioProprio, fotosPeloDominioProprioNoJson } = require('../services/fotosPeloDominioProprio');
const { paginaDoCatalogo, facetasDoCatalogo, faixaDePreco, PERSONALIZAVEL } = require('../services/catalogoPaginado');
const { normalizarTamanho } = require('../services/tamanhosDaLoja');
const { generatePix }     = require('../services/pixService');
// p-85 (427) + p-124: as pecas do pedido e o preco efetivo (De/Por). O mesmo
// modulo responde o pedido e a sacola (POST /sacola/precos).
const itensDoPedido = require('../services/itensDoPedidoOnline');
// p-123a (migration 452): o item do pedido guarda se saiu na promocao, como
// o item do Caixa (sale_items, 428) — "Vendas na promocao" conta a loja.
const vendaNaPromocao = require('../services/vendaNaPromocao');
const { uploadToR2 }      = require('../utils/r2Storage');
const { onOrderConfirmed } = require('../services/digitalOrderConfirmation');
const { createMpPixPayment, createMpPreference } = require('../services/mpService');
const mpGatewaySvc = require('../services/mpGateway');
const { calculateShippingQuote } = require('../services/shippingQuote');
// A home da loja sai da memoria por 60 s (10/09/2026).
const { entradaLembrada, lembrarPagina } = require('../services/cacheDaPaginaDaLoja');
const { COURIER, validateCourierPickup } = require('../services/courierPickup');
const { lerAtribuicao, gravarAtribuicao } = require('../services/atribuicaoDoPedido');
const lojaEvents          = require('../services/lojaEvents');
// A MESMA validacao de CPF/CNPJ nas duas lojas (services/cpfCnpj.js).
const { validateCpfCnpj } = require('../services/cpfCnpj');
// Toque repetido no checkout nao vira pedido novo (migration 416, 27/10/2026).
const pedidoIdem          = require('../services/pedidoOnlineIdempotente');
const pedidoSemPix        = require('../services/pedidoSemPix');
// Pagar na entrega com forma e troco; pedido espera o aceite (tq-44).
const pagarNaEntrega      = require('../services/pagarNaEntrega');
const aceiteDoPedido      = require('../services/aceiteDoPedido');
// Peca personalizavel no pedido da loja comum (p-184, loja unica 3.4b):
// a cotacao e as faixas do Studio, a etapa da Fila e o prazo do Pix de 72 h.
const { carregarFaixas, itensParaCobranca } = require('../services/precoDoStudio');
const { etapaInicialDoPedido, ETAPA_COM_PERSONALIZACAO, ETAPA_SEM_PERSONALIZACAO } = require('../services/personalizavel');
const { PRAZO_HORAS_STUDIO } = require('../jobs/lojaPixExpiradoJob');
// Sentinela: a chave ja tem pedido gravado — desfaz a transacao e responde
// com o pedido que existe.
const PEDIDO_REPETIDO     = Symbol('pedido-repetido');

// listVisibilityWhere vive em services/storefrontBuilder.js e e
// importada acima. A copia local daqui era IDENTICA (conferido por
// diff) — e regra de visibilidade duplicada e como produto de outra
// empresa vaza pra loja errada quando so uma das copias e corrigida.

router.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Request-ID');
  res.setHeader('Access-Control-Max-Age', '600');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// O endereco publico da API vive em config/enderecoDaApi.js — o mesmo que
// a pagina injeta. Os dois TEM que concordar: divergiu, o CSP bloqueia a
// chamada e o sintoma e identico ao de servidor fora do ar.
const { enderecoDaApi } = require('../config/enderecoDaApi');
const STOREFRONT_API_BASE = enderecoDaApi();

// GA4 e Pixel (04/09/2026): hosts do mesmo modulo que injeta os scripts.
const { HOSTS_DOS_RASTREADORES: RASTREIO } = require('../services/rastreadores');
const STOREFRONT_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com " + RASTREIO.script.join(' '),
  "script-src-attr 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https://cloudflareinsights.com https://viacep.com.br https://brasilapi.com.br " + STOREFRONT_API_BASE + " " + RASTREIO.connect.join(' '),
  "font-src 'self' data: https://fonts.gstatic.com",
  "frame-ancestors *",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

// p-182 (loja unica 3.3b): a loja com peca personalizavel abre o
// personalizador num quadro servido pelo PROPRIO host da loja
// (/<slug>/personalizar/<id>, abaixo). `frame-src 'self'` diz isso com
// todas as letras: hoje o default-src 'self' ja cobre, e a linha segura o
// quadro se alguem apertar o default-src. So nessa loja: a de quem nao tem
// personalizavel sai com a CSP de sempre, byte a byte.
const STOREFRONT_CSP_COM_QUADRO = STOREFRONT_CSP + "; frame-src 'self'";
function cspDaLoja(data) {
  return data && data.tem_personalizavel === true ? STOREFRONT_CSP_COM_QUADRO : STOREFRONT_CSP;
}

router.get('/:slug', async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT * FROM digital_channel_config WHERE slug = $1 AND is_published = true`,
      [req.params.slug.toLowerCase().trim()]);
    if (!rows.length) return res.status(404).json({ error: 'Loja nao encontrada' });
    res.json(await buildStorefront(rows[0]));
  } catch (err) {
    console.error('storefront error:', err);
    res.status(500).json({ error: 'Erro' });
  }
});

// ─────────────────────────────────────────────
// Catalogo paginado (23/08/2026)
//
// A loja mandava 500 produtos de uma vez e escrevia no rodape "Mais 802
// no catalogo — use a busca". Pra quem esta comprando, essa frase diz
// "nao vamos te atender". Agora a grade pagina de verdade, e o filtro de
// categoria, a busca e a ordenacao vao ao SERVIDOR — com paginacao real,
// filtrar so o que esta carregado esconderia resultado.
// ─────────────────────────────────────────────

/**
 * O rotulo que o cliente manda vira os valores GRAVADOS no banco.
 *
 * O filtro mostra "M"; o banco tem "m" e "M". Mostra "Preto"; o banco tem
 * os hex daquela familia. Traduzir aqui e o que faz o clique encontrar
 * produto — buscar o rotulo cru nao acharia nada, e o resultado vazio
 * pareceria "acabou o estoque".
 */
function valoresDeTamanho(bruto) {
  const pedidos = String(bruto || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!pedidos.length) return [];
  // Cada rotulo pedido cobre as variacoes de caixa que existem no banco.
  // Gerar as formas em vez de consultar evita uma ida ao banco por
  // request num filtro que muda a cada clique.
  const saida = new Set();
  for (const r of pedidos) {
    saida.add(r);
    saida.add(r.toLowerCase());
    saida.add(r.toUpperCase());
    // Numero inteiro cobre a meia numeracao que o contem: quem pede 34
    // tambem quer o chinelo gravado como "33/34" ou "34/35" (QA 08/09/2026,
    // Davi Calcados). O par pedido direto ("33/34") continua exato.
    if (/^\d+$/.test(r)) {
      const n = parseInt(r, 10);
      for (const par of [`${n - 1}/${n}`, `${n}/${n + 1}`]) { saida.add(par); saida.add(par.replace('/', ' / ')); }
    }
    if (normalizarTamanho(r) === 'Único') {
      for (const u of ['u', 'U', 'un', 'UN', 'uni', 'UNI', 'Único', 'unico', 'UNICO', 'Unico']) saida.add(u);
    }
  }
  return [...saida];
}

/**
 * A familia de cor pedida ("Preto") vira todos os hex daquela familia.
 *
 * Aqui NAO da pra gerar: os hex sao os que a lojista cadastrou, e so o
 * banco sabe quais existem. A consulta e a mesma das facetas, entao o
 * conjunto e coerente com o que o filtro ofereceu.
 */
async function valoresDeCor(cid, bruto, exigeFoto) {
  const pedidas = String(bruto || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!pedidas.length) return [];
  const facetas = await facetasDoCatalogo({
    cid, visibilityWhere: listVisibilityWhere('$1'), exigeFoto,
  });
  const saida = [];
  for (const f of facetas.cor || []) {
    if (pedidas.includes(String(f.familia).toLowerCase())) saida.push(...f.valores);
  }
  return saida;
}

router.get('/:slug/catalogo', async (req, res) => {
  try {
    const slug = req.params.slug.toLowerCase().trim();
    const { rows } = await db.query(
      `SELECT * FROM digital_channel_config WHERE slug = $1 AND is_published = true`,
      [slug]
    );
    if (!rows.length) return res.status(404).json({ error: 'Loja nao encontrada' });
    const cfg = rows[0];

    const pagina = await paginaDoCatalogo({
      cid: cfg.company_id,
      visibilityWhere: listVisibilityWhere('$1'),
      offset: req.query.offset,
      limit: req.query.limit,
      categoria: req.query.cat,
      busca: req.query.q,
      ordem: req.query.ordem,
      featuredIds: parseFeaturedIds(cfg.featured_product_ids),
      // migration 308. A pagina 2 tem que obedecer a MESMA regra da
      // pagina 1, senao a grade cresce ao rolar.
      exigeFoto: cfg.require_product_image === true,
      // Os rotulos chegam normalizados ("M", "Preto") e viram os valores
      // GRAVADOS ("m","M" / os hex daquela familia) — senao o filtro
      // buscaria um texto que nao existe no banco.
      tamanhos: valoresDeTamanho(req.query.tam),
      cores: await valoresDeCor(cfg.company_id, req.query.cor,
                                cfg.require_product_image === true),
      // Faixa de preco (redesign 09/2026). O servico valida.
      precoMin: req.query.preco_min,
      precoMax: req.query.preco_max,
      // p-119b: "Ofertas" da campanha — so pecas em promocao no ar.
      soPromocao: req.query.promo === '1',
    });

    // O produto sai na MESMA forma do payload embutido. Sem isto o cartao
    // da pagina 2 renderizaria diferente do cartao da pagina 1: sem
    // `variants` o botao "+" apareceria onde deveria abrir o detalhe, e
    // sem `in_stock` produto esgotado voltaria pra grade.
    const ids = pagina.produtos.map(p => p.id);
    const [variantsByProduct, primaryLinkByProduct, categorias] = await Promise.all([
      fetchVariantesPorProduto(ids),
      fetchPrimaryCategoryLinks(ids, cfg.company_id),
      fetchStorefrontCategories(cfg.company_id),
    ]);
    const categoryById = {};
    categorias.forEach(c => { categoryById[c.id] = c; });

    // As opcoes do filtro lateral SAO as da categoria aberta. Antes vinham
    // da loja inteira e nunca mudavam: na Davi Calcados isso punha 40
    // chips de numeracao — do 17 ao 44, mais 95/100/110, que sao de CINTO
    // — dentro de "Infantil > Botas", onde so existe do 17 ao 36.
    //
    // Calculadas SEM tamanho/cor de proposito (ver facetasDoCatalogo): com
    // o proprio filtro aplicado, escolher "38" apagaria os outros numeros
    // e a pessoa nao teria como trocar sem limpar tudo.
    const exigeFoto = cfg.require_product_image === true;
    // p-123a: na vista "Ofertas" (promo=1) as opcoes do filtro e as faixas
    // de preco sao das pecas em promocao, como a grade.
    const soPromocao = req.query.promo === '1';
    const facetas = await facetasDoCatalogo({
      cid: cfg.company_id, visibilityWhere: listVisibilityWhere('$1'),
      exigeFoto, categoria: req.query.cat, soPromocao,
    }).catch((e) => { console.error('[storefront] facetas da categoria:', e.message); return null; });
    if (facetas) {
      facetas.preco = await faixaDePreco({
        cid: cfg.company_id, visibilityWhere: listVisibilityWhere('$1'),
        exigeFoto, categoria: req.query.cat, soPromocao,
      }).catch(() => null);
    }

    res.json(fotosPeloDominioProprioNoJson({
      products: pagina.produtos.map(p => montarProdutoPublico(p, {
        variantsByProduct, categoryById, primaryLinkByProduct,
        mostrarPrecos: cfg.show_prices !== false,
      })),
      total: pagina.total,
      offset: pagina.offset,
      limit: pagina.limit,
      // null quando a consulta falhou — o cliente mantem as opcoes que ja
      // tinha em vez de esvaziar a lateral.
      facetas,
    }));
  } catch (err) {
    console.error('[storefront] catalogo error:', err.message);
    res.status(500).json({ error: 'Erro ao buscar o catalogo' });
  }
});

/**
 * O <head> da vitrine Studio para esta requisicao: da peca quando ha uma
 * (rota /p/<id> ou `?produto=` da Aurinha), da loja no resto. Peca que
 * nao existe, e de outra loja ou esta oculta na vitrine cai nas metatags
 * da loja — o link continua abrindo, so sem a foto da peca.
 */
async function cabecalhoDaVitrineStudio(cfg, idDaPeca, indexar) {
  let peca = null;
  if (idDaPeca) {
    peca = await pecaDaVitrineStudio({
      cid: cfg.company_id, id: idDaPeca,
      exigeFoto: cfg.require_product_image === true,
    }).catch((e) => { console.error('[storefront] peca da previa:', e.message); return null; });
  }
  return metatagsDaVitrineStudio({
    loja: {
      // O mesmo nome que a vitrine desenha (montarSite do studioStorefront).
      nome: cfg.site_name || cfg.company_display_name,
      tagline: cfg.tagline || cfg.description,
      logo_url: cfg.logo_url, cover_url: cfg.cover_url,
    },
    peca,
    urlDaLoja: urlDaLoja(cfg),
    mostrarPreco: cfg.show_prices !== false,
    indexar,
  });
}

/**
 * A pagina da loja. Com `produtoId` (rota /:slug/p/:id, 08/09/2026) a
 * mesma pagina sai com a peca embutida e as metatags dela — e o link que
 * a cliente cola no WhatsApp. Peca que nao existe mais abre a loja com
 * um aviso, nao um erro: o link antigo continua levando a algum lugar.
 *
 * `somenteStudio` (BE-1): as paginas que so a vitrine Studio tem (sacola,
 * checkout, pedido...). A loja comum nao sabe desenha-las, entao ali elas
 * voltam para a home em vez de mostrar a loja comum com a URL errada.
 */
async function servirPaginaDaLoja(req, res, produtoId, { somenteStudio = false, indexar = true, comToken = false, naLojaUnica = null } = {}) {
  try {
    const slug = req.params.slug.toLowerCase().trim();
    // A home (sem peca na URL e sem query) sai da memoria por 60 s — ver
    // services/cacheDaPaginaDaLoja.js. Cabecalhos iguais aos da pagina
    // montada na hora: o navegador nao distingue.
    const ehHome = !produtoId && !somenteStudio && !String(req.url || '').includes('?');
    if (ehHome) {
      // A CSP sai da entrada guardada, a mesma da pagina montada (p-180).
      const guardada = entradaLembrada(slug);
      if (guardada) {
        res.setHeader('Content-Security-Policy', guardada.csp || STOREFRONT_CSP);
        res.removeHeader('X-Frame-Options');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('X-Aura-Cache', 'hit');
        return res.send(guardada.html);
      }
    }
    const { rows } = await db.query(
      `SELECT dcc.*, COALESCE(c.pdv_settings, '{}'::jsonb) AS company_pdv_settings,
              COALESCE(c.trade_name, c.legal_name) AS company_display_name,
              c.segment AS company_segment, c.plan::text AS company_plan,
              to_jsonb(c)->'module_overrides' AS company_module_overrides
         FROM digital_channel_config dcc
         JOIN companies c ON c.id = dcc.company_id
        WHERE dcc.slug = $1 AND dcc.is_published = true`, [slug]);
    if (!rows.length) {
      res.setHeader('Content-Security-Policy', STOREFRONT_CSP);
      res.removeHeader('X-Frame-Options');
      // Slug inexistente ou loja despublicada: a mesma pagina, com o
      // mesmo 404 (templates/lojaNaoEncontrada.js, QA 26/09/2026).
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(404).send(PAGINA_LOJA_NAO_ENCONTRADA);
    }

    // Empresa em modo Studio tem UMA loja, e e esta (decisao de
    // 04/09/2026). Antes a mesma empresa vivia em dois enderecos e a
    // lojista divulgava o errado — o painel copiava este aqui e a
    // vitrine que ela vende morava no host do painel.
    //
    // Se o app nao responder, `montarVitrineStudio` devolve null e a
    // loja comum atende: loja com a vitrine antiga e melhor do que loja
    // fora do ar.
    // Loja única (13/12/2026): a empresa de Personalizados que já trocou
    // usa a loja comum; o app segue só nas páginas com token (pedido,
    // acompanhar, aprovação), cujos links já foram enviados.
    const empresa = { pdv_settings: rows[0].company_pdv_settings };
    const studio = ehLojaStudio(empresa);
    const unica = studio && ehLojaUnica(empresa);
    if (studio && (!unica || comToken)) {
      // A peca da previa: a da rota /p/<id> ou, na home, a do link da
      // Aurinha (`?produto=`, docs/aurinha-checkout-contract.md) — que
      // tambem e colado em conversa e merece a foto da peca.
      const idDaPeca = produtoId
        || (!somenteStudio && typeof req.query.produto === 'string' ? req.query.produto : null);
      const cabecalho = await cabecalhoDaVitrineStudio(rows[0], idDaPeca, indexar)
        .catch((e) => { console.error('[storefront] metatags da vitrine:', e.message); return ''; });
      // `?_casca=` e a pagina pedindo socorro: o entry do app nao
      // carregou (deploy novo apagou o bundle da casca guardada) e ela
      // recarregou uma vez. A casca e buscada de novo, com limite
      // global — ver services/vitrineStudioShell.js (incidente 28/09).
      const forcarCasca = typeof req.query._casca === 'string' && req.query._casca !== '';
      const pagina = await montarVitrineStudio(slug, cabecalho, { forcarCasca, unica });
      if (pagina) {
        res.setHeader('Content-Security-Policy', cspDaVitrineStudio(STOREFRONT_API_BASE));
        res.removeHeader('X-Frame-Options');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        // A casca e a mesma para todas as lojas Studio; o que muda e o
        // recado com o slug. Sem cache no navegador para o deploy do app
        // chegar sem ninguem limpar nada.
        res.setHeader('Cache-Control', 'no-store');
        return res.send(pagina);
      }
    }

    // Pagina que so a vitrine Studio tem, pedida numa loja comum (ou numa
    // Studio com o app fora do ar): a home da loja, e nao um 404 nem a
    // loja comum desenhada sob a URL da sacola.
    if (somenteStudio) {
      const home = caminhoDaHomeDaLoja(req, slug);
      // Na loja única, o link antigo vai ao equivalente dela.
      const destino = unica && naLojaUnica ? await naLojaUnica(req, rows[0], home) : home;
      return res.redirect(302, destino);
    }

    // O link da Aurinha (`?produto=`) abria a peça na vitrine de
    // personalizados; na loja única ele abre a mesma peça na comum.
    const idNaComum = produtoId
      || (unica && typeof req.query.produto === 'string' && UUID_DA_PECA.test(req.query.produto)
        ? req.query.produto : null);
    const data = await buildStorefront(rows[0]);
    if (idNaComum) {
      const peca = await produtoPublicoPorId({
        cid: rows[0].company_id, id: idNaComum,
        exigeFoto: rows[0].require_product_image === true,
        mostrarPrecos: rows[0].show_prices !== false,
      }).catch((e) => { console.error('[storefront] peca da URL:', e.message); return null; });
      if (peca) data.produto_inicial = peca;
      else data.produto_ausente = true;
    }
    // A CSP ganha `frame-src 'self'` so na loja com personalizavel (p-182,
    // o quadro do personalizador). Ela e guardada junto com o HTML (p-180),
    // para o hit de 60 s responder a mesma da pagina montada.
    const csp = cspDaLoja(data);
    res.setHeader('Content-Security-Policy', csp);
    res.removeHeader('X-Frame-Options');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    // Agenda das noites (fase 3, migration 514): so com o modulo "noites", a
    // comanda ligada e noite publicada; sem isso, a pagina de sempre.
    const noitesNaPagina = await noitesDaVitrine(db, rows[0].company_id, rows[0].company_plan, rows[0].company_module_overrides, rows[0].company_pdv_settings);
    if (noitesNaPagina.length) data.noites_da_agenda = noitesNaPagina;
    // A troca de dominio das fotos vale para a pagina inteira, agenda junto,
    // e para a copia guardada da home (fotosPeloDominioProprio.test.js).
    const html = fotosPeloDominioProprio(buildStorefrontPage(data, slug));
    if (ehHome) { lembrarPagina(slug, html, csp); res.setHeader('X-Aura-Cache', 'miss'); }
    res.send(html);
  } catch (err) {
    console.error('storefront page error:', err);
    res.status(500).send('<html><body><h1>Erro ao carregar loja</h1></body></html>');
  }
}

router.get('/:slug/page', (req, res) => servirPaginaDaLoja(req, res, null));
// loja.getaura.com.br/<slug>/p/<id> e www.dominio-proprio/p/<id> chegam
// aqui pelo middleware de dominio (customDomain.js) sem regra nova: ele
// so cola o caminho que sobrou depois do slug.
router.get('/:slug/p/:id', (req, res) => servirPaginaDaLoja(req, res, req.params.id));

/**
 * O personalizador no quadro da loja comum (p-182, loja unica 3.3b).
 *
 * A loja com peca personalizavel abre esta pagina num iframe quando a
 * cliente toca em "Personalizar" (parts/quadro.js). E a casca do app (a
 * mesma da vitrine Studio), servida pelo host da loja: a rota do app
 * `/[slug]/personalizar/[id]` (p-181, app#1300) desenha so o personalizador
 * e conversa com a loja por postMessage, na mesma origem.
 *
 *   loja.getaura.com.br/<slug>/personalizar/<id> -> aqui (middleware de dominio)
 *   www.dominio-proprio/personalizar/<id>         -> aqui (idem)
 *
 * So abre para loja publicada e peca personalizavel dela (a mesma regra da
 * grade, catalogoPaginado PERSONALIZAVEL). O resto recebe a pagina de
 * falha, com a marca que a loja le para oferecer o WhatsApp. Nunca
 * indexada, nunca guardada no navegador, e so a propria loja enquadra.
 */
const UUID_DA_PECA = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function servirQuadroDoPersonalizador(req, res) {
  const responder = (status, html) => {
    res.setHeader('Content-Security-Policy', cspDoQuadro(STOREFRONT_API_BASE));
    res.removeHeader('X-Frame-Options');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return res.status(status).send(html);
  };
  try {
    const slug = String(req.params.slug || '').toLowerCase().trim();
    const id = String(req.params.id || '').trim();
    if (!slug || !UUID_DA_PECA.test(id)) return responder(404, paginaDoQuadroIndisponivel());
    const { rows: lojas } = await db.query(
      `SELECT company_id FROM digital_channel_config WHERE slug = $1 AND is_published = true`, [slug]);
    if (!lojas.length) return responder(404, paginaDoQuadroIndisponivel());
    const { rows: pecas } = await db.query(
      `SELECT 1 FROM products
        WHERE ${listVisibilityWhere('$1')}
          AND id = $2
          AND is_active IS NOT FALSE
          AND ${PERSONALIZAVEL}
        LIMIT 1`, [lojas[0].company_id, id]);
    if (!pecas.length) return responder(404, paginaDoQuadroIndisponivel());
    const forcarCasca = typeof req.query._casca === 'string' && req.query._casca !== '';
    const pagina = await montarQuadroDoPersonalizador(slug, id, { forcarCasca });
    if (!pagina) return responder(503, paginaDoQuadroIndisponivel());
    return responder(200, pagina);
  } catch (err) {
    console.error('[storefront] quadro do personalizador:', err.message);
    return responder(500, paginaDoQuadroIndisponivel());
  }
}
router.get('/:slug/personalizar/:id', servirQuadroDoPersonalizador);
// O quadro recarregado no dominio proprio: a barra do quadro virou
// /<slug>/personalizar/<id> (scriptDoCaminhoDoQuadro) e o middleware poe o
// slug na frente de novo. So quando os dois slugs sao o mesmo.
router.get('/:slug/:repetido/personalizar/:id', (req, res, next) => {
  if (String(req.params.repetido).toLowerCase() !== String(req.params.slug).toLowerCase()) return next();
  return servirQuadroDoPersonalizador(req, res);
});

/**
 * As paginas da vitrine Studio nova (BE-1, 25/09/2026).
 *
 * O app passou a ter rota para cada tela (`app/[slug]/...`), e o
 * middleware de dominio ja entrega `/<slug>/sacola` aqui como
 * `/storefront/<slug>/sacola`. Sem estas rotas o servidor respondia 404
 * antes de o app carregar: recarregar a sacola, abrir o link do pedido
 * ou voltar pelo navegador caia num erro.
 *
 * Lista EXPLICITA, nunca um curinga `/:slug/*`: as rotas de API moram no
 * mesmo prefixo (`order`, `order/:oid`, `shipping-quote`, `catalogo`,
 * `produto/:id/fotos`, `studio/*`...) e um curinga as engoliria na
 * primeira rota nova que alguem declarasse abaixo dele. Nenhum destes
 * caminhos colide com uma rota existente — __tests__/vitrineStudioEnderecos
 * confere as duas coisas.
 *
 * `indexar: false` nas paginas de compra e nas com token: o link de um
 * pedido nao pode virar resultado de busca.
 */
/** `/c/<categoria>` na loja única: a mesma categoria, pelo `#cat=` dela. */
async function categoriaNaLojaUnica(req, loja, home) {
  const chave = String(req.params.categoria || '').trim();
  if (!chave) return home;
  try {
    const { rows } = await db.query(
      `SELECT path FROM product_categories
        WHERE company_id = $1 AND (slug = $2 OR id::text = $2)
        ORDER BY depth, sort_order
        LIMIT 1`, [loja.company_id, chave]);
    const caminho = rows[0] && rows[0].path;
    return caminho ? `${home}#cat=${encodeURI(caminho)}` : home;
  } catch (err) {
    console.error('[storefront] categoria do link antigo:', err.message);
    return home;
  }
}

/** `/orcamento` (lote) na loja única: o WhatsApp da loja (decisão de 17/11). */
function loteNaLojaUnica(req, loja, home) {
  const numero = String(loja.whatsapp || '').replace(/\D/g, '');
  if (numero.length < 10) return home;
  const com55 = numero.length <= 11 ? `55${numero}` : numero;
  const texto = 'Olá! Quero um orçamento para várias peças.';
  return `https://wa.me/${com55}?text=${encodeURIComponent(texto)}`;
}

const PAGINAS_DA_VITRINE_STUDIO = [
  { caminho: '/:slug/c/:categoria',       indexar: true,  naLojaUnica: categoriaNaLojaUnica },
  { caminho: '/:slug/sacola',             indexar: false },
  { caminho: '/:slug/finalizar',          indexar: false },
  { caminho: '/:slug/pedido/:token',      indexar: false, comToken: true },
  { caminho: '/:slug/orcamento',          indexar: false, naLojaUnica: loteNaLojaUnica },
  { caminho: '/:slug/acompanhar/:token',  indexar: false, comToken: true },
  { caminho: '/:slug/aprovacao/:token',   indexar: false, comToken: true },
];
for (const { caminho, ...opcoes } of PAGINAS_DA_VITRINE_STUDIO) {
  router.get(caminho, (req, res) => servirPaginaDaLoja(req, res, null, { somenteStudio: true, ...opcoes }));
}

/**
 * GET /storefront/:slug/produto/:id/fotos  — a galeria por cor de UMA peca
 * (migration 323). `{ main: [...], by_color: { "#hex": [...] } }`.
 *
 * POR QUE EXISTE. A peca aberta pela URL propria (/p/<id>) ja vem com
 * `images` no payload. A peca aberta por um CLIQUE NA GRADE, nao: a grade
 * carrega ate 500 cartoes e cada um desenha UMA foto — quatro fotos vezes
 * quatro cores vezes quinhentas pecas no mesmo payload para nada. Entao a
 * pagina do produto busca a galeria quando a pessoa abre a peca, uma vez,
 * e guarda.
 *
 * UMA query pra galeria (a visibilidade entra nela, ver galeriaDaPeca), e
 * nao uma por cor. Peca que nao existe, some ou e de outra empresa
 * devolve galeria VAZIA e 200: a pagina cai na foto de sempre, que e o
 * mesmo que ela faz para todo o catalogo que ainda nao tem galeria.
 */
router.get('/:slug/produto/:id/fotos', async (req, res) => {
  const vazia = { main: [], by_color: {} };
  try {
    const slug = String(req.params.slug || '').toLowerCase().trim();
    const { rows } = await db.query(
      `SELECT company_id FROM digital_channel_config WHERE slug = $1 AND is_published = true`,
      [slug]
    );
    if (!rows.length) return res.status(404).json({ error: 'Loja nao encontrada' });
    const galeria = await galeriaDaPeca(req.params.id, rows[0].company_id);
    // Cinco minutos de cache: a galeria muda quando a lojista sobe foto,
    // e ate la e o mesmo JSON para todo mundo que abre a peca.
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(fotosPeloDominioProprioNoJson(galeria));
  } catch (err) {
    console.error('[storefront] fotos da peca:', err.message);
    res.json(vazia);
  }
});

router.get('/:slug/shipping-quote', async (req, res) => {
  try {
    const slug = req.params.slug.toLowerCase().trim();
    const { rows } = await db.query(
      `SELECT * FROM digital_channel_config WHERE slug = $1 AND is_published = true`,
      [slug]
    );
    if (!rows.length) return res.status(404).json({ error: 'Loja nao encontrada' });
    const config = rows[0];

    if (!config.delivery_enabled) {
      return res.status(400).json({ error: 'Loja nao faz entregas' });
    }

    const cep = String(req.query.cep || '').trim();
    if (!cep) return res.status(400).json({ error: 'cep obrigatorio' });

    const subtotal = parseFloat(req.query.subtotal) || 0;
    if (subtotal < 0) {
      return res.status(400).json({ error: 'subtotal invalido' });
    }

    const quote = await calculateShippingQuote(config, cep, subtotal);
    res.json(quote);
  } catch (err) {
    console.error('shipping-quote error:', err);
    res.status(500).json({ error: 'Erro ao calcular frete' });
  }
});

/**
 * A linha que o pedido feito com a loja fechada leva nas observacoes
 * (painel, "Observacoes" do pedido). Data e hora de Sao Paulo.
 */
function marcaDeLojaFechada(abreEm, agora = new Date()) {
  const quando = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(agora).replace(',', ' às');
  return `Pedido feito com a loja fechada (${quando}). `
    + (abreEm
      ? `O cliente foi avisado de que o pedido será preparado a partir de ${abreEm}.`
      : 'O cliente foi avisado de que o pedido será preparado quando a loja abrir.');
}

function juntarNotas(...partes) {
  const txt = partes.map((p) => (p == null ? '' : String(p).trim())).filter(Boolean).join('\n');
  return txt || null;
}

// ─────────────────────────────────────────────
// POST /storefront/:slug/sacola/precos  (p-124, 15/11/2026)
//
// A sacola guarda no navegador o preco da hora em que o item entrou. Ao
// abrir a sacola e o checkout, a vitrine pergunta aqui o preco de AGORA de
// cada item, para o resumo nunca mostrar um total e o Pix cobrar outro
// (promocao que encerrou, preco que a lojista mudou). A resposta sai do
// MESMO modulo que o pedido usa para cobrar (services/itensDoPedidoOnline.js).
// Nao grava nada.
//
// Corpo: { items: [{ product_id, variant_id, quantity }] } — o `items` do
// pedido. Resposta: { itens: [{ indice, product_id, variant_id, preco,
// disponivel, motivo? }] }, na ordem do corpo. Item que nao vale mais nao e
// erro aqui: vem com disponivel=false (e preco, quando a peca ainda existe),
// e o pedido da a mensagem de sempre.
// ─────────────────────────────────────────────
const MAX_ITENS_NA_SACOLA = 100;

router.post('/:slug/sacola/precos', async (req, res) => {
  const items = req.body && req.body.items;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Informe ao menos 1 item' });
  }
  if (items.length > MAX_ITENS_NA_SACOLA) {
    return res.status(400).json({ error: 'Itens demais para conferir de uma vez' });
  }
  const itens = items.map((i) => ({
    product_id: i && i.product_id != null ? String(i.product_id) : '',
    variant_id: i && i.variant_id ? String(i.variant_id) : null,
    quantity:   Math.max(1, parseInt(i && i.quantity, 10) || 1),
    // p-184: so a peca personalizada le (a cotacao depende da escolha).
    customization: i && i.customization,
  }));
  // Id malformado derrubaria o ANY($1::uuid[]) da consulta inteira: fica de
  // fora da consulta e volta como peca nao encontrada.
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  for (const i of itens) {
    if (i.variant_id && !UUID.test(i.variant_id)) i.variant_id = null;
  }
  const consultaveis = itens.filter((i) => UUID.test(i.product_id));
  try {
    const slug = req.params.slug.toLowerCase().trim();
    const { rows: configs } = await db.query(
      `SELECT dcc.company_id, dcc.show_prices
       FROM digital_channel_config dcc
       WHERE dcc.slug = $1 AND dcc.is_published = true`, [slug]);
    if (!configs.length) return res.status(404).json({ error: 'Loja nao encontrada' });
    const config = configs[0];
    const pecas = consultaveis.length
      ? await itensDoPedido.carregarPecas(config.company_id, consultaveis)
      : { productMap: {}, variantMap: {}, productHasVariants: {} };
    // p-184: faixas de quantidade do Studio so quando ha peca personalizada.
    const faixas = itensDoPedido.indicesPersonalizados(itens, pecas).length
      ? await carregarFaixas(db, config.company_id)
      : null;
    res.set('Cache-Control', 'no-store');
    res.json({
      itens: itensDoPedido.precosDaSacola(itens, pecas, { mostrarPrecos: config.show_prices !== false, faixas }),
    });
  } catch (err) {
    console.error('[storefront] precos da sacola:', err && err.message);
    res.status(500).json({ error: 'Erro ao conferir os precos' });
  }
});

// ─────────────────────────────────────────────
// POST /storefront/:slug/order — contrato do item personalizado (p-184)
//
// O corpo e o de sempre. O item de peca personalizavel (is_personalizable
// com customization_config) leva o `customization` da escolha da cliente:
//
//   items: [
//     { product_id, variant_id?, quantity },                 // prateleira
//     { product_id, quantity, customization: { ... } },      // personalizado
//   ]
//
//   - customization: o MESMO objeto plano { [field.id]: valor } que o
//     personalizador da vitrine Studio manda ao POST /studio/order (texto,
//     URL da arte enviada pelo upload, opcoes, art_service, has_back_selected,
//     has_middle_selected, <campo>_ajuste/_fonte/_tam/_contorno). Validado
//     contra o customization_config pela regra unica
//     (services/personalizavel.js); recusa = 400 com a mensagem da vitrine
//     Studio, ex.: 'Personalizacao de "Caneca": campo "Nome" obrigatorio'.
//     Ausente ou nulo = 'customization obrigatoria'.
//   - quantity: inteiro >= 1 (parseInt; vazio vira 1). A faixa de quantidade
//     do Studio vale por linha.
//   - variant_id: ignorado no personalizado (tamanho e cor vem no
//     customization). Estoque nao e conferido.
//   - preco: sempre do servidor (cotacao com opcoes, verso, meio, arte e
//     faixa). O desconto do Pix da loja vale sobre o subtotal inteiro.
//   - Sem sinal (D11): o pedido e pago inteiro.
//
// Resposta, so quando ha personalizado (a do so de prateleira nao muda):
//   personalizado: true, studio_production_status: 'pending_art' |
//   'awaiting_customization', e em `itens` a linha personalizada com
//   { product_id, variant_id: null, unit_price, subtotal, personalizado: true }
//   (unit_price sem a arte; subtotal = unit_price x quantity + arte).
//   O Pix vale 72 h (pix.expires_at no Mercado Pago; Pix manual sem data).
//
// POST /sacola/precos aceita o mesmo item (com customization) e devolve
// { indice, product_id, variant_id: null, personalizado: true, preco,
//   subtotal, disponivel, motivo? } — motivo 'personalizacao' quando a
// escolha nao passa na validacao.
// ─────────────────────────────────────────────

/**
 * p-184: os itens do cartao de um pedido com personalizado, relidos do
 * banco (repeticao do toque sem a resposta guardada). A arte cobrada uma
 * vez por linha (subtotal - unit_price x quantity) volta a ser item
 * proprio, como no pedido novo (precoDoStudio.itensParaCobranca).
 */
async function itensDoCartaoComArte(orderId) {
  const { rows } = await db.query(
    `SELECT product_id, variant_id, quantity, product_name, unit_price, subtotal
       FROM digital_order_items WHERE order_id = $1`,
    [orderId]
  );
  return itensParaCobranca(rows.map((r) => {
    const arte = Math.round((Number(r.subtotal) - Number(r.unit_price) * Number(r.quantity)) * 100) / 100;
    return { ...r, _art_delta: arte > 0 ? arte : 0 };
  }));
}

router.post('/:slug/order', async (req, res) => {
  const slug = req.params.slug.toLowerCase().trim();
  const {
    customer_name, customer_phone, customer_email,
    delivery_type, delivery_address, notes, items,
    payment_method,
    request_nfce, customer_cpf_cnpj,
    address_zip, address_street, address_number, address_complement,
    address_neighborhood, address_city, address_state,
    expected_delivery_fee,
    pay_on_delivery_method, change_for,
  } = req.body;

  if (!customer_name || !customer_phone) {
    return res.status(400).json({ error: 'Nome e telefone sao obrigatorios' });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Informe ao menos 1 item no pedido' });
  }

  try {
    // Patch (21/05/2026): JOIN companies pra obter trade_name (statement_descriptor MP).
    const { rows: configs } = await db.query(
      `SELECT dcc.*, COALESCE(c.trade_name, c.legal_name) AS company_display_name
       FROM digital_channel_config dcc
       JOIN companies c ON c.id = dcc.company_id
       WHERE dcc.slug = $1 AND dcc.is_published = true`, [slug]);
    if (!configs.length) return res.status(404).json({ error: 'Loja nao encontrada' });
    const config = configs[0];
    const cid = config.company_id;

    // Pedido com a loja fechada (decisao do Caio, 19/10/2026): ENTRA, a
    // qualquer hora. A vitrine avisa o cliente que sera preparado/entregue
    // quando a loja abrir, e o pedido leva uma linha nas observacoes para a
    // lojista ver no painel. A regra de "fechada" e a MESMA do selo
    // (computeOpenState -> horarioDaLoja.estaAberta). Sem horario
    // cadastrado ou "Sempre aberta" = aberta, como sempre foi.
    const horario = computeOpenState(config.business_hours, config.always_open === true);
    const notasDoPedido = juntarNotas(
      horario.is_open_now ? null : marcaDeLojaFechada(horario.next_open_when),
      notes
    );

    // MP Fase 1 (20/05/2026): detecta gateway MP da empresa
    // tq-94: token decifrado/renovado e conexão caída fora (services/mpGateway).
    const mpGateway = await mpGatewaySvc.gatewayAtivo(db, cid);
    const hasMpGateway = !!mpGateway;
    // Migration 121 (21/05/2026): hasCard respeita card_enabled toggle.
    // Default true quando coluna não existe (pré-migration) ou não foi setada.
    const cardEnabled = config.card_enabled !== false;
    const hasCard = hasMpGateway && cardEnabled;

    // Preferencia do Checkout Pro (cartao). A mesma funcao serve o pedido
    // novo e a repeticao que nao achou a resposta guardada — o MP devolve a
    // MESMA preferencia (X-Idempotency-Key pref-<pedido>, mpService).
    // Custom domain (22/05/2026): usa custom_domain como base da back_url quando configurado.
    // Fix: prefixo /api/v1/ estava faltando no fallback Railway.
    const criarCartao = async (pedido, itensDoCartao, { email, cpf }) => {
      const hasCustomDomain = config.custom_domain && config.custom_domain_status === 'active';
      const backBase = hasCustomDomain
        ? `https://${config.custom_domain}`
        : `${STOREFRONT_API_BASE}/api/v1/storefront/${slug}/page`;
      return createMpPreference({
        accessToken:     mpGateway.access_token,
        orderId:         pedido.id,
        orderNumber:     pedido.order_number,
        orderItems:      itensDoCartao,
        customerEmail:   email || null,
        payerCpf:        cpf || null,
        storeName:       config.company_display_name || null,
        notificationUrl: `${STOREFRONT_API_BASE}/api/v1/webhooks/mp`,
        backUrlSuccess:  `${backBase}?order_id=${pedido.id}&payment=approved`,
        backUrlFailure:  `${backBase}?order_id=${pedido.id}&payment=failed`,
        backUrlPending:  `${backBase}?order_id=${pedido.id}&payment=pending`,
      });
    };

    // Toque repetido no checkout (27/10/2026): a mesma chave da mesma loja
    // devolve o pedido ja criado. Sem chave (pagina antiga), tudo como antes.
    const idemKey = await pedidoIdem.chaveDoPedido(req);
    const repeticao = () => pedidoIdem.responderRepeticao(res, {
      companyId: cid, key: idemKey, itens: items,
      remontarCartao: hasMpGateway
        ? async (pedido, itensGravados) => {
          // p-184: pedido com personalizado cobra a arte como item proprio.
          const itensDoCartao = pedido.vertical === 'studio'
            ? await itensDoCartaoComArte(pedido.id)
            : itensGravados;
          const c = await criarCartao(pedido, itensDoCartao, {
            email: pedido.customer_email, cpf: pedido.customer_cpf_cnpj,
          });
          return { init_point: c.init_point, preference_id: c.preference_id };
        }
        : null,
    });
    // Antes das conferencias: a repeticao que chega depois do primeiro ter
    // terminado nao pode cair num "estoque insuficiente" falso.
    if (idemKey && await pedidoIdem.buscarPedido(cid, idemKey)) {
      if (await repeticao()) return;
    }

    const dtype = delivery_type || 'pickup';
    if (dtype === 'delivery' && !config.delivery_enabled) {
      return res.status(400).json({ error: 'Entrega nao disponivel nesta loja' });
    }
    if (dtype === 'pickup' && config.pickup_enabled === false) {
      return res.status(400).json({ error: 'Retirada nao disponivel nesta loja' });
    }
    if (dtype === 'delivery' && !delivery_address && !address_street) {
      return res.status(400).json({ error: 'Endereco de entrega e obrigatorio' });
    }

    // Retirada por app (migration 288): o cliente contrata Uber/99 e diz
    // quem vai buscar. Nao pede endereco — o pacote sai do balcao — e nao
    // cobra frete, porque quem paga o app e o cliente. A validacao mora em
    // services/courierPickup.js, compartilhada com o storefront do Studio.
    let courierData = null;
    if (dtype === COURIER) {
      const r = validateCourierPickup(config, req.body);
      if (r.error) return res.status(400).json({ error: r.error });
      courierData = r;
    }

    let cpfNorm = null;
    if (request_nfce || customer_cpf_cnpj) {
      cpfNorm = validateCpfCnpj(customer_cpf_cnpj);
      if (cpfNorm === false) {
        return res.status(400).json({ error: 'CPF/CNPJ invalido' });
      }
      if (request_nfce && !cpfNorm) {
        return res.status(400).json({ error: 'CPF/CNPJ obrigatorio quando solicitar NFCe' });
      }
    }

    if (dtype === 'delivery' && address_street) {
      const required = { address_zip, address_street, address_number, address_neighborhood, address_city, address_state };
      const missing = Object.entries(required).filter(([_, v]) => !v || !String(v).trim()).map(([k]) => k);
      if (missing.length) {
        return res.status(400).json({ error: 'Endereco incompleto. Faltam: ' + missing.join(', ') });
      }
      if (!/^\d{8}$/.test(String(address_zip).replace(/\D/g, ''))) {
        return res.status(400).json({ error: 'CEP invalido (8 digitos)' });
      }
      if (!/^[A-Z]{2}$/.test(String(address_state).toUpperCase())) {
        return res.status(400).json({ error: 'UF invalida (2 letras)' });
      }
    }

    const hasPix = !!(config.pix_key && String(config.pix_key).trim()) || hasMpGateway;
    const hasOnDelivery = !!config.pay_on_delivery_enabled;
    // tq-44: loja com as formas de pagar na entrega marcadas usa o fluxo
    // com aceite. Lista vazia = fluxo de hoje, sem nenhuma mudanca.
    const formasNaEntrega = pagarNaEntrega.formasDaLoja(config);
    const comAceite = formasNaEntrega.length > 0;
    let pmethod = (payment_method || '').toLowerCase().trim();
    if (!pmethod) {
      pmethod = hasPix ? 'pix' : (hasCard ? 'card' : (hasOnDelivery ? 'on_delivery' : null));
    }
    if (!pmethod) {
      // 01/09/2026 — dinheiro parado na mesa: o cliente CHEGOU no checkout e
      // foi barrado porque a loja não tem Pix, cartão nem pagar-na-entrega.
      // Não há pedido para linkar (ele não chega a existir — é justamente
      // esse o ponto), então a dedupe_key é por empresa e por DIA: repetir o
      // aviso a cada tentativa transformaria uma configuração faltando em
      // enxurrada de sino.
      const hoje = new Date().toISOString().slice(0, 10);
      lojaEvents.emit('loja_sem_pagamento_configurado', { company_id: cid },
        { dedupeSuffix: `${cid}:${hoje}` });
      return res.status(400).json({ error: 'Esta loja nao aceita pagamentos no momento' });
    }
    if (pmethod !== 'pix' && pmethod !== 'on_delivery' && pmethod !== 'card') {
      return res.status(400).json({ error: 'payment_method invalido. Use pix, card ou on_delivery' });
    }
    if (pmethod === 'pix' && !hasPix) {
      return res.status(400).json({ error: 'Esta loja nao aceita Pix' });
    }
    if (pmethod === 'card' && !hasCard) {
      // Mensagem distinta quando gateway existe mas está pausado vs não configurado
      const msg = hasMpGateway
        ? 'Pagamento com cartão está temporariamente desativado pela loja. Use Pix ou pague na entrega.'
        : 'Esta loja nao aceita pagamento com cartao';
      return res.status(400).json({ error: msg });
    }
    if (pmethod === 'on_delivery' && !hasOnDelivery) {
      return res.status(400).json({ error: 'Esta loja nao aceita pagamento na entrega' });
    }

    // p-124: as pecas e o preco de agora saem de services/itensDoPedidoOnline.js,
    // o MESMO modulo que responde a sacola (POST /sacola/precos). O preco do
    // pedido e o PRECO EFETIVO (De/Por, p-85, migration 427), pela regra unica
    // de services/precoEfetivo.js. Base sem a 427: promo nulo, preco normal.
    const pecas = await itensDoPedido.carregarPecas(cid, items);

    // p-184 (loja unica 3.4b): a peca personalizavel (is_personalizable com
    // customization_config) vai pela cotacao do Studio, com o customization
    // validado e limpo (services/personalizavel.js). Nao confere estoque nem
    // variante. Pedido com ao menos uma vira pedido da Fila: vertical
    // 'studio', etapa inicial, Pix de 72 h (D10) e sem sinal (D11: paga
    // inteiro). O item de prateleira do mesmo pedido continua conferindo
    // estoque aqui e baixando na confirmacao. Pedido so de prateleira: nada
    // muda (__tests__/pedidoDaLojaSoPrateleira.paridade.test.js).
    const indicesPers = itensDoPedido.indicesPersonalizados(items, pecas);
    let personalizados = null;
    if (indicesPers.length) {
      const faixas = await carregarFaixas(db, cid);
      personalizados = itensDoPedido.cotarPersonalizadosDoPedido(items, indicesPers, pecas, faixas);
      if (personalizados.erro) return res.status(400).json({ error: personalizados.erro });
    }
    const temPersonalizado = !!personalizados;
    const etapaDaFila = temPersonalizado ? etapaInicialDoPedido(personalizados.lista) : null;

    const orderItems = [];
    let subtotal = 0;

    for (const [indice, item] of items.entries()) {
      const linhaPers = temPersonalizado ? personalizados.linhas.get(indice) : null;
      if (linhaPers) {
        const itemPers = itensDoPedido.itemPersonalizado(linhaPers);
        subtotal += itemPers.subtotal;
        orderItems.push(itemPers);
        continue;
      }
      const agora = new Date();
      const conferido = itensDoPedido.conferirItem(item, pecas, agora);
      if (conferido.erro) return res.status(400).json({ error: conferido.erro });
      const p = conferido.produto;
      const effectivePrice = conferido.preco;
      const variantId      = conferido.variantId;
      const variantLabel   = conferido.variante ? conferido.variante.label : null;
      const marcacao       = vendaNaPromocao.marcacaoDoItem(p, conferido.variante, agora);

      const itemSubtotal = effectivePrice * item.quantity;
      subtotal += itemSubtotal;
      orderItems.push({
        product_id:    p.id,
        product_name:  p.name + (variantLabel ? ` (${variantLabel})` : ''),
        product_image: p.image_url,
        unit_price:    effectivePrice,
        quantity:      item.quantity,
        subtotal:      itemSubtotal,
        variant_id:    variantId,
        preco_lista:   marcacao.preco_lista,
        em_promocao:   marcacao.em_promocao,
      });
    }

    let delivery_fee = 0;
    let shippingMeta = null;
    if (dtype === 'delivery') {
      if (address_zip) {
        const cleanZip = String(address_zip).replace(/\D/g, '');
        const quote = await calculateShippingQuote(config, cleanZip, subtotal);
        shippingMeta = quote;
        if (quote.error && quote.fee == null) {
          return res.status(400).json({
            error: quote.error,
            distance_km: quote.distance_km,
          });
        }
        delivery_fee = parseFloat(quote.fee) || 0;

        if (expected_delivery_fee != null && expected_delivery_fee !== '') {
          const expected = parseFloat(expected_delivery_fee);
          if (Number.isFinite(expected) && Math.abs(expected - delivery_fee) > 0.01) {
            return res.status(409).json({
              error: 'Valor de frete desatualizado. Atualize a pagina e tente de novo.',
              server_fee: delivery_fee,
              client_fee: expected,
            });
          }
        }
      } else {
        delivery_fee = parseFloat(config.delivery_fee) || 0;
      }
    }
    // Desconto do Pix (migration 309 anuncia; 316 grava). Calculado AQUI,
    // nunca confiado no cliente: o percentual e da loja, e o cartao e a
    // pagina do produto mostram a mesma conta. Frete nao tem desconto.
    const pixPct = Number(config.pix_discount_pct) || 0;
    const discount_amount = (pmethod === 'pix' && pixPct > 0)
      ? Math.round(subtotal * pixPct) / 100
      : 0;
    const total = subtotal - discount_amount + delivery_fee;

    // tq-44: forma e troco conferidos no servidor, contra o total que o
    // SERVIDOR calculou. So no fluxo com aceite: no de hoje os campos sao
    // ignorados.
    let naEntrega = null;
    if (pmethod === 'on_delivery' && comAceite) {
      naEntrega = pagarNaEntrega.conferirPagamentoNaEntrega({
        formas: formasNaEntrega, forma: pay_on_delivery_method, trocoPara: change_for, total,
      });
      if (naEntrega.erro) return res.status(400).json({ error: naEntrega.erro });
    }

    // Pagar na entrega com aceite nasce esperando a lojista: sem baixa de
    // estoque e sem lancamento (quem faz os dois e o aceite).
    const initialStatus = naEntrega
      ? pagarNaEntrega.AGUARDANDO_ACEITE
      : (pmethod === 'on_delivery' ? 'confirmed' : 'pending_payment');
    const initialPaymentStatus = 'pending';

    const client = await db.connect();
    let order;
    let repetido = false;
    try {
      await client.query('BEGIN');
      // O toque simultaneo com a mesma chave espera aqui o primeiro gravar.
      if (idemKey && await pedidoIdem.travarEBuscar(client, cid, idemKey)) throw PEDIDO_REPETIDO;
      let composedAddress = delivery_address || null;
      if (dtype === 'delivery' && !composedAddress && address_street) {
        composedAddress = `${address_street}, ${address_number}` +
          (address_complement ? ` (${address_complement})` : '') +
          ` - ${address_neighborhood}, ${address_city}/${String(address_state).toUpperCase()}` +
          ` - CEP ${String(address_zip).replace(/\D/g, '')}`;
      }

      // As colunas de desconto (316) entram por ultimo e SO quando o banco
      // ja as tem — o runner aplica antes do deploy, mas base sem a
      // migration nao pode derrubar o pedido inteiro (armadilha 1).
      const insertPedido = (comDesconto) => client.query(`
        INSERT INTO digital_orders (
          company_id, order_number, customer_name, customer_phone, customer_email,
          delivery_type, delivery_address, delivery_fee, subtotal, total,
          status, payment_status, payment_method, notes,
          confirmed_at,
          customer_cpf_cnpj, nfce_requested,
          address_zip, address_street, address_number, address_complement,
          address_neighborhood, address_city, address_state,
          courier_name, courier_plate${comDesconto ? ', discount_amount, discount_reason' : ''}${idemKey ? ', idempotency_key' : ''}${naEntrega ? ', pay_on_delivery_method, change_for' : ''}${temPersonalizado ? ', vertical, studio_production_status' : ''}
        ) VALUES (
          $1, next_digital_order_number($1), $2, $3, $4,
          $5, $6, $7, $8, $9,
          $10, $11, $12, $13,
          CASE WHEN $10 = 'confirmed' THEN NOW() ELSE NULL END,
          $14, $15,
          $16, $17, $18, $19,
          $20, $21, $22,
          $23, $24${comDesconto ? ', $25, $26' : ''}${idemKey ? (comDesconto ? ', $27' : ', $25') : ''}${naEntrega ? colunasNaEntrega(comDesconto) : ''}${temPersonalizado ? colunasDaFila() : ''}
        ) RETURNING *
      `, [
        cid, customer_name, customer_phone, customer_email || null,
        dtype, composedAddress, delivery_fee, subtotal, total,
        initialStatus, initialPaymentStatus, pmethod, notasDoPedido,
        cpfNorm || null, !!request_nfce,
        address_zip ? String(address_zip).replace(/\D/g, '') : null,
        address_street || null, address_number || null, address_complement || null,
        address_neighborhood || null, address_city || null,
        address_state ? String(address_state).toUpperCase() : null,
        courierData ? courierData.courier_name : null,
        courierData ? courierData.courier_plate : null,
      ].concat(comDesconto ? [discount_amount, discount_amount > 0 ? 'pix' : null] : [])
        .concat(idemKey ? [idemKey] : [])
        .concat(naEntrega ? [naEntrega.forma, naEntrega.trocoPara] : []));
      // Os dois parametros do pagar na entrega vem depois dos opcionais.
      function colunasNaEntrega(comDesc) {
        const n = 24 + (comDesc ? 2 : 0) + (idemKey ? 1 : 0);
        return `, $${n + 1}, $${n + 2}`;
      }
      // p-184: o pedido com peca personalizada entra na Fila. Literais (e nao
      // parametros) para nao renumerar os de cima; a etapa sai de um
      // conjunto fechado, nunca do corpo.
      function colunasDaFila() {
        if (etapaDaFila !== ETAPA_COM_PERSONALIZACAO && etapaDaFila !== ETAPA_SEM_PERSONALIZACAO) {
          throw new Error(`etapa da Fila invalida: ${etapaDaFila}`);
        }
        return `, 'studio', '${etapaDaFila}'`;
      }
      let newOrder;
      try {
        ({ rows: [newOrder] } = await insertPedido(true));
      } catch (e) {
        if (e.code !== '42703') throw e;
        await client.query('ROLLBACK');
        await client.query('BEGIN');
        // O ROLLBACK soltou a trava da chave: trava de novo.
        if (idemKey && await pedidoIdem.travarEBuscar(client, cid, idemKey)) throw PEDIDO_REPETIDO;
        ({ rows: [newOrder] } = await insertPedido(false));
        newOrder.discount_amount = discount_amount;
      }
      order = newOrder;
      // Base sem a 452: o item grava como antes (leitura que nao aborta a
      // transacao, guardada no processo).
      const comMarcacao = await vendaNaPromocao.colunasDoPedidoPresentes((sql, p) => client.query(sql, p));
      for (const item of orderItems) {
        // p-184: o item personalizado grava o customization e a triagem da
        // arte. O de prateleira grava o INSERT de sempre (abaixo).
        if (item.personalizado) {
          const marca = comMarcacao ? ', preco_lista, em_promocao' : '';
          const n = comMarcacao ? 10 : 8;
          await client.query(`
            INSERT INTO digital_order_items
              (order_id, product_id, product_name, product_image, unit_price, quantity, subtotal, variant_id${marca},
               customization, art_review_status)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8${comMarcacao ? ', $9, $10' : ''}, $${n + 1}::jsonb, $${n + 2})
          `, [order.id, item.product_id, item.product_name, item.product_image,
              item.unit_price, item.quantity, item.subtotal, null,
              ...(comMarcacao ? [item.preco_lista, item.em_promocao] : []),
              item.customization ? JSON.stringify(item.customization) : null,
              item.art_review_status || null]);
          continue;
        }
        if (comMarcacao) {
          await client.query(`
            INSERT INTO digital_order_items
              (order_id, product_id, product_name, product_image, unit_price, quantity, subtotal, variant_id, preco_lista, em_promocao)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          `, [order.id, item.product_id, item.product_name, item.product_image,
              item.unit_price, item.quantity, item.subtotal, item.variant_id || null,
              item.preco_lista, item.em_promocao]);
          continue;
        }
        await client.query(`
          INSERT INTO digital_order_items
            (order_id, product_id, product_name, product_image, unit_price, quantity, subtotal, variant_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `, [order.id, item.product_id, item.product_name, item.product_image,
            item.unit_price, item.quantity, item.subtotal, item.variant_id || null]);
      }
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      // A chave ja tem pedido (achado pela trava ou, em ultimo caso, pelo
      // indice unico): nada foi gravado aqui; responde com o que existe.
      if (txErr === PEDIDO_REPETIDO || (idemKey && pedidoIdem.ehColisaoDaChave(txErr))) repetido = true;
      else throw txErr;
    } finally {
      client.release();
    }
    if (repetido) {
      if (await repeticao()) return;
      return res.status(500).json({ error: 'Erro ao criar pedido' });
    }

    // AURINHA (313): atribuição do pedido — a loja manda origem/conversa
    // quando o cliente chegou pelo link da Aurinha (contrato em
    // docs/aurinha-checkout-contract.md). Best-effort FORA da transação e
    // guardado 42703 (migration 313 pode não ter rodado): atribuição nunca
    // derruba um pedido válido.
    gravarAtribuicao(db, {
      orderId: order.id, companyId: cid, atribuicao: lerAtribuicao(req.body), rotulo: 'STOREFRONT',
    });

    // tq-47: loja com a fila de aceite — o Pix/cartao pago entra na fila
    // para a lojista aceitar com o tempo. So o pedido NASCIDO assim; os
    // pagos antes de a loja ligar as formas ficam como sempre.
    if (comAceite && pmethod !== 'on_delivery') {
      await aceiteDoPedido.marcarNaFila(order.id);
    }

    let pixData = null;
    if (pmethod === 'pix') {
      try {
        if (hasMpGateway) {
          try {
            pixData = await createMpPixPayment({
              accessToken:   mpGateway.access_token,
              total,
              orderId:       order.id,
              orderNumber:   order.order_number,
              customerEmail: customer_email || null,
              description:   `Pedido #${order.order_number}`,
              // p-184 (D10): o Pix do pedido com personalizado vale o prazo
              // do cancelamento (72 h). O so de prateleira segue nas 24 h.
              ...(temPersonalizado ? { horasDeValidade: PRAZO_HORAS_STUDIO } : {}),
            });
            await db.query(
              `UPDATE digital_orders SET mp_payment_id = $1, updated_at = NOW() WHERE id = $2`,
              [pixData.payment_id, order.id]
            );
          } catch (mpErr) {
            console.error('[storefront] MP Pix error, fallback to static Pix:', mpErr.message);
            pixData = await generatePix({ order, company_id: cid, total });
            if (pixData) {
              await db.query(`
                UPDATE digital_orders SET
                  asaas_payment_id     = $1,
                  asaas_pix_qrcode     = $2,
                  asaas_pix_payload    = $3,
                  asaas_pix_expires_at = $4
                WHERE id = $5
              `, [pixData.payment_id, pixData.qrcode, pixData.payload, pixData.expires_at, order.id]);
            }
          }
        } else {
          pixData = await generatePix({ order, company_id: cid, total });
          if (pixData) {
            await db.query(`
              UPDATE digital_orders SET
                asaas_payment_id     = $1,
                asaas_pix_qrcode     = $2,
                asaas_pix_payload    = $3,
                asaas_pix_expires_at = $4
              WHERE id = $5
            `, [pixData.payment_id, pixData.qrcode, pixData.payload, pixData.expires_at, order.id]);
          }
        }
      } catch (pixErr) {
        // RA-04: sem chave Pix valida (e sem o Mercado Pago) o Pix nao sai.
        // Em producao nao existe QR falso: o pedido recem-criado e desfeito
        // e a cliente escolhe outra forma de pagamento.
        if (!pedidoSemPix.ehPixNaoConfigurado(pixErr)) throw pixErr;
        await pedidoSemPix.desfazerPedidoSemPix(db, order, { comChave: !!idemKey });
        return pedidoSemPix.responderPixNaoConfigurado(res, pixErr);
      }
    }

    let cardData = null;
    if (pmethod === 'card') {
      try {
        // p-184: a arte cobrada por linha vira item proprio, como na vitrine
        // Studio (sem isso o cartao cobraria so unit_price x quantidade).
        cardData = await criarCartao(order, temPersonalizado ? itensParaCobranca(orderItems) : orderItems,
          { email: customer_email, cpf: cpfNorm });
      } catch (mpErr) {
        console.error('[storefront] MP Preference error:', mpErr.message);
        return res.status(500).json({ error: 'Erro ao criar preferencia de pagamento. Tente novamente.' });
      }
    }

    // on_delivery: pedido nasce confirmed → notifica lojista + cliente imediatamente.
    // Pix/Cartão: sem notificações aqui — webhook MP ou approve-payment chamam notifyPaymentConfirmed.
    if (initialStatus === 'confirmed') {
      onOrderConfirmed(order.id)
        .catch(err => console.error('[storefront] onOrderConfirmed error:', err.message));
      notify.notifyPaymentConfirmed({ order })
        .catch(err => console.error('[storefront] notifyPaymentConfirmed error:', err.message));
    }

    // Eventos duráveis no sino da lojista. 'loja_pedido_novo' já existia como
    // feed de 24h em /notifications — agora vira linha que só some quando
    // alguém lê. O de portador nasce aqui porque courier_name é preenchido no
    // checkout pelo CLIENTE e por nenhum fluxo depois: o aviso é "confira nome
    // e placa antes de entregar", não "o pacote saiu".
    lojaEvents.emit('loja_pedido_novo', order);
    // Pagar na entrega com aceite: ninguem confirma sozinho, e a lojista
    // quem aceita. E-mail ao dono, como no Pix manual (pedido esperando).
    if (naEntrega) {
      notify.notifyPedidoAAceitar({ order })
        .catch(err => console.error('[storefront] aviso do pedido a aceitar:', err.message));
    }
    if (courierData) lojaEvents.emit('loja_pedido_saiu_entrega', order);
    // Pix MANUAL (chave da lojista, sem gateway): ninguém confirma sozinho —
    // é a lojista quem confere o extrato. Sem este e-mail o pedido só
    // aparecia no sino (10/09/2026, fila de pedidos).
    if (pixData && pixData.mode === 'manual') {
      notify.notifyManualPixOrder({ order })
        .catch(err => console.error('[storefront] notifyManualPixOrder error:', err.message));
    }

    const corpo = {
      order_id:       order.id,
      order_number:   order.order_number,
      total,
      delivery_fee,
      subtotal,
      status:         initialStatus,
      payment_method: pmethod,
      shipping:       shippingMeta,
      // p-124: o preco que cada item saiu, na ordem do corpo. A vitrine
      // acerta a sacola por ele: o resumo ao lado do QR e o que o Pix cobra.
      itens:          orderItems.map((i) => (i.personalizado
        // p-184: no personalizado, a linha inteira (com a arte) e a marca.
        ? { product_id: i.product_id, variant_id: null, unit_price: i.unit_price,
          subtotal: i.subtotal, personalizado: true }
        : { product_id: i.product_id, variant_id: i.variant_id || null, unit_price: i.unit_price })),
      // A tela de pedido concluido repete o aviso com o que o SERVIDOR viu:
      // a loja pode ter fechado com a pagina aberta.
      loja_fechada:   !horario.is_open_now,
      abre_em:        horario.is_open_now ? '' : (horario.next_open_when || ''),
      pix: pixData ? {
        qrcode:     pixData.qrcode,
        payload:    pixData.payload,
        expires_at: pixData.expires_at,
        mode:       pixData.mode || null,
      } : null,
      card: cardData ? {
        init_point:    cardData.init_point,
        preference_id: cardData.preference_id,
      } : null,
    };
    // p-184: so no pedido com personalizado — a resposta do de prateleira
    // nao muda. A vitrine mostra "seu pedido entra na producao" e o prazo
    // do Pix vem em pix.expires_at.
    if (temPersonalizado) {
      corpo.personalizado = true;
      corpo.studio_production_status = etapaDaFila;
    }
    // tq-44: so no fluxo com aceite — a resposta das outras lojas nao muda.
    if (naEntrega) {
      corpo.na_entrega = {
        forma:     naEntrega.forma,
        rotulo:    pagarNaEntrega.ROTULOS[naEntrega.forma],
        troco_para: naEntrega.trocoPara,
        troco:     pagarNaEntrega.trocoALevar({ pay_on_delivery_method: naEntrega.forma, change_for: naEntrega.trocoPara, total }),
      };
    }
    // Guardado ANTES de responder: o toque repetido devolve este corpo
    // (com o Pix e o link do cartao), nao um pedido novo.
    if (idemKey) await pedidoIdem.guardarResposta({ companyId: cid, orderId: order.id, corpo });
    res.status(201).json(corpo);
  } catch (err) {
    console.error('create order error:', err);
    res.status(500).json({ error: 'Erro ao criar pedido' });
  }
});

router.post('/:slug/order/:oid/upload-proof', async (req, res) => {
  const slug = req.params.slug.toLowerCase().trim();
  const { oid } = req.params;
  const { content, content_type } = req.body || {};
  if (!content) return res.status(400).json({ error: 'content (base64) obrigatorio' });
  try {
    const { rows } = await db.query(`
      SELECT o.id, o.company_id, o.status, o.payment_method
      FROM digital_orders o
      JOIN digital_channel_config dcc ON dcc.company_id = o.company_id
      WHERE o.id = $1 AND dcc.slug = $2
    `, [oid, slug]);
    if (!rows.length) return res.status(404).json({ error: 'Pedido nao encontrado' });
    const order = rows[0];
    if (order.payment_method !== 'pix') {
      return res.status(400).json({ error: 'Comprovante so se aplica a pagamentos Pix' });
    }
    if (order.status === 'cancelled' || order.status === 'delivered') {
      return res.status(409).json({ error: `Pedido ja finalizado (${order.status})` });
    }
    const mime = (content_type || 'image/jpeg').toLowerCase();
    let ext = 'jpg';
    if (mime.includes('png')) ext = 'png';
    else if (mime.includes('webp')) ext = 'webp';
    else if (mime.includes('pdf')) ext = 'pdf';
    const key = `${order.company_id}/orders/${oid}/proof.${ext}`;
    const result = await uploadToR2(key, content, mime);
    if (!result.success) {
      console.error('[storefront] upload-proof R2 error:', result.error);
      return res.status(500).json({ error: 'Erro ao salvar comprovante' });
    }
    const url = result.mock ? result.url : `${result.url}?v=${Date.now()}`;
    await db.query(`
      UPDATE digital_orders SET payment_proof_url = $1, payment_proof_uploaded_at = NOW(), updated_at = NOW() WHERE id = $2
    `, [url, oid]);
    res.json({ payment_proof_url: url, key: result.key });

    // Comprovante EXIGE conferência humana e até 01/09/2026 não avisava
    // ninguém: o comprovante ficava no pedido esperando alguém abrir a aba.
    lojaEvents.emit('loja_comprovante_enviado', order);
  } catch (err) {
    console.error('[storefront] upload-proof error:', err.message);
    res.status(500).json({ error: 'Erro ao enviar comprovante' });
  }
});

/**
 * "Ja paguei" sem comprovante avisa a lojista no sino (QA 28/09/2026,
 * LJ-29/LJ-33). Com comprovante, o aviso ja saiu no upload
 * ("Comprovante para conferir") e um segundo seria ruido. O evento e um
 * por pedido (dedupe_key em lojaEvents). Fora do caminho da resposta: a
 * cliente ja recebeu o "aguardando a loja".
 */
async function avisarPagamentoAConferir(order) {
  let comprovante = null;
  try {
    const { rows } = await db.query(
      `SELECT payment_proof_url FROM digital_orders WHERE id = $1`, [order.id]);
    comprovante = rows[0] ? rows[0].payment_proof_url : null;
  } catch (e) {
    // Base sem a coluna (42703): ninguem anexou comprovante por esta base.
    if (e.code !== '42703') throw e;
  }
  if (comprovante) return null;
  return lojaEvents.emitLojaEvent('loja_pagamento_a_conferir', order);
}

router.post('/:slug/order/:oid/mark-as-paid', async (req, res) => {
  const slug = req.params.slug.toLowerCase().trim();
  const { oid } = req.params;
  try {
    const { rows } = await db.query(`
      SELECT o.id, o.status, o.company_id, o.customer_name, o.order_number, o.payment_method
      FROM digital_orders o
      JOIN digital_channel_config dcc ON dcc.company_id = o.company_id
      WHERE o.id = $1 AND dcc.slug = $2
    `, [oid, slug]);
    if (!rows.length) return res.status(404).json({ error: 'Pedido nao encontrado' });
    const order = rows[0];
    if (order.payment_method !== 'pix') {
      return res.status(400).json({ error: 'Apenas pedidos Pix precisam ser marcados como pagos' });
    }
    if (order.status === 'awaiting_approval') {
      return res.json({ status: 'awaiting_approval', message: 'Ja registrado.' });
    }
    if (order.status !== 'pending_payment') {
      return res.status(409).json({ error: `Pedido nao pode ser marcado (status atual: ${order.status})` });
    }
    await db.query(`UPDATE digital_orders SET status = 'awaiting_approval', updated_at = NOW() WHERE id = $1`, [oid]);
    res.json({ status: 'awaiting_approval', message: 'Aguardando confirmacao do lojista. Voce sera avisado por WhatsApp.' });
    if (typeof notify.notifyPaymentMarkedByCustomer === 'function') {
      notify.notifyPaymentMarkedByCustomer({ order })
        .catch(err => console.error('[notify] mark-as-paid error:', err.message));
    } else if (typeof notify.notifyStatusChange === 'function') {
      notify.notifyStatusChange({ ...order, status: 'awaiting_approval' })
        .catch(err => console.error('[notify] status change error:', err.message));
    }
    avisarPagamentoAConferir(order)
      .catch(err => console.error('[storefront] aviso de pagamento a conferir:', err.message));
  } catch (err) {
    console.error('[storefront] mark-as-paid error:', err.message);
    res.status(500).json({ error: 'Erro ao marcar pedido como pago' });
  }
});

router.get('/:slug/order/:oid', async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT id, order_number, status, payment_status, payment_method, total, delivery_type,
             asaas_pix_expires_at, payment_proof_url, payment_proof_uploaded_at,
             confirmed_at, delivered_at, cancelled_at
      FROM digital_orders WHERE id = $1
    `, [req.params.oid]);
    if (!rows.length) return res.status(404).json({ error: 'Pedido nao encontrado' });
    res.json(rows[0]);
  } catch (err) {
    console.error('order poll error:', err);
    res.status(500).json({ error: 'Erro ao buscar pedido' });
  }
});

module.exports = router;
// Exposto para teste: a lista e contrato com as rotas do app.
module.exports.PAGINAS_DA_VITRINE_STUDIO = PAGINAS_DA_VITRINE_STUDIO;
module.exports.marcaDeLojaFechada = marcaDeLojaFechada;
