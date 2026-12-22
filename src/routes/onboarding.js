// ============================================================
// AURA. — CORE-01: Onboarding
// Fluxo: CNPJ → RF → detecção regime/vertical → perfil → done
//
// REGRA: vertical NUNCA é ativada automaticamente.
// A detecção por CNAE serve apenas como referência para pitch.
// Ativação real: toggle no painel Gestão Aura após contratação do Add-on.
// ============================================================
const router  = require('express').Router({ mergeParams: true });
const db      = require('../config/database');
const { normalizarTelefone } = require('../utils/telefone');
const { requireAuth } = require('../middleware/auth');
const { lookupCNPJ, validateCNPJ, sanitizeCNPJ } = require('../services/cnpj');
const { suggestSegmentFromCnae, extrasSugeridosDoCnae, normalizeCnae } = require('../services/segment');
const regimeLog = require('../services/regimeLog');
const regimeReconferir = require('../services/regimeReconferir');

let redis = null;
try { redis = require('../config/redis').default || require('../config/redis'); } catch (_) {}

// Rate limit CNPJ: 10 lookups/hora por IP
async function _checkRateLimit(ip) {
  if (!redis) return true;
  const key = `rl:cnpj:${ip}`;
  try {
    const cnt = await redis.incr(key);
    if (cnt === 1) await redis.expire(key, 3600);
    return cnt <= 10;
  } catch (_) { return true; }
}

const STEPS = ['cnpj', 'regime', 'perfil', 'done'];
function nextStep(current) {
  const idx = STEPS.indexOf(current);
  return idx < STEPS.length - 1 ? STEPS[idx + 1] : 'done';
}

// ── ROTAS PÚBLICAS ────────────────────────────────────────────

// POST /onboarding/cnpj-lookup
router.post('/cnpj-lookup', async (req, res) => {
  const { cnpj } = req.body;
  if (!cnpj) return res.status(400).json({ error: 'cnpj obrigatório' });
  if (!validateCNPJ(cnpj))
    return res.status(400).json({ error: 'CNPJ inválido' });

  const ip = req.ip || 'unknown';
  if (!(await _checkRateLimit(ip)))
    return res.status(429).json({ error: 'Limite de consultas atingido. Tente novamente em 1 hora.' });

  try {
    // 28/10/2026: [REGIME] regime da Receita, provedor e erro (services/regimeLog).
    const data = await regimeLog.lookupComLog(lookupCNPJ, 'cnpj-lookup')(cnpj, redis);
    if (!data.is_active) {
      return res.status(422).json({
        error: 'CNPJ com situação irregular na Receita Federal.',
        situation: data.rf_situation,
      });
    }
    // 05/10/2026: frente sugerida pelo CNAE para o passo "Qual e o seu
    // ramo?" do cadastro. Calculada aqui (e nao no servico) para valer
    // tambem para o que ja esta no cache de 24h. Os campos de antes ficam:
    // cnae_principal continua o objeto {code, description}; os novos sao
    // cnae_codigo/cnae_descricao (strings) e suggested_segment.
    const principal = data.cnae_principal || null;
    res.json({
      ...data,
      cnae_codigo: normalizeCnae(principal),
      cnae_descricao: (principal && typeof principal === 'object' ? principal.description : '') || '',
      suggested_segment: suggestSegmentFromCnae(principal, data.cnaes_secundarios),
      // 18/12/2026 (Mecanica fase 1): extras que o cadastro pre-marca (oficina -> ['os']).
      extras_sugeridos: extrasSugeridosDoCnae(principal, data.cnaes_secundarios),
    });
  } catch (e) {
    // 503: nenhuma fonte da Receita respondeu (INC-2026-10-19-03)
    const status = e.status === 503                     ? 503
                 : e.message.includes('não encontrado') ? 404
                 : e.message.includes('Limite')         ? 429 : 500;
    res.status(status).json({ error: e.message });
  }
});

// ── ROTAS AUTENTICADAS ────────────────────────────────────────

// GET /companies/:id/onboarding
router.get('/', requireAuth, async (req, res) => {
  const cid = req.params.id;
  try {
    const { rows: companies } = await db.query(
      `SELECT c.onboarding_step, c.onboarding_completed_at,
              c.tax_regime, c.vertical_active, c.cnpj, c.legal_name,
              c.trade_name, c.cnaes, c.legal_nature, c.company_size,
              c.rf_situation, c.address_city, c.address_state,
              c.suggested_vertical,
              os.rf_data, os.step_cnpj_done, os.step_regime_done,
              os.step_perfil_done
       FROM companies c
       LEFT JOIN onboarding_sessions os ON os.company_id = c.id
       WHERE c.id = $1 AND c.owner_id = $2`,
      [cid, req.user.id]
    );
    if (!companies.length)
      return res.status(404).json({ error: 'Empresa não encontrada' });

    const c = companies[0];
    res.json({
      step:       c.onboarding_step || 'cnpj',
      completed:  !!c.onboarding_completed_at,
      completed_at: c.onboarding_completed_at,
      steps_done: {
        cnpj:     c.step_cnpj_done     || false,
        regime:   c.step_regime_done   || false,
        perfil:   c.step_perfil_done   || false,
      },
      company: {
        cnpj:            c.cnpj,
        legal_name:      c.legal_name,
        trade_name:      c.trade_name,
        tax_regime:      c.tax_regime,
        vertical_active: c.vertical_active, // null até equipe Aura ativar
        suggested_vertical: c.suggested_vertical, // sugestão baseada no CNAE (para pitch)
        cnaes:           c.cnaes,
        legal_nature:    c.legal_nature,
        company_size:    c.company_size,
        rf_situation:    c.rf_situation,
        city:            c.address_city,
        state:           c.address_state,
      },
      rf_data: c.rf_data || null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /companies/:id/onboarding/step/cnpj
router.post('/step/cnpj', requireAuth, async (req, res) => {
  const cid = req.params.id;
  const { cnpj } = req.body;
  if (!cnpj) return res.status(400).json({ error: 'cnpj obrigatório' });
  if (!validateCNPJ(cnpj))
    return res.status(400).json({ error: 'CNPJ inválido' });

  const ip = req.ip || 'unknown';
  if (!(await _checkRateLimit(ip)))
    return res.status(429).json({ error: 'Limite de consultas atingido' });

  try {
    const { rows } = await db.query(
      `SELECT id FROM companies WHERE id=$1 AND owner_id=$2`, [cid, req.user.id]
    );
    if (!rows.length) return res.status(403).json({ error: 'Acesso negado' });

    const rf = await lookupCNPJ(cnpj, redis);
    if (!rf.is_active)
      return res.status(422).json({ error: 'CNPJ com situação irregular na RF.', situation: rf.rf_situation });

    const client = await db.connect();
    try {
      await client.query('BEGIN');

      // REGRA: suggested_vertical é salvo como REFERÊNCIA para pitch.
      // vertical_active permanece NULL — só a equipe Aura ativa via Gestão Aura.
      await client.query(
        `UPDATE companies SET
           cnpj             = $1,  tax_id          = $1,
           legal_name       = $2,  trade_name      = COALESCE(NULLIF($3,''), trade_name),
           legal_nature     = $4,  legal_nature_code = $5,
           company_size     = $6,  rf_situation    = $7,
           opening_date     = $8,
           cnaes            = $9,
           address_street   = COALESCE(NULLIF($10,''), address_street),
           address_number   = COALESCE(NULLIF($11,''), address_number),
           address_complement=COALESCE(NULLIF($12,''), address_complement),
           address_district = COALESCE(NULLIF($13,''), address_district),
           address_city     = COALESCE(NULLIF($14,''), address_city),
           address_state    = COALESCE(NULLIF($15,''), address_state),
           address_zip      = COALESCE(NULLIF($16,''), address_zip),
           suggested_vertical = $17,
           onboarding_step  = 'regime',
           updated_at       = NOW()
         WHERE id = $18`,
        [
          rf.cnpj_raw, rf.legal_name, rf.trade_name,
          rf.legal_nature, rf.legal_nature_code, rf.company_size,
          rf.rf_situation, rf.opening_date || null,
          JSON.stringify({ principal: rf.cnae_principal, secundarios: rf.cnaes_secundarios }),
          rf.address_street, rf.address_number, rf.address_complement,
          rf.address_district, rf.address_city, rf.address_state, rf.address_zip,
          rf.suggested_vertical, // salva como sugestão, NÃO ativa
          cid,
        ]
      );

      await client.query(
        `INSERT INTO onboarding_sessions (company_id, current_step, rf_data, step_cnpj_done)
         VALUES ($1, 'regime', $2, TRUE)
         ON CONFLICT (company_id) DO UPDATE
           SET current_step    = 'regime',
               rf_data         = $2,
               step_cnpj_done  = TRUE,
               updated_at      = NOW()`,
        [cid, JSON.stringify(rf)]
      );

      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally { client.release(); }

    res.json({
      next_step: 'regime',
      suggestions: {
        tax_regime: rf.suggested_regime,
        vertical:   rf.suggested_vertical, // sugestão para pitch — NÃO ativação
        is_mei:     rf.is_mei,
      },
      rf_data: rf,
    });
  } catch (e) {
    // 503: nenhuma fonte da Receita respondeu (INC-2026-10-19-03)
    const status = e.status === 503                     ? 503
                 : e.message.includes('não encontrado') ? 404
                 : e.message.includes('Limite')         ? 429 : 500;
    res.status(status).json({ error: e.message });
  }
});

// POST /companies/:id/onboarding/step/regime
router.post('/step/regime', requireAuth, async (req, res) => {
  const cid = req.params.id;
  const { tax_regime } = req.body;
  const validRegimes = ['mei','simples_nacional','lucro_presumido','lucro_real'];
  if (!tax_regime || !validRegimes.includes(tax_regime))
    return res.status(400).json({ error: `tax_regime deve ser: ${validRegimes.join(' | ')}` });

  try {
    const { rows } = await db.query(
      `SELECT id, tax_regime FROM companies WHERE id=$1 AND owner_id=$2`, [cid, req.user.id]
    );
    if (!rows.length) return res.status(403).json({ error: 'Acesso negado' });

    const prevRegime = rows[0].tax_regime;
    await db.query(
      `UPDATE companies SET tax_regime=$1, onboarding_step='perfil', updated_at=NOW() WHERE id=$2`,
      [tax_regime, cid]
    );
    await db.query(
      `INSERT INTO onboarding_sessions (company_id, current_step, step_regime_done)
       VALUES ($1,'perfil',TRUE)
       ON CONFLICT (company_id) DO UPDATE
         SET current_step=CASE WHEN current_step='regime' THEN 'perfil' ELSE current_step END,
             step_regime_done=TRUE, updated_at=NOW()`,
      [cid]
    );
    if (prevRegime !== tax_regime) {
      await db.query(
        `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, old_value, new_value)
         VALUES ($1,$2,'tax_regime.changed','company',$1,$3,$4)`,
        [cid, req.user.id, JSON.stringify({tax_regime:prevRegime}), JSON.stringify({tax_regime})]
      );
    }
    // 21/12/2026 (F1-2 parte C): a lojista confirmou o regime; a segunda
    // consulta à Receita (services/regimeReconferir) não passa por cima.
    await regimeReconferir.limparMarca(db, cid);
    res.json({ next_step: 'perfil', tax_regime });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /companies/:id/onboarding/step/perfil
// Último step — conclui o onboarding
router.post('/step/perfil', requireAuth, async (req, res) => {
  const cid = req.params.id;
  const { trade_name, email, name } = req.body;
  // 10/11/2026: +55 sai antes de gravar; digitos a mais, 400 (nunca corta).
  const tel = normalizarTelefone(req.body.phone);
  if (!tel.ok) return res.status(400).json({ error: tel.error, code: tel.code, field: 'phone' });
  const phone = tel.valor;
  try {
    const { rows } = await db.query(
      `SELECT id FROM companies WHERE id=$1 AND owner_id=$2`, [cid, req.user.id]
    );
    if (!rows.length) return res.status(403).json({ error: 'Acesso negado' });

    await db.query(
      `UPDATE companies SET
         trade_name = COALESCE($1, trade_name),
         phone      = COALESCE($2, phone),
         email      = COALESCE($3, email),
         legal_name = COALESCE($4, legal_name),
         onboarding_step = 'done',
         onboarding_completed_at = NOW(),
         updated_at = NOW()
       WHERE id = $5`,
      [trade_name||null, phone||null, email||null, name||null, cid]
    );
    await db.query(
      `INSERT INTO onboarding_sessions (company_id, current_step, step_perfil_done, completed_at)
       VALUES ($1,'done',TRUE,NOW())
       ON CONFLICT (company_id) DO UPDATE
         SET current_step='done',
             step_perfil_done=TRUE, completed_at=NOW(), updated_at=NOW()`,
      [cid]
    );
    res.json({
      next_step: 'done',
      onboarding_complete: true,
      message: 'Onboarding concluído!',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /companies/:id/onboarding/restart
router.post('/restart', requireAuth, async (req, res) => {
  const cid = req.params.id;
  try {
    const { rows } = await db.query(
      `SELECT id FROM companies WHERE id=$1 AND owner_id=$2`, [cid, req.user.id]
    );
    if (!rows.length) return res.status(403).json({ error: 'Acesso negado' });
    await db.query(
      `UPDATE companies SET onboarding_step='cnpj', onboarding_completed_at=NULL WHERE id=$1`, [cid]
    );
    await db.query(`DELETE FROM onboarding_sessions WHERE company_id=$1`, [cid]);
    res.json({ ok: true, step: 'cnpj' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
