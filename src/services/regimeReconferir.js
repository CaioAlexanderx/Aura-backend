// ============================================================
// AURA. — Regime tributário a conferir de novo na Receita
//
// 21/12/2026 (F1-2 parte C): o cadastro e a troca de CNPJ consultam a
// Receita (services/regimeDoCadastro) com prazo curto. Quando a consulta
// falha (prazo, fonte fora do ar) ou volta sem o dado do Simples/MEI, a
// empresa grava o regime de sempre e fica marcada em
// companies.regime_reconferir_desde (migration 529).
//
// reconferirRegimesPendentes() é a segunda tentativa: consulta de novo as
// empresas marcadas e, quando a Receita responde com o dado, grava o regime
// dela e tira a marca. A lojista que escolhe o regime à mão (Configurações,
// configuração da nota, onboarding) também tira a marca: a escolha dela vale
// e a segunda tentativa não passa por cima.
//
// Empresa que já tem nota autorizada ou cancelada (nfce_emissions ou nfse)
// fica de fora:
// o regime já saiu em nota, e ligar a nota (nfceAtivacao) não grava o regime
// nem tira a marca. A marca dela fica; ela só não é consultada nem mudada.
//
// Sem a coluna (backend no ar antes da migration) nada aqui lança: marcar e
// limpar viram no-op e a segunda tentativa devolve { disponivel: false }.
// Os logs levam só o id da empresa, nunca o CNPJ.
// ============================================================
'use strict';

const regimeDoCadastro = require('./regimeDoCadastro');

const PRAZO_RECONFERIR_MS = 10000; // fora do cadastro: cabe a cadeia inteira de fontes
const LIMITE_PADRAO = 10;          // o cnpj.ws aceita 3 consultas por minuto
const DESISTIR_APOS_DIAS = 30;     // depois disso a marca sai (fica o regime gravado)
const ESPERA_SEM_COLUNA_MS = 10 * 60 * 1000;

// Nota que saiu: os grupos "autorizada" e "cancelada" do relatório de notas
// (services/relatorioNotas.STATUS_GRUPOS), porque a cancelada foi autorizada
// antes. Inclui as variações ('emitida', 'autorizado', 'cancelado'...).
const { STATUS_GRUPOS } = require('./relatorioNotas');
const STATUS_DE_NOTA_QUE_SAIU = [...STATUS_GRUPOS.autorizada, ...STATUS_GRUPOS.cancelada];
const semNotaQueSaiu = (p) => `NOT EXISTS (SELECT 1 FROM nfce_emissions e WHERE e.company_id = c.id AND lower(btrim(COALESCE(e.status, ''))) = ANY(${p}::text[]))
          AND NOT EXISTS (SELECT 1 FROM nfse n WHERE n.company_id = c.id AND lower(btrim(COALESCE(n.status, ''))) = ANY(${p}::text[]))`;

let semColunaAte = 0;
function colunaAusente() { return Date.now() < semColunaAte; }
function anotarSemColuna(e) {
  if (e && e.code === '42703') { semColunaAte = Date.now() + ESPERA_SEM_COLUNA_MS; return true; }
  return false;
}
function _esquecerColunaAusente() { semColunaAte = 0; } // testes

// A decisão do cadastro/troca de CNPJ pede segunda tentativa?
// Só com CNPJ de 14 dígitos e sem resposta confiável da Receita.
function precisaReconferir(decisao, cnpj) {
  return !!(decisao
    && decisao.origem !== 'cpf'
    && decisao.conferido !== true
    && regimeDoCadastro.cnpjConsultavel(cnpj));
}

async function marcarParaReconferir(dbLike, companyId) {
  if (!companyId || colunaAusente()) return false;
  try {
    await dbLike.query(
      `UPDATE companies
          SET regime_reconferir_desde = COALESCE(regime_reconferir_desde, NOW())
        WHERE id = $1`,
      [companyId]
    );
    return true;
  } catch (e) {
    if (!anotarSemColuna(e)) console.warn('[regime] marca para reconferir nao gravada (empresa ' + companyId + '):', e && e.message);
    return false;
  }
}

async function limparMarca(dbLike, companyId) {
  if (!companyId || colunaAusente()) return false;
  try {
    await dbLike.query(
      `UPDATE companies SET regime_reconferir_desde = NULL
        WHERE id = $1 AND regime_reconferir_desde IS NOT NULL`,
      [companyId]
    );
    return true;
  } catch (e) {
    if (!anotarSemColuna(e)) console.warn('[regime] marca para reconferir nao limpa (empresa ' + companyId + '):', e && e.message);
    return false;
  }
}

/**
 * Segunda tentativa para as empresas marcadas. Uma consulta por vez.
 * @param {object} opts
 * @param {object} opts.db            pool (query)
 * @param {Function} [opts.lookup]    lookupCNPJ (cnpj, redis) => rf
 * @param {object} [opts.redis]
 * @param {number} [opts.limite]
 * @param {number} [opts.prazoMs]
 * @param {Function} [opts.auditar]   logAuditAction
 * @returns {Promise<{ disponivel, vistas, corrigidas, confirmadas, pendentes, desistidas, erros }>}
 */
async function reconferirRegimesPendentes({
  db,
  lookup = require('./cnpj').lookupCNPJ,
  redis = null,
  limite = LIMITE_PADRAO,
  prazoMs = PRAZO_RECONFERIR_MS,
  auditar = require('../middleware/auditLog').logAuditAction,
  agora = () => new Date(),
} = {}) {
  const resumo = { disponivel: true, vistas: 0, corrigidas: 0, confirmadas: 0, pendentes: 0, desistidas: 0, erros: 0 };
  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT c.id, c.cnpj, c.tax_regime, c.regime_reconferir_desde
         FROM companies c
        WHERE c.regime_reconferir_desde IS NOT NULL
          AND ${semNotaQueSaiu('$2')}
        ORDER BY c.regime_reconferir_desde ASC
        LIMIT $1`,
      [limite, STATUS_DE_NOTA_QUE_SAIU]
    ));
  } catch (e) {
    if (anotarSemColuna(e)) return { ...resumo, disponivel: false };
    throw e;
  }
  resumo.vistas = rows.length;

  for (const c of rows) {
    try {
      const cnpj = regimeDoCadastro.cnpjConsultavel(c.cnpj);
      if (!cnpj) {
        // A empresa ficou sem CNPJ de 14 dígitos: não há o que consultar.
        await limparMarca(db, c.id);
        resumo.desistidas += 1;
        continue;
      }
      const { resultado } = regimeDoCadastro.consultarReceita(lookup, cnpj, redis, { prazoMs });
      const receita = await resultado;
      // O regime gravado entra como o "corpo": fora do Simples, Presumido ou
      // Real escolhido continua (a Receita não distingue os dois).
      const decisao = regimeDoCadastro.decidirRegime({ temCpf: false, regimeDoCorpo: c.tax_regime, receita });

      if (decisao.conferido && decisao.regime) {
        const { rows: gravada } = await db.query(
          `UPDATE companies c
              SET tax_regime = $2::tax_regime, regime_reconferir_desde = NULL, updated_at = NOW()
            WHERE c.id = $1 AND c.regime_reconferir_desde IS NOT NULL
              AND ${semNotaQueSaiu('$3')}
            RETURNING c.id`,
          [c.id, decisao.regime, STATUS_DE_NOTA_QUE_SAIU]
        );
        if (!gravada.length) continue; // a lojista escolheu o regime, ou saiu nota, no meio do caminho
        if (decisao.regime !== c.tax_regime) {
          resumo.corrigidas += 1;
          await auditar(null, c.id, 'tax_regime.changed',
            'Regime fiscal pela Receita: ' + (c.tax_regime || '-') + ' -> ' + decisao.regime,
            { de: c.tax_regime || null, para: decisao.regime, origem: 'receita_reconferida' });
        } else {
          resumo.confirmadas += 1;
        }
        console.log('[regime] reconferido ' + JSON.stringify({ company_id: c.id, de: c.tax_regime || null, para: decisao.regime }));
        continue;
      }

      const desde = c.regime_reconferir_desde ? new Date(c.regime_reconferir_desde) : agora();
      const dias = (agora().getTime() - desde.getTime()) / 86400000;
      if (dias >= DESISTIR_APOS_DIAS) {
        await limparMarca(db, c.id);
        resumo.desistidas += 1;
        console.warn('[regime] reconferir desistiu apos ' + DESISTIR_APOS_DIAS + ' dias ' + JSON.stringify({ company_id: c.id, motivo: decisao.motivo }));
      } else {
        resumo.pendentes += 1;
      }
    } catch (e) {
      resumo.erros += 1;
      console.warn('[regime] reconferir falhou (empresa ' + c.id + '):', e && e.message);
    }
  }
  return resumo;
}

module.exports = {
  PRAZO_RECONFERIR_MS,
  LIMITE_PADRAO,
  DESISTIR_APOS_DIAS,
  precisaReconferir,
  marcarParaReconferir,
  limparMarca,
  reconferirRegimesPendentes,
  STATUS_DE_NOTA_QUE_SAIU,
  _esquecerColunaAusente,
};
