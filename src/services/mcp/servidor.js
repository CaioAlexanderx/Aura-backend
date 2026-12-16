// ============================================================
// AURA. — App da Aura no ChatGPT: o servidor MCP (Streamable HTTP, sem
// estado de sessão), @modelcontextprotocol/sdk
//
// Um Server + um transporte por requisição (modo sem sessão do SDK). Em cada
// tools/call:
//   1. limite de 60 chamadas por minuto por conexão (429 amigável);
//   2. o escopo é conferido de novo no banco (plano pago, pausa, acesso à
//      loja e permissões da equipe — services/mcp/acesso.js);
//   3. a ferramenta roda (services/mcp/ferramentas.js);
//   4. a chamada é registrada (mcp_chamadas: ferramenta, duração, ok/erro,
//      sem argumentos) e ultimo_uso_em da conexão avança.
// Erro de uso (bloqueio, permissão, parâmetro) volta como resultado com
// isError e o texto em português, para o ChatGPT repassar à pessoa.
// ============================================================
'use strict';

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const db = require('../../config/database');
const cfg = require('./config');
const acesso = require('./acesso');
const F = require('./ferramentas');

const INSTRUCOES = 'Aura é o sistema de gestão da loja (vendas, estoque, clientes, financeiro e notas). '
  + 'As ferramentas só leem dados; nada é alterado. Valores em reais; datas no fuso de Brasília. '
  + 'Responda em português.';

// ── limite por conexão (janela deslizante de 1 minuto, em memória) ──
const janelas = new Map();

function dentroDoLimite(conexaoId, now = Date.now()) {
  const inicio = now - 60000;
  const marcas = (janelas.get(conexaoId) || []).filter((t) => t > inicio);
  if (marcas.length >= cfg.CHAMADAS_POR_MINUTO) {
    janelas.set(conexaoId, marcas);
    return { ok: false, esperarS: Math.max(1, Math.ceil((marcas[0] + 60000 - now) / 1000)) };
  }
  marcas.push(now);
  janelas.set(conexaoId, marcas);
  // Faxina simples: não deixa o mapa crescer sem fim.
  if (janelas.size > 5000) {
    for (const [k, v] of janelas) if (!v.length || v[v.length - 1] <= inicio) janelas.delete(k);
  }
  return { ok: true };
}

function zerarLimites() { janelas.clear(); }

async function registrar(conexaoId, ferramenta, inicio, ok, erro) {
  try {
    await db.query(
      `INSERT INTO mcp_chamadas (conexao_id, ferramenta, duracao_ms, ok, erro) VALUES ($1, $2, $3, $4, $5)`,
      [conexaoId, String(ferramenta || '').slice(0, 80), Date.now() - inicio, ok, erro]
    );
    await db.query('UPDATE mcp_conexoes SET ultimo_uso_em = NOW() WHERE id = $1', [conexaoId]);
  } catch (err) {
    console.error('[mcp] registro da chamada falhou:', err && err.message);
  }
}

function resultadoDeErro(texto) {
  return { isError: true, content: [{ type: 'text', text: texto }] };
}

async function chamarFerramenta(conexao, nome, args) {
  const inicio = Date.now();
  const f = F.POR_NOME[nome];
  if (!f) {
    await registrar(conexao.id, nome, inicio, false, 'desconhecida');
    return resultadoDeErro('Não conheço essa consulta da Aura.');
  }
  try {
    const escopo = await acesso.escopoDaConexao(conexao);
    if (escopo.erro) {
      await registrar(conexao.id, nome, inicio, false, escopo.erro.tipo);
      return resultadoDeErro(escopo.erro.mensagem);
    }
    const recusa = acesso.recusaDaFerramenta(escopo, nome);
    if (recusa) {
      await registrar(conexao.id, nome, inicio, false, 'permissao');
      return resultadoDeErro(recusa);
    }
    const ctx = { ...escopo, now: Date.now() };
    const { dados, texto } = await f.executar(args || {}, ctx);
    await registrar(conexao.id, nome, inicio, true, null);
    return { structuredContent: dados, content: [{ type: 'text', text: texto }] };
  } catch (err) {
    if (err && err.amigavel) {
      await registrar(conexao.id, nome, inicio, false, err.codigo || 'parametro');
      return resultadoDeErro(err.message);
    }
    console.error(`[mcp] ${nome} falhou:`, err && err.message);
    await registrar(conexao.id, nome, inicio, false, 'falha');
    return resultadoDeErro('Não consegui ler esses dados da Aura agora. Tente de novo em instantes.');
  }
}

function criarServidor(conexao) {
  const server = new Server(
    { name: 'aura', title: 'Aura', version: '1.0.0' },
    { capabilities: { tools: {} }, instructions: INSTRUCOES }
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: F.listaParaMcp() }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => (
    chamarFerramenta(conexao, req.params.name, req.params.arguments)
  ));
  return server;
}

function chamadasDeFerramenta(body) {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.filter((m) => m && m.method === 'tools/call');
}

/** Atende um POST /mcp já autenticado (req.mcpConexao). */
async function atender(req, res) {
  const conexao = req.mcpConexao;
  const chamadas = chamadasDeFerramenta(req.body);
  for (let i = 0; i < chamadas.length; i += 1) {
    const lim = dentroDoLimite(conexao.id);
    if (!lim.ok) {
      res.set('Retry-After', String(lim.esperarS));
      return res.status(429).json({
        jsonrpc: '2.0',
        id: chamadas[0].id === undefined ? null : chamadas[0].id,
        error: {
          code: -32000,
          message: `Foram muitas perguntas em pouco tempo. Espere ${lim.esperarS} segundo(s) e tente de novo.`,
        },
      });
    }
  }
  const server = criarServidor(conexao);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
  return undefined;
}

module.exports = { atender, chamarFerramenta, dentroDoLimite, zerarLimites, INSTRUCOES };
