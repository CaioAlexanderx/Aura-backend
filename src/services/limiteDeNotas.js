// ============================================================
// AURA. — Limite de notas do Essencial (F1-4, reforma tributária 2027)
//
// Decisão fechada (D1, 19/12/2026): o plano Essencial inclui 150 notas
// fiscais por mês. O limite AVISA e NÃO TRAVA: nada aqui toca a emissão.
// Nenhuma rota, fila ou tela atrasa, nega ou enfileira venda ou nota por
// causa desta contagem. Este módulo só LÊ.
//
// Quem tem limite (o servidor decide; o app nunca decide pelo plano do JWT):
//   loja com plano EFETIVO 'essencial' (a filial segue a matriz, pelo
//   billing_owner_company_id, como services/waEssencial.js) e assinatura
//   do Essencial: billing_status EFETIVO 'active' ou 'overdue' (a loja em
//   atraso continua assinante e emitindo nota). Fica sem limite (limite: null):
//     - Negócio, Expansão, Personalizado;
//     - o teste grátis (roda no Negócio; e mesmo um teste com plano
//       'essencial' tem billing_status 'trial');
//     - conta da equipe: dono (da loja ou da matriz) com users.is_staff ou
//       e-mail @getaura.com.br (mesma regra de conta interna do waEssencial).
//
// O que conta (por CNPJ, nunca somado entre lojas):
//   notas AUTORIZADAS em PRODUÇÃO no mês civil de America/Sao_Paulo, de
//   venda e de serviço juntas:
//     - nfce_emissions, tipo 'nfce' (ou nulo, as antigas) e 'nfe' (modelo
//       55 de venda). A devolução ('nfe_devolucao') não é nota de venda e
//       fica fora;
//     - nfse.
//   Status que contam: autorizada e cancelada (a nota cancelada depois
//   continua contando). Rejeitada, denegada, erro, pendente, processando e
//   contingência ainda não transmitida não contam. A nota em contingência
//   conta no mês em que foi autorizada (o job grava authorized_at na
//   autorização).
//   Data do mês: NFC-e/NF-e = authorized_at (cai para created_at só na
//   linha antiga sem a data); NFS-e = issued_at (gravado na autorização;
//   created_at idem). Mesmo critério de services/relatorioNotas.js.
//   Produção (nfce_emissions não tem coluna de ambiente por linha):
//     - protocolo 'HOMOLOG-…' (stub de homologação) nunca conta;
//     - com XML assinado, vale o <tpAmb> do próprio XML (1 = produção),
//       como services/nfe55Eventos.js#tpAmbDoXml;
//     - sem XML (notas do gateway), vale nfce_config.ambiente da loja.
//   NFS-e: nfse.ambiente = 'producao' (produção restrita e homologação
//   ficam fora); ambiente nulo (provedores antigos) segue
//   nfse_config.ambiente. Nota de teste (source_type 'teste' ou série
//   49999, a do passo a passo) nunca conta.
//
// Estados (o servidor calcula; o app só desenha):
//   dentro             0 até 119
//   perto              120 até 150
//   passou             151 ou mais no mês corrente
//   passou_dois_meses  o mês anterior fechou acima de 150 E o corrente já
//                      passou de 150
//
// Falha na contagem: resposta neutra (limite null), nunca erro. O app
// esconde o aviso e o resto da tela segue.
// ============================================================
'use strict';

const { STATUS_GRUPOS } = require('./relatorioNotas');
const { nomeDaLoja } = require('../utils/nomeDaLoja');

// O limite mora AQUI e só aqui.
const LIMITE_ESSENCIAL = 150;
// "perto" a partir de 80% do limite (120 de 150).
const FRACAO_PERTO = 0.8;
const FUSO = 'America/Sao_Paulo';
const DOMINIO_INTERNO = '@getaura.com.br';

const STATUS_QUE_CONTAM = [...STATUS_GRUPOS.autorizada, ...STATUS_GRUPOS.cancelada];
// Assinatura do Essencial que tem limite: ativa ou em atraso. 'trial',
// 'pending' (nunca pagou), cancelada e afins ficam sem limite.
const ASSINATURA_COM_LIMITE = ['active', 'overdue'];

// Filial segue a matriz (plano e assinatura), como o waEssencial.
const JOIN_MATRIZ = 'LEFT JOIN companies m ON m.id = c.billing_owner_company_id AND m.id <> c.id';
const ef = (col) => `(CASE WHEN m.id IS NOT NULL THEN m.${col} ELSE c.${col} END)`;

const SQL_SITUACAO = `
  SELECT c.id,
         ${ef('plan')}::text AS plano,
         ${ef('billing_status')}::text AS billing_status,
         EXISTS (SELECT 1 FROM users u
                  WHERE u.id IN (c.owner_id, m.owner_id)
                    AND (u.is_staff IS TRUE
                         OR lower(COALESCE(u.email, '')) LIKE '%${DOMINIO_INTERNO}')) AS conta_interna
    FROM companies c
    ${JOIN_MATRIZ}
   WHERE c.id = ANY($1::uuid[])`;

/**
 * Limite de notas da empresa, ou null quando ela não tem limite.
 * Recebe a linha de SQL_SITUACAO ({ plano, billing_status, conta_interna }).
 */
function limiteDaEmpresa(empresa) {
  if (!empresa) return null;
  if (String(empresa.plano || '').toLowerCase() !== 'essencial') return null;
  if (!ASSINATURA_COM_LIMITE.includes(String(empresa.billing_status || '').toLowerCase())) return null;
  if (empresa.conta_interna === true) return null;
  // Gancho para o pacote extra de notas (não existe hoje): quando houver um
  // limite por empresa (ex.: companies.limite_notas, com migration e guarda
  // de 42703), ele entra aqui e sobrepõe o do plano:
  //   const proprio = Number(empresa.limite_notas);
  //   if (Number.isInteger(proprio) && proprio > 0) return proprio;
  return LIMITE_ESSENCIAL;
}

/** Estado do aviso. null quando não há limite. */
function estadoDoLimite({ limite, usadas, mesAnterior }) {
  if (limite == null) return null;
  const n = Number(usadas) || 0;
  if (n > limite) {
    return mesAnterior != null && Number(mesAnterior) > limite ? 'passou_dois_meses' : 'passou';
  }
  if (n >= Math.ceil(limite * FRACAO_PERTO)) return 'perto';
  return 'dentro';
}

/** 'AAAA-MM' do instante, no horário de São Paulo. */
function mesDe(agora = new Date()) {
  const partes = new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit' })
    .formatToParts(agora);
  const ano = partes.find((p) => p.type === 'year').value;
  const mes = partes.find((p) => p.type === 'month').value;
  return `${ano}-${mes}`;
}

function respostaNeutra(agora = new Date()) {
  return { limite: null, usadas: 0, estado: null, mes: mesDe(agora), mes_anterior: null };
}

// Notas do mês corrente e do anterior, numa consulta. $1 empresa, $2 agora,
// $3 status que contam.
const SQL_CONTAGEM = `
WITH m AS (
  SELECT date_trunc('month', $2::timestamptz AT TIME ZONE '${FUSO}') AS ini_local
), lim AS (
  SELECT ((ini_local - interval '1 month') AT TIME ZONE '${FUSO}') AS ini_anterior,
         (ini_local AT TIME ZONE '${FUSO}')                        AS ini_atual,
         ((ini_local + interval '1 month') AT TIME ZONE '${FUSO}') AS fim_atual
    FROM m
), amb AS (
  SELECT (SELECT ambiente FROM nfce_config WHERE company_id = $1 ORDER BY updated_at DESC NULLS LAST LIMIT 1) AS nfce,
         (SELECT ambiente FROM nfse_config WHERE company_id = $1 ORDER BY updated_at DESC NULLS LAST LIMIT 1) AS nfse
), notas AS (
  SELECT COALESCE(e.authorized_at, e.created_at) AS quando
    FROM nfce_emissions e, amb, lim
   WHERE e.company_id = $1
     -- só os dois meses: o LIKE no XML não varre o histórico da loja
     AND COALESCE(e.authorized_at, e.created_at) >= lim.ini_anterior
     AND COALESCE(e.authorized_at, e.created_at) <  lim.fim_atual
     AND (e.tipo IS NULL OR e.tipo IN ('nfce', 'nfe'))
     AND lower(btrim(COALESCE(e.status, ''))) = ANY($3::text[])
     AND COALESCE(e.protocolo, '') NOT LIKE 'HOMOLOG-%'
     AND CASE
           WHEN e.xml_signed LIKE '%<tpAmb>1</tpAmb>%' THEN true
           WHEN e.xml_signed LIKE '%<tpAmb>2</tpAmb>%' THEN false
           ELSE COALESCE(amb.nfce, '') = 'producao'
         END
  UNION ALL
  SELECT COALESCE(n.issued_at, n.created_at) AS quando
    FROM nfse n, amb, lim
   WHERE n.company_id = $1
     AND COALESCE(n.issued_at, n.created_at) >= lim.ini_anterior
     AND COALESCE(n.issued_at, n.created_at) <  lim.fim_atual
     AND lower(btrim(COALESCE(n.status, ''))) = ANY($3::text[])
     AND n.source_type IS DISTINCT FROM 'teste'
     AND COALESCE(btrim(n.dps_serie), '') <> '49999'
     AND (n.ambiente = 'producao' OR (n.ambiente IS NULL AND COALESCE(amb.nfse, '') = 'producao'))
)
SELECT COUNT(*) FILTER (WHERE quando >= lim.ini_atual AND quando < lim.fim_atual)::int     AS usadas,
       COUNT(*) FILTER (WHERE quando >= lim.ini_anterior AND quando < lim.ini_atual)::int AS mes_anterior
  FROM lim
  LEFT JOIN notas ON notas.quando >= lim.ini_anterior AND notas.quando < lim.fim_atual
 GROUP BY lim.ini_atual`;

async function contarNotas(db, companyId, agora = new Date()) {
  const { rows } = await db.query(SQL_CONTAGEM, [companyId, agora.toISOString(), STATUS_QUE_CONTAM]);
  const r = rows[0] || {};
  return { usadas: Number(r.usadas) || 0, mesAnterior: Number(r.mes_anterior) || 0 };
}

async function situacoes(db, ids) {
  const { rows } = await db.query(SQL_SITUACAO, [ids]);
  return new Map(rows.map((r) => [r.id, r]));
}

async function respostaDe(db, empresa, agora) {
  const limite = limiteDaEmpresa(empresa);
  if (limite == null) return respostaNeutra(agora);
  const { usadas, mesAnterior } = await contarNotas(db, empresa.id, agora);
  return {
    limite,
    usadas,
    estado: estadoDoLimite({ limite, usadas, mesAnterior }),
    mes: mesDe(agora),
    mes_anterior: mesAnterior,
  };
}

/**
 * Resposta de GET /companies/:id/notas/limite. Nunca lança: qualquer falha
 * vira a resposta neutra (limite null).
 */
async function limiteDeNotas(db, companyId, { agora = new Date() } = {}) {
  try {
    const mapa = await situacoes(db, [companyId]);
    const empresa = mapa.get(companyId);
    if (!empresa) return respostaNeutra(agora);
    return await respostaDe(db, empresa, agora);
  } catch (err) {
    console.error('[limiteDeNotas] contagem falhou:', err && err.message);
    return respostaNeutra(agora);
  }
}

/**
 * Visão "Todas as lojas": uma linha por loja do usuário que tem limite.
 * Nada se soma. Loja cuja contagem falhar fica fora (as outras seguem).
 * Nunca lança.
 */
async function limiteDasLojas(db, userId, { agora = new Date() } = {}) {
  const saida = { mes: mesDe(agora), lojas: [] };
  try {
    const { rows: lojas } = await db.query(
      `SELECT DISTINCT ON (c.id) c.id, c.legal_name, c.trade_name, c.is_primary, c.created_at
         FROM companies c
         LEFT JOIN company_members cm
           ON cm.company_id = c.id AND cm.user_id = $1
          AND cm.status = 'active' AND cm.is_active = true
        WHERE (c.owner_id = $1 OR cm.user_id = $1)
          AND c.is_active = true
        ORDER BY c.id`,
      [userId]
    );
    if (!lojas.length) return saida;
    lojas.sort((a, b) => {
      if (a.is_primary && !b.is_primary) return -1;
      if (!a.is_primary && b.is_primary) return 1;
      return new Date(a.created_at) - new Date(b.created_at);
    });
    const mapa = await situacoes(db, lojas.map((l) => l.id));
    for (const loja of lojas) {
      const empresa = mapa.get(loja.id);
      if (limiteDaEmpresa(empresa) == null) continue;
      try {
        const r = await respostaDe(db, empresa, agora);
        if (r.limite == null) continue;
        saida.lojas.push({ company_id: loja.id, nome: nomeDaLoja(loja, 'Empresa'), ...r });
      } catch (err) {
        console.error('[limiteDeNotas] contagem da loja falhou:', err && err.message);
      }
    }
    return saida;
  } catch (err) {
    console.error('[limiteDeNotas] lojas falhou:', err && err.message);
    return saida;
  }
}

module.exports = {
  LIMITE_ESSENCIAL,
  STATUS_QUE_CONTAM,
  ASSINATURA_COM_LIMITE,
  limiteDaEmpresa,
  estadoDoLimite,
  mesDe,
  respostaNeutra,
  contarNotas,
  limiteDeNotas,
  limiteDasLojas,
};
