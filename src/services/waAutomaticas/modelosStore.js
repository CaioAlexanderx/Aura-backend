// ============================================================
// AURA — WhatsApp: modelos editáveis (estado, edição, aprovação)
//
// Regra do Caio (26/11/2026): "texto novo só vale depois de aprovado pelo
// WhatsApp; até lá vai o anterior". Em vez de EDITAR o template aprovado
// na Meta (a Meta não diz se o texto antigo segue valendo durante a
// revisão), cada texto novo vira um template NOVO, de nome versionado
// (aura_<modelo>_v<N>). O antigo não é tocado. O que vale no envio é a
// maior versão APPROVED (ou PADRAO = a lojista voltou ao texto da Aura).
//
// LIMITE DE EDIÇÃO (Meta, "Template management"): template APROVADO só
// pode ser editado 1 vez em 24 h e 10 vezes em 30 dias; rejeitado ou
// pausado, sem limite. Como cada texto novo da lojista nasce de um
// modelo aprovado, aplicamos o mesmo limite, por modelo, contando as
// versões enviadas (PENDING ou APPROVED) — rejeitada não conta. Assim a
// regra da Meta vale mesmo que um dia o envio passe a editar no lugar.
// Fonte: https://developers.facebook.com/docs/whatsapp/business-management-api/message-templates/template-management
// ============================================================
'use strict';

const db = require('../../config/database');
const modelosCatalogo = require('./modelos');

const LIMITE_24H = 1;
const LIMITE_30D = 10;
const HORAS_24 = 24 * 3600 * 1000;
const DIAS_30 = 30 * 24 * 3600 * 1000;

class ErroModelo extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status; this.code = code; this.extra = extra;
  }
}

function schemaAusente(e) { return !!e && (e.code === '42P01' || e.code === '42703'); }

// ── Leitura ──────────────────────────────────────────────────
async function carregarVersoes(companyId, modelos = null) {
  try {
    const { rows } = await db.query(
      `-- wa:modelos-versoes
       SELECT id, modelo, versao, texto, template_name, estado, motivo, criado_em, decidido_em
         FROM wa_modelo_versoes
        WHERE company_id = $1 AND ($2::text[] IS NULL OR modelo = ANY($2::text[]))
        ORDER BY modelo, versao ASC`,
      [companyId, modelos]
    );
    return rows;
  } catch (e) {
    if (schemaAusente(e)) return [];
    throw e;
  }
}

async function carregarEstadosDosPadroes(companyId, nomes) {
  try {
    const { rows } = await db.query(
      `-- wa:modelos-padroes
       SELECT name, status FROM wa_templates
        WHERE company_id = $1 AND language = 'pt_BR' AND name = ANY($2::text[])`,
      [companyId, nomes]
    );
    return new Map(rows.map((r) => [r.name, String(r.status || '').toUpperCase()]));
  } catch (e) {
    if (schemaAusente(e)) return new Map();
    throw e;
  }
}

function limiteDeEdicao(versoes, agora = Date.now()) {
  const validas = versoes
    .filter((v) => v.estado === 'PENDING' || v.estado === 'APPROVED')
    .map((v) => new Date(v.criado_em).getTime())
    .sort((a, b) => a - b);
  const d24 = validas.filter((t) => agora - t < HORAS_24);
  const d30 = validas.filter((t) => agora - t < DIAS_30);
  let bloqueio = null;
  if (d24.length >= LIMITE_24H) {
    bloqueio = { code: 'EDICAO_LIMITE_24H', proxima_em: new Date(d24[0] + HORAS_24).toISOString() };
  } else if (d30.length >= LIMITE_30D) {
    bloqueio = { code: 'EDICAO_LIMITE_30D', proxima_em: new Date(d30[0] + DIAS_30).toISOString() };
  }
  return {
    pode: !bloqueio,
    proxima_em: bloqueio ? bloqueio.proxima_em : null,
    codigo: bloqueio ? bloqueio.code : null,
    restam_30_dias: Math.max(0, LIMITE_30D - d30.length),
  };
}

// Estado de UM modelo a partir das suas versões (já ordenadas ASC).
function montarEstado(modelo, versoes, estadoDoPadrao, agora = Date.now()) {
  const ativas = versoes.filter((v) => v.estado === 'APPROVED' || v.estado === 'PADRAO');
  const ativa = ativas.length ? ativas[ativas.length - 1] : null;
  const ultima = versoes.length ? versoes[versoes.length - 1] : null;
  const pendente = versoes.find((v) => v.estado === 'PENDING') || null;

  const usaPadrao = !ativa || ativa.estado === 'PADRAO';
  const textoEmUso = usaPadrao ? modelo.texto_padrao : ativa.texto;
  const templateEmUso = usaPadrao ? modelo.template_base : ativa.template_name;

  let estado = 'PRONTA';
  let motivo = null;
  if (pendente) estado = 'EM_APROVACAO';
  else if (ultima && ultima.estado === 'REJECTED') { estado = 'NAO_APROVADA'; motivo = ultima.motivo || null; }
  else if (usaPadrao && estadoDoPadrao !== 'APPROVED') estado = 'AGUARDANDO_PADRAO';

  return {
    key: modelo.key,
    automatica: modelo.automatica,
    titulo: modelo.titulo,
    categoria: modelo.categoria,
    campos: modelo.campos,
    texto_padrao: modelo.texto_padrao,
    texto_em_uso: textoEmUso,
    template_em_uso: templateEmUso,
    botoes: modelo.botoes || [],
    texto_novo: pendente ? pendente.texto : null,
    estado,
    motivo,
    edicao: limiteDeEdicao(versoes, agora),
  };
}

async function listar(companyId, automatica = null) {
  const alvo = modelosCatalogo.listar(automatica);
  const versoes = await carregarVersoes(companyId, alvo.map((x) => x.key));
  const padroes = await carregarEstadosDosPadroes(companyId, alvo.map((x) => x.template_base));
  return alvo.map((mod) => montarEstado(
    mod, versoes.filter((v) => v.modelo === mod.key), padroes.get(mod.template_base) || null
  ));
}

async function obter(companyId, key) {
  const mod = modelosCatalogo.obter(key);
  if (!mod) throw new ErroModelo(404, 'MODELO_DESCONHECIDO', 'Esse modelo de mensagem não existe.');
  const lista = await listar(companyId, mod.automatica);
  return lista.find((x) => x.key === key);
}

// O que o ENVIO usa: o texto e o template que valem agora. Texto novo
// pendente nunca entra aqui.
async function resolverParaEnvio(companyId, key) {
  const item = await obter(companyId, key);
  return {
    key, templateName: item.template_em_uso, language: 'pt_BR',
    texto: item.texto_em_uso, categoria: item.categoria,
    pronto: item.estado !== 'AGUARDANDO_PADRAO',
  };
}

// ── Meta ─────────────────────────────────────────────────────
async function credenciais(companyId) {
  try {
    const { rows } = await db.query(
      `-- wa:modelos-cred
       SELECT wa_waba_id, wa_access_token FROM companies WHERE id = $1 LIMIT 1`,
      [companyId]
    );
    const r = rows[0];
    if (!r || !r.wa_waba_id || !r.wa_access_token) return null;
    return { wabaId: r.wa_waba_id, token: require('../waOutbox').decryptToken(r.wa_access_token) };
  } catch (e) {
    if (schemaAusente(e)) return null;
    throw e;
  }
}

function montarTemplateMeta({ name, categoria, texto, botoes = null }) {
  const { corpo, exemplos } = modelosCatalogo.paraCorpoMeta(texto);
  const body = { type: 'BODY', text: corpo };
  if (exemplos.length) body.example = { body_text: [exemplos] };
  const components = [body, { type: 'FOOTER', text: modelosCatalogo.RODAPE }];
  const bt = modelosCatalogo.componenteBotoes({ botoes });
  if (bt) components.push(bt);
  return { name, language: 'pt_BR', category: categoria, components };
}

// O que a Meta disse, sem token: "Invalid parameter" sozinho não diz qual
// regra; o error_subcode e o error_user_msg dizem (doc "Error codes").
function resumoDoErroMeta(e) {
  const m = (e && e.meta) || {};
  return {
    detalhe: String((e && e.message) || '').slice(0, 200),
    meta_code: m.code != null ? m.code : null,
    meta_subcode: m.error_subcode != null ? m.error_subcode : null,
    meta_titulo: m.error_user_title ? String(m.error_user_title).slice(0, 200) : null,
    meta_msg: m.error_user_msg ? String(m.error_user_msg).slice(0, 300) : null,
    fbtrace_id: m.fbtrace_id || null,
  };
}

async function criarNaMeta(companyId, { name, categoria, texto, botoes = null }) {
  const cred = await credenciais(companyId);
  if (!cred) throw new ErroModelo(409, 'NAO_CONECTADO', 'Conecte o WhatsApp da loja antes de mudar a mensagem.');
  const wa = require('../whatsapp');
  try {
    return await wa.createTemplate(cred.wabaId, cred.token, montarTemplateMeta({ name, categoria, texto, botoes }));
  } catch (e) {
    const waOutbox = require('../waOutbox');
    const tokenMorto = waOutbox.isTokenError(e);
    // Token recusado: a loja precisa reconectar. Marca (e avisa no sino uma vez).
    if (tokenMorto) await waOutbox.markTokenInvalid(companyId, String(e.message || '').slice(0, 300));
    throw new ErroModelo(502, tokenMorto ? 'PRECISA_RECONECTAR' : 'META_RECUSOU',
      tokenMorto
        ? 'O WhatsApp da loja precisa ser reconectado. Leva um minuto.'
        : 'O WhatsApp não aceitou o pedido agora. Tente de novo em alguns minutos.',
      { ...resumoDoErroMeta(e), template: name });
  }
}

async function registrarTemplateLocal(companyId, { name, categoria, texto, criado }) {
  const waOutbox = require('../waOutbox');
  await waOutbox.applyTemplateStatus(companyId, {
    name, language: 'pt_BR',
    status: (criado && criado.status) || 'PENDING',
    metaTemplateId: criado && criado.id != null ? String(criado.id) : null,
  });
  await db.query(
    `-- wa:modelos-preview
     UPDATE wa_templates SET body_preview = $1, category = $2, updated_at = NOW()
      WHERE company_id = $3 AND name = $4 AND language = 'pt_BR'`,
    [modelosCatalogo.paraCorpoMeta(texto).corpo, categoria, companyId, name]
  ).catch(() => {});
}

// ── Escrita ──────────────────────────────────────────────────
// Texto novo da lojista -> validação -> limite -> template novo na Meta.
async function enviarTextoNovo(companyId, key, texto, { agora = Date.now() } = {}) {
  const mod = modelosCatalogo.obter(key);
  if (!mod) throw new ErroModelo(404, 'MODELO_DESCONHECIDO', 'Esse modelo de mensagem não existe.');

  const v = modelosCatalogo.validar(mod, texto);
  if (!v.ok) {
    throw new ErroModelo(422, 'TEXTO_INVALIDO',
      (v.checks.find((c) => !c.ok) || {}).texto || 'O texto não passou nas regras do WhatsApp.', { checks: v.checks });
  }

  // 1) Sob trava por (loja, modelo): confere, escolhe a versão e GRAVA a linha
  //    PENDING antes de falar com a Meta. Assim (a) dois PUT ao mesmo tempo não
  //    calculam a mesma versão — o segundo espera e leva 409 EM_APROVACAO — e
  //    (b) uma resposta APPROVED imediata ou um webhook que chegue antes do
  //    retorno da Meta já encontram a versão para promover.
  const { versao, name } = await comTravaDoModelo(companyId, key, async (client) => {
    const versoes = await carregarVersoes(companyId, [key]);
    if (versoes.some((x) => x.estado === 'PENDING')) {
      throw new ErroModelo(409, 'EM_APROVACAO',
        'Sua versão anterior ainda está ficando pronta. Dá para mudar de novo em algumas horas.');
    }
    const lim = limiteDeEdicao(versoes, agora);
    if (!lim.pode) {
      const quando = new Date(lim.proxima_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
      throw new ErroModelo(429, lim.codigo,
        lim.codigo === 'EDICAO_LIMITE_24H'
          ? `O WhatsApp só deixa mudar o texto de uma mensagem uma vez por dia. Você poderá mudar de novo em ${quando}.`
          : `O WhatsApp só deixa mudar o texto de uma mensagem 10 vezes por mês. Você poderá mudar de novo em ${quando}.`,
        { proxima_em: lim.proxima_em });
    }
    const proxima = versoes.reduce((mx, x) => Math.max(mx, x.versao), 0) + 1;
    const nome = `${mod.template_base}_v${proxima}`;
    await client.query(
      `-- wa:modelos-nova-versao
       INSERT INTO wa_modelo_versoes (company_id, modelo, versao, texto, template_name, estado)
       VALUES ($1,$2,$3,$4,$5,'PENDING')`,
      [companyId, key, proxima, texto, nome]
    );
    return { versao: proxima, name: nome };
  });

  // 2) Meta. Se recusar, a linha PENDING sai (nada ficou esperando à toa).
  let criado;
  try {
    criado = await criarNaMeta(companyId, { name, categoria: mod.categoria, texto, botoes: mod.botoes });
  } catch (e) {
    await db.query(
      `-- wa:modelos-desfaz-versao
       DELETE FROM wa_modelo_versoes WHERE company_id = $1 AND modelo = $2 AND versao = $3 AND estado = 'PENDING'`,
      [companyId, key, versao]
    );
    throw e;
  }
  // 3) Registro local: o applyTemplateStatus promove a versão se a Meta já
  //    respondeu APPROVED/REJECTED (a linha PENDING já existe).
  await registrarTemplateLocal(companyId, { name, categoria: mod.categoria, texto, criado });
  return { versao, modelo: await obter(companyId, key) };
}

async function comTravaDoModelo(companyId, key, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`wa_modelo:${companyId}:${key}`]);
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* conexão já caiu */ }
    throw e;
  } finally {
    client.release();
  }
}

// "Voltar ao texto da Aura": linha PADRAO vence as anteriores; pendente
// e recusada deixam de existir para a lojista.
async function restaurarPadrao(companyId, key) {
  const mod = modelosCatalogo.obter(key);
  if (!mod) throw new ErroModelo(404, 'MODELO_DESCONHECIDO', 'Esse modelo de mensagem não existe.');
  const versoes = await carregarVersoes(companyId, [key]);
  const versao = versoes.reduce((mx, x) => Math.max(mx, x.versao), 0) + 1;
  // Um texto pendente que ficar para trás ainda pode ser aprovado depois
  // pela Meta: marcamos como superado para o webhook não promovê-lo.
  await db.query(
    `-- wa:modelos-restaurar-supera
     UPDATE wa_modelo_versoes SET estado = 'REJECTED', motivo = 'Substituído pelo texto da Aura.', decidido_em = NOW()
      WHERE company_id = $1 AND modelo = $2 AND estado = 'PENDING'`,
    [companyId, key]
  );
  await db.query(
    `-- wa:modelos-restaurar
     INSERT INTO wa_modelo_versoes (company_id, modelo, versao, texto, template_name, estado, decidido_em)
     VALUES ($1,$2,$3,NULL,$4,'PADRAO',NOW())`,
    [companyId, key, versao, mod.template_base]
  );
  return obter(companyId, key);
}

// Os padrões cujo payload passa nas regras da Meta (modelos.problemasNaMeta).
// Um padrão fora da regra NÃO vai para a Meta: seria recusado de novo a
// cada rodada. Fica de fora até o texto ser corrigido no catálogo.
function padroesForaDaRegra() {
  const out = [];
  for (const mod of modelosCatalogo.listar()) {
    const tpl = montarTemplateMeta({ name: mod.template_base, categoria: mod.categoria, texto: mod.texto_padrao, botoes: mod.botoes });
    const probs = modelosCatalogo.problemasNaMeta(tpl);
    if (probs.length) out.push({ modelo: mod.key, template: mod.template_base, regras: probs.map((p) => p.regra) });
  }
  return out;
}
function padroesQueAMetaAceita() {
  const fora = new Set(padroesForaDaRegra().map((x) => x.modelo));
  return modelosCatalogo.listar().filter((m) => !fora.has(m.key));
}

// Cria na Meta os templates padrão que ainda não existem. Idempotente.
// Um modelo recusado NÃO para os outros (antes, a primeira recusa deixava
// os seguintes sem tentar: foi o que aconteceu com a Aura em 28/11). Só
// para tudo quando o problema é da conexão (sem credencial ou token morto):
// aí nenhum outro passaria.
async function prepararPadroes(companyId) {
  const todos = modelosCatalogo.listar();
  const foraDaRegra = padroesForaDaRegra();
  const fora = new Set(foraDaRegra.map((x) => x.modelo));
  const existentes = await carregarEstadosDosPadroes(companyId, todos.map((x) => x.template_base));
  let criados = 0; let jaExistiam = 0;
  const falhas = [];
  for (const mod of todos) {
    if (existentes.has(mod.template_base)) { jaExistiam++; continue; }
    if (fora.has(mod.key)) continue;
    try {
      const criado = await criarNaMeta(companyId, { name: mod.template_base, categoria: mod.categoria, texto: mod.texto_padrao, botoes: mod.botoes });
      await registrarTemplateLocal(companyId, { name: mod.template_base, categoria: mod.categoria, texto: mod.texto_padrao, criado });
      criados++;
    } catch (e) {
      if (e && (e.code === 'NAO_CONECTADO' || e.code === 'PRECISA_RECONECTAR')) throw e;
      falhas.push({ modelo: mod.key, template: mod.template_base, code: (e && e.code) || 'ERRO', ...((e && e.extra) || { detalhe: String((e && e.message) || '').slice(0, 200) }) });
    }
  }
  return {
    criados, ja_existiam: jaExistiam, falhas,
    fora_da_regra: foraDaRegra.filter((x) => !existentes.has(x.template)),
  };
}

// Tira qualquer cara de token do texto antes de ir para o log.
function redigir(msg) {
  return String(msg || '')
    .replace(/EA[A-Za-z0-9]{20,}/g, '[token]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [token]')
    .slice(0, 200);
}

function linhaDoErroMeta(x) {
  const partes = [];
  if (x.meta_code != null) partes.push(`meta_code=${x.meta_code}`);
  if (x.meta_subcode != null) partes.push(`subcode=${x.meta_subcode}`);
  if (x.meta_titulo) partes.push(`titulo="${redigir(x.meta_titulo)}"`);
  if (x.meta_msg) partes.push(`msg="${redigir(x.meta_msg)}"`);
  if (x.fbtrace_id) partes.push(`fbtrace=${redigir(x.fbtrace_id)}`);
  if (x.detalhe) partes.push(`detalhe=${redigir(x.detalhe)}`);
  return partes.join(' ');
}

// Uma preparação por loja por vez neste processo (a conexão e a rede de
// segurança podem cair na mesma loja ao mesmo tempo).
const preparando = new Set();

// Versão que NUNCA lança: serve à conexão do número (que não pode falhar
// por causa disto) e à rede de segurança. Falhou? Registra sem token,
// modelo a modelo, e segue; a rede de segurança tenta de novo. Só cria
// modelo na Meta: não toca em saldo nem em wa_outbox.
async function prepararPadroesSeguro(companyId, { origem = 'manual' } = {}) {
  if (preparando.has(companyId)) return { ok: false, pulado: true };
  preparando.add(companyId);
  try {
    // Nada pago sai (E1a): sem envio pago liberado nao ha modelo para preparar (nem na Meta). Erro de leitura: pula.
    try {
      if (!(await require('../waSaldo').pagoLiberado(companyId))) return { ok: true, pulado: true, motivo: 'ENVIO_PAGO_INDISPONIVEL' };
    } catch (_) { return { ok: true, pulado: true, motivo: 'SALDO_INDISPONIVEL' }; }
    const r = await prepararPadroes(companyId);
    for (const f of r.falhas) {
      console.error(`[waModelos] preparo (${origem}) modelo recusado company=${companyId} template=${f.template} code=${f.code} ${linhaDoErroMeta(f)}`);
    }
    if (r.fora_da_regra.length) {
      console.warn(`[waModelos] preparo (${origem}) company=${companyId} fora da regra da Meta (texto a corrigir): `
        + r.fora_da_regra.map((x) => `${x.template}[${x.regras.join(',')}]`).join(' '));
    }
    return { ok: r.falhas.length === 0, ...r };
  } catch (e) {
    const extra = (e && e.extra) || {};
    console.error(`[waModelos] preparo (${origem}) falhou company=${companyId} code=${(e && e.code) || '-'}: ${redigir(e && e.message)} ${linhaDoErroMeta(extra)}`.trim());
    return { ok: false, erro: (e && e.code) || 'ERRO' };
  } finally {
    preparando.delete(companyId);
  }
}

// Lojas conectadas a que ainda falta criar algum dos modelos padrão que a
// Meta aceita (sem linha em wa_templates). Modelo PENDING na Meta já tem
// linha, então não entra aqui: não adianta recriar enquanto a Meta decide.
// Loja marcada "precisa reconectar" também fica de fora: com o token
// morto, toda tentativa seria recusada.
async function empresasComPadroesFaltando(limite = 20) {
  const nomes = padroesQueAMetaAceita().map((x) => x.template_base);
  try {
    const { rows } = await db.query(
      `-- wa:modelos-faltando
       SELECT c.id FROM companies c
        WHERE c.wa_waba_id IS NOT NULL AND c.wa_access_token IS NOT NULL
          AND c.wa_token_invalid_at IS NULL
          AND (SELECT COUNT(DISTINCT t.name) FROM wa_templates t
                WHERE t.company_id = c.id AND t.language = 'pt_BR' AND t.name = ANY($1::text[])) < $2
        ORDER BY c.wa_connected_at NULLS LAST
        LIMIT $3`,
      [nomes, nomes.length, limite]
    );
    return rows.map((r) => r.id);
  } catch (e) {
    if (schemaAusente(e)) return [];
    throw e;
  }
}

// Rede de segurança: tenta de novo as lojas conectadas que ficaram sem
// os modelos. Idempotente (prepararPadroes só cria o que falta).
async function prepararPendentes({ limite = 20 } = {}) {
  const ids = await empresasComPadroesFaltando(limite);
  const out = { lojas: ids.length, ok: 0, falhas: 0 };
  for (const id of ids) {
    const r = await prepararPadroesSeguro(id, { origem: 'rede-de-seguranca' });
    if (r.ok) out.ok++; else if (!r.pulado) out.falhas++;
  }
  return out;
}

// ── Aprovação (webhook / sync) ───────────────────────────────
// Motivo em português simples para a lojista: sem Meta, template ou aprovação.
const MOTIVOS = {
  TAG_CONTENT_MISMATCH: 'o texto ficou com cara de propaganda',
  INVALID_FORMAT: 'um campo roxo ficou no começo ou no fim do texto',
  ABUSIVE_CONTENT: 'o WhatsApp achou o texto ofensivo',
  SCAM: 'o WhatsApp achou o texto suspeito',
};
function frasePorMotivo(reason) {
  const k = String(reason || '').toUpperCase();
  return MOTIVOS[k] || 'o WhatsApp pediu um ajuste no texto';
}

// Chamado por waOutbox.applyTemplateStatus a cada mudança de status.
// Só faz algo para versões de texto da lojista (nome aura_<modelo>_v<N>).
async function onTemplateStatus(companyId, { name, status, reason = null }, { notificar = true } = {}) {
  const st = String(status || '').toUpperCase();
  if (!name || (st !== 'APPROVED' && st !== 'REJECTED')) return null;
  let linha = null;
  try {
    const { rows } = await db.query(
      `-- wa:modelos-decisao
       UPDATE wa_modelo_versoes
          SET estado = $3, motivo = $4, decidido_em = NOW()
        WHERE company_id = $1 AND template_name = $2 AND estado = 'PENDING'
        RETURNING id, modelo, versao`,
      [companyId, name, st, st === 'REJECTED' ? frasePorMotivo(reason) : null]
    );
    linha = rows[0] || null;
  } catch (e) {
    if (schemaAusente(e)) return null;
    throw e;
  }
  if (!linha) return null;
  if (notificar) await avisarNoSino(companyId, linha, st, reason);
  return { ...linha, estado: st };
}

// Nome da automática como a lojista vê na tela (sino: 'Sua mensagem do Aniversário...').
const NOME_DA_AUTOMATICA = Object.freeze({ aniversario: 'Aniversário', venda_mais: 'Venda+', crediario: 'Crediário' });

async function avisarNoSino(companyId, linha, st, reason) {
  const mod = modelosCatalogo.obter(linha.modelo);
  const titulo = mod ? mod.titulo : 'mensagem';
  const automaticaNome = (mod && NOME_DA_AUTOMATICA[mod.automatica]) || 'WhatsApp';
  const lojaEvents = require('../lojaEvents');
  if (st === 'APPROVED') {
    return lojaEvents.emitLojaEvent('loja_wa_modelo_aprovado',
      { company_id: companyId, modelo_titulo: titulo, automatica_nome: automaticaNome },
      { dedupeSuffix: linha.id });
  }
  return lojaEvents.emitLojaEvent('loja_wa_modelo_reprovado',
    { company_id: companyId, modelo_titulo: titulo, automatica_nome: automaticaNome, motivo: frasePorMotivo(reason) },
    { dedupeSuffix: linha.id });
}

module.exports = {
  ErroModelo, LIMITE_24H, LIMITE_30D,
  carregarVersoes, limiteDeEdicao, montarEstado, listar, obter, resolverParaEnvio,
  montarTemplateMeta, enviarTextoNovo, restaurarPadrao, prepararPadroes, padroesForaDaRegra, padroesQueAMetaAceita,
  prepararPadroesSeguro, empresasComPadroesFaltando, prepararPendentes,
  onTemplateStatus, frasePorMotivo,
};
