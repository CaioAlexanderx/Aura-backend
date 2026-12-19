// ============================================================
// AURA. — Servico de Obrigacoes Fiscais (BE-10 + Fase 2)
// Adicionado: Anexo V + selecao automatica III/V + calculo FGTS
//
// LINGUAGEM INVIOLAVEL:
//   SEMPRE: "estimativa", "apoio contabil", "informativo"
//   NUNCA: "declaracao oficial", "transmissao", "assessoria tributaria"
// ============================================================

const db = require('../config/database');
const { consultaSoClt } = require('../utils/vinculoDoFuncionario');
// Reforma 2027 (F1-1): limite e boleto do MEI por ano vem de services/meiAnual
// (fonte unica). Antes: R$ 81.000 e R$ 75,90 fixos aqui.
const meiAnual = require('./meiAnual');

// Anexo III — Simples Nacional (servicos com Fator R >= 28%)
const SN_ANEXO_III = [
  { max: 180000,   rate: 0.06,   deduction: 0        },
  { max: 360000,   rate: 0.1112, deduction: 9360     },
  { max: 720000,   rate: 0.135,  deduction: 17640    },
  { max: 1800000,  rate: 0.16,   deduction: 35640    },
  { max: 3600000,  rate: 0.21,   deduction: 125640   },
  { max: 4800000,  rate: 0.33,   deduction: 648000   },
];

// C4-02: Anexo V — Simples Nacional (servicos com Fator R < 28%)
const SN_ANEXO_V = [
  { max: 180000,   rate: 0.155,  deduction: 0        },
  { max: 360000,   rate: 0.18,   deduction: 4500     },
  { max: 720000,   rate: 0.195,  deduction: 9900     },
  { max: 1800000,  rate: 0.205,  deduction: 17100    },
  { max: 3600000,  rate: 0.23,   deduction: 62100    },
  { max: 4800000,  rate: 0.305,  deduction: 540000   },
];

// activityType: 'commerce' | 'services' | 'both' (ou comercio/servico/ambos).
// ano: ano da COMPETENCIA (padrao: a do boleto que vence neste mes, o mes
// anterior em Sao Paulo; o boleto de 20/01/2027 e de dez/2026).
// INSS desconhecido no ano (salario minimo ainda nao confirmado): inss e
// total saem null e boleto_confirmado false; nunca um valor chutado.
function calculateMEIDAS(activityType = 'services', ano = meiAnual.competenciaDoBoleto().ano) {
  const b = meiAnual.boletoDoMes(ano, meiAnual.normalizarAtividade(activityType) || 'servico');
  return {
    ano:     b.ano,
    atividade: b.atividade,
    inss:    b.inss,
    icms:    b.icms,
    iss:     b.iss,
    cbs_ibs: b.cbs_ibs,
    parte_conhecida: b.parte_conhecida,
    total:   b.total,
    boleto_confirmado: b.boleto_confirmado,
    label:   'Estimativa DAS-MEI',
    disclaimer: b.boleto_confirmado
      ? 'Valor estimado com base na tabela vigente. Confirme no Portal do Empreendedor antes de pagar.'
      : `O INSS de ${b.ano} depende do salário mínimo do ano, que ainda não saiu. Confira o valor do boleto no Portal do Empreendedor antes de pagar.`,
  };
}

// C4-02: Calcula DAS com selecao automatica Anexo III/V baseada no Fator R
function calculateSNDAS(revenue12months, currentMonthRevenue, fatorR = null) {
  if (revenue12months <= 0 || currentMonthRevenue <= 0) {
    return { estimated_rate: 0, estimated_das: 0, anexo: 'III', label: 'Estimativa PGDAS-D', disclaimer: '' };
  }

  // Selecionar anexo baseado no Fator R
  const useAnexoV = fatorR !== null && fatorR < 28;
  const table = useAnexoV ? SN_ANEXO_V : SN_ANEXO_III;
  const anexo = useAnexoV ? 'V' : 'III';

  const bracket = table.find(b => revenue12months <= b.max) || table[table.length - 1];
  const nominalRate = bracket.rate;
  const effectiveRate = ((revenue12months * nominalRate) - bracket.deduction) / revenue12months;
  const estimatedDAS = parseFloat((currentMonthRevenue * effectiveRate).toFixed(2));

  return {
    revenue_12m:      parseFloat(revenue12months.toFixed(2)),
    nominal_rate_pct: parseFloat((nominalRate * 100).toFixed(2)),
    effective_rate_pct: parseFloat((effectiveRate * 100).toFixed(2)),
    estimated_das:    estimatedDAS,
    anexo:            anexo,
    fator_r:          fatorR,
    label:            'Estimativa PGDAS-D',
    disclaimer:       `Estimativa calculada com base no Anexo ${anexo}. A apuracao oficial deve ser feita pelo seu analista no Portal do Simples Nacional.`,
  };
}

// annualRevenue: vendas do ANO-CALENDARIO (meiAnual.faturamentoDoAno).
// opts.ano: ano do limite (padrao: ano corrente em Sao Paulo).
// opts.abertura: data de abertura (MEI aberto no ano tem limite proporcional).
function checkMEILimit(annualRevenue, opts = {}) {
  const ano = opts.ano || meiAnual.anoEmSaoPaulo();
  const lim = meiAnual.limiteDoAno(ano, opts.abertura);
  const sit = meiAnual.situacaoDoLimite(parseFloat(annualRevenue) || 0, lim.limite, { proporcional: lim.proporcional });

  return {
    ano,
    annual_revenue:  sit.faturamento,
    annual_limit:    lim.limite,
    limite_anual:    lim.anual,
    proporcional:    lim.proporcional,
    limite_tolerancia: sit.limite_tolerancia,
    used_pct:        sit.used_pct,
    remaining:       sit.remaining,
    alert_level:     sit.alert_level,
    faixa:           sit.faixa,
    alert_message:   sit.mensagem,
  };
}

// C4-01: Calcula FGTS para todos os empregados ativos
async function calculateFGTS(companyId, month) {
  const [y, m] = (month || '').split('-').map(Number);
  if (!y || !m) {
    const now = new Date();
    return _calcFGTS(companyId, now.getFullYear(), now.getMonth() + 1);
  }
  return _calcFGTS(companyId, y, m);
}

async function _calcFGTS(companyId, y, m) {
  const FGTS_RATE = 0.08;
  // Freelancer nao tem FGTS (migration 506).
  const { rows } = await consultaSoClt(f =>
    `SELECT id, name, role_title, salary FROM employees WHERE company_id=$1 AND status='active'${f} ORDER BY name`,
    [companyId]
  );
  const employees = rows.map(e => {
    const salary = parseFloat(e.salary || 0);
    const fgts = parseFloat((salary * FGTS_RATE).toFixed(2));
    return { id: e.id, name: e.name, role: e.role_title || '', salary, fgts };
  });
  const totalSalary = employees.reduce((s, e) => s + e.salary, 0);
  const totalFGTS = employees.reduce((s, e) => s + e.fgts, 0);
  return {
    month: `${y}-${String(m).padStart(2, '0')}`,
    rate: FGTS_RATE,
    employees,
    total_salary: totalSalary,
    total_fgts: totalFGTS,
    due_date: `${y}-${String(m).padStart(2, '0')}-07`,
    disclaimer: 'Estimativa. O recolhimento oficial deve ser feito pelo FGTS Digital (portal gov.br).',
  };
}

// Calcula INSS sobre pro-labore (GPS/DARF)
function calculateGPS(grossProlabore, inssRate = 0.11, inssCap = 7786.02, patronalRate = 0.20) {
  const base = Math.min(grossProlabore, inssCap);
  const inssRetido = parseFloat((base * inssRate).toFixed(2));
  const inssPatronal = parseFloat((grossProlabore * patronalRate).toFixed(2));
  const totalGPS = parseFloat((inssRetido + inssPatronal).toFixed(2));
  return {
    gross_prolabore: grossProlabore,
    inss_retido: inssRetido,
    inss_patronal: inssPatronal,
    total_gps: totalGPS,
    inss_rate: inssRate,
    patronal_rate: patronalRate,
    inss_cap: inssCap,
    code_receita: '1007',
    disclaimer: 'Estimativa. A guia GPS/DARF oficial deve ser gerada no portal da Receita Federal (Sicalc).',
  };
}

async function generateMonthlyObligations(companyId, referenceMonth) {
  const { rows: companyRows } = await db.query(
    `SELECT tax_regime, cnae_principal, cnaes FROM companies WHERE id = $1`, [companyId]
  );
  if (!companyRows.length) throw new Error('Empresa nao encontrada');

  const { tax_regime } = companyRows[0];
  const refDate = new Date(referenceMonth);
  const year    = refDate.getFullYear();
  const month   = refDate.getMonth() + 1;

  const obligations = [];

  if (tax_regime === 'mei') {
    const dueDate = new Date(year, month - 1, 20);
    // Boleto pela atividade da loja (CNAE); sem CNAE, servico (como antes).
    const { atividade } = meiAnual.atividadeDaLoja(companyRows[0]);
    // O DAS que vence em 20/mes e da competencia do mes anterior (Celia, D1):
    // o de jan/2027 ainda tem os numeros de 2026.
    const das = calculateMEIDAS(atividade, meiAnual.competenciaDoVencimento(year, month).ano);
    obligations.push({
      code: 'DAS_MEI', description: 'Apoio contabil — DAS-MEI',
      due_date: dueDate, reference_period: `${year}-${String(month).padStart(2,'0')}`,
      estimated_amount: das.total, disclaimer: das.disclaimer,
      checkpoint_total: 3, alerts: generateAlerts(dueDate),
    });
    // Declaracao anual: prazo 31/05, gerada no mes do prazo (o checklist faz
    // o mesmo). Antes saia em abril aqui e em maio no checklist.
    const dasn = meiAnual.DASN_SIMEI;
    if (month === dasn.mes) {
      const dasnDue = new Date(year, dasn.mes - 1, dasn.dia);
      obligations.push({
        code: 'DASN_SIMEI', description: 'Apoio contabil — DASN-SIMEI (ano anterior), prazo até 31/05',
        due_date: dasnDue, reference_period: `${year - 1}`,
        estimated_amount: null, disclaimer: 'A transmissao oficial deve ser feita pelo titular no Portal do Empreendedor.',
        checkpoint_total: 5, alerts: generateAlerts(dasnDue),
      });
    }
  }

  if (tax_regime === 'simples_nacional') {
    const dueDate = new Date(year, month - 1, 20);
    obligations.push({
      code: 'PGDAS_D', description: 'Apoio contabil — PGDAS-D',
      due_date: dueDate, reference_period: `${year}-${String(month).padStart(2,'0')}`,
      estimated_amount: null, disclaimer: 'Estimativa disponivel apos informar a receita bruta do mes.',
      checkpoint_total: 3, alerts: generateAlerts(dueDate),
    });
    if (month === 2) {
      obligations.push({
        code: 'DEFIS', description: 'Apoio contabil — DEFIS (ano anterior)',
        due_date: new Date(year, 2, 31), reference_period: `${year - 1}`,
        estimated_amount: null, disclaimer: 'A transmissao oficial da DEFIS e realizada pelo seu analista.',
        checkpoint_total: 5, alerts: generateAlerts(new Date(year, 2, 31)),
      });
    }
  }

  for (const ob of obligations) {
    await db.query(`
      INSERT INTO fiscal_obligations
        (company_id, code, description, due_date, reference_period,
         estimated_amount, checkpoint_total, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
      ON CONFLICT (company_id, code, reference_period)
        DO UPDATE SET estimated_amount = EXCLUDED.estimated_amount, updated_at = NOW()
    `, [companyId, ob.code, ob.description, ob.due_date, ob.reference_period, ob.estimated_amount, ob.checkpoint_total]);
  }

  return obligations;
}

async function getObligations(companyId, options = {}) {
  const { status, year } = options;
  const params = [companyId];
  const filters = [];
  if (status) { params.push(status); filters.push(`status = $${params.length}`); }
  if (year)   { params.push(year);   filters.push(`EXTRACT(YEAR FROM due_date) = $${params.length}`); }
  const where = filters.length ? `AND ${filters.join(' AND ')}` : '';

  const { rows } = await db.query(`
    SELECT id, code, description, due_date, reference_period,
      estimated_amount, status, checkpoint_total, checkpoint_done,
      streak_days, completed_at, created_at
    FROM fiscal_obligations WHERE company_id = $1 ${where}
    ORDER BY due_date ASC
  `, params);

  return rows.map(r => ({
    ...r,
    estimated_amount: r.estimated_amount ? parseFloat(r.estimated_amount) : null,
    days_until_due:   Math.ceil((new Date(r.due_date) - new Date()) / 86400000),
    alert_level:      getAlertLevel(r.due_date, r.status),
    disclaimer:       'Valores informativos. A transmissao oficial e responsabilidade do titular ou analista.',
  }));
}

async function updateCheckpoint(companyId, obligationId, checkpointDone) {
  const { rows } = await db.query(`
    UPDATE fiscal_obligations SET
      checkpoint_done = $1,
      status = CASE WHEN $1 >= checkpoint_total THEN 'completed' ELSE status END,
      completed_at = CASE WHEN $1 >= checkpoint_total THEN NOW() ELSE NULL END,
      updated_at = NOW()
    WHERE id = $2 AND company_id = $3 RETURNING *
  `, [checkpointDone, obligationId, companyId]);
  if (!rows.length) throw new Error('Obrigacao nao encontrada');
  return rows[0];
}

function generateAlerts(dueDate) {
  const days = Math.ceil((dueDate - new Date()) / 86400000);
  const alerts = [];
  [15, 7, 3, 1].forEach(d => { if (days <= d) alerts.push({ days_before: d, triggered: true }); });
  return alerts;
}

function getAlertLevel(dueDate, status) {
  if (status === 'completed') return null;
  const days = Math.ceil((new Date(dueDate) - new Date()) / 86400000);
  if (days < 0)  return 'overdue';
  if (days <= 3) return 'critical';
  if (days <= 7) return 'warning';
  if (days <= 15) return 'info';
  return null;
}

module.exports = {
  calculateMEIDAS, calculateSNDAS, checkMEILimit,
  calculateFGTS, calculateGPS,
  generateMonthlyObligations, getObligations, updateCheckpoint,
  SN_ANEXO_III, SN_ANEXO_V,
};
