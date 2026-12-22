// ============================================================
// AURA. — Eventos duráveis da loja online (Canal Digital)
//
// Criado: 01/09/2026
//
// O sino da loja só sabia dizer "chegou pedido", e olhando uma janela de 24h
// em digital_orders (routes/notifications.js, bloco 2). Isso tem dois furos:
// quem não abre o app em 24h PERDE o aviso — é polling de janela, não log —
// e tudo que acontece DEPOIS do pedido (pagou, PIX expirou, chegou
// comprovante, saiu pra entrega, entregou, cancelou) é invisível.
//
// Este módulo é a taxonomia + o disparo desses eventos. Ele NÃO tem tabela
// própria: escreve em app_notifications via services/appNotifications.js,
// com `type` = 'loja_<evento>' e `dedupe_key` = 'loja:<evento>:<order_id>'.
// Herdamos assim, sem escrever nada: o índice único parcial de dedupe
// (migration 285), notification_reads (lido/não lido), o filtro de alvo da
// rota e o card do app.
//
// REGRA HERDADA de appNotifications.js, e vale igual aqui: notificar NUNCA
// derruba o fluxo de origem. Toda falha vira `null` no retorno — quem chama
// não precisa de try/catch. Os disparos são fire-and-forget, DEPOIS do
// res.json(), como já era o padrão de digitalOrderNotifications.
//
// ── SEVERIDADE: derivada do type, sem coluna no banco ──────────────────
// Severidade aqui é atributo do TIPO, não da linha: um 'loja_pix_expirado'
// é sempre 'atencao', em qualquer empresa, em qualquer dia. Com coluna,
// mudar a régua (rebaixar 'loja_pedido_cancelado' para info, digamos) exigiria
// UPDATE em todo o histórico, e enquanto ele não rodasse o banco e o código
// diriam coisas diferentes sobre o mesmo evento. Derivando, a régua tem UMA
// fonte (a tabela EVENTS abaixo) e vale retroativamente. O custo é que o
// frontend não pode filtrar por severidade em SQL — e ele não precisa: o
// backend já entrega `severity` pronto em cada item do feed.
//
// ── PREFERÊNCIAS: gate na ESCRITA, não na leitura ──────────────────────
// isEnabled() é checado ANTES do INSERT. Evento desligado não vira linha em
// app_notifications. É mais barato (não polui a tabela nem o índice de
// dedupe) e mais honesto: se a lojista liga um evento hoje, ela quer os
// próximos, não o histórico que escolheu não receber.
// ============================================================
'use strict';

const db = require('../config/database');
// Chamado pelo módulo (appNotifications.notifyCompany), não desestruturado:
// desestruturar congela a referência no require e o teste perde o ponto de
// costura — é o mesmo motivo de sempre, e vale a linha a mais.
const appNotifications = require('./appNotifications');
// Web Push do painel (10/09/2026): o aviso que pede acao tambem vai para o
// navegador da lojista, com a aba fechada. Mesmo ponto de costura (objeto
// inteiro, nao desestruturado) do appNotifications acima.
const webPush = require('./webPush');
// 04/11/2026: venda, crediário e orçamento escolhem quem recebe o push
// (dono, acesso total, Financeiro; nunca quem causou o evento) e a venda
// agrupa em rajada. Os dois pelo módulo, pelo mesmo motivo acima.
const destinatariosDoAviso = require('./destinatariosDoAviso');
const rajadaDeVendas = require('./rajadaDeVendas');
// p-177: a mesma conta de "frente ligada" do resto do backend.
const { frenteLigada } = require('./personalizadosAtivacao');

const PREFIX = 'loja_';

// Pseudo-chave de preferência: NÃO é evento (não existe em
// app_notifications.type), é o interruptor com que a lojista desliga as
// "Novidades da Aura" — os banners de endomarketing da Gestão Aura. Vive na
// mesma tabela porque é a mesma tela e o mesmo escopo. Combinado com o
// frontend em 01/09/2026.
const APP_BANNER_KEY = 'app_banner';
const APP_BANNER_DEFAULT = true;

// ── Rota do CTA ────────────────────────────────────────────────────────
// Pedido do Studio tem tela própria por id: app/studio/(estudio)/pedidos/[id].
// O Canal Digital NÃO tem — a lista de pedidos é a aba 4 de app/(tabs)/canal.tsx,
// que hoje é estado local, sem parâmetro de rota. Mandamos '/canal' com os
// query params já no formato que a tela vai querer ler quando ganhar deep
// link; o Expo Router os ignora sem erro enquanto a tela não os lê, e a
// lojista cai na tela certa de qualquer forma.
//
// 17/11/2026 (p-177): a empresa com a frente Personalizados DENTRO do
// Negócio (sem a vertical Studio) não abre o /studio, que cai no gate
// "Studio não habilitado". Para ela o pedido abre em
// /personalizados/pedido/<id>. Quem decide é casaDoPedido, que marca
// `personalizados_no_negocio` no payload; sem a marca, nada muda.
function routeForOrder(order = {}) {
  if (order.vertical === 'studio') {
    return order.personalizados_no_negocio === true
      ? `/personalizados/pedido/${order.id}`
      : `/studio/pedidos/${order.id}`;
  }
  return `/canal?tab=pedidos&order_id=${order.id}`;
}

// Orçamento: mesma regra do routeForOrder (p-194).
function routeForQuote(q = {}) {
  if (q.vertical === 'studio') {
    return q.personalizados_no_negocio === true
      ? `/personalizados/orcamentos?orcamento=${q.id}`
      : `/studio/gestao/orcamentos/${q.id}`;
  }
  return '/matcon/orcamentos';
}

// A empresa do pedido do Studio usa a frente Personalizados no Negócio?
// Mesma conta de services/personalizadosAtivacao (frente ligada =
// vertical Studio OU studio_enabled true): aqui é a frente ligada SEM a
// vertical Studio. Só consulta para pedido com vertical 'studio'; os
// outros pedidos não gastam um SELECT. Falha devolve o payload como veio
// (o link de sempre): notificar nunca derruba o fluxo.
async function casaDoPedido(payload) {
  if (!payload || payload.vertical !== 'studio' || !payload.company_id) return payload;
  try {
    const { rows } = await db.query(
      `SELECT vertical_active, pdv_settings->'studio_enabled' AS studio_enabled
         FROM companies WHERE id = $1`,
      [payload.company_id]
    );
    const c = rows && rows[0];
    if (c && c.vertical_active !== 'studio' && frenteLigada({ studio_enabled: c.studio_enabled }, c.vertical_active)) {
      return { ...payload, personalizados_no_negocio: true };
    }
  } catch (err) {
    console.error('[lojaEvents] falha ao ler a casa do pedido:', err.message);
  }
  return payload;
}

const fmt = (v) => {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || Number.isNaN(n)) return 'R$ —';
  return `R$ ${n.toFixed(2).replace('.', ',')}`;
};

const num = (order) => `#${order.order_number || String(order.id || '').slice(0, 8)}`;

// Com separador de milhar: "R$ 1.240,00". O fmt acima é o dos pedidos da
// loja online e fica como está (11 snapshots de e-mail dependem dele).
const fmtMilhar = (v) => {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || Number.isNaN(n)) return 'R$ —';
  const [inteiro, dec] = Math.abs(n).toFixed(2).split('.');
  const comPonto = inteiro.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${n < 0 ? '-' : ''}R$ ${comPonto},${dec}`;
};

// ── Caixa e crediário (04/11/2026) ─────────────────────────────────────
// Rótulo curto do meio de pagamento, como a lojista fala.
const METODOS = {
  dinheiro: 'Dinheiro', pix: 'Pix', credito: 'Cartão', debito: 'Cartão', cartao: 'Cartão',
  cartao_credito: 'Cartão', cartao_debito: 'Cartão', crediario: 'Crediário', boleto: 'Boleto', vale_presente: 'Vale-presente',
  transferencia: 'Transferência', voucher: 'Voucher', multiplo: 'Vários',
};
function rotuloDoMetodo(m) {
  const k = String(m || '').toLowerCase().trim();
  if (!k) return '';
  return METODOS[k] || (k.charAt(0).toUpperCase() + k.slice(1));
}

// "#1042 · Pix · Bianca vendeu para Maria." Cada pedaço só entra se existe.
// Multi-CNPJ (CLAUDE.md, armadilha 2): a dona de duas lojas precisa saber
// de qual veio — `loja` só vem preenchida quando a conta tem mais de uma.
function corpoDaVenda(v) {
  const partes = [];
  if (v.sale_number) partes.push(`#${v.sale_number}`);
  const metodo = rotuloDoMetodo(v.payment_method);
  if (metodo) partes.push(metodo);
  const vendedor = String(v.vendedor || '').trim();
  const cliente = String(v.customer_name || '').trim();
  if (vendedor && cliente) partes.push(`${vendedor} vendeu para ${cliente}`);
  else if (vendedor) partes.push(vendedor);
  else if (cliente) partes.push(`Cliente ${cliente}`);
  if (v.loja) partes.push(v.loja);
  return partes.length ? `${partes.join(' · ')}.` : 'Venda fechada no Caixa.';
}

const comLoja = (p, texto) => (p.loja ? `${p.loja}: ${texto}` : texto);

// "Maria pagou R$ 150,00 no Pix. Ainda falta R$ 350,00."
function corpoDoCrediario(p) {
  const nome = String(p.customer_name || '').trim() || 'Cliente';
  const metodo = rotuloDoMetodo(p.method);
  const falta = Number(p.new_balance);
  const resto = Number.isFinite(falta) && falta > 0.005
    ? ` Ainda falta ${fmtMilhar(falta)}.`
    : (Number.isFinite(falta) ? ' Carnê quitado.' : '');
  return comLoja(p, `${nome} pagou ${fmtMilhar(p.amount)}${metodo ? ` no ${metodo}` : ''}.${resto}`);
}

const numDoOrcamento = (q) => `#${q.number || String(q.id || '').slice(0, 8)}`;
function corpoDoOrcamento(q) {
  const nome = String(q.customer_name || '').trim() || 'O cliente';
  if (q.origem === 'link') return comLoja(q, `${nome} aceitou o orçamento ${numDoOrcamento(q)} pelo link. Combine pagamento e entrega.`);
  return comLoja(q, `O orçamento ${numDoOrcamento(q)} de ${nome} virou venda.`);
}

// Nome da loja quando a conta tem mais de um CNPJ no grupo (senão null: a
// dona de uma loja só não precisa ler o nome dela em cada aviso). Cache
// de 60s por empresa, como as preferências.
const lojaCache = new Map();
async function nomeDaLojaSeGrupo(companyId) {
  const hit = lojaCache.get(companyId);
  if (hit && Date.now() - hit.at < PREFS_TTL_MS) return hit.nome;
  let nome = null;
  try {
    const { rows } = await db.query(
      `SELECT COALESCE(c.trade_name, c.legal_name) AS nome,
              (SELECT COUNT(*) FROM companies g
                WHERE COALESCE(NULLIF(g.billing_owner_company_id, g.id), g.id)
                    = COALESCE(NULLIF(c.billing_owner_company_id, c.id), c.id)) AS n
         FROM companies c WHERE c.id = $1`,
      [companyId]
    );
    if (rows.length && Number(rows[0].n) > 1) nome = rows[0].nome || null;
  } catch (err) {
    if (err.code !== '42703') console.error('[lojaEvents] falha ao ler a loja do grupo:', err.message);
  }
  lojaCache.set(companyId, { at: Date.now(), nome });
  return nome;
}

// Recargas: o caller passa o que tem (até só o id) e o módulo garante o que
// o texto consome — a mesma lição do loadOrder, abaixo.
async function loadSale(given) {
  if (!given.id || (given.vendedor !== undefined && given.total !== undefined)) return given;
  try {
    const { rows } = await db.query(
      `SELECT s.id, s.company_id, s.total_amount AS total, s.sale_number, s.payment_method,
              s.customer_id, COALESCE(s.seller_name, e.name, u.full_name) AS vendedor,
              c.name AS customer_name
         FROM sales s
         LEFT JOIN employees e ON e.id = s.employee_id
         LEFT JOIN users u ON u.id = s.seller_id
         LEFT JOIN customers c ON c.id = s.customer_id
        WHERE s.id = $1`,
      [given.id]
    );
    if (rows.length) return { ...given, ...rows[0] };
  } catch (err) {
    console.error('[lojaEvents] falha ao recarregar venda:', err.message);
  }
  return given;
}

async function loadCustomer(given) {
  if (!given.customer_id || given.customer_name) return given;
  try {
    const { rows } = await db.query('SELECT name FROM customers WHERE id = $1', [given.customer_id]);
    if (rows.length) return { ...given, customer_name: rows[0].name };
  } catch (err) {
    console.error('[lojaEvents] falha ao recarregar cliente:', err.message);
  }
  return given;
}

async function loadQuote(given) {
  if (!given.id || (given.total !== undefined && given.customer_name !== undefined)) return given;
  const studio = given.vertical === 'studio';
  try {
    const { rows } = await db.query(
      studio
        ? `SELECT id, company_id, customer_name, total, created_by FROM studio_quotes WHERE id = $1`
        : `SELECT id, company_id, number, customer_name, total, created_by, seller_id FROM matcon_quotes WHERE id = $1`,
      [given.id]
    );
    if (rows.length) return { ...given, ...rows[0] };
  } catch (err) {
    console.error('[lojaEvents] falha ao recarregar orçamento:', err.message);
  }
  return given;
}

// ── Entidade do evento (entity_ref / entity_label) ─────────────────────
// O app agrupa os cards por entity_ref ("3 avisos do Pedido #1042"). O
// PREFIXO é obrigatório e foi o ponto que o frontend levantou: sem ele, um
// evento de estoque e um de pedido — ids de TABELAS diferentes — podem
// coincidir e o app agrupa duas coisas sem relação.
// Hoje só existe entidade 'pedido'. 'loja_estoque_baixo' fala de VÁRIOS
// produtos de uma vez (um aviso por pedido, com a lista no corpo), então não
// há um produto único para apontar — fica sem entidade em vez de eleger um
// arbitrariamente. Se um dia virar um aviso por produto, o prefixo a usar é
// 'produto:<id>'.
function entityOf(spec, payload) {
  if (spec.entity) return spec.entity(payload);
  if (spec.orderless || !payload.id) return { ref: null, label: null };
  return { ref: `pedido:${payload.id}`, label: `Pedido ${num(payload)}` };
}
const quem = (order) => (order.customer_name ? ` — ${order.customer_name}` : '');

// O começo do que a cliente pediu, numa linha: o bastante para a lojista
// saber do que se trata na notificação, sem virar parede no sino. Corta
// na palavra. A referência (se veio) é só anunciada: o link fica no pedido.
const TRECHO_DO_AJUSTE = 120;
function corpoDoAjuste(o) {
  const texto = String(o.ajuste_texto || '').replace(/\s+/g, ' ').trim();
  let trecho = texto;
  if (texto.length > TRECHO_DO_AJUSTE) {
    const corte = texto.slice(0, TRECHO_DO_AJUSTE);
    const espaco = corte.lastIndexOf(' ');
    trecho = (espaco > TRECHO_DO_AJUSTE / 2 ? corte.slice(0, espaco) : corte).replace(/[\s.,;:]+$/, '') + '…';
  }
  const partes = [trecho ? `"${trecho}"` : 'A cliente pediu ajuste na arte.'];
  if (o.ajuste_com_referencia) partes.push('Com referência anexada.');
  return partes.join(' ');
}

// "A cliente Helena disse que pagou o Pix de R$ 85,32 do pedido 00004.
// Confira na sua conta e confirme no pedido." Voz do Studio (a cliente);
// na loja comum, "O cliente". Número do pedido como a lojista o vê, sem #.
function corpoDoPagamentoAConferir(o) {
  const artigo = o.vertical === 'studio' ? 'A cliente' : 'O cliente';
  const nome = String(o.customer_name || '').trim();
  const quemPagou = nome ? `${artigo} ${nome}` : artigo;
  const pedido = o.order_number ? ` do pedido ${o.order_number}` : '';
  return `${quemPagou} disse que pagou o Pix de ${fmt(o.total)}${pedido}. Confira na sua conta e confirme no pedido.`;
}

// ── A TAXONOMIA ────────────────────────────────────────────────────────
// severity: 'info' | 'atencao' | 'critico'
//   info    — fecha ciclo, é bom saber, não pede nada de ninguém.
//   atencao — EXIGE AÇÃO HUMANA (conferir, separar, recuperar cliente, repor).
//   critico — a loja está perdendo venda agora.
//
// defaultOn: o que a empresa recebe enquanto não configurar nada.
//   Ligado: tudo que é 'atencao'/'critico' + os dois eventos que a lojista já
//   recebia de alguma forma (pedido novo era o feed de 24h; pedido pago é o
//   momento de separar a mercadoria — sem ele o resto não faz sentido).
//   Desligado: 'loja_pedido_entregue', que é a lojista sendo avisada do que
//   ela mesma acabou de marcar como entregue.
//
// label: o que aparece na tela de preferências (GET .../notifications/preferences).
const EVENTS = Object.freeze({
  loja_pedido_novo: {
    severity: 'info',
    defaultOn: true,
    push: true,
    label: 'Pedido novo',
    hint: 'Um pedido entrou na loja online.',
    title: (o) => `Pedido novo ${num(o)}`,
    body:  (o) => `${fmt(o.total)}${quem(o)}. Toque para ver o pedido.`,
    ctaLabel: 'Ver pedido',
  },
  loja_pedido_pago: {
    severity: 'info',
    defaultOn: true,
    push: true,
    label: 'Pagamento confirmado',
    hint: 'O pagamento caiu — é a hora de separar a mercadoria.',
    title: (o) => `Pagamento confirmado ${num(o)}`,
    body:  (o) => `${fmt(o.total)}${quem(o)}. Pode separar a mercadoria.`,
    ctaLabel: 'Ver pedido',
  },
  loja_comprovante_enviado: {
    severity: 'atencao',
    defaultOn: true,
    push: true,
    label: 'Comprovante para conferir',
    hint: 'O cliente enviou comprovante de Pix. Alguém precisa conferir e aprovar.',
    title: (o) => `Comprovante para conferir ${num(o)}`,
    body:  (o) => `${quem(o).replace(' — ', '')} enviou o comprovante de ${fmt(o.total)}. Confira e aprove o pagamento.`.trim(),
    ctaLabel: 'Conferir',
  },
  // QA 28/09/2026 (LJ-29/LJ-33): a cliente toca em "Já paguei" SEM anexar
  // comprovante. O pedido vai para awaiting_approval e trava até a lojista
  // olhar a conta — mas o sino só tinha "Pedido novo". Mesmo grupo do
  // comprovante ('atencao' = "Precisa de você"); um por pedido (dedupe).
  loja_pagamento_a_conferir: {
    severity: 'atencao',
    defaultOn: true,
    push: true,
    label: 'Pagamento a conferir',
    hint: 'O cliente disse que pagou o Pix, sem comprovante. Confira na sua conta e confirme no pedido.',
    title: (o) => `Pagamento a conferir ${num(o)}`,
    body:  (o) => corpoDoPagamentoAConferir(o),
    ctaLabel: 'Conferir pagamento',
  },
  loja_pix_expirado: {
    severity: 'atencao',
    defaultOn: true,
    label: 'Pix expirado',
    hint: 'O Pix venceu sem pagamento. Dá para chamar o cliente e recuperar a venda.',
    title: (o) => `Pix expirado ${num(o)}`,
    body:  (o) => `O Pix de ${fmt(o.total)}${quem(o)} venceu sem pagamento. Chame o cliente enquanto a venda é recuperável.`,
    ctaLabel: 'Ver pedido',
  },
  loja_pedido_cancelado: {
    severity: 'atencao',
    defaultOn: true,
    label: 'Pedido cancelado',
    hint: 'Um pedido foi cancelado.',
    title: (o) => `Pedido cancelado ${num(o)}`,
    body:  (o) => `${fmt(o.total)}${quem(o)}. Confira se há estoque ou valor a devolver.`,
    ctaLabel: 'Ver pedido',
  },
  loja_pedido_entregue: {
    severity: 'info',
    defaultOn: false,
    label: 'Pedido entregue',
    hint: 'Fecha o ciclo do pedido. Desligado por padrão — costuma ser a própria loja marcando.',
    title: (o) => `Pedido entregue ${num(o)}`,
    body:  (o) => `${fmt(o.total)}${quem(o)}. Ciclo fechado.`,
    ctaLabel: 'Ver pedido',
  },
  loja_sinal_pago: {
    severity: 'info',
    defaultOn: true,
    label: 'Sinal pago',
    hint: 'O sinal da encomenda foi pago — a produção está liberada.',
    title: (o) => `Sinal pago ${num(o)}`,
    body:  (o) => `O sinal da encomenda${quem(o)} foi confirmado. Produção liberada.`,
    ctaLabel: 'Ver pedido',
  },
  // Nome alinhado ao frontend em 01/09/2026 (o briefing dizia
  // 'loja_saiu_para_entrega'; o app já catalogou 'loja_pedido_saiu_entrega').
  // Um só nome nos dois lados vale mais que o nome mais bonito.
  //
  // 01/09/2026 — courier_name só é preenchido na CRIAÇÃO do pedido (o cliente
  // contrata Uber/99 no checkout e informa quem vai buscar; nenhum fluxo
  // preenche depois). Então este evento nasce junto com o pedido, e o que ele
  // avisa não é "o pacote saiu" e sim "este pedido tem portador designado —
  // confira nome e placa antes de entregar". É 'atencao' pelo mesmo motivo que
  // services/courierPickup.js existe: sem conferir, a lojista entrega a
  // personalização de um cliente ao primeiro motoboy que citar o número.
  loja_pedido_saiu_entrega: {
    severity: 'atencao',
    defaultOn: true,
    label: 'Retirada por portador',
    hint: 'O cliente contratou app de entrega e informou quem vai buscar. Confira nome e placa na retirada.',
    title: (o) => `Retirada por portador ${num(o)}`,
    body:  (o) => `${o.courier_name || 'Portador'}${o.courier_plate ? ` — placa ${o.courier_plate}` : ''}. Confira nome e placa antes de entregar.`,
    ctaLabel: 'Ver pedido',
  },
  // ── Aprovação da arte do Studio (26/09/2026, achado A4) ─────────────
  // A cliente responde pelo link público (routes/studioApprovalPublic.js)
  // e a página diz a ela que a loja foi avisada. Até aqui não era: a
  // resposta só aparecia se alguém abrisse o pedido. Os dois vão para o
  // navegador também — a aprovação é o que libera a produção, e o ajuste
  // é a cliente esperando a arte nova. A dedupe é por link de aprovação
  // (dedupeSuffix), porque o mesmo pedido pode ter vários ajustes.
  loja_arte_aprovada: {
    severity: 'info',
    defaultOn: true,
    push: true,
    label: 'Arte aprovada',
    hint: 'A cliente aprovou a arte pelo link. O pedido segue para a produção.',
    title: (o) => `Arte aprovada ${num(o)}${quem(o)}`,
    body:  () => 'A cliente aprovou a arte pelo link. O pedido já está em Aprovado e pode ir para a produção.',
    ctaLabel: 'Ver pedido',
  },
  loja_ajuste_pedido: {
    severity: 'atencao',
    defaultOn: true,
    push: true,
    label: 'Ajuste pedido',
    hint: 'A cliente pediu ajuste na arte. Ela espera uma arte nova com outro link de aprovação.',
    title: (o) => `Ajuste pedido ${num(o)}${quem(o)}`,
    body:  (o) => corpoDoAjuste(o),
    ctaLabel: 'Ver ajuste',
  },
  // Não tem pedido no CTA: o que a lojista precisa é repor. A rota é o estoque.
  loja_estoque_baixo: {
    severity: 'atencao',
    defaultOn: true,
    orderless: true,
    label: 'Estoque no mínimo',
    hint: 'Uma venda online derrubou um produto até o estoque mínimo.',
    title: () => 'Estoque no mínimo',
    body:  (o) => o.body || 'Um produto chegou ao estoque mínimo depois de uma venda online.',
    ctaLabel: 'Ver estoque',
    ctaRoute: () => '/estoque',
  },
  // ── GRUPO B implementado (01/09/2026) ────────────────────────────────
  // Os dois abaixo entraram porque o gancho JÁ estava no caminho que este
  // trabalho tocou (services/digitalOrderConfirmation.js): o passo 3 é quem
  // cria o cliente quando não acha pelo telefone, e o passo 5 é quem
  // engole o erro de NFC-e num console.error. Custo: uma linha cada.
  loja_nfce_falhou: {
    severity: 'atencao',
    defaultOn: true,
    label: 'NFC-e não saiu',
    hint: 'O cliente pediu nota no checkout e a emissão falhou. Emita manualmente.',
    title: (o) => `NFC-e não saiu no pedido ${num(o)}`,
    body:  (o) => o.body || `O cliente pediu nota fiscal e a emissão falhou. Emita manualmente antes de entregar.`,
    ctaLabel: 'Ver pedido',
  },
  loja_novo_cliente: {
    severity: 'info',
    defaultOn: false,
    label: 'Cliente novo',
    hint: 'Primeiro pedido de um cliente que ainda não estava na sua base. Desligado por padrão.',
    title: () => 'Cliente novo na loja',
    body:  (o) => o.body || `${o.customer_name || 'Um cliente'} comprou pela primeira vez (${fmt(o.total)}). Já está na sua base de clientes.`,
    ctaLabel: 'Ver pedido',
  },

  // Não tem pedido: o pedido não chegou a existir — é exatamente esse o ponto.
  loja_sem_pagamento_configurado: {
    severity: 'critico',
    defaultOn: true,
    orderless: true,
    label: 'Loja sem forma de pagamento',
    hint: 'Um cliente tentou fechar o pedido e a loja não tem nenhuma forma de pagamento ativa.',
    title: () => 'Sua loja não aceita pagamento',
    body:  () => 'Um cliente tentou fechar o pedido e a loja não tem Pix, cartão nem pagamento na entrega ativos. Configure uma forma de pagamento no Canal Digital.',
    ctaLabel: 'Configurar pagamento',
    ctaRoute: () => '/canal',
  },

  // ── Financeiro (25/09/2026) ─────────────────────────────────────────
  // Não é evento da loja online: é o lembrete de conta a pagar, 2 dias antes
  // do vencimento (jobs/expenseDueReminderJob.js). Mora nesta taxonomia de
  // propósito, para herdar sem código novo o card de evento do sininho, a
  // severidade ("Precisa de você"), a preferência para desligar e a dedupe.
  // Título e corpo vêm prontos do job (lista das contas do dia).
  // No app some depois de visto (AUTO_LIDO em notificationEventModel).
  loja_conta_vencendo: {
    severity: 'atencao',
    defaultOn: true,
    orderless: true,
    label: 'Conta a pagar vencendo',
    hint: 'Lembrete 2 dias antes do vencimento das despesas a pagar do Financeiro.',
    title: (o) => o.title || 'Conta a pagar vence em 2 dias',
    body:  (o) => o.body || 'Você tem conta a pagar vencendo em 2 dias.',
    ctaLabel: 'Ver contas a pagar',
    ctaRoute: () => '/financeiro',
  },

  // ── Caixa e crediário (04/11/2026) ─────────────────────────────────
  // Pedido do PO: avisos no celular (PWA) de venda realizada, valor
  // recebido no crediário e orçamento aprovado. Não são da loja online,
  // mas moram nesta taxonomia pelo mesmo motivo de loja_conta_vencendo:
  // herdam o sino, a preferência (interruptor próprio, ligado por padrão),
  // a dedupe e o push. O que muda neles:
  //   - `destinatarios`: quem recebe o push (services/destinatariosDoAviso),
  //     e nunca quem causou o evento (opts.exceto no emit);
  //   - `load`: recarga do que o texto consome (venda, cliente, orçamento);
  //   - `tag`: a chave com que o celular SUBSTITUI o aviso anterior em vez
  //     de empilhar.
  //
  // Venda realizada é SÓ push (`soPush`): 145 cards por dia enterrariam no
  // sino tudo que pede ação. A idempotência dela é a do próprio POST /sale
  // (chave Idempotency-Key, tq-15): a repetição devolve o corpo guardado e
  // não passa por aqui. Em rajada, agrupa (services/rajadaDeVendas).
  loja_venda_realizada: {
    severity: 'info',
    defaultOn: true,
    push: true,
    orderless: true,
    soPush: true,
    rajada: true,
    label: 'Venda realizada',
    hint: 'Cada venda fechada no Caixa. Só no celular, não entra no sino. Quem vendeu não recebe.',
    title: (v) => `Venda realizada · ${fmtMilhar(v.total)}`,
    body:  (v) => corpoDaVenda(v),
    ctaLabel: 'Ver venda',
    ctaRoute: (v) => `/vendas?sale_id=${v.id}`,
    load: loadSale,
    destinatarios: { chaves: ['financeiro'] },
    tag: (v) => `venda:${v.company_id}`,
    resumo: {
      title: (r) => `${r.n} vendas nos últimos minutos · ${fmtMilhar(r.total)}`,
      body:  () => 'Toque para ver as vendas.',
      url:   () => '/vendas',
    },
  },
  loja_crediario_recebido: {
    severity: 'info',
    defaultOn: true,
    push: true,
    orderless: true,
    label: 'Recebido no crediário',
    hint: 'Cliente pagou parcela ou abateu o carnê.',
    title: (p) => `Recebido no crediário · ${fmtMilhar(p.amount)}`,
    body:  (p) => corpoDoCrediario(p),
    ctaLabel: 'Ver crediário',
    ctaRoute: (p) => (p.customer_id ? `/crediario?customer_id=${p.customer_id}` : '/crediario'),
    load: loadCustomer,
    destinatarios: { chaves: ['financeiro'] },
    entity: (p) => (p.customer_id
      ? { ref: `cliente:${p.customer_id}`, label: p.customer_name || 'Cliente' }
      : { ref: null, label: null }),
  },
  // Uma vez por orçamento: a dedupe é pelo id dele. Se o cliente aceitou
  // pelo link (o aviso sai na hora, e a página que dizia "a loja já foi
  // notificada" passa a ser verdade) e depois a venda é fechada, o segundo
  // disparo cai na dedupe e não repete. Quem fez o orçamento (created_by /
  // seller_id) recebe mesmo sem Financeiro — é a comissão dela.
  loja_orcamento_aprovado: {
    severity: 'info',
    defaultOn: true,
    push: true,
    orderless: true,
    label: 'Orçamento aprovado',
    hint: 'O cliente aceitou pelo link ou o orçamento virou venda.',
    title: (q) => `Orçamento aprovado · ${fmtMilhar(q.total)}`,
    body:  (q) => corpoDoOrcamento(q),
    ctaLabel: 'Ver orçamento',
    // p-194: com a frente Personalizados no Negócio (sem a vertical Studio),
    // o orçamento abre em /personalizados/orcamentos. `casa` pede a leitura
    // da empresa (casaDoPedido); sem ela, o link de sempre.
    ctaRoute: (q) => routeForQuote(q),
    casa: true,
    load: loadQuote,
    destinatarios: { chaves: ['financeiro'], incluir: (q) => [q.created_by, q.seller_id] },
    entity: (q) => ({ ref: `orcamento:${q.id}`, label: `Orçamento ${numDoOrcamento(q)}` }),
  },
  // ── WhatsApp: texto do Editor (tela nova, 26/11/2026) ──────────────
  // A lojista muda o texto de uma mensagem automática e a Meta aprova ou
  // recusa horas depois. O resultado chega aqui (waAutomaticas/modelosStore),
  // uma vez por versão (dedupe pela id da versão).
  loja_wa_modelo_aprovado: {
    severity: 'info',
    defaultOn: true,
    orderless: true,
    label: 'Mensagem do WhatsApp valendo',
    hint: 'A mensagem nova de uma automática do WhatsApp já está valendo.',
    title: () => 'Sua mensagem já está valendo',
    body:  (o) => `Sua mensagem do ${o.automatica_nome || o.modelo_titulo || 'WhatsApp'} já está valendo.`,
    ctaLabel: 'Ver mensagens',
    ctaRoute: () => '/whatsapp',
  },
  loja_wa_modelo_reprovado: {
    severity: 'atencao',
    defaultOn: true,
    orderless: true,
    label: 'Mensagem do WhatsApp precisa de ajuste',
    hint: 'A mensagem nova de uma automática precisa de um ajuste. A anterior continua valendo.',
    title: () => 'Sua mensagem precisa de um ajuste',
    body:  (o) => `Mensagem do ${o.automatica_nome || o.modelo_titulo || 'WhatsApp'}: ${o.motivo || 'o texto precisa de um ajuste'}. A anterior continua valendo.`,
    ctaLabel: 'Ajustar texto',
    ctaRoute: () => '/whatsapp',
  },
  // ── WhatsApp: conexão precisa ser refeita (28/11/2026) ──────────────
  // O token da conexão foi recusado pela Meta (expirou ou foi revogado).
  // Disparado por waOutbox.markTokenInvalid só na passagem para "marcada",
  // com dedupe pelo dia da detecção: um aviso, não um por dia.
  // ── WhatsApp: respostas pela Aura chegando no limite do mes (29/11/2026) ──
  // Disparado por waRespostas ao chegar em 900 e em 980 respostas, uma vez por numero e mes.
  loja_wa_respostas_limite: {
    severity: 'atencao',
    defaultOn: true,
    orderless: true,
    label: 'Respostas pela Aura chegando no limite',
    hint: 'Avisa quando as respostas do mês pela Aura estão acabando.',
    title: (o) => (o.nivel === 'limite' ? 'Limite de respostas pela Aura' : 'Poucas respostas pela Aura neste mês'),
    body:  (o) => (o.nivel === 'limite'
      ? `Você chegou ao limite de respostas pela Aura em ${o.mes_nome}. Responda pelo WhatsApp do celular até o dia 1º.`
      : `Faltam ${o.faltam} respostas pela Aura em ${o.mes_nome}. Depois delas, responda pelo WhatsApp do celular até o dia 1º.`),
    ctaLabel: 'Ver as conversas',
    ctaRoute: () => '/whatsapp',
  },
  // ── WhatsApp: a conversa passou para outra pessoa (29/11/2026, E6) ──────
  // Disparado quando alguem da loja responde (ou toca em "Passar para mim") numa conversa que estava com
  // OUTRA pessoa. Vai SO para quem estava com ela (opts.apenas): nao existe sino por usuario, entao o aviso
  // e um push para os navegadores dessa pessoa e nao cria linha no sino da loja (que todos veriam).
  loja_wa_conversa_passou: {
    severity: 'info',
    defaultOn: true,
    push: true,
    orderless: true,
    soPush: true,
    label: 'Conversa do WhatsApp passou para outra pessoa',
    hint: 'Avisa quem estava com a conversa quando outra pessoa da loja responde nela.',
    title: () => 'A conversa passou para outra pessoa',
    body:  (o) => `${o.nome || 'Alguém da loja'} está com a conversa de ${o.cliente || 'uma cliente'}.`,
    ctaLabel: 'Ver as conversas',
    ctaRoute: () => '/whatsapp',
    tag: (o) => `wa-conversa:${o.conversa || ''}`,
  },
  loja_wa_precisa_reconectar: {
    severity: 'atencao',
    defaultOn: true,
    orderless: true,
    label: 'WhatsApp precisa ser reconectado',
    hint: 'A conexão do WhatsApp da loja caiu e precisa ser refeita.',
    title: () => 'Reconecte o WhatsApp da loja',
    body:  () => 'O WhatsApp da loja precisa ser reconectado. Leva um minuto.',
    ctaLabel: 'Reconectar',
    ctaRoute: () => '/whatsapp',
  },
});

const TYPES = Object.freeze(Object.keys(EVENTS));

function isLojaType(type) {
  return typeof type === 'string' && Object.prototype.hasOwnProperty.call(EVENTS, type);
}

/** Severidade do evento. Tipo desconhecido (ou banner) cai em 'info'. */
function severityOf(type) {
  return (EVENTS[type] && EVENTS[type].severity) || 'info';
}

/** Catálogo para a tela de preferências. */
function listEventTypes() {
  return TYPES.map((type) => ({
    type,
    label: EVENTS[type].label,
    hint: EVENTS[type].hint,
    severity: EVENTS[type].severity,
    default_enabled: EVENTS[type].defaultOn,
  }));
}

// ── Preferências ───────────────────────────────────────────────────────
// Cache em processo de 60s. Os disparos moram em caminho quente (webhook de
// pagamento, criação de pedido) e a alternativa era um SELECT por evento.
// 60s é curto o bastante para a lojista ver o efeito de mudar a preferência
// sem entender que "não pegou", e o PUT limpa o cache da própria instância.
const PREFS_TTL_MS = 60 * 1000;
const prefsCache = new Map(); // companyId -> { at, map }

// Defensivo (CLAUDE.md, armadilha 1): company_notification_prefs só existe
// depois da migration 315. Antes dela, 42P01 → todo mundo fica no default,
// em vez de o disparo inteiro morrer. Decidido uma vez por processo.
let hasPrefsTable = null;

async function loadPrefs(companyId) {
  const hit = prefsCache.get(companyId);
  if (hit && Date.now() - hit.at < PREFS_TTL_MS) return hit.map;

  let map = {};
  if (hasPrefsTable !== false) {
    try {
      const { rows } = await db.query(
        `SELECT event_type, enabled FROM company_notification_prefs WHERE company_id = $1`,
        [companyId]
      );
      map = Object.fromEntries(rows.map((r) => [r.event_type, r.enabled === true]));
      hasPrefsTable = true;
    } catch (err) {
      if (err.code === '42P01') {
        hasPrefsTable = false;
      } else {
        // Falha de leitura não pode calar a notificação — segue no default.
        console.error('[lojaEvents] falha ao ler preferências:', err.message);
        return defaultsMap();
      }
    }
  }

  prefsCache.set(companyId, { at: Date.now(), map });
  return map;
}

function defaultsMap() {
  return {};
}

/** true se a empresa quer receber este evento (tabela esparsa: ausente = default). */
async function isEnabled(companyId, type) {
  if (!isLojaType(type)) return false;
  const prefs = await loadPrefs(companyId);
  if (Object.prototype.hasOwnProperty.call(prefs, type)) return prefs[type] === true;
  return EVENTS[type].defaultOn === true;
}

/** Chave válida de preferência: um tipo de evento OU a pseudo-chave app_banner. */
function isPrefKey(k) {
  return isLojaType(k) || k === APP_BANNER_KEY;
}

function defaultOf(key) {
  if (key === APP_BANNER_KEY) return APP_BANNER_DEFAULT;
  return EVENTS[key] ? EVENTS[key].defaultOn === true : false;
}

/**
 * Preferências efetivas como Record<string, boolean> — o formato que o app
 * consome (combinado em 01/09/2026). A tabela é esparsa: o que não tem linha
 * cai no default da taxonomia.
 */
async function prefsRecord(companyId) {
  const prefs = await loadPrefs(companyId);
  const out = {};
  for (const key of [...TYPES, APP_BANNER_KEY]) {
    out[key] = Object.prototype.hasOwnProperty.call(prefs, key)
      ? prefs[key] === true
      : defaultOf(key);
  }
  return out;
}

/** true se a empresa ainda quer ver os banners de endomarketing. */
async function isBannerEnabled(companyId) {
  const prefs = await loadPrefs(companyId);
  return Object.prototype.hasOwnProperty.call(prefs, APP_BANNER_KEY)
    ? prefs[APP_BANNER_KEY] === true
    : APP_BANNER_DEFAULT;
}

/** Catálogo (label/hint/severidade/default) — acompanha o Record no GET. */
async function effectivePrefs(companyId) {
  const prefs = await loadPrefs(companyId);
  const linha = (type, extra) => ({
    ...extra,
    type,
    enabled: Object.prototype.hasOwnProperty.call(prefs, type)
      ? prefs[type] === true
      : defaultOf(type),
    customized: Object.prototype.hasOwnProperty.call(prefs, type),
  });
  return [
    ...listEventTypes().map((e) => linha(e.type, e)),
    linha(APP_BANNER_KEY, {
      label: 'Novidades da Aura',
      hint: 'Avisos e novidades publicados pela equipe da Aura.',
      severity: 'info',
      default_enabled: APP_BANNER_DEFAULT,
    }),
  ];
}

function invalidatePrefs(companyId) {
  if (companyId) prefsCache.delete(companyId);
  else prefsCache.clear();
}

// ── Recarga do pedido ──────────────────────────────────────────────────
// 17/08/2026 já custou um bug idêntico (ver __tests__/digitalOrderNotifications.test.js):
// cada caller montava o `order` com um SELECT próprio e três esqueciam
// `total`, então o lojista recebia "R$ NaN". Aqui o caller passa o que
// tiver — até só o id — e ESTE módulo garante as colunas que os textos
// consomem. Nenhum ponto de disparo precisa saber quais são.
const ORDER_FIELDS =
  'id, company_id, order_number, customer_name, total, vertical, ' +
  'courier_name, courier_plate';

const NEEDED = ['company_id', 'order_number', 'total'];

async function loadOrder(ref) {
  const given = ref && typeof ref === 'object' ? ref : {};
  const id = typeof ref === 'string' ? ref : given.id;
  if (id && NEEDED.some((f) => given[f] === undefined || given[f] === null)) {
    try {
      const { rows } = await db.query(
        `SELECT ${ORDER_FIELDS} FROM digital_orders WHERE id = $1`, [id]
      );
      if (rows.length) return { ...given, ...rows[0] };
    } catch (err) {
      console.error('[lojaEvents] falha ao recarregar pedido:', err.message);
    }
  }
  return id ? { ...given, id } : given;
}

// ── Disparo ────────────────────────────────────────────────────────────
/**
 * Dispara um evento da loja online.
 *
 * @param {string} type          chave de EVENTS (ex.: 'loja_pedido_pago')
 * @param {object|string} order  linha de digital_orders, um recorte dela, ou
 *                               só o id (as colunas faltantes são recarregadas).
 *                               Nos eventos `orderless`, passe { company_id }.
 * @param {object} [opts]
 * @param {string} [opts.dedupeSuffix] substitui o order_id na dedupe_key.
 * @param {string} [opts.body]         sobrescreve o corpo montado.
 * @param {Date|string} [opts.expiresAt] o aviso some do sininho depois disso.
 * @param {string} [opts.exceto]       (tipos com `destinatarios`) quem causou o
 *                                     evento: não recebe o push.
 * @param {string[]} [opts.incluir]    (idem) quem recebe mesmo fora da regra.
 * @param {string[]} [opts.apenas]     so estes usuarios recebem o push (aviso pessoal; ignora a regra).
 * @returns {Promise<object|null>} a linha criada, ou null (desligado, dedup, falha).
 *                                 Tipo `soPush` devolve { id: null, so_push: true }.
 */
async function emitLojaEvent(type, order = {}, opts = {}) {
  try {
    if (!isLojaType(type)) {
      console.error('[lojaEvents] tipo desconhecido:', type);
      return null;
    }
    const spec = EVENTS[type];
    const given = order && typeof order === 'object' ? order : {};

    // Preferência ANTES da recarga: evento desligado não gasta um SELECT.
    // Só quando nem company_id veio é que recarregamos primeiro.
    let payload = given;
    if (!given.company_id) payload = await loadOrder(order);

    const companyId = payload.company_id;
    if (!companyId) {
      console.error('[lojaEvents] company_id ausente em', type);
      return null;
    }
    if (!(await isEnabled(companyId, type))) return null;

    if (!spec.orderless) payload = await loadOrder(payload);
    else if (spec.load) payload = await spec.load(payload);
    // Só os tipos que usam routeForOrder precisam saber a casa do pedido.
    if (!spec.ctaRoute || spec.casa) payload = await casaDoPedido(payload);
    if (spec.destinatarios) payload = { ...payload, loja: await nomeDaLojaSeGrupo(companyId) };
    if (opts.body) payload = { ...payload, body: opts.body };

    const key = opts.dedupeSuffix || payload.id;
    if (!key) {
      console.error('[lojaEvents] sem chave de dedupe em', type);
      return null;
    }

    // Só push (venda realizada): não vira linha no sino. A idempotência é
    // a do caminho que dispara (ver o comentário do tipo).
    let row = null;
    if (spec.soPush) {
      row = { id: null, type, so_push: true };
    } else {
      row = await appNotifications.notifyCompany(companyId, {
        type,
        title: spec.title(payload),
        body: opts.body || spec.body(payload),
        ctaLabel: spec.ctaLabel,
        ctaRoute: spec.ctaRoute ? spec.ctaRoute(payload) : routeForOrder(payload),
        dedupeKey: `loja:${type.slice(PREFIX.length)}:${key}`,
        expiresAt: opts.expiresAt || null,
      });
      // entity_ref/entity_label num UPDATE separado, e não como dois campos a
      // mais em createAppNotification, de propósito: aquele módulo serve TAMBÉM
      // os banners da Gestão Aura e já carrega um cache de capacidade de schema
      // (pré/pós-285). Enfiar uma terceira variação lá dentro faria uma coluna
      // faltando nesta migration derrubar banner de vertical, que não tem nada a
      // ver com isto. Aqui o pior caso é o card não agrupar. O UPDATE só roda
      // quando a linha foi REALMENTE criada (dedupe devolve null).
      if (row && row.id) await tagEntity(row, spec, payload);
    }
    // Web Push so quando a linha foi REALMENTE criada: a dedupe_key e a
    // unica idempotencia, e ela vale para o navegador tambem (webhook
    // reenviado nao toca o computador duas vezes). A tag do pedido faz o
    // "pagamento confirmado" substituir o "pedido novo" na central do
    // sistema. Fire-and-forget: navegador lento nao segura o fluxo.
    const criou = spec.soPush ? true : !!(row && row.id);
    if (criou && spec.push) {
      enviarPush(type, spec, payload, opts).catch(() => {});
    }
    return row;
  } catch (err) {
    // Mesma regra de appNotifications: notificar não derruba o fluxo.
    console.error('[lojaEvents] erro ao disparar', type, '-', err.message);
    return null;
  }
}

// ── Push: quem recebe, e a rajada ──────────────────────────────────────
// Tipo sem `destinatarios` segue como sempre: todos os navegadores da
// empresa, chamada de dois argumentos (os testes antigos dependem disso).
// Tipo com `destinatarios` mira os usuários da regra, menos quem causou o
// evento (opts.exceto), mais quem o próprio evento quer (incluir).
async function enviarPush(type, spec, payload, opts = {}) {
  const companyId = payload.company_id;
  const aviso = {
    title: spec.title(payload),
    body: opts.body || spec.body(payload),
    url: spec.ctaRoute ? spec.ctaRoute(payload) : routeForOrder(payload),
    tag: spec.tag ? spec.tag(payload) : (entityOf(spec, payload).ref || type),
    type,
  };
  // opts.apenas: aviso pessoal (E6) — so os navegadores desses usuarios, nunca a loja toda.
  if (Array.isArray(opts.apenas)) return webPush.notifyCompany(companyId, aviso, { userIds: opts.apenas });
  if (!spec.destinatarios) return webPush.notifyCompany(companyId, aviso);

  const regra = spec.destinatarios;
  const incluir = [
    ...(typeof regra.incluir === 'function' ? regra.incluir(payload) : (regra.incluir || [])),
    ...(opts.incluir || []),
  ];
  const mirar = (exceto) => destinatariosDoAviso.destinatarios(companyId, {
    chaves: regra.chaves, incluir, exceto,
  });

  if (spec.rajada) {
    // O resumo da janela vai para todo mundo da regra (as vendas são de
    // vendedoras diferentes); a venda isolada poupa quem a fez.
    const enviarResumo = (r) => mirar(null).then((userIds) => webPush.notifyCompany(companyId, {
      title: spec.resumo.title(r),
      body: spec.resumo.body(r),
      url: spec.resumo.url(r),
      tag: aviso.tag,
      type,
    }, { userIds }));
    const modo = rajadaDeVendas.registrar(companyId, { total: payload.total, id: payload.id }, enviarResumo);
    if (modo === 'agrupada') return { enviados: 0, removidos: 0, falhas: 0, agrupada: true };
  }

  const userIds = await mirar(opts.exceto || null);
  return webPush.notifyCompany(companyId, aviso, { userIds });
}

// null = não sabemos; false = migration 315 ausente, para de tentar.
let hasEntityCols = null;

async function tagEntity(row, spec, payload) {
  if (hasEntityCols === false) return;
  const { ref, label } = entityOf(spec, payload);
  if (!ref) return;
  try {
    await db.query(
      `UPDATE app_notifications SET entity_ref = $1, entity_label = $2 WHERE id = $3`,
      [ref, label, row.id]
    );
    hasEntityCols = true;
    row.entity_ref = ref;
    row.entity_label = label;
  } catch (err) {
    if (err.code === '42703') hasEntityCols = false;
    else console.error('[lojaEvents] falha ao gravar entidade:', err.message);
  }
}

/** Versão fire-and-forget: para chamar depois do res.json() sem .catch(). */
function emit(type, order, opts) {
  emitLojaEvent(type, order, opts).catch((err) =>
    console.error('[lojaEvents] emit error:', err && err.message)
  );
}

/** Só para teste: limpa cache de prefs e a decisão sobre o schema. */
function _resetCaches() {
  prefsCache.clear();
  lojaCache.clear();
  hasPrefsTable = null;
  hasEntityCols = null;
}

module.exports = {
  PREFIX,
  APP_BANNER_KEY,
  EVENTS,
  TYPES,
  isLojaType,
  isPrefKey,
  prefsRecord,
  isBannerEnabled,
  entityOf,
  severityOf,
  listEventTypes,
  effectivePrefs,
  isEnabled,
  invalidatePrefs,
  routeForOrder,
  routeForQuote,
  casaDoPedido,
  emitLojaEvent,
  emit,
  _resetCaches,
};
