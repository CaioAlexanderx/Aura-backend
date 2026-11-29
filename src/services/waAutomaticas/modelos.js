// ============================================================
// AURA — WhatsApp: os 15 MODELOS das automáticas (aprovados pelo Caio
// em 26/11/2026; aniv_direto_sem, venda_sumindo_com e venda_sumiu_com
// reescritos pela Nina em 28/11 para não terminar num campo, regra 2388299
// da Meta) e a validação do Editor da lojista.
//
// Parte PURA (sem banco, sem Meta): catálogo, validação, prévia e a
// conversão do texto da lojista ("{Nome}") para o corpo que a Meta
// aceita ("{{1}}"). A mesma função `validar` roda na prévia do Editor
// (POST /whatsapp/modelos/:key/validar) e ao salvar (PUT): o servidor
// nunca confia no cliente.
//
// Categoria: UTILITY = aviso (Crediário: cobrar); MARKETING = novidade
// (Aniversário, Venda+, oferta do Crediário). Aviso com oferta dentro
// vira MARKETING na Meta e passa a custar como novidade — por isso a
// validação barra oferta em modelo UTILITY.
// ============================================================
'use strict';

const LIMITE_CARACTERES = 1024;
const RODAPE = 'Para não receber mais, responda SAIR.';
const PREFIXO_TEMPLATE = 'aura_';

// Exemplos que a Meta exige para cada campo ao criar o template, e que a
// prévia do Editor usa como "cliente de exemplo".
const EXEMPLOS = Object.freeze({
  'Nome': 'Marta',
  'Nome da loja': 'Lume Moda',
  'Presente': '10% de desconto',
  'Validade': '27/12',
  'Código': 'PARABENS-MARTA',
  'Parcela': '2 de 4',
  'Valor': 'R$ 120,00',
  'Vencimento': 'no sábado, 30/11',
  'Pix da loja': 'pix@lumemoda.com.br',
  'Link da loja': 'lumemoda.com.br',
  'Total de parcelas': '4',
  'Última compra': 'Vestido Verde',
  'Mês da última compra': 'agosto',
  'Limite livre': 'R$ 480,00',
});

const C_ANIV = ['Nome', 'Nome da loja', 'Presente', 'Validade', 'Código'];
const C_ANIV_SEM = ['Nome', 'Nome da loja'];
// Botão de resposta rápida dos avisos de parcela (26/11/2026): o toque abre a
// conversa e a Aura responde com o Pix (services/credit/queroPix).
const BOTAO_PIX = Object.freeze([Object.freeze({ tipo: 'QUICK_REPLY', texto: 'Quero o Pix' })]);
const C_CRED = ['Nome', 'Parcela', 'Vencimento', 'Valor', 'Nome da loja', 'Pix da loja', 'Link da loja', 'Total de parcelas'];

function m(key, automatica, titulo, categoria, campos, texto, extra = {}) {
  return Object.freeze({
    key, automatica, titulo, categoria, campos: Object.freeze(campos), texto_padrao: texto,
    template_base: PREFIXO_TEMPLATE + key,
    ...extra,
  });
}

const MODELOS = Object.freeze([
  // ── Aniversário (6 do mock + antes/depois) ──────────────────
  m('aniv_carinhoso_com', 'aniversario', 'Carinhoso, com presente', 'MARKETING', C_ANIV,
    'Feliz aniversário, {Nome}. Para comemorar, a {Nome da loja} te dá {Presente} em qualquer peça até {Validade}. No site, use o código {Código}; na loja, é só dizer seu nome no caixa.'),
  m('aniv_carinhoso_sem', 'aniversario', 'Carinhoso, sem presente', 'MARKETING', C_ANIV_SEM,
    'Feliz aniversário, {Nome}. Obrigada por comprar com a gente na {Nome da loja}. Um ótimo dia para você.'),
  m('aniv_direto_com', 'aniversario', 'Direto, com presente', 'MARKETING', C_ANIV,
    'Parabéns pelo seu dia, {Nome}. Seu presente: {Presente} em qualquer peça da {Nome da loja} até {Validade}. Código {Código} no site, ou seu nome no caixa da loja.'),
  m('aniv_direto_sem', 'aniversario', 'Direto, sem presente', 'MARKETING', C_ANIV_SEM,
    'Parabéns pelo seu dia, {Nome}. A {Nome da loja} manda um abraço.'),
  m('aniv_animado_com', 'aniversario', 'Animado, com presente', 'MARKETING', C_ANIV,
    'Parabéns, {Nome}! Aniversário pede roupa nova: {Presente} em qualquer peça da {Nome da loja} até {Validade}. Código {Código} no site, ou seu nome no caixa.'),
  m('aniv_animado_sem', 'aniversario', 'Animado, sem presente', 'MARKETING', C_ANIV_SEM,
    'Parabéns, {Nome}! Um abraço de toda a equipe da {Nome da loja}, e até a próxima visita.'),
  // Aprovado pelo Caio em 26/11. Serve para "3 dias antes" e "7 dias antes" (texto genérico).
  m('aniv_antes', 'aniversario', 'Antes do aniversário', 'MARKETING', C_ANIV,
    'Oi, {Nome}. Seu aniversário está chegando, e a {Nome da loja} já separou um presente para você: {Presente} em qualquer peça até {Validade}. Código {Código} no site, ou seu nome no caixa.'),

  // ── Venda+ (2 grupos x com/sem presente) ────────────────────
  m('venda_sumindo_com', 'venda_mais', 'Sumindo (31 a 60 dias), com presente', 'MARKETING',
    ['Nome', 'Nome da loja', 'Última compra', 'Presente', 'Validade'],
    'Oi, {Nome}. Faz pouco mais de um mês da sua última compra na {Nome da loja}: {Última compra}. Chegou novidade por aqui, e separei {Presente} para você usar até {Validade}. Quer que eu mande fotos?'),
  m('venda_sumindo_sem', 'venda_mais', 'Sumindo (31 a 60 dias), sem presente', 'MARKETING',
    ['Nome', 'Nome da loja', 'Última compra'],
    'Oi, {Nome}. Faz pouco mais de um mês da sua última compra na {Nome da loja}: {Última compra}. Chegou novidade por aqui. Quer que eu mande fotos?'),
  m('venda_sumiu_com', 'venda_mais', 'Sumiu (mais de 60 dias), com presente', 'MARKETING',
    ['Nome', 'Nome da loja', 'Última compra', 'Mês da última compra', 'Presente', 'Validade'],
    'Oi, {Nome}. Sua última compra na {Nome da loja} foi em {Mês da última compra}: {Última compra}. Muita coisa chegou desde então, e eu queria te dar {Presente} para voltar, até {Validade}. Quer que eu mande fotos?'),
  m('venda_sumiu_sem', 'venda_mais', 'Sumiu (mais de 60 dias), sem presente', 'MARKETING',
    ['Nome', 'Nome da loja', 'Última compra', 'Mês da última compra'],
    'Oi, {Nome}. Sua última compra na {Nome da loja} foi em {Mês da última compra}: {Última compra}. Muita coisa chegou desde então. Quer que eu mande fotos?'),

  // ── Crediário ───────────────────────────────────────────────
  m('cred_antes', 'crediario', 'Antes do vencimento', 'UTILITY', C_CRED,
    "Oi, {Nome}. A parcela {Parcela} do seu crediário na {Nome da loja} vence {Vencimento}: {Valor}. Toque em 'Quero o Pix' que eu te mando o código. Se preferir, dá para pagar na loja.",
    { botoes: BOTAO_PIX, template_base: PREFIXO_TEMPLATE + 'cred_antes_pix' }),
  m('cred_dia', 'crediario', 'No dia', 'UTILITY', C_CRED,
    "Oi, {Nome}. Hoje vence a parcela {Parcela} do crediário na {Nome da loja}, {Valor}. Toque em 'Quero o Pix' que eu te mando o código. Se já pagou, me manda o comprovante que eu dou baixa.",
    { botoes: BOTAO_PIX, template_base: PREFIXO_TEMPLATE + 'cred_dia_pix' }),
  m('cred_atraso', 'crediario', 'Em atraso', 'UTILITY', C_CRED,
    "Oi, {Nome}. A parcela {Parcela} do seu crediário, de {Valor}, venceu {Vencimento} e ainda está em aberto aqui. Toque em 'Quero o Pix' que eu te mando o código. Se precisar de uns dias, me fala por aqui que a gente combina.",
    { botoes: BOTAO_PIX, template_base: PREFIXO_TEMPLATE + 'cred_atraso_pix' }),
  m('cred_oferta', 'crediario', 'Oferta para quem tem limite', 'MARKETING',
    ['Nome', 'Nome da loja', 'Limite livre'],
    'Oi, {Nome}. Chegou novidade aqui na {Nome da loja}, e você tem {Limite livre} livres no crediário. Quer que eu mande fotos do que chegou?'),
]);

const POR_CHAVE = new Map(MODELOS.map((x) => [x.key, x]));

function obter(key) { return POR_CHAVE.get(String(key || '')) || null; }
function listar(automatica = null) {
  return automatica ? MODELOS.filter((x) => x.automatica === automatica) : MODELOS.slice();
}

// ── Texto ────────────────────────────────────────────────────
const TOKEN_RE = /\{([^{}]+)\}/g;

function tokensDe(texto) {
  const out = [];
  String(texto || '').replace(TOKEN_RE, (_, nome) => { out.push(nome.trim()); return ''; });
  return out;
}

function renderizar(texto, valores = EXEMPLOS) {
  return String(texto || '').replace(TOKEN_RE, (_, nome) => {
    const v = valores[nome.trim()];
    return v === undefined || v === null || v === '' ? EXEMPLOS[nome.trim()] || nome.trim() : String(v);
  });
}

// Campo no começo ou no fim, ignorando espaço e pontuação em volta.
// Pontuação, aspas e travessão em volta não contam como palavra.
const COMECA_EM_CAMPO_RE = /^[\s.,;:!?…"'()\-–—]*\{[^{}]+\}/;
const TERMINA_EM_CAMPO_RE = /\{[^{}]+\}[\s.,;:!?…"'()\-–—]*$/;

// Palavras que fazem a Meta tratar o texto como propaganda.
const OFERTA_RE = /(desconto|promo[cç][aã]o|promocional|oferta|cupom|gr[aá]tis|brinde|ganhe|aproveite|liquida[cç][aã]o|black friday|\d+\s*%|%\s*off|\boff\b)/i;

function trechoDeOferta(texto) {
  const sentencas = String(texto || '').split(/(?<=[.!?])\s+/);
  // Só as palavras da lojista contam: o valor de um campo (ex.: o Presente) não é do texto dela.
  const achada = sentencas.find((s) => OFERTA_RE.test(s.replace(TOKEN_RE, ' ')));
  return achada || null;
}

/**
 * Valida o texto do Editor. Devolve { ok, checks[], previa }.
 * `modelo` = item do catálogo (define campos e categoria).
 */
function validar(modelo, texto) {
  const t = String(texto == null ? '' : texto);
  const checks = [];
  const add = (id, ok, msgOk, msgErro, extra = {}) => checks.push({ id, ok, texto: ok ? msgOk : msgErro, ...extra });
  const limpo = t.trim();

  if (!limpo) {
    add('vazio', false, '', 'Escreva a mensagem antes de salvar.');
    return { ok: false, checks, previa: '' };
  }

  const desconhecidos = tokensDe(t).filter((n) => !modelo.campos.includes(n));
  add('campos', desconhecidos.length === 0, 'Só campos que a Aura sabe preencher.',
    `Campo que a Aura não preenche aqui: ${[...new Set(desconhecidos)].map((n) => `"${n}"`).join(', ')}.`,
    desconhecidos.length ? { desconhecidos: [...new Set(desconhecidos)] } : {});

  // Chaves soltas viram texto estranho na mensagem final.
  const semTokens = t.replace(TOKEN_RE, '');
  const soltas = /[{}]/.test(semTokens);
  if (soltas) add('chaves', false, '', 'Há uma chave { ou } sem par. Use só os campos da lista.');

  // Pontuação não conta como palavra: "{Nome da loja}." ainda termina num
  // campo para a Meta (foi o que recusou o aura_aniv_direto_sem em 28/11,
  // logo depois de aceitar os três modelos anteriores, que terminam em palavra).
  const comeca = COMECA_EM_CAMPO_RE.test(limpo);
  const termina = TERMINA_EM_CAMPO_RE.test(limpo);
  add('comeca', !comeca, 'Começa com palavras suas.', 'O texto não pode começar num campo roxo.');
  add('termina', !termina, 'Termina com palavras suas.',
    'O texto não pode terminar num campo roxo, nem só com um ponto depois dele. Termine com palavras suas.');
  // Só espaço entre dois campos também é "colado".
  const colados = /\}\s*\{/.test(t);
  add('colados', !colados, 'Campos separados por palavras.', 'Dois campos roxos estão colados.',
    colados ? { correcao: 'SEPARAR' } : {});

  if (modelo.categoria === 'UTILITY') {
    const trecho = trechoDeOferta(t);
    add('oferta', !trecho, 'Sem oferta. Continua sendo aviso.',
      'Aviso não pode ter oferta: o WhatsApp passa a cobrar como novidade.',
      trecho ? { correcao: 'TIRAR_OFERTA', trecho } : {});
  }

  if (modelo.botoes && modelo.botoes.length) {
    const rotulo = modelo.botoes[0].texto;
    const cita = t.toLowerCase().includes(rotulo.toLowerCase());
    add('botao', cita, `O texto avisa do botão "${rotulo}".`, `Mantenha no texto a frase que fala do botão "${rotulo}".`);
  }

  const previa = renderizar(t);
  const usado = Math.max(previa.length, t.length);
  add('tamanho', usado <= LIMITE_CARACTERES,
    `Cabe numa mensagem: ${usado.toLocaleString('pt-BR')} de 1.024 letras.`,
    `Passou do limite: ${usado.toLocaleString('pt-BR')} de 1.024 letras.`,
    { usado, limite: LIMITE_CARACTERES });

  return { ok: checks.every((c) => c.ok), checks, previa };
}

// "{Nome}" -> "{{1}}" na ordem em que aparecem. A mesma ordem monta os
// parâmetros no envio (`parametrosNaOrdem`).
function paraCorpoMeta(texto) {
  let n = 0;
  const ordem = [];
  const corpo = String(texto).replace(TOKEN_RE, (_, nome) => { n += 1; ordem.push(nome.trim()); return `{{${n}}}`; });
  return { corpo, ordem, exemplos: ordem.map((nome) => EXEMPLOS[nome] || 'exemplo') };
}

function limpaValor(v) {
  return v === undefined || v === null ? '' : String(v).replace(/\s*[\r\n\t]+\s*/g, ' ').replace(/ {2,}/g, ' ').trim();
}

// Campos do texto que ficaram sem valor para ESTE cliente. Quem chama
// pula o envio: nunca mandar o exemplo ("Marta") no lugar do dado real.
function camposSemValor(texto, valores) {
  return [...new Set(tokensDe(texto).filter((nome) => !limpaValor(valores[nome])))];
}

function parametrosNaOrdem(texto, valores) {
  return tokensDe(texto).map((nome) => limpaValor(valores[nome]));
}

function componentesDeEnvio(texto, valores) {
  const params = parametrosNaOrdem(texto, valores);
  if (!params.length) return [];
  return [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }];
}

// Componente BUTTONS do template (Meta): QUICK_REPLY de até 25 caracteres.
function componenteBotoes(modelo) {
  if (!modelo || !modelo.botoes || !modelo.botoes.length) return null;
  return { type: 'BUTTONS', buttons: modelo.botoes.map((b) => ({ type: b.tipo, text: b.texto })) };
}

// ── Regras da Meta para CRIAR o template (POST /{waba}/message_templates) ──
// Confere o payload exato que vai para a Meta, sem chamar a Meta. Cada
// item é uma regra que a Meta recusa com code 100 "Invalid parameter" e um
// error_subcode (doc "Error codes" › template creation):
//   2388299 Leading or trailing parameters not allowed
//   2388072 Message body format is incorrect (variáveis coladas, numeração)
//   2388073 Message footer format is incorrect
//   2388040 Character limit exceeded
// Quem chama decide o que fazer com a lista; vazia = pode mandar.
const NOME_TEMPLATE_RE = /^[a-z0-9_]{1,512}$/;
const CATEGORIAS = new Set(['UTILITY', 'MARKETING', 'AUTHENTICATION']);
const VAR_RE = /\{\{\s*(\d+)\s*\}\}/g;
const VAR_COMECO_RE = /^[\s.,;:!?…"'()\-–—]*\{\{\s*\d+\s*\}\}/;
const VAR_FIM_RE = /\{\{\s*\d+\s*\}\}[\s.,;:!?…"'()\-–—]*$/;

function problemasNaMeta(tpl) {
  const out = [];
  const p = (regra, detalhe) => out.push({ regra, detalhe });
  if (!tpl || typeof tpl !== 'object') { p('payload', 'payload vazio'); return out; }
  if (!NOME_TEMPLATE_RE.test(String(tpl.name || ''))) p('nome', 'só letras minúsculas, números e _ (até 512)');
  if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(String(tpl.language || ''))) p('idioma', `idioma inválido: ${tpl.language}`);
  if (!CATEGORIAS.has(tpl.category)) p('categoria', `categoria inválida: ${tpl.category}`);
  const comps = Array.isArray(tpl.components) ? tpl.components : [];
  const body = comps.find((c) => c && c.type === 'BODY');
  if (!body || !String(body.text || '').trim()) { p('corpo', 'sem BODY'); return out; }
  const texto = String(body.text);
  if (texto.length > LIMITE_CARACTERES) p('tamanho', `${texto.length} de ${LIMITE_CARACTERES} caracteres`);
  const nums = [];
  texto.replace(VAR_RE, (_, n) => { nums.push(Number(n)); return ''; });
  const distintos = [...new Set(nums)];
  const esperado = distintos.map((_, i) => i + 1);
  if (distintos.join(',') !== esperado.join(',')) p('numeracao', `variáveis fora de ordem: ${distintos.join(',')}`);
  if (/[{}]/.test(texto.replace(VAR_RE, ''))) p('chaves', 'chave { ou } solta');
  if (VAR_COMECO_RE.test(texto.trim())) p('variavel_no_comeco', 'o texto começa numa variável');
  if (VAR_FIM_RE.test(texto.trim())) p('variavel_no_fim', 'o texto termina numa variável (pontuação depois não conta)');
  if (/\}\}\s*\{\{/.test(texto)) p('variaveis_coladas', 'duas variáveis sem texto entre elas');
  if (distintos.length) {
    const ex = body.example && Array.isArray(body.example.body_text) ? body.example.body_text[0] : null;
    if (!Array.isArray(ex) || ex.length !== distintos.length) {
      p('exemplo', `example.body_text precisa de ${distintos.length} exemplo(s)`);
    } else if (ex.some((v) => !String(v == null ? '' : v).trim())) {
      p('exemplo_vazio', 'exemplo vazio');
    }
  }
  const footer = comps.find((c) => c && c.type === 'FOOTER');
  if (footer) {
    const f = String(footer.text || '');
    if (!f.trim() || f.length > 60) p('rodape', `rodapé com ${f.length} de 60 caracteres`);
    if (/\{\{/.test(f)) p('rodape', 'rodapé não aceita variável');
  }
  const bt = comps.find((c) => c && c.type === 'BUTTONS');
  if (bt) {
    const bs = Array.isArray(bt.buttons) ? bt.buttons : [];
    if (!bs.length || bs.length > 10) p('botoes', `${bs.length} botões`);
    for (const b of bs) {
      if (b.type !== 'QUICK_REPLY') p('botoes', `tipo de botão não usado aqui: ${b.type}`);
      const tx = String(b.text || '');
      if (!tx.trim() || tx.length > 25) p('botoes', `botão "${tx}" com ${tx.length} de 25 caracteres`);
    }
  }
  return out;
}

module.exports = {
  problemasNaMeta,
  componenteBotoes,
  LIMITE_CARACTERES, RODAPE, PREFIXO_TEMPLATE, EXEMPLOS, MODELOS,
  obter, listar, tokensDe, renderizar, validar, trechoDeOferta,
  paraCorpoMeta, parametrosNaOrdem, componentesDeEnvio, camposSemValor,
};
