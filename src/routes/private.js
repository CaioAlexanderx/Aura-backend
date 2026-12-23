const express = require('express');
const { requireAuth, requireCompanyAccess, requirePlan } = require('../middleware/auth');
const { planoOuAssentoExtra } = require('../middleware/planoOuAssentoExtra');
const {
  estoqueSoConsulta, somenteLeituraEmConsulta, semCustoEmConsulta,
  negarEmConsultaSemCustoNoResto, negarSemCusto,
} = require('../middleware/estoqueSoConsulta');
const { exigePainel, exigeAnalise, exigeRanking } = require('../middleware/exigePainel');

const router = express.Router({ mergeParams: true });

// 17/11/2026 (p-140): carimbo do inicio da requisicao do Caixa, antes da
// autenticacao — so guarda a hora em req (services/vendaTiming.js).
router.use('/pdv', require('../services/vendaTiming').carimbarInicio);

router.use(requireAuth);
router.use(requireCompanyAccess());

router.use('/', require('./company'));
// 22/12/2026: quem está com o Painel desligado na Equipe não recebe os dados
// (vale também para /dashboard/sparkline, que passa por este mount).
router.use('/dashboard', exigePainel, require('./dashboard'));
router.use('/dashboard/sparkline', require('./dashboardSparkline'));
router.use('/commercial-dates', require('./commercialDates'));
router.use('/transactions', require('./transactions'));
router.use('/transactions', require('./transactionsBatch'));
router.use('/transactions', require('./transactionReceipt'));
// 09/11/2026 (migration 434): categorias e subcategorias do Financeiro, por loja.
router.use('/finance-categories', require('./financeCategories'));
router.use('/transactions/categorize', require('./categorize'));
router.use('/transactions', require('./categorize'));
router.use('/', require('./transactionSale'));
router.use('/prolabore', require('./prolabore'));
router.use('/dre', require('./dre'));
router.use('/financial/history', require('./financialHistory'));
router.use('/financial/analysis', require('./financialAnalysis'));
router.use('/bank', require('./bankReconciliation'));
router.use('/financeiro', require('./financeiroInsights').companyRouter);
router.use('/financeiro', require('./financeiroComparative').companyRouter);
// 08/11/2026 (p-81): Faturamento, Custos, Lucro bruto e Despesas da aba Receitas.
router.use('/financeiro', require('./resultadoDoPeriodo').companyRouter);
// 10/11/2026 (RA-05, migration 436): Recebe na Aura — subconta Asaas desta
// empresa (GET /recebe/status, POST /recebe/onboarding). Flag
// RECEBE_NA_AURA_ENABLED (desligada → 404) e gate de dono/admin no router.
router.use('/recebe', require('./companyRecebe'));
// 02/11/2026: estoque_consulta tambem nao recebe custo do bipe (scanner), da
// venda (sale_items.unit_cost) nem da troca. Preco fica para quem tem pdv.
// Antes de todo router de /pdv.
router.use('/pdv', semCustoEmConsulta());
router.use('/pdv', require('./pdv-summary-patch'));
router.use('/pdv', require('./scanner'));
// 25/11/2026 (RA-10, migration 466): Pix pelo Recebe na Aura no Caixa, com
// confirmação pelo aviso da Asaas. Flag RECEBE_NA_AURA_ENABLED desligada → 404.
router.use('/pdv', require('./pdvRecebePix'));
router.use('/pdv', require('./pdv'));
router.use('/', require('./pdvSettings'));
// 07/10/2026: o cliente (dono/admin) troca a propria frente — PATCH /segment.
router.use('/', require('./companySegment'));
router.use('/caixa', require('./caixa'));
// 09/12/2026 (ap-07, migration 498): aparelhos do modo offline e licença
// assinada. Sem requirePlan no prefixo: o plano vem do banco dentro do serviço.
router.use('/sync/devices', require('./syncDevices'));
// 12/12/2026 (ap-14, migration 499): freio de emergência da sync. GET para o
// app saber se a sync está ligada e a versão mínima; PUT só da equipe Aura.
// As rotas de sync usam middleware/freioDaSync.js (426 / 423).
router.use('/sync/estado', require('./syncEstado'));
// 12/12/2026 (ap-12a, migration 500): subida do modo offline (POST /sync/push).
// Neste card só venda.criar é aplicada; o freio de versão/sync desligada é o ap-14.
router.use('/sync/push', require('./syncPush'));
// 14/12/2026 (ap-33, migration 505): PIN de 4 dígitos do operador do Caixa
// no app para PC. A própria vendedora ou o dono define; o PIN desce no
// vendedor da descida, com verificador por aparelho.
router.use('/sync/pins', require('./syncPins'));
// 14/12/2026 (ap-09): descida do modo offline: GET /sync/snapshot (carga
// inicial por entidade) e GET /sync/pull (novidades pelo cursor seguro).
// 16/12/2026 (ap-34, migration 510): tela Para conferir — pendências da venda
// offline (sync_ops) e o "Conferido" (dono, admin ou permissão Estoque).
router.use('/sync/pendencias', require('./syncPendencias'));
router.use('/sync', require('./syncDescida'));
// 13/10/2026 — Placar do dia no WhatsApp do dono (migration 377): GET/PUT da
// preferencia. Gate de dono/admin dentro do router.
router.use('/placar-do-dia', require('./placarDoDia'));
// 24/10/2026 (tq-87/88/90) — Configurações > E-mails: preferências por tipo,
// endereços de aviso, últimos e-mails e "me enviar um agora". Só o dono
// (gate dentro do router). Migration 409.
router.use('/emails', require('./companyEmails'));
// 31/08/2026 — Ordem de Servico (migration 313). Gate por pdv_settings.os_enabled
// dentro do proprio router, so na escrita.
router.use('/service-orders', require('./serviceOrders'));
// 18/12/2026 (Mecanica fase 1, migration 521): garagem do cliente. Fora de
// /customers (requirePlan no prefixo de la); sem requirePlan (Essencial).
router.use('/veiculos', require('./veiculos'));
// 01/10/2026 — Garantia de produto (migration 365): extensao da OS. Mesmo gate
// (os_enabled, so na escrita), sem requirePlan no prefixo.
router.use('/warranties', require('./warranties'));
// 15/09/2026 — Otica (migration 334): configuracao, laboratorios, receitas
// e painel. Mesmo desenho da OS: gate por pdv_settings.otica_enabled dentro
// do router, so na escrita, sem requirePlan no prefixo.
router.use('/otica', require('./otica'));
// 23/09/2026 — Matcon M4 compras (migration 354): sugestao de compra,
// pedidos ao fornecedor e entrada da nota. Gate por
// pdv_settings.matcon_enabled dentro do router, so na escrita, sem
// requirePlan no prefixo (modules.js: as rotas matcon dependem so do toggle).
// 02/11/2026: estoque_consulta ve sugestao e pedidos sem custo. O "total" so
// sai aqui: nos pedidos de compra ele e custo, num orcamento nao.
router.use('/matcon/purchase-suggestions', semCustoEmConsulta());
router.use('/matcon/purchase-orders', semCustoEmConsulta(['total']));
router.use('/matcon/purchase-receipts', semCustoEmConsulta());
router.use('/matcon', require('./matconPurchases'));
// 09/10/2026 — Comandas do Caixa (migration 368): consumo pendurado num numero
// e cobrado no fim. Gate por pdv_settings.comanda_enabled dentro do router,
// so na escrita, sem requirePlan no prefixo (e do Caixa, plano Essencial).
router.use('/comandas', require('./comandas'));
// 16/12/2026 — Salão (Adegas e Bares fase 1, migration 512): mesas da loja.
// Sem requirePlan no prefixo (o plano do JWT fica velho): o gate do módulo
// "salao" (Negócio ou superior) é lido do banco dentro do router
// (services/salao.js), junto com comanda_enabled na escrita. Os acréscimos
// da comanda (PATCH, juntar, couvert) usam o mesmo gate em ./comandas.
router.use('/mesas', require('./mesas'));
// 17/12/2026 — Bar e cozinha (Adegas e Bares fase 2, migration 513): cartões
// de preparo por rodada e setor, pronto/entregue e impressão por setor. Sem
// requirePlan no prefixo: o módulo "bar_cozinha" (Negócio ou superior) é
// lido do banco dentro do router (services/barCozinha.js → salao.js).
router.use('/preparo', require('./preparo'));
// 16/12/2026 — Noites (Adegas e Bares fase 3, migration 514): agenda de musica
// ao vivo, cache e resultado da noite. Gate dentro do router (plano Negocio+
// e comanda_enabled, lidos do banco), na leitura e na escrita.
router.use('/noites', require('./noites'));
// 17/11/2026 — Pedido separado de venda (B1, migration 459): o Caixa guarda a
// venda como pedido (digital_orders, origem 'balcao'). Sem requirePlan no
// prefixo (Caixa e de todo plano); trava PEDIDO_LIBERADO dentro do router.
router.use('/pedidos', require('./pedidosDoBalcao'));
// 17/11/2026 — "Nova data" do pedido (PATCH /:oid/data). Router proprio,
// depois do de cima, com a mesma trava dentro.
router.use('/pedidos', require('./pedidoNovaData'));
// 25/11/2026 — Venda condicional (C2, migration 467): a cliente leva pecas
// para experimentar; nada entra no Financeiro ate a cobranca. Sem
// requirePlan no prefixo (vendas.condicionais e do Essencial); trava
// CONDICIONAL_LIBERADA dentro do router.
router.use('/condicionais', require('./condicionais'));
// 23/09/2026 — Matcon M3: Profissionais Parceiros (migration 353). Mesmo
// desenho da Otica: gate por pdv_settings.matcon_enabled dentro do router,
// so na escrita, sem requirePlan no prefixo.
router.use('/matcon/professionals', require('./matconProfessionals'));
// 23/09/2026 — Matcon M1 (migration 352): orcamentos (/matcon/quotes) e
// entregas (/matcon/deliveries). Gate por pdv_settings.matcon_enabled
// dentro do router, so na escrita, sem requirePlan no prefixo (mesmo
// desenho da OS e da Otica). O router so responde /quotes e /deliveries:
// outros routers do Matcon podem montar no mesmo /matcon.
router.use('/matcon', require('./matconOrcamentosEntregas'));
// 30/10/2026: permissao estoque_consulta (ver o middleware). Tem que vir ANTES
// de todo router que responde /products: categoryMigration, importData e
// productLinks montam na raiz com o caminho completo.
router.use('/products', estoqueSoConsulta);
router.use('/categories/migration', somenteLeituraEmConsulta);
router.use('/product-categories', somenteLeituraEmConsulta);
router.use('/imports', somenteLeituraEmConsulta);
// 11/11/2026 (p-108, migration 446): conferência de estoque. ANTES do
// negarEmConsultaSemCustoNoResto de /estoque: o funcionário "estoque só
// consulta" conta (não aplica). Acesso, custo oculto e 503 da migration são
// conferidos dentro do router.
router.use('/estoque/conferencias', require('./estoqueConferencias'));
// 03/11/2026: quem só não vê custo (podeVerCusto) recebe a ruptura sem custo.
router.use('/estoque', negarEmConsultaSemCustoNoResto);
// 02/11/2026: o custo que ainda saia para esse perfil fora de /products.
// A margem por produto nao tem o que mostrar sem custo: 403.
router.use('/suppliers', semCustoEmConsulta());
router.use('/food', semCustoEmConsulta());
router.use('/dental/supplies', semCustoEmConsulta());
router.use('/margin', negarSemCusto);
// F0 Bloco B2 (30/07/2026): categoryMigration atende /categories/migration/*
// e /products/brand-candidates + /products/brand/apply, com os caminhos ja
// completos dentro do proprio router -- por isso monta na RAIZ. Tem que vir
// ANTES de todos os mounts de /products: ./products tem GET /:id curinga e
// capturaria 'brand-candidates' como uuid. Rota estatica sempre antes da
// parametrica.
router.use('/', require('./categoryMigration'));
// E1 (F0): GET /catalog/health -- indice de saude do catalogo. Path
// proprio e estatico, sem colisao com os mounts de /products.
router.use('/', require('./catalogHealth'));
// F0 IA de descricao (18/08/2026): TODAS as rotas comecam por
// `descriptions`, que e ESTATICO, e ./products tem GET /:id curinga --
// montar depois faria o Express tratar 'descriptions' como uuid e estourar
// "invalid input syntax for type uuid". Mesma armadilha do Bloco B1 abaixo.
router.use('/products', require('./productDescriptions'));
router.use('/products', require('./productsDuplicates'));
router.use('/products', require('./productsBatch'));
// 20/11/2026 (B1, "Em qual loja o produto entra"): lojas para o cadastro e
// o mesmo produto em outras lojas do grupo. Antes de ./products.
router.use('/products', require('./productsNasLojas'));
// p-74 (30/10/2026): POST /products/barcodes/generate -- gera EAN-13 da
// serie interna 210, de um produto ou em lote, com previa (dry_run).
// Caminho estatico, montado junto dos outros antes dos routers com /:pid.
router.use('/products', require('./productsBarcodeGenerate'));
// p-51 (30/10/2026): reajuste de preco em lote. /price-adjustments e
// estatico e precisa vir antes do GET /:pid curinga de ./products.
router.use('/products', require('./productPriceAdjustments'));
// 12/11/2026 (migration 448): preencher custos em massa (conferencia de
// estoque). /cost-fills e estatico e precisa vir antes do GET /:pid curinga
// de ./products. Acesso (editar estoque E ver custo) e 503 da migration sao
// conferidos dentro do router; o estoque_consulta ja leva 403 acima.
router.use('/products', require('./productCostFills'));
// p-84 (08/11/2026, migration 427): promocao em lote De/Por. /promotions e
// estatico e precisa vir antes do GET /:pid curinga de ./products. O perfil
// estoque_consulta leva 403 no estoqueSoConsulta acima (escrita e leitura).
router.use('/products', require('./productPromotions'));
// 14/11/2026 (CP5 da revisao de cores): /cores-para-conferir e estatico e
// precisa vir antes do GET /:pid curinga de ./products. estoque_consulta
// leva 403 no estoqueSoConsulta acima.
router.use('/products', require('./productColorNames'));
router.use('/products', require('./productsVariations'));
// F0 Bloco B1 (30/07/2026): productLinksRouter expoe /products/unclassified
// e /products/categories/bulk (estaticas) -- tem que montar ANTES de
// require('./products') por causa do GET/PATCH/DELETE /:pid dele.
router.use('/products', require('./productCategories').productLinksRouter);
// 03/11/2026 (migration 424): fornecedores do produto (cada um com o seu
// custo) e entrada de mercadoria. Caminhos /:pid/suppliers e
// /:pid/stock-entries; antes de ./products por causa do /:pid curinga.
// 17/11/2026 (migration 457, B2a/B3): entrada de vários itens numa ida só
// ("Chegou mercadoria") e "nota já lançada?". Caminho estático
// /stock-receipts: antes de ./productSuppliers e ./products (/:pid curinga).
router.use('/products', require('./stockReceipts'));
router.use('/products', require('./productSuppliers'));
router.use('/products', require('./products'));
router.use('/products', require('./productsRanking'));
router.use('/products', require('./productImage'));
router.use('/products', require('./variantImage'));
// Galeria de ate 4 fotos por cor (migration 323). Convive com as duas
// rotas acima: a posicao 0 de cada galeria continua espelhando
// products.image_url e a foto das variantes da cor, que e o que a
// vitrine, o PDV e o marketplace leem.
router.use('/products', require('./productImages'));
router.use('/products', require('./barcode'));
router.use('/products', require('./labels'));
router.use('/products', require('./danfeImport'));
router.use('/products/:pid/variants', require('./variants'));
router.use('/product-categories', require('./productCategories').categoriesRouter);
router.use('/', require('./productLinks').companyRouter);
router.use('/coupons', require('./coupons'));
// 20/12/2026 (F1-8): a loja liga a própria NFC-e. ANTES de /nfce: lá o
// GET /:nfceId engoliria "ativacao".
router.use('/nfce/ativacao', require('./nfceAtivacao'));
router.use('/nfce', require('./nfce'));
// 14/11/2026 (CP2): NF-e modelo 55 de VENDA pela emissão própria — prévia e
// emissão a partir da venda gravada. Prefixo próprio (/nfe55 não casa com /nfe).
router.use('/nfe55', require('./nfe55Venda'));
// 14/11/2026 (CP3): DANFE A4, XML (nfeProc) e e-mail da NF-e 55 (venda e devolução).
router.use('/nfe55', require('./nfe55Documentos'));
router.use('/nfe', require('./nfe'));
// 14/10/2026: o dono envia o proprio certificado A1 (mesmo certStore da Gestao
// Aura; so o dono, CNPJ do certificado confere). Nao mexe em /nfe/certificate.
router.use('/fiscal-certificate', require('./fiscalCertificate'));
// 10/11/2026 (migration 438): emissao automatica da NFS-e (estado por
// origem, completar tomador, tentar de novo, 2a via). ANTES de /nfse: la o
// GET /:nid engoliria "automatica".
router.use('/nfse/automatica', require('./nfseAutomatica'));
router.use('/nfse', require('./nfse'));
// 18/12/2026: relatório de notas fiscais do período (PDF com a marca da loja
// ou ZIP com o XML autorizado de cada nota). Mesmo acesso da lista de Notas;
// gate do módulo "nfe" lido do banco dentro do router. GET nunca grava.
router.use('/notas/relatorio', require('./relatorioNotas'));
// 21/12/2026 (F1-4): contador das 150 notas do Essencial. Só leitura, sempre
// 200; nunca trava emissão (services/limiteDeNotas.js).
router.use('/notas/limite', require('./limiteDeNotas').companyRouter);
router.use('/storage', require('./storage'));
router.use('/obligations', require('./fiscalObligations'));
// 22/12/2026 (F1-5): fechamento do mês do MEI (com nota e sem nota, mês a
// mês). Só leitura; fora do MEI responde { e_mei: false }.
router.use('/mei/fechamento', require('./fechamentoMei'));
router.use('/obligations', require('./fiscalPdf'));
router.use('/', require('./obligationsReport'));
router.use('/guides', require('./guides'));
router.use('/checklist', require('./checklist').checklistRouter);
// 05/10/2026: primeiros passos da frente (companies.segment, migration 366).
router.use('/onboarding', require('./onboardingFirstSteps'));
// 18/10/2026 (f2-04): oferta "vamos configurar juntos" (20 min pelo WhatsApp) no
// Painel de quem acabou de se cadastrar. Estado e eventos em audit_log, sem migration.
router.use('/onboarding/setup-call', require('./onboardingSetupCall'));
// 14/10/2026: check-in do prospect (migration 384) — 3 perguntas em chip depois da
// escolha da frente. Qualquer membro da empresa; staff em modo admin so le.
router.use('/checkin', require('./checkin'));
router.use('/onboarding', require('./onboarding'));
router.use('/export', require('./exportReports'));
// 03/11/2026 — Financeiro: vendas por produto e numeração (quantidade exata
// por modelo/tipo/numeração, estoque de hoje, giro e reposição).
router.use('/reports', require('./relatorioVendasPorNumeracao'));
// 13/11/2026 (p-114): Financeiro › Relatórios › Produtos — 7 modelos, item ou
// produto, loja ou grupo. Sem requirePlan (Essencial e Negócio iguais). O
// custo oculto (podeVerCusto) e o 403 do estoque_consulta são feitos dentro
// do router: os campos saem null (não somem), para a tela manter as colunas.
router.use('/relatorios', require('./relatorioProdutos'));
router.use('/', require('./importData'));
router.use('/print', require('./print'));
router.use('/sales/analytics', exigeAnalise, require('./salesAnalytics'));
router.use('/sales', require('./sales'));
router.use('/reviews', require('./reviews').reviewsRouter);
router.use('/modules', require('./modules'));
// 13/10/2026 (migration 374): assento de temporada — GET/POST/DELETE /billing/seat-pass
router.use('/billing/seat-pass', require('./seatPass'));
router.use('/billing', require('./billing'));
router.use('/support', require('./support'));
router.use('/customers', require('./customers'));
// 23/11/2026 (p-209, migration 465): cadastro do cliente por link enviado
// pelo lojista no WhatsApp. Prefixo proprio (fora de /customers) para nao
// cair nos requirePlan dos mounts de /customers abaixo. Gate da otica na
// criacao, dentro do router.
router.use('/customer-signup-links', require('./customerSignupLinks'));
router.use('/employees', require('./employees'));
// Notificações do app (endomarketing banners + avisos de pedido) — sem gate de plano
router.use('/notifications', require('./notifications'));
// Web Push (10/09/2026): o navegador da lojista se inscreve para receber o
// aviso de pedido com a aba fechada. Sem gate de plano, como o sino.
router.use('/web-push', require('./webPush'));
// 02/08/2026 — Ranking de vendedores liberado pro Essencial.
//
// O ranking saiu da tela de Folha e virou aba propria em /vendas no app. Ele e
// leitura de VENDA (quem vendeu quanto no periodo), nao de folha de pagamento:
// quem esta no Essencial cadastra vendedores (limite 3) e atribui venda no PDV,
// entao precisa enxergar o resultado disso. Segue a regra da casa de nunca
// bloquear GET de leitura por plano (CLAUDE.md, armadilha 3) e o precedente de
// `clientes`, liberado em 11/05/2026 pelo mesmo motivo.
//
// Continua gateado em Negocio+: folha de fato (payslipEmail), comissoes
// (commission) e metas (goals, no bloco Expansao).
//
// ATENCAO -- a POSICAO deste mount importa e por isso ele subiu pra ca.
// Nao bastava tirar o requirePlan da linha antiga: ela ficava DEPOIS de
//   router.use('/employees', requirePlan('negocio','expansao'), payslipEmail)
// e o requirePlan de um app.use roda pra QUALQUER path abaixo do prefixo --
// inclusive /employees/ranking. Como requirePlan responde 403 direto (nao
// chama next()), o Essencial levava 403 do mount do payslipEmail antes de
// chegar no router de ranking. Mantendo o mount aqui em cima, antes de
// qualquer /employees gateado, a rota fica de fato acessivel.
router.use('/employees/ranking', exigeRanking, require('./employeesRanking'));

// AURINHA (312): hub social — inbox multicanal + agente de IA. SEM
// requirePlan de propósito (mesma decisão do WhatsApp Cloud: o gate
// comercial é o addon — hub_agent_settings.enabled — não o plano).
router.use('/hub', require('./hubSocial'));

// ── Fase 1 · consentimento (CRM de varejo, migration 340) ──────────
// GET/POST /customers/:cid/consent e GET/PUT /whatsapp/consent/settings,
// GET /whatsapp/consent/summary. Monta AQUI, e não no fim do arquivo,
// porque os mounts de /customers logo abaixo têm requirePlan no PREFIXO
// (403 para o Essencial antes de chegar a qualquer router depois deles),
// e registrar o consentimento no balcão vale para qualquer plano.
router.use('/', require('./customerConsent').companyRouter);
// ── fim Fase 1 · consentimento ─────────────────────────────────────

// ── Fase 1 · perfil do cliente (16/09/2026, migration 341) ──────────
// Ficha 360º: tags, linha do tempo, resumo, notas, duplicados e mesclagem.
// SEM requirePlan: vale para todo plano; o gate de mensagem/crediario e por
// tipo de evento, lido do banco (src/services/customerTimeline.js).
// A POSICAO importa: o requirePlan do mount de ./crm logo abaixo responde
// 403 para QUALQUER /customers/* que chegar nele (mesma armadilha do
// /employees/ranking acima) -- por isso este bloco nao pode ir para o fim do
// arquivo. As rotas estaticas (/tags, /duplicates) nao colidem com
// ./customers, que so tem PATCH/DELETE /:cid.
router.use('/customers', require('./customerProfile').companyRouter);

router.use('/customers', requirePlan('negocio', 'expansao'), require('./crm'));
router.use('/customers', requirePlan('negocio', 'expansao'), require('./retention'));
router.use('/customers/ranking-ltv', requirePlan('negocio', 'expansao'), require('./customerRanking'));
// Decomposicao credit.js (passo 1, 11/06/2026): /balances isolado, montado ANTES de ./credit
// para atender GET /credit/balances com a flag de atraso calculada por data (relato #1).
router.use('/credit', requirePlan('negocio', 'expansao'), require('./creditBalances'));
// Credito Livre (02/08/2026): GET /credit/leads -- clientes que ja compraram no
// crediario e hoje estao zerados, como lead de venda. Mesma razao do /balances
// pra montar ANTES de ./credit: rota estatica antes de qualquer curinga.
router.use('/credit', requirePlan('negocio', 'expansao'), require('./creditLeads'));
router.use('/credit', requirePlan('negocio', 'expansao'), require('./credit'));
router.use('/credit', requirePlan('negocio', 'expansao'), require('./creditInstallments'));
// 21/11/2026 (migration 462): modelos de mensagem do Cobrar, por loja.
// Depois de ./creditInstallments: o assertCrediarioEnabled de la vale aqui.
router.use('/credit', requirePlan('negocio', 'expansao'), require('./creditMessageTemplates'));
// 08/11/2026 (p-90): resumo do que vence num periodo (somente leitura).
router.use('/credit', requirePlan('negocio', 'expansao'), require('./creditResumoVencimento').companyRouter);
// B4 (11/06/2026): devolucao de venda no crediario -- POST /credit/sales/:saleId/refund
router.use('/credit', requirePlan('negocio', 'expansao'), require('./creditRefund'));
// Item 3 (13/06/2026): unificacao de carne -- GET+POST /credit/customers/:cid/accounts/:accountId/unify
router.use('/credit', requirePlan('negocio', 'expansao'), require('./creditUnify'));
// Item 2 (16/06/2026): renegociacao de parcelas -- GET+POST /credit/customers/:cid/accounts/:accountId/reschedule
router.use('/credit', requirePlan('negocio', 'expansao'), require('./creditReschedule'));
// 10/10/2026: juntar carnes -- GET+POST /credit/customers/:cid/accounts/merge
// ('merge' e segmento fixo: nao colide com /accounts/:accountId/unify|reschedule, que tem um segmento a mais).
router.use('/credit', requirePlan('negocio', 'expansao'), require('./creditMerge'));
// F2-2B (29/05/2026): preview 360 + quick-customer
router.use('/credit', requirePlan('negocio', 'expansao'), require('./creditPreview'));
// F2-2D (29/05/2026): a receber crediario no Financeiro
router.use('/financial', requirePlan('negocio', 'expansao'), require('./financialReceivables'));
router.use('/birthday', requirePlan('negocio', 'expansao'), require('./birthday'));
router.use('/employees', requirePlan('negocio', 'expansao'), require('./payslipEmail'));
router.use('/employees', requirePlan('negocio', 'expansao'), require('./commission'));
router.use('/appointments', requirePlan('negocio', 'expansao'), require('./appointments'));
// p-118 (14/11/2026, migration 451): campanha de Black Friday da loja
// online (GET/PUT /digital-channel/campanha). Por empresa, mesmo plano.
router.use('/digital-channel/campanha', requirePlan('negocio', 'expansao'), require('./campanhaDaLoja'));
router.use('/digital-channel', requirePlan('negocio', 'expansao'), require('./digitalChannel'));
router.use('/digital-channel/orders', requirePlan('negocio', 'expansao'), require('./digitalOrders'));
router.use('/digital-channel/asaas', requirePlan('negocio', 'expansao'), require('./asaasSubconta'));
router.use('/payment-gateways', requirePlan('negocio', 'expansao'), require('./paymentGateways'));
// 30/10/2026: Essencial com acesso extra pago tambem gerencia a Equipe.
router.use('/members', planoOuAssentoExtra('negocio', 'expansao'), require('./members'));
// SEM gate no prefixo: router.use('/whatsapp', requirePlan, ...) barrava
// por PREFIXO — /whatsapp/status de um dojô essencial levava 403 aqui e
// nunca chegava ao whatsappCloud montado depois (achado no QA de 27/08,
// dojô Areikan). O requirePlan das rotas legadas (/send, /messages) mora
// DENTRO de whatsappRoutes.js, rota a rota.
router.use('/whatsapp', require('./whatsappRoutes'));
router.use('/ai/insights', requirePlan('negocio', 'expansao'), require('./aiInsights'));
router.use('/barbershop', requirePlan('negocio', 'expansao'), require('./barbershop'));
router.use('/barbershop', requirePlan('negocio', 'expansao'), require('./barberTier3'));
router.use('/salon-partners', requirePlan('negocio', 'expansao'), require('./salonPartner'));
router.use('/marketplaces', requirePlan('negocio', 'expansao'), require('./marketplace'));
router.use('/marketplaces', requirePlan('negocio', 'expansao'), require('./marketplaceAuth'));
router.use('/esocial', requirePlan('negocio', 'expansao'), require('./esocial'));

router.use('/ai', requirePlan('negocio', 'expansao'), require('./aiChat'));
router.use('/cashflow', requirePlan('expansao'), require('./cashFlowProjection'));
router.use('/goals', requirePlan('expansao'), require('./salesGoals'));
router.use('/margin', requirePlan('expansao'), require('./productMargin'));
router.use('/dre-simples', requirePlan('expansao'), require('./dreSimples'));
router.use('/alerts', requirePlan('expansao'), require('./smartAlerts'));
// Reativação faz parte da oferta do Negócio desde a Fase 7 do WhatsApp
// (14/09/2026): o disparo de cupom de reativação pelo WhatsApp oficial é
// vendido no plano de R$ 169, então a tela que o aciona não pode ficar
// presa ao Expansão.
router.use('/reactivation', requirePlan('negocio', 'expansao'), require('./customerReactivation'));
router.use('/dental', requirePlan('negocio', 'expansao'), require('./dental'));
router.use('/dental', requirePlan('negocio', 'expansao'), require('./dentalDashboard'));
router.use('/dental', requirePlan('negocio', 'expansao'), require('./dentalFunnel'));
router.use('/dental', requirePlan('negocio', 'expansao'), require('./dentalBilling'));
router.use('/dental', requirePlan('negocio', 'expansao'), require('./dentalRepasse'));
router.use('/dental', requirePlan('negocio', 'expansao'), require('./dentalPortal'));
router.use('/dental', requirePlan('negocio', 'expansao'), require('./dentalAutomation'));
router.use('/dental', requirePlan('negocio', 'expansao'), require('./dentalTissRetentions'));
router.use('/dental/implants',   requirePlan('negocio', 'expansao'), require('./dentalImplants'));
router.use('/dental/ortho',      requirePlan('negocio', 'expansao'), require('./dentalOrtho'));
router.use('/dental/documents',  requirePlan('negocio', 'expansao'), require('./dentalDocuments'));
router.use('/dental/transcribe', requirePlan('negocio', 'expansao'), require('./dentalTranscription'));
router.use('/dental/supplies',   requirePlan('negocio', 'expansao'), require('./dentalSupplies'));
router.use('/food', requirePlan('negocio', 'expansao'), require('./food'));
router.use('/food/orders', requirePlan('negocio', 'expansao'), require('./foodOrdersDispatch'));
router.use('/food/orders', requirePlan('negocio', 'expansao'), require('./foodOrders'));
router.use('/food/deliverers', requirePlan('negocio', 'expansao'), require('./foodDeliverers'));
router.use('/food/dispatch', requirePlan('negocio', 'expansao'), require('./foodDispatch'));
router.use('/food/reports', requirePlan('negocio', 'expansao'), require('./foodReports'));
router.use('/food/ifood', requirePlan('negocio', 'expansao'), require('./foodIfood'));
router.use('/food/waiter', requirePlan('negocio', 'expansao'), require('./foodWaiter'));
router.use('/food/nfce', requirePlan('negocio', 'expansao'), require('./foodNfce'));
router.use('/food/schedule', requirePlan('negocio', 'expansao'), require('./foodSchedule'));
router.use('/food/hub', requirePlan('negocio', 'expansao'), require('./foodHub'));

// Aura Studio: vertical contratada, gateada por plano (negocio+expansao) como
// os demais verticais. Gate restaurado em 10/06/2026 (Onda 1 -- 1.2, decisao
// Caio); requirePlan ja era o padrao de food/dental/etc. O toggle
// pdv_settings.studio_enabled + module_overrides seguem como gate de UI no
// aura-app; aqui o gate de API e por plano, igual aos outros verticais.
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studio'));
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioPainel'));
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioKdsApproval'));
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioBulkHub'));
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioUpload'));
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioBulkConvert'));
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioSaleItemPatch'));
// p-177 (17/11/2026): folha "Recolher a arte e o texto" da Fila de producao
// do Negocio. GET/POST /studio/orders/:oid/personalizacao.
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioPersonalizacaoDoPedido'));
// S5 — fila de triagem da arte que o cliente enviou (migration 289).
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioArtReview'));
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioMarketplaceListing'));
// Camada 1 — Orçamento + Precificação + Pagamentos (30/05/2026)
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioQuotes'));    // Fase A: Orçamento como entidade
// Orçamento em vídeo 3D pelo WhatsApp (28/09/2026, migration 361): condições
// da lojista, vídeo guardado 30 dias, marcar enviado e fechar. Mesmo gate
// de studioQuotes (o Studio não tem planos próprios, decisão do PO).
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioQuoteVideo'));
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioPricing'));   // Fase B: Motor de precificação
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioPrecoCerto')); // Preço certo: custo fixo no preço (03/10/2026)
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioPayments'));  // Fase C: Sinal / pagamento parcial
// F0 Visual Engine (02/07/2026): templates visuais 2D/3D globais mantidos pela
// Aura (CRUD staff-only) + registro de renders com content_hash (base da
// aprovação formal da F2). Contrato no chat c/ Caio.
router.use('/studio', requirePlan('negocio', 'expansao'), require('./studioVisualTemplates'));

// ============================================================
// Fase 1 · resultado das mensagens (16/09/2026)
// "quanto a mensagem vendeu" — reativação e aniversário pelo WhatsApp
// oficial (Fases 7/8) ganham atribuição de venda (direta por cupom,
// estimada por last-touch de 5 dias). Mesmo plano de quem manda a
// mensagem (customerReactivation.js/birthday.js).
// ============================================================
router.use('/marketing', requirePlan('negocio', 'expansao'), require('./marketingResults'));

// Fase 1 · fornecedores (16/09/2026, migration 342). Todos os planos --
// modulo estoque.fornecedores e Essencial (src/services/modules.js).
// Sem requirePlan, igual a ./products.
router.use('/suppliers', require('./suppliers'));

// 13/10/2026 — Estoque › O que vai faltar (Black Friday). Só leitura de
// vendas e estoque; sem requirePlan, igual a ./products.
router.use('/estoque', require('./estoqueRuptura'));
// 10/11/2026 (migration 444): transferir estoque entre lojas do grupo
// (POST/GET /estoque/transferencias). Passa pelo negarEmConsultaSemCustoNoResto
// do /estoque acima; o acesso ao destino e conferido dentro do servico.
router.use('/estoque/transferencias', require('./estoqueTransferencias'));
// 18/12/2026 (Perfumaria fase 2, migration 517): kits e presentes. Sem
// requirePlan, igual a ./products. "Estoque so consulta" le (sem custo nem
// margem) e nao grava; quem so nao ve custo recebe sem custo. A escrita
// confere a chave estoque do membro dentro do router.
router.use('/kits', somenteLeituraEmConsulta);
router.use('/kits', semCustoEmConsulta(['custo', 'margem']));
router.use('/kits', require('./kits'));
// 18/12/2026 (Perfumaria fase 1, migration 516): tela Validades (GET /),
// lista do Caixa (GET /caixa) e baixa de lote (POST /:loteId/baixa). Sem
// requirePlan; o acesso do Estoque (ver, so consulta, mexer) e conferido
// dentro do router; /caixa vale para quem entra na loja.
router.use('/validades', require('./validades').companyRouter);
// 18/12/2026 (Perfumaria fase 4, migration 518): mapa olfativo (ficha da
// linha) e do que o cliente gosta. Sem requirePlan (Essencial). A ficha do
// produto segue o Estoque: "so consulta" le e nao grava (a escrita confere a
// chave estoque dentro do router); as preferencias do cliente seguem o PATCH
// de clientes (quem entra na loja grava).
router.use('/olfativo/produtos', somenteLeituraEmConsulta);
router.use('/olfativo', require('./olfativo'));
// 18/12/2026 (Mecanica e Autopecas fase 2, migrations 523 e 524): em que
// carro a peca serve, codigos original e similares, "pecas para este carro",
// "serve neste carro?" e planilha. Sem requirePlan (Essencial). "So consulta"
// le e nao grava (a escrita confere a chave estoque dentro do router).
router.use('/aplicacoes', somenteLeituraEmConsulta);
// /pecas devolve preco: so consulta sem pdv nao ve preco nem custo (como /kits).
router.use('/aplicacoes', semCustoEmConsulta());
router.use('/aplicacoes', require('./aplicacoes').companyRouter);
// 18/12/2026 (Perfumaria fase 6, sem migration): painel da perfumaria
// (GET /perfumaria/painel). Sem requirePlan no prefixo (o plano do JWT fica
// velho): o modulo "painel_perfumaria" (Negocio ou superior, ou override) e a
// frente perfumaria sao lidos do banco dentro do router; "so consulta" leva
// 403 e o custo some para quem nao ve custo (corte feito no servico).
router.use('/perfumaria', require('./painelPerfumaria'));
// 18/12/2026 (Joias e semijoias fase 0, migration 520): ficha da peca
// (GET/PUT /joia/produtos/:pid). Sem requirePlan (Essencial). Segue o Estoque:
// "so consulta" le e nao grava (a escrita confere a chave estoque dentro do
// router). Nenhuma consulta nova no Caixa, na lista ou no catalogo.
router.use('/joia/produtos', somenteLeituraEmConsulta);
router.use('/joia', require('./joia'));

module.exports = router;
