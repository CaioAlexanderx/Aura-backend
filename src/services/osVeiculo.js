// ============================================================
// AURA. — Ordem de servico do veiculo (Mecanica fase 1, migration 522)
//
// Regras puras da OS kind='veiculo', usadas por routes/serviceOrders.js:
//   - etapas da oficina e o status que acompanha cada uma;
//   - caminhos permitidos entre as etapas;
//   - servicos (jobs) e tipos de linha (servico, peca, peca_do_cliente,
//     feito_fora);
//   - total (sem a peca do cliente) e as linhas que vao ao Caixa, com o
//     aviso da peca digitada sem cadastro (NFC-e).
//
// Sem banco aqui: as rotas leem e gravam.
// ============================================================
'use strict';

const ETAPAS = [
  'recebido', 'em_diagnostico', 'aguardando_aprovacao', 'em_execucao',
  'aguardando_pecas', 'finalizado', 'pronto_retirada',
];

// A etapa manda; o status de sempre acompanha (Caixa, lista e relatorios
// continuam lendo status).
const STATUS_DA_ETAPA = {
  recebido: 'aberta',
  em_diagnostico: 'aberta',
  aguardando_aprovacao: 'aberta',
  em_execucao: 'em_execucao',
  aguardando_pecas: 'em_execucao',
  finalizado: 'em_execucao',
  pronto_retirada: 'pronta',
};

const ETAPA_TRANSICOES = {
  recebido: ['em_diagnostico', 'aguardando_aprovacao', 'em_execucao'],
  em_diagnostico: ['aguardando_aprovacao', 'em_execucao'],
  aguardando_aprovacao: ['em_diagnostico', 'em_execucao'],
  em_execucao: ['aguardando_pecas', 'finalizado'],
  aguardando_pecas: ['em_execucao'],
  finalizado: ['em_execucao', 'pronto_retirada'],
  pronto_retirada: ['em_execucao'], // retrabalho
};

// Rotulos das 7 etapas (fase 3 reaproveita no link do cliente).
const ETAPA_LABEL = {
  recebido: 'Veículo recebido',
  em_diagnostico: 'Em diagnóstico',
  aguardando_aprovacao: 'Aguardando aprovação',
  em_execucao: 'Em execução',
  aguardando_pecas: 'Aguardando peças',
  finalizado: 'Finalizado',
  pronto_retirada: 'Disponível para retirada',
};

const TIPOS_DE_LINHA = ['servico', 'peca', 'peca_do_cliente', 'feito_fora'];
const TIPOS_SO_VEICULO = ['peca_do_cliente', 'feito_fora'];

// Teto por ordem: protege a transacao (uma INSERT por linha) e a tela.
const MAX_SERVICOS = 50;
const MAX_LINHAS = 300;

const MSG = {
  MUITOS_SERVICOS: `A ordem aceita até ${MAX_SERVICOS} serviços. Junte serviços parecidos ou abra outra ordem.`,
  MUITAS_LINHAS: `A ordem aceita até ${MAX_LINHAS} linhas (peças e mão de obra). Junte linhas iguais ou abra outra ordem.`,
  OS_VEICULO_DESLIGADA: 'A ordem de serviço de veículo é da frente Mecânica e Autopeças, com a Ordem de Serviço ligada.',
  VEICULO_OBRIGATORIO: 'Escolha o veículo do cliente.',
  VEICULO_NAO_ENCONTRADO: 'Veículo não encontrado.',
  VEICULO_DE_OUTRO_CLIENTE: 'Este veículo é de outro cliente. Escolha um carro da garagem do cliente da ordem.',
  KM_INVALIDO: 'Confira o km: só números, sem pontos.',
  KM_MENOR: (km) => `O km é menor que o da última visita (${km} km). O painel foi trocado?`,
  ETAPA_INVALIDA: 'Esta etapa não vem depois da atual.',
  ORCAMENTO_NAO_APROVADO: 'O cliente ainda não aprovou o orçamento. Marque a aprovação antes de começar o serviço.',
  USE_A_ETAPA: 'Na ordem de serviço de veículo o andamento muda pela etapa. Aqui só entregar ou cancelar.',
  NAO_PRONTO: 'Libere o veículo para retirada antes de entregar.',
  OS_NAO_E_VEICULO: 'Etapa da oficina só existe em ordem de serviço de veículo.',
  TIPO_SO_VEICULO: 'Peça do cliente e serviço feito fora só existem em ordem de serviço de veículo.',
  JOBS_SO_VEICULO: 'Serviços com mecânico só existem em ordem de serviço de veículo.',
  PECA_DO_CLIENTE_COM_PRODUTO: 'A peça trazida pelo cliente não é do estoque: tire o produto da linha.',
  TERCEIRO_OBRIGATORIO: 'Diga quem fez o serviço de fora (oficina parceira).',
  TITULO_OBRIGATORIO: 'Dê um nome ao serviço (ex.: Pastilhas e discos dianteiros).',
  MECANICO_NAO_ENCONTRADO: 'Mecânico não encontrado nesta loja.',
  PECA_NAO_ENCONTRADA: 'Peça não encontrada no estoque desta loja.',
  PECA_SEM_NCM: 'Peça do estoque sem NCM no cadastro: a nota fiscal sai sem NCM e a Sefaz recusa. Preencha o NCM no cadastro da peça antes de cobrar no Caixa.',
  PECA_DIGITADA_SEM_NCM: 'Peça digitada sem cadastro no estoque vai na nota fiscal sem NCM e a Sefaz recusa a nota. Cadastre a peça no estoque (com NCM) antes de cobrar no Caixa.',
};

class ErroOsVeiculo extends Error {
  constructor(status, code, error, extra) {
    super(error);
    this.status = status;
    this.code = code;
    this.extra = extra || null;
  }
}

const vazio = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** km inteiro >= 0, ou null quando vazio. Lanca 400 fora disso. */
function lerKm(v) {
  if (vazio(v)) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 9999999) throw new ErroOsVeiculo(400, 'KM_INVALIDO', MSG.KM_INVALIDO);
  return n;
}

/** Uma linha do corpo, validada. `i` e o caminho para o erro ("jobs[0].itens[1]"). */
function lerLinha(it, onde, { veiculo }) {
  if (!it || typeof it !== 'object') throw new ErroOsVeiculo(400, 'LINHA_INVALIDA', `${onde}: linha inválida`);
  const kind = it.kind == null ? 'servico' : String(it.kind);
  if (!TIPOS_DE_LINHA.includes(kind)) {
    throw new ErroOsVeiculo(400, 'TIPO_DE_LINHA_INVALIDO', `${onde}.kind deve ser um de: ${TIPOS_DE_LINHA.join(', ')}`);
  }
  if (!veiculo && TIPOS_SO_VEICULO.includes(kind)) throw new ErroOsVeiculo(400, 'TIPO_DE_LINHA_SO_VEICULO', MSG.TIPO_SO_VEICULO);
  const description = String(it.description || '').trim();
  if (!description) throw new ErroOsVeiculo(400, 'DESCRICAO_OBRIGATORIA', `${onde}.description obrigatorio`);
  const quantity = parseFloat(it.quantity);
  if (!(quantity > 0)) throw new ErroOsVeiculo(400, 'QUANTIDADE_INVALIDA', `${onde}.quantity deve ser > 0`);
  let unitPrice = parseFloat(it.unit_price);
  let productId = vazio(it.product_id) ? null : String(it.product_id);
  let unitCost = null;
  let terceiro = null;

  if (kind === 'peca_do_cliente') {
    // Sem valor, sem produto: o servidor forca, nao confia no front.
    if (productId) throw new ErroOsVeiculo(400, 'PECA_DO_CLIENTE_COM_PRODUTO', MSG.PECA_DO_CLIENTE_COM_PRODUTO);
    unitPrice = 0;
  } else if (!(unitPrice >= 0)) {
    throw new ErroOsVeiculo(400, 'PRECO_INVALIDO', `${onde}.unit_price deve ser >= 0`);
  }
  if (veiculo && productId && !UUID.test(productId)) throw new ErroOsVeiculo(404, 'PECA_NAO_ENCONTRADA', MSG.PECA_NAO_ENCONTRADA);

  if (kind === 'feito_fora') {
    terceiro = String(it.terceiro || '').trim();
    if (!terceiro) throw new ErroOsVeiculo(400, 'TERCEIRO_OBRIGATORIO', MSG.TERCEIRO_OBRIGATORIO);
    if (terceiro.length > 120) terceiro = terceiro.slice(0, 120);
    if (!vazio(it.unit_cost)) {
      const c = parseFloat(it.unit_cost);
      if (!(c >= 0)) throw new ErroOsVeiculo(400, 'CUSTO_INVALIDO', `${onde}.unit_cost deve ser >= 0`);
      unitCost = Math.round(c * 100) / 100;
    }
  }
  return { kind, description, product_id: productId, quantity, unit_price: unitPrice, unit_cost: unitCost, terceiro };
}

/**
 * Corpo de POST e PUT /items. Veiculo: `jobs:[{titulo, mechanic_id?, itens:[]}]`
 * + `items` (ou `itens`) soltos. Outros kinds: so `items`, com os tipos de
 * sempre; `jobs` da 400.
 * Devolve { jobs:[{titulo, mechanic_id, sort_order}], linhas:[{...linha, job: indice|null, sort_order}] }.
 */
function lerLinhas(body, { veiculo }) {
  const b = body || {};
  const soltas = b.items !== undefined ? b.items : (b.itens !== undefined ? b.itens : []);
  if (!Array.isArray(soltas)) throw new ErroOsVeiculo(400, 'ITENS_INVALIDOS', 'items deve ser array');
  const jobsBody = b.jobs === undefined || b.jobs === null ? [] : b.jobs;
  if (!Array.isArray(jobsBody)) throw new ErroOsVeiculo(400, 'JOBS_INVALIDOS', 'jobs deve ser array');
  if (!veiculo && jobsBody.length) throw new ErroOsVeiculo(400, 'JOBS_SO_VEICULO', MSG.JOBS_SO_VEICULO);
  if (jobsBody.length > MAX_SERVICOS) throw new ErroOsVeiculo(400, 'MUITOS_SERVICOS', MSG.MUITOS_SERVICOS);
  const contarItens = (j) => { const it = j && (j.itens !== undefined ? j.itens : j.items); return Array.isArray(it) ? it.length : 0; };
  if (soltas.length + jobsBody.reduce((t, j) => t + contarItens(j), 0) > MAX_LINHAS) {
    throw new ErroOsVeiculo(400, 'MUITAS_LINHAS', MSG.MUITAS_LINHAS);
  }

  const jobs = [];
  const linhas = [];
  let ordem = 0;
  jobsBody.forEach((j, ji) => {
    const titulo = String((j && j.titulo) || '').trim();
    if (!titulo) throw new ErroOsVeiculo(400, 'TITULO_OBRIGATORIO', MSG.TITULO_OBRIGATORIO);
    jobs.push({
      titulo: titulo.slice(0, 120),
      mechanic_id: vazio(j.mechanic_id) ? null : String(j.mechanic_id),
      sort_order: ji,
    });
    const itens = j.itens !== undefined ? j.itens : (j.items || []);
    if (!Array.isArray(itens)) throw new ErroOsVeiculo(400, 'ITENS_INVALIDOS', `jobs[${ji}].itens deve ser array`);
    itens.forEach((it, ii) => {
      linhas.push({ ...lerLinha(it, `jobs[${ji}].itens[${ii}]`, { veiculo }), job: ji, sort_order: ordem++ });
    });
  });
  soltas.forEach((it, i) => {
    const l = lerLinha(it, `items[${i}]`, { veiculo });
    const sort = it && it.sort_order != null ? parseInt(it.sort_order, 10) : ordem;
    linhas.push({ ...l, job: null, sort_order: Number.isFinite(sort) ? sort : ordem });
    ordem += 1;
  });
  return { jobs, linhas };
}

/** Total da ordem: a peca do cliente nao soma (nem tem valor). */
function somaItens(items) {
  return (items || []).reduce((acc, it) => {
    if (it && it.kind === 'peca_do_cliente') return acc;
    const q = parseFloat(it.quantity);
    const p = parseFloat(it.unit_price);
    return acc + (Number.isFinite(q) ? q : 0) * (Number.isFinite(p) ? p : 0);
  }, 0);
}

/**
 * O que o Caixa cobra (o app poe no carrinho). Regra unica, testada aqui:
 *   - peca do estoque (product_id): vai como o produto; sai na NFC-e pelo
 *     cadastro (NCM e tributos do produto);
 *   - servico e feito_fora: linha avulsa com unit 'srv' e nota_fiscal
 *     'nfse' — fica fora da NFC-e (services/nfceSemServico) e a NFS-e sai
 *     pela OS (services/nfseAutomatica.itemDaOs);
 *   - peca digitada (sem product_id): linha avulsa de mercadoria. Vai na
 *     NFC-e com NCM 00000000 (routes/nfce.js) e a Sefaz recusa (rejeicao
 *     778) depois de reservar o numero: o aviso PECA_DIGITADA_SEM_NCM sai
 *     antes, para a tela;
 *   - peca do estoque sem NCM no cadastro (ou 00000000): o /nfce/emit cai
 *     no mesmo 00000000 -> aviso PECA_SEM_NCM. `ncmPorProduto` (Map
 *     product_id -> ncm) vem do banco; produto fora do Map = nao sabido,
 *     sem aviso;
 *   - peca do cliente: nao vai.
 */
function linhasDoCaixa(items, ncmPorProduto) {
  const itens = [];
  let semNcm = 0;
  let cadastradaSemNcm = 0;
  const ncmVazio = (n) => !n || !String(n).trim() || String(n).trim() === '00000000';
  for (const it of items || []) {
    if (it.kind === 'peca_do_cliente') continue;
    const base = {
      item_id: it.id || null,
      description: it.description,
      quantity: Number(it.quantity),
      unit_price: Number(it.unit_price),
    };
    if (it.kind === 'servico' || it.kind === 'feito_fora') {
      itens.push({ ...base, product_id: null, unit: 'srv', nota_fiscal: 'nfse', nota: 'nfse' });
    } else if (it.product_id) {
      if (ncmPorProduto && ncmPorProduto.has(it.product_id) && ncmVazio(ncmPorProduto.get(it.product_id))) cadastradaSemNcm += 1;
      itens.push({ ...base, product_id: it.product_id, nota: 'nfce' });
    } else {
      semNcm += 1;
      itens.push({ ...base, product_id: null, unit: 'un', nota: 'nfce', sem_cadastro: true });
    }
  }
  const avisos = [];
  if (cadastradaSemNcm) avisos.push({ code: 'PECA_SEM_NCM', texto: MSG.PECA_SEM_NCM, linhas: cadastradaSemNcm });
  if (semNcm) avisos.push({ code: 'PECA_DIGITADA_SEM_NCM', texto: MSG.PECA_DIGITADA_SEM_NCM, linhas: semNcm });
  return { itens, avisos, nfce_vai_recusar: semNcm + cadastradaSemNcm > 0 };
}

/** "Gol Trendline 2020" — o que vai em equipment_model (busca, A4, Caixa). */
function descricaoDoModelo(v) {
  return [v.modelo, v.versao, v.ano_modelo].filter((x) => x != null && String(x).trim() !== '').join(' ') || null;
}

module.exports = {
  ETAPAS,
  STATUS_DA_ETAPA,
  ETAPA_TRANSICOES,
  ETAPA_LABEL,
  TIPOS_DE_LINHA,
  TIPOS_SO_VEICULO,
  MAX_SERVICOS,
  MAX_LINHAS,
  MSG,
  ErroOsVeiculo,
  lerKm,
  lerLinhas,
  somaItens,
  linhasDoCaixa,
  descricaoDoModelo,
};
