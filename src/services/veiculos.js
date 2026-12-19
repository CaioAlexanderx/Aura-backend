// ============================================================
// AURA. — Garagem do cliente (Mecanica e Autopecas fase 1, migration 521)
//
// Regras puras (placa, RENAVAM, chassi, corpo da requisicao) e o acesso ao
// banco das rotas routes/veiculos.js e GET /me/veiculos.
//
// O veiculo e do cliente, e o cliente e do dono (utils/ownerScope.js): as
// lojas do mesmo dono veem e editam. company_id do veiculo = loja do
// cadastro do cliente.
//
// DADO PESSOAL: placa, RENAVAM e chassi nunca vao para log, mensagem de erro
// 500, corpo de 409 (alem do nome do cliente do mesmo dono) ou evento de
// uso. RENAVAM e chassi so saem em GET /:vid (a tela da oficina); a lista,
// o /me/veiculos e o resto do sistema leem COLUNAS_DA_LINHA, que nao os tem.
// ============================================================
'use strict';

// Montadoras e modelos: as regras da fase 2 (services/aplicacoes.js), as
// mesmas da ficha da peca. Nada de copia aqui.
const aplicacoes = require('./aplicacoes');
const { companyGroupWhere } = require('../utils/companyGroup');
const { allows, parsePermissions } = require('../routes/myPermissions');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Nome de montadora ou modelo: espaco unico, 1 a 60 letras (CHECK da 523).
const NOME_MAX = 60;
const nomeLimpo = (nome) => String(nome == null ? '' : nome).replace(/\s+/g, ' ').trim();
const nomeValido = (nome) => { const n = nomeLimpo(nome); return n.length >= 1 && n.length <= NOME_MAX; };

const TIPOS = ['carro', 'moto', 'utilitario', 'caminhao', 'outro'];
const COMBUSTIVEIS = ['flex', 'gasolina', 'etanol', 'diesel', 'gnv', 'eletrico', 'hibrido', 'outro'];
const KM_MAX = 9999999;

const MSG = {
  PARAMETRO_INVALIDO: 'Filtro de cliente inválido: mande um cliente só.',
  PLACA_INVALIDA: 'Confira a placa: use 3 letras e 4 números ou o modelo Mercosul (ABC1D23).',
  RENAVAM_INVALIDO: 'Confira o RENAVAM: os números não fecham.',
  CHASSI_INVALIDO: 'O chassi tem 17 letras e números, sem I, O e Q.',
  ANO_INVALIDO: 'O ano do modelo é o de fabricação ou o seguinte.',
  ANO_FORA: 'Confira o ano: use os 4 números (ex.: 2019).',
  TIPO_INVALIDO: 'Escolha o tipo do veículo: carro, moto, utilitário, caminhão ou outro.',
  COMBUSTIVEL_INVALIDO: 'Escolha o combustível da lista.',
  KM_INVALIDO: 'Confira o km: só números, sem pontos.',
  TEXTO_LONGO: (campo, max) => `${campo} passou de ${max} caracteres.`,
  IDENTIFICACAO: 'Informe a placa ou o modelo do veículo.',
  MONTADORA_NAO_ENCONTRADA: 'Montadora não encontrada. Escolha da lista ou digite o nome.',
  MODELO_NAO_ENCONTRADO: 'Modelo não encontrado. Escolha da lista ou digite o nome.',
  MODELO_SEM_MONTADORA: 'Escolha a montadora antes do modelo.',
  MODELO_DE_OUTRA_MONTADORA: 'Este modelo é de outra montadora.',
  PLACA_JA_CADASTRADA: (cliente) => `Esta placa já está na garagem de ${cliente}.`,
  CLIENTE_NAO_ENCONTRADO: 'Cliente não encontrado.',
  VEICULO_NAO_ENCONTRADO: 'Veículo não encontrado.',
  MESMO_CLIENTE: 'O veículo já é deste cliente.',
  SEM_PERMISSAO_TRANSFERIR: 'Seu acesso não permite mudar o dono do veículo. Peça a quem cuida dos clientes.',
  ERRO: 'Não foi possível salvar agora. Tente de novo.',
  ERRO_LEITURA: 'Não foi possível carregar os veículos agora. Tente de novo.',
};

class ErroVeiculo extends Error {
  constructor(status, code, error, extra) {
    super(code);
    this.status = status;
    this.body = { error, code, ...(extra || {}) };
  }
}

// ─── placa, RENAVAM, chassi ─────────────────────────────────

const PLACA = /^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/;

/** "abc-1d23" -> "ABC1D23". null se vazia ou fora dos dois padroes. */
function normalizarPlaca(txt) {
  const s = String(txt == null ? '' : txt).toUpperCase().replace(/[\s\-.]/g, '');
  return PLACA.test(s) ? s : null;
}

/** Forma Mercosul: ABC1234 e ABC1C34 sao a mesma placa (5o digito d -> 'ABCDEFGHIJ'[d]). */
function placaChave(placa) {
  const s = String(placa || '').toUpperCase();
  if (s.length < 5) return s;
  const c = s[4];
  return /[0-9]/.test(c) ? s.slice(0, 4) + 'ABCDEFGHIJ'[Number(c)] + s.slice(5) : s;
}

/** O que sai fora da tela da oficina: "…9K88". */
function finalDaPlaca(placa) {
  const s = String(placa || '');
  return s ? `…${s.slice(-4)}` : '';
}

/** RENAVAM com 9 ou 11 digitos (9 ganha dois zeros). Devolve 11 digitos ou null. */
function validarRenavam(txt) {
  let s = String(txt == null ? '' : txt).replace(/[\s.\-]/g, '');
  if (!/^\d+$/.test(s)) return null;
  if (s.length === 9) s = `00${s}`;
  if (s.length !== 11) return null;
  const pesos = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3];
  const base = s.slice(0, 10).split('').reverse();
  const soma = base.reduce((t, d, i) => t + Number(d) * pesos[i], 0);
  let dv = (soma * 10) % 11;
  if (dv === 10) dv = 0;
  return dv === Number(s[10]) ? s : null;
}

/** 17 letras e numeros, sem I, O e Q. Devolve maiusculo ou null. */
function validarChassi(txt) {
  const s = String(txt == null ? '' : txt).toUpperCase().replace(/\s/g, '');
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(s) ? s : null;
}

// ─── corpo da requisicao ────────────────────────────────────

const vazio = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const tem = (body, k) => Object.prototype.hasOwnProperty.call(body, k);

function textoOpcional(body, k, rotulo, max, out) {
  if (!tem(body, k)) return;
  if (vazio(body[k])) { out[k] = null; return; }
  const t = String(body[k]).replace(/\u0000/g, '').trim();
  if (t.length > max) throw new ErroVeiculo(400, 'TEXTO_LONGO', MSG.TEXTO_LONGO(rotulo, max), { campo: k });
  out[k] = t;
}

function anoOpcional(body, k, out) {
  if (!tem(body, k)) return;
  if (vazio(body[k])) { out[k] = null; return; }
  const n = Number(body[k]);
  if (!Number.isInteger(n) || n < 1900 || n > 2100) throw new ErroVeiculo(400, 'ANO_INVALIDO', MSG.ANO_FORA, { campo: k });
  out[k] = n;
}

/**
 * Le o corpo de POST/PATCH. Chave ausente = nao mexe (PATCH). Devolve
 * { campos, montadora: {id?, nome?} | undefined, modelo: {id?, nome?} | undefined }.
 * Erros: ErroVeiculo 400, com o texto da tela e SEM o valor recebido.
 */
function lerCorpo(body) {
  const b = body && typeof body === 'object' ? body : {};
  const campos = {};

  if (tem(b, 'tipo')) {
    const t = vazio(b.tipo) ? 'carro' : String(b.tipo).trim().toLowerCase();
    if (!TIPOS.includes(t)) throw new ErroVeiculo(400, 'TIPO_INVALIDO', MSG.TIPO_INVALIDO, { campo: 'tipo' });
    campos.tipo = t;
  }
  if (tem(b, 'placa')) {
    if (vazio(b.placa)) { campos.placa = null; campos.placa_chave = null; } else {
      const p = normalizarPlaca(b.placa);
      if (!p) throw new ErroVeiculo(400, 'PLACA_INVALIDA', MSG.PLACA_INVALIDA, { campo: 'placa' });
      campos.placa = p;
      campos.placa_chave = placaChave(p);
    }
  }
  if (tem(b, 'renavam')) {
    if (vazio(b.renavam)) campos.renavam = null; else {
      const r = validarRenavam(b.renavam);
      if (!r) throw new ErroVeiculo(400, 'RENAVAM_INVALIDO', MSG.RENAVAM_INVALIDO, { campo: 'renavam' });
      campos.renavam = r;
    }
  }
  if (tem(b, 'chassi')) {
    if (vazio(b.chassi)) campos.chassi = null; else {
      const c = validarChassi(b.chassi);
      if (!c) throw new ErroVeiculo(400, 'CHASSI_INVALIDO', MSG.CHASSI_INVALIDO, { campo: 'chassi' });
      campos.chassi = c;
    }
  }
  anoOpcional(b, 'ano_fabricacao', campos);
  anoOpcional(b, 'ano_modelo', campos);
  if (tem(b, 'combustivel')) {
    if (vazio(b.combustivel)) campos.combustivel = null; else {
      const c = String(b.combustivel).trim().toLowerCase();
      if (!COMBUSTIVEIS.includes(c)) throw new ErroVeiculo(400, 'COMBUSTIVEL_INVALIDO', MSG.COMBUSTIVEL_INVALIDO, { campo: 'combustivel' });
      campos.combustivel = c;
    }
  }
  if (tem(b, 'km_atual')) {
    if (vazio(b.km_atual)) campos.km_atual = null; else {
      const n = Number(b.km_atual);
      if (!Number.isInteger(n) || n < 0 || n > KM_MAX) throw new ErroVeiculo(400, 'KM_INVALIDO', MSG.KM_INVALIDO, { campo: 'km_atual' });
      campos.km_atual = n;
    }
  }
  textoOpcional(b, 'versao', 'A versão', 60, campos);
  textoOpcional(b, 'motor', 'O motor', 40, campos);
  textoOpcional(b, 'observacoes', 'As observações', 500, campos);

  let montadora;
  const montadoras = { NOME_MAX, nomeValido, nomeLimpo };
  if (tem(b, 'montadora_id') && !vazio(b.montadora_id)) montadora = { id: String(b.montadora_id) };
  else if (tem(b, 'montadora_nome') && !vazio(b.montadora_nome)) {
    if (!montadoras.nomeValido(b.montadora_nome)) throw new ErroVeiculo(400, 'TEXTO_LONGO', MSG.TEXTO_LONGO('A montadora', montadoras.NOME_MAX), { campo: 'montadora_nome' });
    montadora = { nome: montadoras.nomeLimpo(b.montadora_nome) };
  } else if (tem(b, 'montadora_id') || tem(b, 'montadora_nome')) montadora = null;

  let modelo;
  if (tem(b, 'modelo_id') && !vazio(b.modelo_id)) modelo = { id: String(b.modelo_id) };
  else if (tem(b, 'modelo_nome') && !vazio(b.modelo_nome)) {
    if (!montadoras.nomeValido(b.modelo_nome)) throw new ErroVeiculo(400, 'TEXTO_LONGO', MSG.TEXTO_LONGO('O modelo', montadoras.NOME_MAX), { campo: 'modelo_nome' });
    modelo = { nome: montadoras.nomeLimpo(b.modelo_nome) };
  } else if (tem(b, 'modelo_id') || tem(b, 'modelo_nome')) modelo = null;

  return { campos, montadora, modelo };
}

/** Regras que cruzam campos, sobre o veiculo ja montado (gravado + corpo). */
function conferirVeiculo(v) {
  if (v.ano_modelo != null && v.ano_fabricacao != null
      && !(v.ano_modelo === v.ano_fabricacao || v.ano_modelo === v.ano_fabricacao + 1)) {
    throw new ErroVeiculo(400, 'ANO_INVALIDO', MSG.ANO_INVALIDO, { campo: 'ano_modelo' });
  }
  if (!v.placa && !v.modelo_id) throw new ErroVeiculo(400, 'IDENTIFICACAO', MSG.IDENTIFICACAO);
}

// ─── banco ──────────────────────────────────────────────────

// Lojas do mesmo dono (regra de utils/ownerScope), numa subconsulta. $1 = loja pedida.
const LOJAS_DO_DONO = `(SELECT id FROM companies
                         WHERE owner_id = (SELECT owner_id FROM companies WHERE id = $1)
                           AND is_active = true
                        UNION SELECT $1::uuid)`;

// A linha de lista: SEM renavam e chassi. Toda leitura fora da ficha usa esta.
const COLUNAS_DA_LINHA = `v.id, v.customer_id, cu.name AS cliente, v.company_id, v.tipo, v.placa,
       v.montadora_id, mt.nome AS montadora, v.modelo_id, mo.nome AS modelo, v.versao,
       v.ano_fabricacao, v.ano_modelo, v.motor, v.combustivel, v.km_atual, v.atualizado_em`;
const JUNTAS = `JOIN customers cu ON cu.id = v.customer_id
       LEFT JOIN montadoras mt ON mt.id = v.montadora_id
       LEFT JOIN veiculo_modelos mo ON mo.id = v.modelo_id`;

/** O cliente, se for de uma loja do mesmo dono. */
async function clienteDoDono(db, companyId, customerId) {
  if (!UUID.test(String(customerId || ''))) return null;
  const { rows } = await db.query(
    `SELECT id, company_id, name FROM customers WHERE id = $2 AND company_id IN ${LOJAS_DO_DONO}`,
    [companyId, customerId]
  );
  return rows[0] || null;
}

/** O veiculo inteiro (com renavam e chassi), se for de uma loja do dono. */
async function veiculoDoDono(db, companyId, vid, { arquivados = false } = {}) {
  if (!UUID.test(String(vid || ''))) return null;
  const { rows } = await db.query(
    `SELECT ${COLUNAS_DA_LINHA}, v.renavam, v.chassi, v.observacoes, v.arquivado_em, v.criado_em
       FROM veiculos v ${JUNTAS}
      WHERE v.id = $2 AND v.company_id IN ${LOJAS_DO_DONO}
        ${arquivados ? '' : 'AND v.arquivado_em IS NULL'}`,
    [companyId, vid]
  );
  return rows[0] || null;
}

/** Modelo visivel pelo id (grupo). null se nao existe ou e de fora. */
async function modeloPorId(db, companyId, id) {
  if (!UUID.test(String(id || ''))) return null;
  const { rows } = await db.query(
    `SELECT id, nome, montadora_id FROM veiculo_modelos WHERE id = $2 AND ${companyGroupWhere('$1')}`,
    [companyId, id]
  );
  return rows[0] || null;
}

/**
 * Montadora e modelo do corpo -> ids. Texto acha ou cria (so na escrita).
 * `atual` = veiculo gravado (PATCH), para o modelo sem montadora no corpo.
 */
async function resolverMontadoraEModelo(db, companyId, { montadora, modelo }, atual) {
  const out = {};
  if (montadora === null) { out.montadora_id = null; if (modelo === undefined) out.modelo_id = null; }
  else if (montadora && montadora.id) {
    const visiveis = UUID.test(montadora.id) ? await aplicacoes.montadorasVisiveis(db, companyId, [montadora.id]) : new Set();
    if (!visiveis.has(montadora.id)) throw new ErroVeiculo(400, 'MONTADORA_NAO_ENCONTRADA', MSG.MONTADORA_NAO_ENCONTRADA);
    out.montadora_id = montadora.id;
  } else if (montadora && montadora.nome) {
    // Acha pela chave ou apelido ("vw" = Volkswagen) ou cria na loja.
    out.montadora_id = (await aplicacoes.criarMontadora(db, companyId, montadora.nome)).montadora.id;
  }

  const montadoraId = out.montadora_id !== undefined ? out.montadora_id : (atual ? atual.montadora_id : null);
  if (modelo === null) out.modelo_id = null;
  else if (modelo && modelo.id) {
    const mo = await modeloPorId(db, companyId, modelo.id);
    if (!mo) throw new ErroVeiculo(400, 'MODELO_NAO_ENCONTRADO', MSG.MODELO_NAO_ENCONTRADO);
    if (montadoraId && mo.montadora_id !== montadoraId) {
      throw new ErroVeiculo(400, 'MODELO_DE_OUTRA_MONTADORA', MSG.MODELO_DE_OUTRA_MONTADORA);
    }
    out.modelo_id = mo.id;
    if (!montadoraId) out.montadora_id = mo.montadora_id;
  } else if (modelo && modelo.nome) {
    if (!montadoraId) throw new ErroVeiculo(400, 'MODELO_SEM_MONTADORA', MSG.MODELO_SEM_MONTADORA);
    const chave = aplicacoes.chaveDoNome(modelo.nome);
    const achados = await aplicacoes.resolverModelos(db, companyId, [{ montadora_id: montadoraId, chave, nome: modelo.nome }]);
    out.modelo_id = achados.get(`${montadoraId}|${chave}`).id;
  } else if (out.montadora_id !== undefined && atual && atual.modelo_id && out.montadora_id !== atual.montadora_id) {
    // Trocou a montadora e nao mandou modelo: o modelo antigo nao serve mais.
    out.modelo_id = null;
  }
  return out;
}

/**
 * Placa ja usada por outro veiculo ativo das lojas do dono -> 409 com o
 * nome do cliente (do mesmo dono) e o id do veiculo. Nunca a placa.
 */
async function conferirPlacaLivre(db, companyId, chave, exceptId) {
  if (!chave) return;
  const { rows } = await db.query(
    `SELECT v.id, cu.name AS cliente
       FROM veiculos v JOIN customers cu ON cu.id = v.customer_id
      WHERE v.placa_chave = $2 AND v.arquivado_em IS NULL
        AND v.company_id IN ${LOJAS_DO_DONO}
        AND ($3::uuid IS NULL OR v.id <> $3::uuid)
      LIMIT 1`,
    [companyId, chave, exceptId || null]
  );
  if (rows[0]) throw erroPlacaRepetida(rows[0]);
}

function erroPlacaRepetida(r) {
  return new ErroVeiculo(409, 'PLACA_JA_CADASTRADA', MSG.PLACA_JA_CADASTRADA(r.cliente), {
    veiculo: { id: r.id, cliente: r.cliente },
  });
}

/** 23505 no indice da placa (corrida entre duas gravacoes): mesmo 409. */
async function traduzirUnica(db, companyId, err, chave, exceptId) {
  if (err && err.code === '23505' && String(err.constraint || '').includes('placa')) {
    await conferirPlacaLivre(db, companyId, chave, exceptId);
  }
  if (err && err.code === '23514' && err.constraint === 'chk_veiculos_anos') {
    throw new ErroVeiculo(400, 'ANO_INVALIDO', MSG.ANO_INVALIDO, { campo: 'ano_modelo' });
  }
  throw err;
}

function linhaPublica(r) {
  return {
    id: r.id,
    customer_id: r.customer_id,
    cliente: r.cliente,
    company_id: r.company_id,
    tipo: r.tipo,
    placa: r.placa,
    montadora_id: r.montadora_id,
    montadora: r.montadora,
    modelo_id: r.modelo_id,
    modelo: r.modelo,
    versao: r.versao,
    ano_fabricacao: r.ano_fabricacao,
    ano_modelo: r.ano_modelo,
    motor: r.motor,
    combustivel: r.combustivel,
    km_atual: r.km_atual,
  };
}

const escaparLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Lista (GET / e /me/veiculos). `lojasSql` = fragmento com as lojas; os
 * parametros comecam em $1 (lojas). Linha sem RENAVAM e chassi.
 */
async function listar(db, { lojasSql, lojasParams, q, customerId, limit, semVoltarMeses }) {
  const params = [...lojasParams];
  const where = [`v.company_id IN ${lojasSql}`, 'v.arquivado_em IS NULL'];
  if (customerId) {
    // ?customer_id[]=x chega como lista: o String() passaria no UUID e o
    // Postgres daria 22P02 (500). E erro de quem chama: 400.
    if (typeof customerId !== 'string') throw new ErroVeiculo(400, 'PARAMETRO_INVALIDO', MSG.PARAMETRO_INVALIDO);
    if (!UUID.test(customerId)) return [];
    params.push(customerId);
    where.push(`v.customer_id = $${params.length}`);
  }
  // Cada palavra tem de casar com a placa (nas duas formas), o modelo, a
  // montadora ou o nome do cliente: "volks gol" acha o Gol da Volkswagen.
  const palavras = String(q || '').trim().split(/\s+/).filter(Boolean).slice(0, 5);
  for (const palavra of palavras) {
    const alnum = palavra.toUpperCase().replace(/[^A-Z0-9]/g, '');
    params.push(`%${escaparLike(aplicacoes.chaveDoNome(palavra))}%`);
    const pChave = params.length;
    params.push(`%${escaparLike(palavra)}%`);
    const ors = [`mo.chave LIKE $${pChave}`, `mt.chave LIKE $${pChave}`, `cu.name ILIKE $${params.length}`];
    if (alnum.length >= 2) {
      params.push(`%${placaChave(alnum)}%`, `%${alnum}%`);
      ors.push(`v.placa_chave LIKE $${params.length - 1}`, `v.placa LIKE $${params.length}`);
    }
    where.push(`(${ors.join(' OR ')})`);
  }
  // 522: "Sem voltar ha mais de N meses" = ja veio (ordem nao cancelada) e a
  // ultima visita e anterior ao corte.
  const meses = parseInt(semVoltarMeses, 10);
  if (Number.isInteger(meses) && meses > 0) {
    params.push(Math.min(meses, 120));
    where.push(`h.visitas > 0 AND h.ultima_visita < now() - make_interval(months => $${params.length}::int)`);
  }
  const lim = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 500);
  params.push(lim);
  const { rows } = await db.query(
    `SELECT ${COLUNAS_DA_LINHA}, h.ultima_visita, h.visitas
       FROM veiculos v ${JUNTAS}
       LEFT JOIN LATERAL (
         SELECT max(so.created_at) AS ultima_visita, count(*)::int AS visitas
           FROM service_orders so
          WHERE so.vehicle_id = v.id AND so.status <> 'cancelada'
       ) h ON true
      WHERE ${where.join(' AND ')}
      ORDER BY v.atualizado_em DESC, v.id
      LIMIT $${params.length}`,
    params
  );
  return rows.map((r) => ({ ...linhaPublica(r), ultima_visita: r.ultima_visita || null, visitas: r.visitas || 0 }));
}

// Lojas do dono a que o usuario tem acesso ($1 = loja pedida, $2 = usuario,
// $3 = equipe da Aura). O historico mostra as ordens dessas lojas.
const LOJAS_ACESSIVEIS = `(SELECT c.id FROM companies c
                             LEFT JOIN company_members cm
                               ON cm.company_id = c.id AND cm.user_id = $2
                              AND cm.status = 'active' AND cm.is_active = true
                            WHERE c.id IN ${LOJAS_DO_DONO}
                              AND ($3::boolean OR c.owner_id = $2 OR cm.user_id IS NOT NULL)
                           UNION SELECT $1::uuid)`;

/** Garantia do servico: entrega + dias de garantia. */
function garantiaAte(entregueEm, dias) {
  const d = Number(dias);
  if (!entregueEm || !(d > 0)) return null;
  return new Date(new Date(entregueEm).getTime() + d * 86400000).toISOString();
}

/**
 * Historico do carro: ordens kind='veiculo' nas lojas do dono que o usuario
 * acessa, mais recentes primeiro. "Dono na epoca" so quando a ordem e de
 * outro cliente (o carro foi vendido). Uma consulta.
 */
async function historico(db, { companyId, vid, customerIdAtual, userId, isStaff }) {
  const { rows } = await db.query(
    `SELECT so.id, so.os_number, so.company_id, COALESCE(co.trade_name, co.legal_name) AS loja,
            so.created_at, so.delivered_at, so.status, so.etapa_veiculo, so.km_entrada,
            e.name AS tecnico, so.reported_issue, so.diagnosis, so.estimated_amount,
            so.warranty_days, so.customer_id, cu.name AS cliente,
            (SELECT json_agg(json_build_object('titulo', j.titulo, 'mecanico', me.name) ORDER BY j.sort_order, j.created_at)
               FROM service_order_jobs j LEFT JOIN employees me ON me.id = j.mechanic_id
              WHERE j.service_order_id = so.id) AS servicos,
            (SELECT json_agg(json_build_object('kind', i.kind, 'descricao', i.description, 'terceiro', i.terceiro)
                             ORDER BY i.sort_order, i.created_at)
               FROM service_order_items i
              WHERE i.service_order_id = so.id AND i.kind <> 'servico') AS linhas
       FROM service_orders so
       JOIN companies co ON co.id = so.company_id
       LEFT JOIN employees e ON e.id = so.technician_id
       LEFT JOIN customers cu ON cu.id = so.customer_id
      WHERE so.vehicle_id = $4 AND so.kind = 'veiculo'
        AND so.company_id IN ${LOJAS_ACESSIVEIS}
      ORDER BY so.created_at DESC`,
    [companyId, userId || null, isStaff === true, vid]
  );
  const lojas = new Set(rows.map((r) => r.company_id));
  const itens = rows.map((r) => {
    const linhas = r.linhas || [];
    return {
      id: r.id,
      os_number: r.os_number,
      loja: lojas.size > 1 ? r.loja : null,
      criado_em: r.created_at,
      entregue_em: r.delivered_at,
      status: r.status,
      etapa_veiculo: r.etapa_veiculo,
      km_entrada: r.km_entrada,
      tecnico: r.tecnico,
      reported_issue: r.reported_issue,
      diagnosis: r.diagnosis,
      servicos: r.servicos || [],
      pecas: linhas.filter((l) => l.kind === 'peca').map((l) => l.descricao),
      pecas_do_cliente: linhas.filter((l) => l.kind === 'peca_do_cliente').map((l) => l.descricao),
      feito_fora: linhas.filter((l) => l.kind === 'feito_fora').map((l) => ({ descricao: l.descricao, terceiro: l.terceiro })),
      total: Number(r.estimated_amount) || 0,
      garantia_ate: garantiaAte(r.delivered_at, r.warranty_days),
      dono_na_epoca: String(r.customer_id) !== String(customerIdAtual) ? { id: r.customer_id, nome: r.cliente } : null,
    };
  });
  const validas = itens.filter((o) => o.status !== 'cancelada');
  const primeira = validas.length ? validas[validas.length - 1] : null;
  return {
    historico: itens,
    resumo: {
      visitas: validas.length,
      total: Math.round(validas.filter((o) => o.status === 'entregue').reduce((t, o) => t + o.total, 0) * 100) / 100,
      primeira_visita: primeira ? { em: primeira.criado_em, km: primeira.km_entrada } : null,
    },
  };
}

/** Cria o veiculo para o cliente (do dono). */
async function criar(db, { companyId, userId, body }) {
  const lido = lerCorpo(body);
  const cliente = await clienteDoDono(db, companyId, body && body.customer_id);
  if (!cliente) throw new ErroVeiculo(404, 'CLIENTE_NAO_ENCONTRADO', MSG.CLIENTE_NAO_ENCONTRADO);
  const campos = { tipo: 'carro', ...lido.campos };
  // Valida tudo o que da para validar ANTES de criar montadora ou modelo.
  conferirVeiculo({ ...campos, modelo_id: lido.modelo ? 'x' : null });
  await conferirPlacaLivre(db, companyId, campos.placa_chave, null);
  Object.assign(campos, await resolverMontadoraEModelo(db, companyId, lido, null));
  conferirVeiculo(campos);

  const cols = Object.keys(campos);
  const vals = cols.map((c) => campos[c]);
  try {
    const { rows } = await db.query(
      `INSERT INTO veiculos (company_id, customer_id, criado_por, ${cols.join(', ')})
       VALUES ($1, $2, $3, ${cols.map((_, i) => `$${i + 4}`).join(', ')})
       RETURNING id`,
      [cliente.company_id, cliente.id, userId || null, ...vals]
    );
    return rows[0].id;
  } catch (err) {
    return traduzirUnica(db, companyId, err, campos.placa_chave, null);
  }
}

/** Edita (chave ausente = mantem). */
async function editar(db, { companyId, vid, body }) {
  const atual = await veiculoDoDono(db, companyId, vid);
  if (!atual) throw new ErroVeiculo(404, 'VEICULO_NAO_ENCONTRADO', MSG.VEICULO_NAO_ENCONTRADO);
  const lido = lerCorpo(body);
  const campos = { ...lido.campos };
  const antes = { ...atual, ...campos };
  conferirVeiculo({ ...antes, modelo_id: lido.modelo ? 'x' : (lido.modelo === null ? null : atual.modelo_id) });
  if (campos.placa_chave) await conferirPlacaLivre(db, companyId, campos.placa_chave, atual.id);
  Object.assign(campos, await resolverMontadoraEModelo(db, companyId, lido, atual));
  conferirVeiculo({ ...atual, ...campos });

  const cols = Object.keys(campos);
  if (!cols.length) return atual.id;
  try {
    await db.query(
      `UPDATE veiculos SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, atualizado_em = now()
        WHERE id = $1`,
      [atual.id, ...cols.map((c) => campos[c])]
    );
  } catch (err) {
    await traduzirUnica(db, companyId, err, campos.placa_chave, atual.id);
  }
  return atual.id;
}

/**
 * Quem pode mudar o dono do veiculo: quem pode editar clientes. Dono,
 * admin da loja e equipe da Aura sempre; membro com permissions nulas
 * (sem restricao) ou com a chave `clientes` (a mesma de PERM_TO_MODULES no
 * app e de myPermissions.allows). Lido do banco, nunca do JWT.
 */
async function podeEditarClientes(db, { companyId, user, companyRole }) {
  if (!user) return false;
  if (user.role === 'admin' || companyRole === 'owner' || companyRole === 'admin') return true;
  const { rows } = await db.query(
    `SELECT (c.owner_id = $2) AS is_owner, cm.role_label, cm.permissions
       FROM companies c
       LEFT JOIN company_members cm
         ON cm.company_id = c.id AND cm.user_id = $2
        AND cm.status = 'active' AND cm.is_active = true
      WHERE c.id = $1`,
    [companyId, user.id]
  );
  const r = rows[0];
  if (!r) return false;
  if (r.is_owner === true || r.role_label === 'owner' || r.role_label === 'admin') return true;
  if (!r.role_label) return false; // nao e membro ativo
  return allows(parsePermissions(r.permissions), 'clientes');
}

/**
 * O carro foi vendido: passa para outro cliente do dono. O historico fica
 * com o carro; a troca fica em veiculo_transferencias (quem, quando, de
 * quem para quem). Um comando so (atomico): UPDATE + INSERT numa CTE.
 */
async function transferir(db, { companyId, vid, paraCustomerId, userId }) {
  const atual = await veiculoDoDono(db, companyId, vid);
  if (!atual) throw new ErroVeiculo(404, 'VEICULO_NAO_ENCONTRADO', MSG.VEICULO_NAO_ENCONTRADO);
  const para = await clienteDoDono(db, companyId, paraCustomerId);
  if (!para) throw new ErroVeiculo(404, 'CLIENTE_NAO_ENCONTRADO', MSG.CLIENTE_NAO_ENCONTRADO);
  if (para.id === atual.customer_id) throw new ErroVeiculo(400, 'MESMO_CLIENTE', MSG.MESMO_CLIENTE);
  try {
    const { rows } = await db.query(
      `WITH mudou AS (
         UPDATE veiculos SET customer_id = $3, company_id = $4, atualizado_em = now()
          WHERE id = $1 AND customer_id = $2 AND arquivado_em IS NULL
          RETURNING id
       ), registro AS (
         INSERT INTO veiculo_transferencias (veiculo_id, company_id, de_customer_id, para_customer_id, feita_por)
         SELECT id, $5, $2, $3, $6 FROM mudou
         RETURNING id, criado_em
       )
       SELECT id, criado_em FROM registro`,
      [atual.id, atual.customer_id, para.id, para.company_id, companyId, userId || null]
    );
    if (!rows[0]) throw new ErroVeiculo(409, 'VEICULO_MUDOU', 'O veículo mudou enquanto você editava. Abra a ficha de novo.');
    return { transferencia_id: rows[0].id, de_customer_id: atual.customer_id, para_customer_id: para.id };
  } catch (err) {
    if (err instanceof ErroVeiculo) throw err;
    return traduzirUnica(db, companyId, err, atual.placa ? placaChave(atual.placa) : null, atual.id);
  }
}

/** "Excluir": arquiva. As ordens continuam apontando. */
async function arquivar(db, { companyId, vid }) {
  const atual = await veiculoDoDono(db, companyId, vid);
  if (!atual) throw new ErroVeiculo(404, 'VEICULO_NAO_ENCONTRADO', MSG.VEICULO_NAO_ENCONTRADO);
  await db.query('UPDATE veiculos SET arquivado_em = now(), atualizado_em = now() WHERE id = $1', [atual.id]);
  return atual.id;
}

/**
 * Ficha do veiculo (a tela da oficina): o veiculo com RENAVAM e chassi, o
 * cliente, a garagem dele, os donos anteriores e o historico de ordens
 * (522) nas lojas do dono que o usuario acessa.
 */
async function ficha(db, { companyId, vid, userId, isStaff }) {
  const v = await veiculoDoDono(db, companyId, vid);
  if (!v) return null;
  const [{ rows: cli }, { rows: garagem }, { rows: donos }] = await Promise.all([
    db.query('SELECT id, name, phone, created_at FROM customers WHERE id = $1', [v.customer_id]),
    db.query(
      `SELECT ${COLUNAS_DA_LINHA} FROM veiculos v ${JUNTAS}
        WHERE v.customer_id = $1 AND v.id <> $2 AND v.arquivado_em IS NULL
        ORDER BY v.criado_em`,
      [v.customer_id, v.id]
    ),
    db.query(
      `SELECT t.id, t.criado_em, t.de_customer_id, de.name AS de_cliente,
              t.para_customer_id, para.name AS para_cliente, u.full_name AS feita_por
         FROM veiculo_transferencias t
         LEFT JOIN customers de ON de.id = t.de_customer_id
         LEFT JOIN customers para ON para.id = t.para_customer_id
         LEFT JOIN users u ON u.id = t.feita_por
        WHERE t.veiculo_id = $1
        ORDER BY t.criado_em DESC`,
      [v.id]
    ),
  ]);
  const c = cli[0] || {};
  return {
    veiculo: {
      ...linhaPublica(v),
      renavam: v.renavam,
      chassi: v.chassi,
      observacoes: v.observacoes,
      criado_em: v.criado_em,
    },
    cliente: { id: c.id, nome: c.name, telefone: c.phone || null, desde: c.created_at || null },
    garagem: garagem.map(linhaPublica),
    ...(await historico(db, { companyId, vid: v.id, customerIdAtual: v.customer_id, userId, isStaff })),
    transferencias: donos.map((t) => ({
      id: t.id,
      em: t.criado_em,
      de: t.de_customer_id ? { id: t.de_customer_id, nome: t.de_cliente } : null,
      para: t.para_customer_id ? { id: t.para_customer_id, nome: t.para_cliente } : null,
      feita_por: t.feita_por || null,
    })),
  };
}

module.exports = {
  nomeLimpo,
  nomeValido,
  TIPOS,
  COMBUSTIVEIS,
  MSG,
  ErroVeiculo,
  LOJAS_DO_DONO,
  COLUNAS_DA_LINHA,
  JUNTAS,
  normalizarPlaca,
  placaChave,
  finalDaPlaca,
  validarRenavam,
  validarChassi,
  lerCorpo,
  conferirVeiculo,
  linhaPublica,
  clienteDoDono,
  veiculoDoDono,
  listar,
  historico,
  garantiaAte,
  criar,
  editar,
  podeEditarClientes,
  transferir,
  arquivar,
  ficha,
};
