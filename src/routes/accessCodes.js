// ============================================================
// AURA. — BE-CODES-01: Access Codes
// POST /auth/validate-code
// POST /referrals/generate   (authenticated)
// GET  /referrals/mine        (authenticated)
// ============================================================
const router = require('express').Router();
const db     = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const crypto = require('crypto');
const bannerIndicacao = require('../services/bannerIndicacaoTrial');

// 13/10/2026 (decisao do Caio): quem entra por indicacao recebe o mesmo teste
// do cadastro self-service (Negocio, 15 dias corridos desde o cadastro) e 20%
// no primeiro pagamento. Antes: Essencial, sem teste.
const REFERRAL_PLANO = 'negocio';
const REFERRAL_TRIAL_DIAS = 15;
const REFERRAL_VALIDADE_DIAS = 90;

// POST /auth/validate-code
router.post('/validate-code', async (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'code obrigatorio' });

  try {
    const { rows } = await db.query(
      `SELECT id, code, type, plan, discount_pct, trial_days, max_uses, uses, expires_at, is_active
       FROM access_codes WHERE code = $1`,
      [code.toUpperCase().trim()]
    );

    if (!rows.length) {
      return res.status(404).json({ valid: false, error: 'Codigo nao encontrado' });
    }

    const ac = rows[0];

    if (!ac.is_active) {
      return res.json({ valid: false, error: 'Codigo desativado' });
    }
    if (ac.uses >= ac.max_uses) {
      return res.json({ valid: false, error: 'Codigo ja atingiu o limite de usos' });
    }
    if (ac.expires_at && new Date(ac.expires_at) < new Date()) {
      return res.json({ valid: false, error: 'Codigo expirado' });
    }

    res.json({
      valid: true,
      type: ac.type,
      plan: ac.plan,
      discount_pct: ac.discount_pct,
      trial_days: ac.trial_days,
    });
  } catch (err) {
    console.error('validate-code error:', err);
    res.status(500).json({ error: 'Erro ao validar codigo' });
  }
});

// POST /referrals/generate
router.post('/generate', requireAuth, async (req, res) => {
  try {
    // Check if user already has a referral code
    const { rows: existing } = await db.query(
      `SELECT id, code, expires_at FROM access_codes WHERE referrer_id = $1 AND type = 'referral' AND is_active = true`,
      [req.user.id]
    );

    if (existing.length > 0) {
      // 13/10/2026: o codigo ativo mas VENCIDO era devolvido como esta e o
      // cadastro recusava com "Codigo expirado" (o link /r/<codigo> do site
      // cai no COMECAR, sem indicacao). Renova o mesmo codigo: o link que o
      // cliente ja compartilhou continua valendo.
      const vencido = existing[0].expires_at && new Date(existing[0].expires_at) < new Date();
      if (vencido) {
        await db.query(
          `UPDATE access_codes SET expires_at = NOW() + INTERVAL '${REFERRAL_VALIDADE_DIAS} days', updated_at = NOW() WHERE id = $1`,
          [existing[0].id]
        );
      }
      return res.json({ code: existing[0].code, existing: true, renewed: !!vencido });
    }

    // BUGFIX: column is full_name, not name
    const { rows: users } = await db.query(
      `SELECT full_name FROM users WHERE id = $1`, [req.user.id]
    );
    const firstName = (users[0]?.full_name || 'USER').split(' ')[0].toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z]/g, '').slice(0, 8);
    const suffix = crypto.randomBytes(2).toString('hex').toUpperCase().slice(0, 4);
    const code = `REF-${firstName}${suffix}`;

    await db.query(
      `INSERT INTO access_codes (code, type, plan, trial_days, discount_pct, max_uses, referrer_id, expires_at)
       VALUES ($1, 'referral', $2, $3, 20, 5, $4, NOW() + INTERVAL '${REFERRAL_VALIDADE_DIAS} days')`,
      [code, REFERRAL_PLANO, REFERRAL_TRIAL_DIAS, req.user.id]
    );

    res.status(201).json({ code, existing: false });
  } catch (err) {
    console.error('generate referral error:', err);
    res.status(500).json({ error: 'Erro ao gerar codigo de indicacao' });
  }
});

// GET /referrals/mine
router.get('/mine', requireAuth, async (req, res) => {
  try {
    const { rows: codes } = await db.query(
      `SELECT code, uses, max_uses, discount_pct, expires_at, created_at
       FROM access_codes WHERE referrer_id = $1 AND type = 'referral'`,
      [req.user.id]
    );

    const { rows: referrals } = await db.query(
      `SELECT r.referred_email, r.status, r.created_at, r.completed_at,
              u.full_name AS referred_name
       FROM referrals r
       LEFT JOIN users u ON u.id = r.referred_user_id
       WHERE r.referrer_id = $1
       ORDER BY r.created_at DESC`,
      [req.user.id]
    );

    const completed = referrals.filter(r => r.status === 'completed').length;

    // 08/11/2026 (b-mk-30): fase do texto de indicação, a mesma do banner do
    // sininho. O app troca o texto do cartão (BLACK50 só enquanto há cupom e
    // até 30/11). Falha aqui não derruba a rota: fica sem o campo.
    let campanha = null;
    try {
      const fase = await bannerIndicacao.faseAtual(db);
      campanha = { fase };
    } catch (_) { /* app cai na regra só por data */ }

    res.json({
      code: codes[0] || null,
      referrals,
      stats: {
        total: referrals.length,
        completed,
        pending: referrals.filter(r => r.status === 'pending').length,
        savings_count: completed,
      },
      campanha,
    });
  } catch (err) {
    console.error('my referrals error:', err);
    res.status(500).json({ error: 'Erro ao buscar indicacoes' });
  }
});

module.exports = router;
