// ============================================================
// AURA. — Module visibility logic
// Plan defaults + admin overrides per company
// ============================================================

// All modules and their minimum plan
const MODULE_PLAN_MAP = {
  // Always visible (all plans)
  painel:         'essencial',
  financeiro:     'essencial',
  nfe:            'essencial',
  contabilidade:  'essencial',
  suporte:        'essencial',
  pdv:            'essencial',
  // 14/09/2026 — Ordem de Serviço ganha chave própria (antes o /os do app
  // usava "pdv" emprestado). Mesmo plano mínimo do pdv. Sem gate de rota:
  // serviceOrders.js continua dependendo só de pdv_settings.os_enabled.
  os:             'essencial',
  estoque:        'essencial',
  // 16/09/2026 — Fase 1 fornecedores (migration 342). Chave propria pra
  // permitir override por empresa igual aos demais submodulos
  // (otica.config etc); a rota (src/routes/suppliers.js) nao gateia por
  // plano, so o app usa isto pra esconder/mostrar o item de menu.
  'estoque.fornecedores': 'essencial',
  // 11/11/2026 — Conferência de estoque (p-108, migration 446). Chave própria
  // (espelha o mod do app), mesmo plano do estoque: o Essencial vê a função
  // inteira. Sem gate de rota: estoqueConferencias.js confere as permissões.
  conferencia_estoque: 'essencial',
  configuracoes:  'essencial',
  // 18/10/2026 (f4-12) — página Black Friday do app (app#1061, rota
  // /black-friday). Chave própria, mesmo plano do estoque. Sem ela o PUT de
  // override do ClientsAdmin com "black_friday" voltava 400. A página só
  // existe de 13/10/2026 a 02/02/2027 (regra no app) e fica oculta, só staff
  // e conta de teste (companies.is_sandbox, devolvido no login e no /auth/me).
  black_friday:   'essencial',
  // 15/09/2026 — Ótica (migration 334). A configuração fica no Essencial
  // para o admin poder dar override do módulo inteiro por empresa; o
  // laboratório e as receitas são Negócio. Sem gate de rota: otica.js e
  // serviceOrders.js dependem só de pdv_settings.otica_enabled.
  'otica.config':      'essencial',
  // 22/09/2026 — Matcon (materiais de construcao). Mesmo desenho da Otica:
  // config no Essencial (override do modulo inteiro por empresa). Sem gate
  // de rota: as rotas matcon dependem so de
  // pdv_settings.matcon_enabled. Chaves espelham aura-app/hooks/
  // useVisibleModules.ts.
  'matcon.config':     'essencial',
  // 12/10/2026 — Decisao do fundador: a frente do negocio vale em qualquer
  // plano. Quem assinava o Essencial saindo do teste perdia as telas da
  // propria frente (Luciano Melo, matcon). O opt-in continua sendo o toggle
  // de pdv_settings (otica_enabled / matcon_enabled); o plano nao esconde.
  'otica.laboratorio': 'essencial',
  'otica.receitas':    'essencial',
  'matcon.orcamentos':    'essencial',
  'matcon.entregas':      'essencial',
  'matcon.profissionais': 'essencial',
  'matcon.compras':       'essencial',
  // 17/11/2026 (B3, p-61c) — Pedido separado de venda: a aba Pedidos em
  // Vendas e o "Guardar > Pedido" do Caixa. Chave propria (espelha o mod do
  // app; nunca herdar o de outra tela). Essencial, pela pendencia 1 do
  // mockup aprovado em 17/11: e o "deixa separado" de toda loja. Sem gate de
  // rota: /pedidos fica atras da trava PEDIDO_LIBERADO. Tambem e chave de
  // permissao do membro (permissions['vendas.pedidos']), lida por /me/pedidos.
  'vendas.pedidos':       'essencial',
  // 25/11/2026 (C2) — Venda condicional: a aba Condicionais em Vendas. Chave
  // propria (espelha o mod do app), mesmo formato e plano de vendas.pedidos
  // (decisao 2 do Caio: Essencial). Sem gate de rota: /condicionais fica
  // atras da trava CONDICIONAL_LIBERADA. Tambem e chave de permissao do
  // membro (permissions['vendas.condicionais']), lida por /me/condicionais.
  'vendas.condicionais':  'essencial',

  // Negócio+
  folha:          'negocio',
  agendamento:    'negocio',
  clientes:       'negocio',
  canal:          'negocio',
  whatsapp:       'negocio',
  // 16/12/2026 (Adegas e Bares, fase 1, migration 512) — Salão: mesas,
  // rodadas, juntar comanda e couvert. Chave própria (espelha o mod `salao`
  // do app). Aqui o plano mínimo É o gate de rota: services/salao.js lê
  // plan + module_overrides do banco e libera /mesas, o PATCH, o juntar e o
  // couvert da comanda só quando "salao" está visível (o override por
  // empresa do ClientsAdmin vale). As rotas antigas da comanda não mudam.
  salao:          'negocio',
  // Garçom no celular (rodada em montagem): chave própria do app, mesmo
  // plano. Sem ela o override por empresa do ClientsAdmin voltava 400.
  'salao.rodada': 'negocio',
  // 17/12/2026 (Adegas e Bares, fase 2, migration 513) — Bar e cozinha:
  // cartões por rodada e setor, pronto/entregue, impressão por setor. Chave
  // própria (espelha o mod `bar_cozinha` do app). Mesmo gate do Salão
  // (services/salao.js, com modulo 'bar_cozinha'), lido do banco; sem ele o
  // lançamento da comanda não cria preparo.
  bar_cozinha:    'negocio',
  // 17/12/2026 (Adegas e Bares, fase 3, migration 514) — Noites: agenda de
  // musica ao vivo, cache, resultado da noite e couvert automatico na
  // comanda. Chave propria (espelha o mod `noites` do app). O gate das
  // rotas /noites, da agenda na loja on-line e do couvert automatico le
  // plan + module_overrides do banco (services/noites.js#planoTemNoites).
  noites:         'negocio',
  // 18/12/2026 (Perfumaria fase 6, sem migration) — Painel da perfumaria:
  // marcas, margem, mais vendidos, parados, validade/testers e kits. Chave
  // própria (espelha o mod `painel_perfumaria` do app). O gate de
  // /companies/:id/perfumaria/painel lê plan + module_overrides do banco e
  // exige a frente perfumaria, salvo override true por empresa no ClientsAdmin.
  painel_perfumaria: 'negocio',
  // 18/12/2026 (Perfumaria fase 5, sem migration) — Recomendador no Caixa:
  // "Parecido com" / "Pode gostar" e "Combina com a compra". Chave própria
  // (não herda a do painel). Não é tela nem item de menu: o gate de
  // GET /companies/:id/olfativo/recomendar lê plan + module_overrides do
  // banco e exige a frente perfumaria, salvo override true por empresa.
  recomendador_perfumaria: 'negocio',
  // 18/12/2026 (Perfumaria fase 3, migration 519) — Decants. Chave própria
  // (espelha o mod `decants` do app). NÃO LIBERAR ANTES DE 01/01/2027: além
  // do plano, services/decants.js exige a frente perfumaria (ou override
  // true), o aceite vigente, pdv_settings.decants = true (ausente =
  // desligado) e a data. O gate lê plan + module_overrides do banco.
  decants: 'negocio',

  // 16/11/2026 (p-127) — Personalizados: a frente Studio dentro do shell
  // Negócio. As chaves espelham os mods do app (hooks/useVisibleModules.ts)
  // e existem aqui para o override por empresa do ClientsAdmin não voltar
  // 400 ("Módulo inválido"). Plano mínimo Negócio, o mesmo requirePlan das
  // rotas /companies/:id/studio/* (private.js). O opt-in continua sendo
  // pdv_settings.studio_enabled; quem decide mostrar é o app. Sem gate de
  // rota novo. "personalizados.access" é também a chave de permissão do
  // membro (company_members.permissions), lida por /auth/my-permissions.
  'personalizados.access':     'negocio',
  'personalizados.orcamentos': 'negocio',
  'personalizados.producao':   'negocio',
  'personalizados.insumos':    'negocio',
  'personalizados.galeria':    'negocio',
  'personalizados.pedido':     'negocio',
  'personalizados.ficha':      'negocio',
  'personalizados.loja':       'negocio',
  'personalizados.config':     'negocio',

  // Expansão only
  agentes:        'expansao',
};

const PLAN_HIERARCHY = { essencial: 0, negocio: 1, expansao: 2 };

function planLevel(plan) {
  return PLAN_HIERARCHY[plan] ?? 0;
}

/**
 * Returns the list of visible module keys for a company.
 * @param {string} plan - 'essencial' | 'negocio' | 'expansao'
 * @param {object} overrides - { moduleKey: true/false } from companies.module_overrides
 * @returns {string[]} visible module keys
 */
function getVisibleModules(plan = 'essencial', overrides = {}) {
  const level = planLevel(plan);
  const visible = [];

  for (const [mod, minPlan] of Object.entries(MODULE_PLAN_MAP)) {
    const minLevel = planLevel(minPlan);
    const override = overrides?.[mod];

    if (override === false) continue;           // Admin force-hid
    if (override === true)  { visible.push(mod); continue; } // Admin force-show
    if (level >= minLevel)  { visible.push(mod); }           // Plan allows
  }

  return visible;
}

/**
 * Returns full module map with visibility + plan info.
 */
function getModuleMap(plan = 'essencial', overrides = {}) {
  const level = planLevel(plan);
  const result = {};

  for (const [mod, minPlan] of Object.entries(MODULE_PLAN_MAP)) {
    const minLevel = planLevel(minPlan);
    const override = overrides?.[mod];
    let visible, reason;

    if (override === false)       { visible = false; reason = 'admin_hidden'; }
    else if (override === true)   { visible = true;  reason = 'admin_override'; }
    else if (level >= minLevel)   { visible = true;  reason = 'plan'; }
    else                          { visible = false; reason = 'plan_required'; }

    result[mod] = { visible, minPlan, reason };
  }

  return result;
}

module.exports = { MODULE_PLAN_MAP, PLAN_HIERARCHY, getVisibleModules, getModuleMap, planLevel };
