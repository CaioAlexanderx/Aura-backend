// Testa apenas a lógica pura de cálculo — sem banco
// 14/12/2026: além das cópias antigas abaixo, testa as funções REAIS do
// service (período livre, teto do crediário, arredondamento). O cálculo com
// banco está em __tests__/comissaoRegimeCaixa.banco.test.js.
const {
  resolveCommissionRange, baseCrediarioNoPeriodo, commissionFrom, hojeSP,
} = require('../../src/services/commission');
const { camposDeVinculo } = require('../../src/routes/employees');

// Cálculo inline (extração da lógica do service para teste isolado)
function calcCommission(total_sales, commission_rate) {
  return Math.round(total_sales * commission_rate) / 100;
}

function getStatus(achieved, goal_amount) {
  if (!goal_amount) return 'no_goal';
  const pct = Math.round((achieved / goal_amount) * 100);
  if (pct >= 100) return 'achieved';
  if (pct >= 75)  return 'on_track';
  return 'behind';
}

function parseMonth(str) {
  if (!str) return null;
  if (!/^\d{4}-\d{2}$/.test(str)) return null;
  const [, m] = str.split('-').map(Number);
  if (m < 1 || m > 12) return null;
  return str;
}

describe('calcCommission', () => {
  test('5% sobre R$1.000 = R$50', () => {
    expect(calcCommission(1000, 5)).toBe(50);
  });
  test('2.5% sobre R$1.200 = R$30', () => {
    expect(calcCommission(1200, 2.5)).toBe(30);
  });
  test('10% sobre R$0 = R$0', () => {
    expect(calcCommission(0, 10)).toBe(0);
  });
  test('arredondamento correto', () => {
    // 3% de R$100.01 = R$3.0003 → R$3
    expect(calcCommission(100.01, 3)).toBe(3);
  });
});

describe('getStatus', () => {
  test('sem meta = no_goal', () => {
    expect(getStatus(500, null)).toBe('no_goal');
    expect(getStatus(0, 0)).toBe('no_goal');
  });
  test('100% = achieved', () => {
    expect(getStatus(1000, 1000)).toBe('achieved');
    expect(getStatus(1200, 1000)).toBe('achieved');
  });
  test('75-99% = on_track', () => {
    expect(getStatus(750, 1000)).toBe('on_track');
    expect(getStatus(990, 1000)).toBe('on_track');
  });
  test('< 75% = behind', () => {
    expect(getStatus(500, 1000)).toBe('behind');
    expect(getStatus(0, 1000)).toBe('behind');
  });
});

describe('parseMonth', () => {
  test('formato válido', () => {
    expect(parseMonth('2026-03')).toBe('2026-03');
    expect(parseMonth('2025-12')).toBe('2025-12');
  });
  test('mês inválido', () => {
    expect(parseMonth('2026-00')).toBeNull();
    expect(parseMonth('2026-13')).toBeNull();
  });
  test('formato errado', () => {
    expect(parseMonth('202603')).toBeNull();
    expect(parseMonth('2026-3')).toBeNull();
    expect(parseMonth(null)).toBeNull();
  });
});

describe('resolveCommissionRange (service real)', () => {
  // 14/12/2026 12:00 em SP = 15:00 UTC
  const AGORA = Date.parse('2026-12-14T15:00:00Z');

  test('sem nada = mês corrente em SP', () => {
    expect(resolveCommissionRange({}, AGORA)).toEqual({ from: '2026-12-01', to: '2026-12-31', reference_month: '2026-12' });
  });
  test('virada do mês usa o fuso de SP, não UTC', () => {
    // 01/01/2027 01:00 UTC = 31/12/2026 22:00 em SP
    expect(resolveCommissionRange({}, Date.parse('2027-01-01T01:00:00Z')).reference_month).toBe('2026-12');
    expect(hojeSP(Date.parse('2027-01-01T01:00:00Z'))).toBe('2026-12-31');
  });
  test('month=YYYY-MM vira o mês inteiro (fevereiro bissexto)', () => {
    expect(resolveCommissionRange({ month: '2028-02' })).toEqual({ from: '2028-02-01', to: '2028-02-29', reference_month: '2028-02' });
  });
  test('from/to livres (semana, quinzena, bimestre, personalizado)', () => {
    expect(resolveCommissionRange({ from: '2026-12-01', to: '2026-12-15' })).toEqual({ from: '2026-12-01', to: '2026-12-15', reference_month: null });
    expect(resolveCommissionRange({ from: '2026-11-01', to: '2026-12-31' }).error).toBeUndefined();
  });
  test('erros', () => {
    expect(resolveCommissionRange({ from: '2026-12-10', to: '2026-12-01' }).error).toBeTruthy();
    expect(resolveCommissionRange({ from: '2026-02-30', to: '2026-03-01' }).error).toBeTruthy();
    expect(resolveCommissionRange({ from: '2026-12-01' }).error).toBeTruthy();
    expect(resolveCommissionRange({ from: '2024-01-01', to: '2026-12-31' }).error).toBeTruthy();
    expect(resolveCommissionRange({ month: '2026-13' }).error).toBeTruthy();
  });
});

describe('baseCrediarioNoPeriodo (regime de caixa)', () => {
  test('conta só o que entrou no período', () => {
    expect(baseCrediarioNoPeriodo(100, 250, 300)).toBe(150);
  });
  test('pagamento parcial conta pelo valor pago', () => {
    expect(baseCrediarioNoPeriodo(0, 37.5, 300)).toBe(37.5);
  });
  test('recebimento a mais não passa do valor da venda', () => {
    expect(baseCrediarioNoPeriodo(250, 400, 300)).toBe(50);
    expect(baseCrediarioNoPeriodo(300, 400, 300)).toBe(0);
  });
  test('nada recebido = zero', () => {
    expect(baseCrediarioNoPeriodo(0, 0, 300)).toBe(0);
  });
});

describe('commissionFrom', () => {
  test('arredonda em centavos', () => {
    expect(commissionFrom(14819.14, 10)).toBe(1481.91);
    expect(commissionFrom(100.01, 3)).toBe(3);
    expect(commissionFrom(0, 10)).toBe(0);
  });
});

describe('camposDeVinculo (cadastro CLT x freelancer)', () => {
  test('sem campo, cadastro novo nasce CLT', () => {
    expect(camposDeVinculo({}, { criando: true }).campos).toEqual({ employment_type: 'clt' });
  });
  test('freelancer com diária', () => {
    expect(camposDeVinculo({ employment_type: 'freelancer', freelancer_pay_unit: 'diaria', freelancer_rate: '150,50', commission_period: 'semanal' }, { criando: true }).campos)
      .toEqual({ employment_type: 'freelancer', freelancer_pay_unit: 'diaria', freelancer_rate: 150.5, commission_period: 'semanal' });
  });
  test('voltar para CLT limpa os campos de freelancer', () => {
    expect(camposDeVinculo({ employment_type: 'clt' }).campos)
      .toEqual({ employment_type: 'clt', freelancer_pay_unit: null, freelancer_rate: null });
  });
  test('valores inválidos', () => {
    expect(camposDeVinculo({ employment_type: 'pj' }).error).toBeTruthy();
    expect(camposDeVinculo({ freelancer_pay_unit: 'mes' }).error).toBeTruthy();
    expect(camposDeVinculo({ freelancer_rate: -1 }).error).toBeTruthy();
    expect(camposDeVinculo({ commission_period: 'anual' }).error).toBeTruthy();
  });
  test('PATCH sem campos de vínculo não mexe em nada', () => {
    expect(camposDeVinculo({ name: 'x' }).campos).toEqual({});
  });
});
