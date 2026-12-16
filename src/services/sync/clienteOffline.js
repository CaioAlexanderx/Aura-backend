// ============================================================
// AURA. — Cliente criada offline: operação cliente.criar do /sync/push
// (ap-13a, migration 509)
//
// Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 3 (cliente.criar).
//
// O aparelho cria a cliente sem internet com um id próprio
// (customer_local_id) e as vendas dela levam esse id. Aqui o servidor:
//   1. cria a cliente, com id = customer_local_id (o aparelho nem precisa
//      trocar o id), ou JUNTA com uma que já existe (abaixo);
//   2. grava o mapa id local -> customers.id (sync_clientes_locais), que a
//      venda com customer_local_id usa (vendaOffline.clienteDoIdLocal);
//   3. liga à cliente as vendas que chegaram ANTES dela (pendência
//      CLIENTE_LOCAL_DESCONHECIDO) e marca a pendência como resolvida;
//   4. grava sync_ops na MESMA transação: reenvio (mesmo op_id) responde
//      "repetida" com o mesmo server_id, sem criar de novo.
//
// QUANDO JUNTA (regra conservadora: na dúvida, cria e avisa)
//   Procura entre as clientes ativas e não juntadas da empresa e das outras
//   empresas ativas do MESMO DONO (clientes são do dono: utils/ownerScope.js
//   e utils/customerScope.js, a mesma regra da venda com customer_id).
//   a. Mesmo CPF/CNPJ (só dígitos, válido): junta. É documento: é a pessoa.
//   b. Sem CPF/CNPJ igual: mesmo telefone (phone_e164) ou mesmo e-mail, E
//      - nenhum documento em conflito (as duas com CPF/CNPJ, diferentes,
//        são pessoas diferentes), E
//      - nomes compatíveis: o primeiro nome igual, sem acento e sem caixa
//        ("Maria" e "Maria Souza" sim; "Maria" e "Joana", que dividem o
//        telefone da casa, não).
//      Junta. Telefone/e-mail igual SEM as duas condições: cria cadastro
//      novo, com pendência CLIENTE_PARECIDO para a lojista conferir (e
//      mesclar no CRM, se for a mesma pessoa).
//   c. Vários candidatos com o mesmo documento: primeiro os da própria loja,
//      depois o de mais compras, depois o mais antigo.
//   d. Mais de uma compatível em (b) (duas "Maria" no mesmo telefone): só
//      junta se UMA tem o nome inteiro igual; senão cria + CLIENTE_PARECIDO.
//   Juntou e algum dado é diferente (nome, telefone, e-mail, nascimento, ou
//   CPF que a do servidor não tem): pendência CLIENTE_JUNTADO com as
//   diferenças. O cadastro do servidor NÃO é sobrescrito; só campo vazio no
//   servidor (telefone, e-mail, nascimento) é completado com o do aparelho.
//   CPF nunca é completado por junção via telefone/e-mail (vira diferença).
//
// NUNCA RECUSA POR DADO (D5): CPF/CNPJ inválido, telefone com dígitos a mais,
// e-mail torto ou nome vazio não impedem o cadastro: o campo fica de fora (ou
// "Cliente sem nome") e vira pendência CLIENTE_DADO_INVALIDO com o valor que
// veio. Só é rejeitada a operação sem customer_local_id válido (sem ele
// nenhuma venda conseguiria apontar para a cliente).
//
// Corrida: dois aparelhos mandando a mesma cliente ao mesmo tempo. Um
// pg_advisory_xact_lock por DONO serializa o cliente.criar do grupo: o
// segundo já enxerga a cliente do primeiro e junta.
// ============================================================
'use strict';

const db = require('../../config/database');
const { parseCpfCnpjInput } = require('../../utils/cpfCnpj');
const { normalizarTelefone } = require('../../utils/telefone');
const { toPhoneE164BR } = require('../../utils/phone');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATA_RE = /^\d{4}-\d{2}-\d{2}$/;
const NOME_PADRAO = 'Cliente sem nome';
const FEITO_EM_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

const ehUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
// Texto que o Postgres aceita (sem NUL, sem metade de emoji).
const limpo = (s, max) => String(s).replace(/\u0000/g, '').toWellFormed().trim().slice(0, max);

function rejeitar(code, mensagem, extra = {}) {
  return { status: 'rejeitada', erro: { code, mensagem, ...extra } };
}
const adiar = (code, retry_after, mensagem) => ({ status: 'adiar', erro: { code, retry_after, ...(mensagem ? { mensagem } : {}) } });

// ── migration 509 presente? (armadilha 1) ─────────────────────
let pronto = false;
let prontoAte = 0;
async function tabelaPronta(q = db) {
  if (pronto) return true;
  if (Date.now() < prontoAte) return false;
  const { rows } = await q.query("SELECT to_regclass('public.sync_clientes_locais') IS NOT NULL AS ok");
  pronto = !!(rows[0] && rows[0].ok);
  if (!pronto) prontoAte = Date.now() + 60 * 1000;
  return pronto;
}
// Sem a migration 341 (phone_e164, merged_into_id) a busca segue só por
// documento e e-mail (lembrado no processo).
let semPerfil = false;

/**
 * AAAA-MM-DD que existe no calendário. Ano antes de 1900 não é nascimento de
 * cliente (e o ano 0000 passa no JS mas o Postgres recusa, 22008: a cliente
 * inteira seria rejeitada por causa da data): vira CLIENTE_DADO_INVALIDO.
 */
function ehData(v) {
  if (typeof v !== 'string' || !DATA_RE.test(v)) return false;
  if (Number(v.slice(0, 4)) < 1900) return false;
  const d = new Date(`${v}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Primeiro nome sem acento e sem caixa ("Maria José" → "maria"). */
function primeiroNome(nome) {
  const s = String(nome || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').trim();
  return s ? s.split(/\s+/)[0] : null;
}
function nomeNormalizado(nome) {
  return String(nome || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}
const soDigitos = (v) => String(v == null ? '' : v).replace(/\D+/g, '');
/** Documento que vale como chave: 11 ou 14 dígitos, sem sequência repetida. */
function chaveDoc(v) {
  const d = soDigitos(v);
  if (d.length !== 11 && d.length !== 14) return null;
  return /^(\d)\1+$/.test(d) ? null : d;
}

/**
 * Confere o payload sem ir ao banco. Devolve { cliente, pendencias } ou uma
 * rejeição. Pura (testada sem banco).
 *
 * Aceita: customer_local_id (obrigatório), nome, telefone, cpf (ou
 * cpf_cnpj), email, nascimento (AAAA-MM-DD, ou birth_date).
 */
function lerCliente(payload) {
  const p = payload;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return rejeitar('PAYLOAD_INVALIDO', 'payload ausente.');
  if (!ehUuid(p.customer_local_id)) {
    return rejeitar('PAYLOAD_INVALIDO', 'customer_local_id deve ser um UUID.', { campo: 'customer_local_id' });
  }
  const pendencias = [];
  const invalido = (campo, valor, motivo) => pendencias.push({
    tipo: 'CLIENTE_DADO_INVALIDO', customer_local_id: p.customer_local_id.toLowerCase(), campo,
    valor: valor == null ? null : limpo(typeof valor === 'object' ? JSON.stringify(valor) : valor, 200), motivo,
  });

  let nome = typeof p.nome === 'string' ? limpo(p.nome, 200) : '';
  let semNome = false;
  if (!nome) { invalido('nome', p.nome, 'Nome vazio.'); nome = NOME_PADRAO; semNome = true; }

  let telefone = null;
  if (p.telefone != null && p.telefone !== '') {
    const t = typeof p.telefone === 'string' || typeof p.telefone === 'number'
      ? normalizarTelefone(String(p.telefone).trim()) : { ok: false, error: 'Telefone deve ser texto.' };
    if (t.ok && t.valor) telefone = limpo(t.valor, 40) || null;
    else if (!t.ok) invalido('telefone', p.telefone, t.error);
  }

  const docBruto = p.cpf != null && p.cpf !== '' ? p.cpf : p.cpf_cnpj;
  let doc = null;
  if (docBruto != null && docBruto !== '') {
    const d = typeof docBruto === 'string' || typeof docBruto === 'number'
      ? parseCpfCnpjInput(String(docBruto)) : { ok: false, error: 'CPF/CNPJ deve ser texto.' };
    if (d.ok) doc = d.value;
    else invalido('cpf', docBruto, d.error);
  }

  let email = null;
  if (p.email != null && p.email !== '') {
    const e = typeof p.email === 'string' ? limpo(p.email, 200).toLowerCase() : '';
    if (EMAIL_RE.test(e)) email = e;
    else invalido('email', p.email, 'E-mail inválido.');
  }

  const nascBruto = p.nascimento != null ? p.nascimento : p.birth_date;
  let nascimento = null;
  if (nascBruto != null && nascBruto !== '') {
    if (ehData(nascBruto)) nascimento = nascBruto;
    else invalido('nascimento', nascBruto, 'Data deve ser AAAA-MM-DD.');
  }

  return {
    cliente: {
      local_id: p.customer_local_id.toLowerCase(),
      nome, semNome, telefone, telefone_e164: toPhoneE164BR(telefone), doc: chaveDoc(doc) ? doc : null,
      doc_gravar: doc, email, nascimento,
    },
    pendencias,
  };
}

/**
 * Decide com quem juntar entre os candidatos (já ordenados: própria loja,
 * mais compras, mais antigo). Pura (testada sem banco).
 * Devolve { juntar: candidato, criterio } | { parecido: candidato, criterio } | {}.
 */
function decidir(cliente, candidatos, companyId) {
  if (cliente.doc) {
    const porDoc = candidatos.find((c) => chaveDoc(c.cpf_cnpj) === cliente.doc);
    if (porDoc) return { juntar: porDoc, criterio: 'cpf_cnpj' };
  }
  const criterioDe = (c) => {
    if (cliente.telefone_e164 && c.phone_e164 && c.phone_e164 === cliente.telefone_e164) return 'telefone';
    if (cliente.email && c.email && String(c.email).trim().toLowerCase() === cliente.email) return 'email';
    return null;
  };
  const porContato = candidatos.filter((c) => criterioDe(c));
  const pn = cliente.semNome ? null : primeiroNome(cliente.nome);
  // Telefone/e-mail é pista fraca: só junta com cliente da PRÓPRIA loja. Em
  // loja irmã (mesmo dono) o aparelho nunca viu a ficha, e juntar escreveria
  // na ficha de outra loja: cria e avisa (CLIENTE_PARECIDO). CPF/CNPJ, acima,
  // continua valendo para todas as lojas do mesmo dono.
  const daLoja = (c) => !companyId || c.company_id == null || String(c.company_id) === String(companyId);
  const compativeis = porContato.filter((c) => {
    if (!daLoja(c)) return false;
    const docDela = chaveDoc(c.cpf_cnpj);
    if (cliente.doc && docDela && docDela !== cliente.doc) return false;
    return !!pn && primeiroNome(c.name) === pn;
  });
  // Mais de uma compatível (duas "Maria" com o mesmo telefone: telefone da
  // loja ou número genérico usado no balcão): o contato não identifica a
  // pessoa. Só junta se UMA delas tem o nome inteiro igual; senão cria e
  // avisa. Juntar com "a de mais compras" poria a venda e o crediário na
  // ficha de outra pessoa.
  let compativel = compativeis.length === 1 ? compativeis[0] : null;
  if (compativeis.length > 1) {
    const nome = nomeNormalizado(cliente.nome);
    const iguais = compativeis.filter((c) => nomeNormalizado(c.name) === nome);
    if (iguais.length === 1) compativel = iguais[0];
  }
  if (compativel) return { juntar: compativel, criterio: criterioDe(compativel) };
  if (porContato.length) {
    const parecido = compativeis[0] || porContato[0];
    return { parecido, criterio: criterioDe(parecido) };
  }
  return {};
}

/**
 * Diferenças entre o que o aparelho mandou e a cliente do servidor, e os
 * campos vazios no servidor que o aparelho completa. Pura.
 */
function compararComServidor(cliente, c) {
  const diferencas = [];
  const completar = {};
  const dif = (campo, aparelho, servidor) => diferencas.push({ campo, aparelho, servidor: servidor == null ? null : servidor });
  if (!cliente.semNome && nomeNormalizado(cliente.nome) !== nomeNormalizado(c.name)) dif('nome', cliente.nome, c.name);
  if (cliente.telefone) {
    if (!c.phone || !String(c.phone).trim()) completar.phone = cliente.telefone;
    else if ((toPhoneE164BR(c.phone) || soDigitos(c.phone)) !== (cliente.telefone_e164 || soDigitos(cliente.telefone))) {
      dif('telefone', cliente.telefone, c.phone);
    }
  }
  if (cliente.email) {
    if (!c.email || !String(c.email).trim()) completar.email = cliente.email;
    else if (String(c.email).trim().toLowerCase() !== cliente.email) dif('email', cliente.email, c.email);
  }
  if (cliente.nascimento) {
    const doServidor = c.birth_date ? dataTexto(c.birth_date) : null;
    if (!doServidor) completar.birth_date = cliente.nascimento;
    else if (doServidor !== cliente.nascimento) dif('nascimento', cliente.nascimento, doServidor);
  }
  if (cliente.doc_gravar && chaveDoc(c.cpf_cnpj) !== soDigitos(cliente.doc_gravar)) {
    // Mesmo documento já é o critério; aqui só sobra "o servidor não tem" (a
    // junção por telefone/e-mail nunca junta documentos diferentes).
    dif('cpf', cliente.doc_gravar, c.cpf_cnpj || null);
  }
  return { diferencas, completar };
}

function dataTexto(v) {
  if (v instanceof Date) {
    // DATE do pg vem como meia-noite local; monta a data sem fuso.
    const p = (n) => String(n).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  return String(v).slice(0, 10);
}

// ── banco ─────────────────────────────────────────────────────

// $1 = empresa. Escopo do dono: a mesma regra de utils/customerScope.js.
const ESCOPO_DONO = `(c.company_id = $1 OR c.company_id IN (
    SELECT o.id FROM companies o
     WHERE o.owner_id = (SELECT me.owner_id FROM companies me WHERE me.id = $1)
       AND o.is_active = true))`;

async function buscarCandidatos(client, companyId, cliente) {
  const docSql = `regexp_replace(COALESCE(c.cpf_cnpj, ''), '[^0-9]', '', 'g')`;
  // Quem tem o MESMO documento vem primeiro: com um telefone genérico em
  // dezenas de cadastros, o LIMIT cortaria justamente a cliente do CPF e o
  // cadastro sairia duplicado.
  const ordem = `ORDER BY ($2::text IS NOT NULL AND ${docSql} = $2) DESC, (c.company_id = $1) DESC,
                 c.total_purchases DESC NULLS LAST, c.created_at ASC, c.id LIMIT 50`;
  const params = [companyId, cliente.doc, cliente.email];
  if (!semPerfil) {
    // SAVEPOINT: um 42703 aqui não pode abortar a transação do cadastro.
    await client.query('SAVEPOINT cliente_busca');
    try {
      const { rows } = await client.query(
        `SELECT c.id, c.company_id, c.name, c.phone, c.phone_e164, c.email, c.cpf_cnpj, c.birth_date
           FROM customers c
          WHERE ${ESCOPO_DONO}
            AND COALESCE(c.is_active, true) = true AND c.merged_into_id IS NULL
            AND (($2::text IS NOT NULL AND ${docSql} = $2)
              OR ($4::text IS NOT NULL AND c.phone_e164 = $4)
              OR ($3::text IS NOT NULL AND lower(btrim(c.email)) = $3))
          ${ordem}`,
        [...params, cliente.telefone_e164]
      );
      await client.query('RELEASE SAVEPOINT cliente_busca');
      return rows;
    } catch (e) {
      await client.query('ROLLBACK TO SAVEPOINT cliente_busca');
      if (e.code !== '42703') throw e;
      semPerfil = true; // migration 341 pendente
    }
  }
  const { rows } = await client.query(
    `SELECT c.id, c.company_id, c.name, c.phone, NULL::text AS phone_e164, c.email, c.cpf_cnpj, c.birth_date
       FROM customers c
      WHERE ${ESCOPO_DONO}
        AND COALESCE(c.is_active, true) = true
        AND (($2::text IS NOT NULL AND ${docSql} = $2)
          OR ($3::text IS NOT NULL AND lower(btrim(c.email)) = $3))
      ${ordem}`,
    params
  );
  return rows;
}

/** Cliente nova, com id = customer_local_id; id já usado → id novo do banco. */
async function criarCliente(client, companyId, cliente) {
  const cols = ['company_id', 'name', 'phone', 'email', 'cpf_cnpj', 'birth_date'];
  const vals = [companyId, cliente.nome, cliente.telefone, cliente.email, cliente.doc_gravar, cliente.nascimento];
  await client.query('SAVEPOINT cliente_novo');
  try {
    const { rows } = await client.query(
      `INSERT INTO customers (id, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, i) => '$' + (i + 2)).join(', ')}) RETURNING id`,
      [cliente.local_id, ...vals]
    );
    await client.query('RELEASE SAVEPOINT cliente_novo');
    return String(rows[0].id);
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT cliente_novo');
    if (!(e.code === '23505' && e.constraint === 'customers_pkey')) throw e;
  }
  const { rows } = await client.query(
    `INSERT INTO customers (${cols.join(', ')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING id`,
    vals
  );
  return String(rows[0].id);
}

/** Segue a junção do CRM (merged_into_id) até a cliente que ficou. */
async function clienteQueFicou(q, customerId) {
  let id = String(customerId);
  if (semPerfil) return id;
  for (let i = 0; i < 5; i++) {
    let rows;
    try {
      ({ rows } = await q.query('SELECT merged_into_id FROM customers WHERE id = $1', [id]));
    } catch (e) {
      if (e.code === '42703') { semPerfil = true; return id; }
      throw e;
    }
    if (!rows.length || !rows[0].merged_into_id) return id;
    id = String(rows[0].merged_into_id);
  }
  return id;
}

/**
 * Vendas que chegaram antes da cliente (pendência CLIENTE_LOCAL_DESCONHECIDO
 * com este id local): ganham a cliente agora. `status = status` no SET faz o
 * gatilho trg_sale_update_customer (AFTER UPDATE OF status) recontar as
 * compras da cliente. A pendência fica marcada como resolvida no sync_ops.
 * O crediário dessas vendas NÃO é lançado depois (segue a pendência
 * CREDIARIO_SEM_CLIENTE, para a lojista lançar).
 */
async function ligarVendasQueChegaramAntes(client, companyId, localId, customerId) {
  const filtro = JSON.stringify([{ tipo: 'CLIENTE_LOCAL_DESCONHECIDO', customer_local_id: localId }]);
  const { rows } = await client.query(
    `SELECT op_id, server_id, pendencias FROM sync_ops
      WHERE company_id = $1 AND tipo = 'venda.criar' AND server_id IS NOT NULL AND pendencias @> $2::jsonb
      FOR UPDATE`,
    [companyId, filtro]
  );
  const vendas = [];
  for (const r of rows) {
    const { rowCount } = await client.query(
      `UPDATE sales SET customer_id = $3, status = status
        WHERE id = $1 AND company_id = $2 AND customer_id IS NULL`,
      [r.server_id, companyId, customerId]
    );
    const pendencias = (r.pendencias || []).map((p) => (
      p && p.tipo === 'CLIENTE_LOCAL_DESCONHECIDO' && p.customer_local_id === localId && !p.resolvida_em
        ? { ...p, customer_id: rowCount ? customerId : null, resolvida_em: new Date().toISOString() }
        : p));
    await client.query('UPDATE sync_ops SET pendencias = $3::jsonb WHERE company_id = $1 AND op_id = $2',
      [companyId, r.op_id, JSON.stringify(pendencias)]);
    if (rowCount) vendas.push(String(r.server_id));
  }
  return vendas;
}

function lerFeitoEm(v) {
  if (typeof v !== 'string' || !FEITO_EM_RE.test(v)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Aplica o cliente.criar. `ctx`: { companyId, aparelho, ... }; `registrar(client,
 * resultado)` grava sync_ops na transação e devolve quantas linhas entraram.
 * Devolve o resultado da operação, ou { concorrente: true } quando outro envio
 * simultâneo gravou o mesmo op_id (o chamador responde o guardado).
 */
async function aplicar(ctx, op, { registrar }) {
  const lida = lerCliente(op.payload);
  if (!lida.cliente) return lida;
  const { cliente } = lida;
  if (!(await tabelaPronta())) {
    // Sem a migration 509 o mapa não existe: fica na fila (nada se perde).
    return adiar('CLIENTE_OFFLINE_NAO_PRONTO', 600, 'Cliente criada offline ainda não é aceita pelo servidor.');
  }
  const feitoEm = lerFeitoEm(op.feito_em);

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Um cliente.criar por vez no grupo do dono (corrida de dois aparelhos).
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('sync-cliente:' || COALESCE(owner_id::text, id::text), 0))
         FROM companies WHERE id = $1`, [ctx.companyId]);

    let resultado;
    const { rows: mapa } = await client.query(
      'SELECT customer_id FROM sync_clientes_locais WHERE company_id = $1 AND customer_local_id = $2',
      [ctx.companyId, cliente.local_id]
    );
    if (mapa.length) {
      // O mesmo id local já chegou por outra operação (o aparelho reenfileirou
      // com outro op_id): é a mesma cliente, nada é criado.
      const id = await clienteQueFicou(client, mapa[0].customer_id);
      resultado = { status: 'aplicada', server_id: id, pendencias: lida.pendencias, ...(id !== cliente.local_id ? { merged_into: id } : {}) };
    } else {
      const candidatos = await buscarCandidatos(client, ctx.companyId, cliente);
      const d = decidir(cliente, candidatos, ctx.companyId);
      const pendencias = [...lida.pendencias];
      let customerId;
      let juntado = false;
      if (d.juntar) {
        juntado = true;
        customerId = String(d.juntar.id);
        const { diferencas, completar } = compararComServidor(cliente, d.juntar);
        const campos = Object.keys(completar);
        if (campos.length) {
          await client.query(
            `UPDATE customers SET ${campos.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`,
            [customerId, ...campos.map((k) => completar[k])]
          );
        }
        if (diferencas.length) {
          pendencias.push({
            tipo: 'CLIENTE_JUNTADO', customer_local_id: cliente.local_id, customer_id: customerId,
            criterio: d.criterio, diferencas,
          });
        }
      } else {
        customerId = await criarCliente(client, ctx.companyId, cliente);
        if (d.parecido) {
          pendencias.push({
            tipo: 'CLIENTE_PARECIDO', customer_local_id: cliente.local_id, customer_id: customerId,
            parecido_com: String(d.parecido.id), criterio: d.criterio,
          });
        }
      }
      await client.query(
        `INSERT INTO sync_clientes_locais (company_id, customer_local_id, customer_id, device_id, op_id, juntado, criterio)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [ctx.companyId, cliente.local_id, customerId, ctx.aparelho.id, op.op_id, juntado, juntado ? d.criterio : null]
      );
      const vendas = await ligarVendasQueChegaramAntes(client, ctx.companyId, cliente.local_id, customerId);
      resultado = {
        status: 'aplicada', server_id: customerId, pendencias,
        ...(juntado ? { merged_into: customerId, criterio: d.criterio } : {}),
        ...(vendas.length ? { vendas_ligadas: vendas } : {}),
      };
    }
    if (resultado.pendencias.length) resultado.status = 'pendente';

    const n = await registrar(client, { ...resultado, feito_em: feitoEm });
    if (!n) { await client.query('ROLLBACK'); return { concorrente: true }; }
    await client.query('COMMIT');
    return resultado;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === '42P01') { pronto = false; prontoAte = Date.now() + 60 * 1000; }
    // Dado que o banco recusa (classe 22): nunca vai passar. O resto é
    // temporário: a cliente fica na fila do aparelho.
    if (typeof e.code === 'string' && e.code.startsWith('22')) {
      return rejeitar('DADO_INVALIDO', 'O banco recusou um dado da cliente.', { pg: e.code });
    }
    console.error('[sync/push] cliente.criar falhou:', e.message);
    return adiar('TEMPORARIO', e.code === '40P01' || e.code === '23505' ? 5 : 30);
  } finally {
    client.release();
  }
}

/**
 * Para a venda: o customers.id do customer_local_id. `undefined` = sem a
 * migration 509 (a venda fica na fila, como antes); `null` = id local que o
 * servidor ainda não conhece.
 */
async function clienteDoIdLocal(companyId, localId) {
  if (!(await tabelaPronta())) return undefined;
  try {
    const { rows } = await db.query(
      'SELECT customer_id FROM sync_clientes_locais WHERE company_id = $1 AND customer_local_id = $2',
      [companyId, localId]
    );
    if (!rows.length) return null;
    return clienteQueFicou(db, rows[0].customer_id);
  } catch (e) {
    if (e.code === '42P01') { pronto = false; prontoAte = Date.now() + 60 * 1000; return undefined; }
    throw e;
  }
}

function _resetarParaTeste() { pronto = false; prontoAte = 0; semPerfil = false; }

module.exports = {
  aplicar, lerCliente, decidir, compararComServidor, clienteDoIdLocal, primeiroNome, _resetarParaTeste,
};
