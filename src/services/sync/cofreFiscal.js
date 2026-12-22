// ============================================================
// AURA. — Cofre fiscal do computador (ap-54b, migration 531)
//
// Entrega ao app para PC o que ele precisa para assinar a NFC-e sem internet
// (contingência tpEmis=9, ap-55a/55b): o certificado A1 (.pfx), a senha e o
// CSC (id + token). Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 9.
//
// REGRAS
//   - Só entrega a um computador cadastrado (sync_devices), não bloqueado, da
//     empresa da URL (um computador = uma empresa), com a NFC-e ligada, numa
//     UF cuja regra de contingência foi lida, e que o DONO (ou admin)
//     permitiu. Permitir e desligar vão para o audit_log; cada entrega também.
//   - O material sai cifrado para a chave X25519 do próprio computador
//     (cofreFiscalSelo.js). O servidor nunca devolve o segredo em claro, nem
//     para o dono, nem para o navegador.
//   - A chave do computador é cadastrada por ele mesmo. Enquanto a permissão
//     está ligada, a chave fica travada: para trocar, o dono desliga (o que
//     limpa a chave) e permite de novo.
//   - Nada de pfx, senha ou token em log, erro, resposta de status ou Sentry.
//   - `versao`: HMAC (subchave da CERT_MASTER_KEY) de tudo o que muda o
//     material. Muda quando o certificado ou o CSC é trocado, ou quando a
//     chave do computador muda: o computador compara e busca de novo.
//   - `apagar: true` no estado: o computador apaga o que tem no cofre
//     (bloqueado, permissão desligada, NFC-e desligada, sem certificado,
//     certificado vencido, sem CSC). Falha do servidor (falta a
//     CERT_MASTER_KEY, migration pendente) nunca manda apagar.
//
// Defensivo: sem a 531 (42P01/42703) as rotas respondem 503
// MIGRATION_PENDENTE e a lista sai com cofre_fiscal null (cache de 10 min).
// ============================================================
'use strict';

const crypto = require('crypto');
const db = require('../../config/database');
const AppError = require('../../errors/AppError');
const secretCrypto = require('../../utils/secretCrypto');
const selo = require('./cofreFiscalSelo');

const AUSENTE = new Set(['42P01', '42703']);
const REVER_EM_MS = 10 * 60 * 1000;
let ausenteAte = 0;

// UFs cuja regra de contingência da NFC-e foi lida (seção 8 do contrato).
// AL, PI e as demais: não ligar sem ler a regra antes.
const UFS_CONFIRMADAS = ['SP', 'AP', 'BA', 'RO', 'RJ', 'RS', 'MG'];

// Pendências que dizem ao computador para apagar o que tem.
const PENDENCIAS = {
  DEVICE_REVOKED: 'Este computador foi bloqueado pelo dono da loja.',
  CONTINGENCIA_NAO_PERMITIDA: 'O dono da loja ainda não permitiu que este computador emita em contingência.',
  SEM_CHAVE_DO_APARELHO: 'Este computador ainda não cadastrou a chave do cofre. Abra o app Aura para PC nele com internet.',
  NFCE_INATIVA: 'A NFC-e desta loja não está ligada.',
  UF_NAO_CONFIRMADA: 'A emissão sem internet ainda não foi conferida para o estado desta loja.',
  SEM_CERTIFICADO: 'A loja ainda não enviou o certificado A1.',
  CERTIFICADO_VENCIDO: 'O certificado A1 da loja venceu. Envie o novo em Configurações › Nota fiscal.',
  SEM_CSC: 'Falta o CSC (código de segurança da Sefaz) da loja.',
};

function migracaoAusente(e) { return !!e && AUSENTE.has(e.code); }
function marcarAusente() { ausenteAte = Date.now() + REVER_EM_MS; }
function pareceAusente() { return Date.now() < ausenteAte; }
function erroMigracao() {
  return new AppError('O cofre fiscal do computador ainda não está ligado no servidor.', 503, { code: 'MIGRATION_PENDENTE' });
}
function traduzir(e) {
  if (migracaoAusente(e)) { marcarAusente(); return erroMigracao(); }
  return e;
}

function iso(d) { return d ? new Date(d).toISOString() : null; }

const MENSAGEM_CHAVE_NAO_CONFERE = 'A chave do cofre cadastrada no servidor não é a deste computador. Abra o app Aura para PC nele, com internet, espere alguns minutos e tente de novo. Se continuar, alguém pode ter cadastrado outra chave: fale com o suporte.';

function impressoesIguais(a, b) {
  const x = Buffer.from(String(a || '').toLowerCase(), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/** Tudo de que o estado e a entrega precisam, sem decifrar nada. */
async function carregar(companyId, deviceId) {
  if (pareceAusente()) throw erroMigracao();
  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT d.id, d.revogado_em,
              f.chave_publica, f.chave_registrada_em, f.permitido_em, f.ultima_entrega_em, f.ultima_versao,
              n.is_active AS nfce_ativa, n.ambiente, n.uf AS uf_config, n.csc_id,
              (COALESCE(n.csc_token_enc, n.csc_token) IS NOT NULL) AS csc_presente,
              encode(sha256(convert_to(COALESCE(n.csc_token_enc, n.csc_token, ''), 'UTF8')), 'hex') AS csc_digest,
              c.address_state,
              (cc.company_id IS NOT NULL) AS cert_presente,
              cc.not_before, cc.not_after, cc.subject_cn, cc.updated_at AS cert_atualizado_em,
              encode(sha256(cc.pfx_enc), 'hex') AS pfx_digest,
              encode(sha256(convert_to(cc.password_enc, 'UTF8')), 'hex') AS senha_digest
         FROM sync_devices d
         JOIN companies c ON c.id = d.company_id
         LEFT JOIN sync_cofre_fiscal f ON f.device_id = d.id
         LEFT JOIN nfce_config n ON n.company_id = d.company_id
         LEFT JOIN company_certificates cc ON cc.company_id = d.company_id
        WHERE d.id = $1 AND d.company_id = $2`,
      [deviceId, companyId]
    ));
  } catch (e) { throw traduzir(e); }
  if (!rows.length) throw new AppError('Aparelho não encontrado', 404, { code: 'DEVICE_NOT_FOUND' });
  return rows[0];
}

function ufDa(l) {
  return String(l.uf_config || l.address_state || '').toUpperCase().trim() || null;
}

function certificadoVencido(l, agora) {
  return !!(l.not_after && new Date(l.not_after).getTime() <= agora.getTime());
}

/** Pendências na ordem em que o dono resolve. */
function pendenciasDe(l, agora) {
  const p = [];
  if (l.revogado_em) p.push('DEVICE_REVOKED');
  if (!l.permitido_em) p.push('CONTINGENCIA_NAO_PERMITIDA');
  if (!l.chave_publica) p.push('SEM_CHAVE_DO_APARELHO');
  if (!l.nfce_ativa) p.push('NFCE_INATIVA');
  if (!UFS_CONFIRMADAS.includes(ufDa(l))) p.push('UF_NAO_CONFIRMADA');
  if (!l.cert_presente) p.push('SEM_CERTIFICADO');
  else if (certificadoVencido(l, agora)) p.push('CERTIFICADO_VENCIDO');
  if (!l.csc_presente || !l.csc_id) p.push('SEM_CSC');
  return p;
}

/** HMAC do que muda o material. Sem a CERT_MASTER_KEY: null. */
function versaoDe(l) {
  if (!secretCrypto.hasMasterKey() || !l.cert_presente || !l.chave_publica) return null;
  const chave = secretCrypto.deriveSubkey('aura-cofre-fiscal versao v1');
  const h = crypto.createHmac('sha256', chave)
    .update([
      'v1', l.id, l.chave_publica,
      l.pfx_digest, l.senha_digest, iso(l.not_after), iso(l.cert_atualizado_em),
      String(l.csc_id || ''), l.csc_digest, String(l.ambiente || ''), String(ufDa(l) || ''),
    ].join('|'))
    .digest('hex');
  chave.fill(0);
  return h.slice(0, 32);
}

function estadoPublico(l, agora = new Date()) {
  const pendencias = pendenciasDe(l, agora);
  const servidorPronto = secretCrypto.hasMasterKey();
  return {
    device_id: l.id,
    permitido: !!l.permitido_em,
    permitido_em: l.permitido_em || null,
    chave_registrada: !!l.chave_publica,
    chave_impressao: l.chave_publica ? selo.impressaoDaChave(l.chave_publica) : null,
    emite_nfce: !!l.nfce_ativa,
    uf: ufDa(l),
    certificado: {
      presente: !!l.cert_presente,
      not_before: l.not_before || null,
      not_after: l.not_after || null,
      subject_cn: l.subject_cn || null,
      vencido: certificadoVencido(l, agora),
    },
    csc_presente: !!(l.csc_presente && l.csc_id),
    pendencias: pendencias.map((code) => ({ code, mensagem: PENDENCIAS[code] })),
    pronto: pendencias.length === 0 && servidorPronto,
    apagar: pendencias.length > 0,
    versao: pendencias.length === 0 ? versaoDe(l) : null,
    ultima_entrega_em: l.ultima_entrega_em || null,
  };
}

async function estado(companyId, deviceId, { agora = new Date() } = {}) {
  return estadoPublico(await carregar(companyId, deviceId), agora);
}

/**
 * O próprio computador cadastra a chave pública X25519 dele. Mesma chave de
 * novo: nada muda. Outra chave com a permissão ligada: 409 (o dono desliga e
 * permite de novo para trocar).
 */
async function registrarChave(companyId, deviceId, chavePublica, { auditar } = {}) {
  const chave = String(chavePublica || '').trim();
  if (!selo.chaveValida(chave)) {
    throw new AppError('Chave do computador inválida.', 400, { code: 'CHAVE_INVALIDA' });
  }
  const l = await carregar(companyId, deviceId);
  if (l.revogado_em) throw new AppError(PENDENCIAS.DEVICE_REVOKED, 403, { code: 'DEVICE_REVOKED' });
  if (l.chave_publica === chave) return { device_id: deviceId, chave_registrada: true, chave_impressao: selo.impressaoDaChave(chave), repetido: true };
  if (l.chave_publica && l.permitido_em) {
    throw new AppError('Este computador já tem uma chave aprovada pelo dono. Para trocar, o dono desliga a emissão em contingência dele e permite de novo.', 409, { code: 'CHAVE_TRAVADA' });
  }
  try {
    const { rowCount } = await db.query(
      `INSERT INTO sync_cofre_fiscal (device_id, company_id, chave_publica, chave_registrada_em, atualizado_em)
       VALUES ($1, $2, $3, now(), now())
       ON CONFLICT (device_id) DO UPDATE
          SET chave_publica = EXCLUDED.chave_publica, chave_registrada_em = now(), atualizado_em = now()
        WHERE sync_cofre_fiscal.permitido_em IS NULL`,
      [deviceId, companyId, chave]
    );
    if (!rowCount) {
      throw new AppError('Este computador já tem uma chave aprovada pelo dono.', 409, { code: 'CHAVE_TRAVADA' });
    }
  } catch (e) { throw traduzir(e); }
  // Quem cadastrou qual chave fica no audit_log: é a chave que o dono vai
  // aprovar ao permitir (só a impressão, que é pública).
  if (auditar) {
    await auditar('cofre_fiscal_chave_cadastrada', `Chave do cofre fiscal cadastrada para o computador ${deviceId}`, {
      device_id: deviceId,
      chave_impressao: selo.impressaoDaChave(chave),
      chave_impressao_anterior: l.chave_publica ? selo.impressaoDaChave(l.chave_publica) : null,
    });
  }
  return { device_id: deviceId, chave_registrada: true, chave_impressao: selo.impressaoDaChave(chave), repetido: false };
}

/**
 * Dono/admin liga ou desliga "este computador emite em contingência".
 * Ligar exige o que a entrega exige (menos a própria permissão). Desligar
 * limpa a chave e é sempre aceito (mesmo com o computador bloqueado).
 * `auditar(acao, detalhe, metadados)` grava no audit_log.
 */
async function permitir(companyId, deviceId, userId, ligar, { auditar, agora = new Date(), chaveImpressao = null } = {}) {
  const l = await carregar(companyId, deviceId);
  if (!ligar) {
    try {
      await db.query(
        `UPDATE sync_cofre_fiscal
            SET permitido_em = NULL, permitido_por = NULL, chave_publica = NULL, chave_registrada_em = NULL,
                desligado_em = now(), desligado_por = $3, atualizado_em = now()
          WHERE device_id = $1 AND company_id = $2`,
        [deviceId, companyId, userId]
      );
    } catch (e) { throw traduzir(e); }
    if (auditar && l.permitido_em) {
      await auditar('cofre_fiscal_desligado', `Desligou a emissão em contingência do computador ${deviceId}`, { device_id: deviceId });
    }
    return estado(companyId, deviceId, { agora });
  }
  const faltam = pendenciasDe(l, agora).filter((c) => c !== 'CONTINGENCIA_NAO_PERMITIDA');
  if (faltam.length) {
    const code = faltam[0];
    throw new AppError(PENDENCIAS[code], code === 'DEVICE_REVOKED' ? 403 : 409, { code, pendencias: faltam });
  }
  // A aprovação vale para UMA chave. Quem permite pode dizer qual viu
  // (`chave_impressao`, a que aparece no próprio computador): se a do servidor
  // for outra (alguém com login da loja cadastrou a dele por cima), recusa.
  const impressao = selo.impressaoDaChave(l.chave_publica);
  if (chaveImpressao != null && !impressoesIguais(chaveImpressao, impressao)) {
    throw new AppError(MENSAGEM_CHAVE_NAO_CONFERE, 409, { code: 'CHAVE_NAO_CONFERE' });
  }
  if (!l.permitido_em) {
    let rowCount;
    try {
      // Só aprova se a chave ainda é a que foi lida acima: uma troca entre a
      // leitura e este UPDATE não é aprovada (nem auditada com a impressão errada).
      ({ rowCount } = await db.query(
        `UPDATE sync_cofre_fiscal
            SET permitido_em = now(), permitido_por = $3, desligado_em = NULL, desligado_por = NULL, atualizado_em = now()
          WHERE device_id = $1 AND company_id = $2 AND chave_publica = $4 AND permitido_em IS NULL`,
        [deviceId, companyId, userId, l.chave_publica]
      ));
    } catch (e) { throw traduzir(e); }
    if (!rowCount) {
      const depois = await carregar(companyId, deviceId);
      if (!(depois.permitido_em && depois.chave_publica === l.chave_publica)) {
        throw new AppError('A chave deste computador mudou enquanto você permitia. Confira o computador e tente de novo.', 409, { code: 'CHAVE_MUDOU' });
      }
    } else if (auditar) {
      await auditar('cofre_fiscal_permitido', `Permitiu a emissão em contingência no computador ${deviceId}`, {
        device_id: deviceId, chave_impressao: impressao, chave_conferida: chaveImpressao != null,
      });
    }
  }
  return estado(companyId, deviceId, { agora });
}

/**
 * A entrega: decifra em memória, sela para a chave do computador e devolve
 * só o selo. Lança AppError com o `code` da primeira pendência.
 */
async function entregar(companyId, deviceId, userId, { auditar, agora = new Date() } = {}) {
  const l = await carregar(companyId, deviceId);
  const pendencias = pendenciasDe(l, agora);
  if (pendencias.length) {
    const code = pendencias[0];
    throw new AppError(PENDENCIAS[code], code === 'DEVICE_REVOKED' || code === 'CONTINGENCIA_NAO_PERMITIDA' ? 403 : 409, {
      code, apagar: true,
    });
  }
  if (!secretCrypto.hasMasterKey()) {
    throw new AppError('O cofre fiscal não está disponível no servidor agora. Tente mais tarde.', 503, { code: 'COFRE_INDISPONIVEL' });
  }
  const versao = versaoDe(l);
  const emitidoEm = agora.toISOString();

  // Decifrado SÓ em memória, e só aqui.
  let pfx;
  let senha;
  let cscToken;
  try {
    const { rows } = await db.query(
      `SELECT cc.pfx_enc, cc.pfx_iv, cc.password_enc, n.csc_token_enc, n.csc_token
         FROM company_certificates cc
         JOIN nfce_config n ON n.company_id = cc.company_id
        WHERE cc.company_id = $1`,
      [companyId]
    );
    if (!rows.length) throw new AppError(PENDENCIAS.SEM_CERTIFICADO, 409, { code: 'SEM_CERTIFICADO', apagar: true });
    pfx = secretCrypto.decryptBuffer(rows[0].pfx_enc, rows[0].pfx_iv);
    senha = secretCrypto.decryptString(rows[0].password_enc);
    cscToken = rows[0].csc_token_enc ? secretCrypto.decryptString(rows[0].csc_token_enc) : rows[0].csc_token;
  } catch (e) {
    if (e instanceof AppError) throw e;
    // Sem ecoar nada do segredo: só que não abriu.
    throw new AppError('O servidor não conseguiu abrir o certificado da loja.', 503, { code: 'COFRE_INDISPONIVEL' });
  }

  let selado;
  try {
    selado = selo.selar({
      tipo: 'aura-cofre-fiscal',
      v: 1,
      company_id: companyId,
      device_id: deviceId,
      versao,
      emitido_em: emitidoEm,
      ambiente: l.ambiente === 'producao' ? 'producao' : 'homologacao',
      uf: ufDa(l),
      certificado: {
        pfx: pfx.toString('base64'),
        senha,
        not_before: iso(l.not_before),
        not_after: iso(l.not_after),
        subject_cn: l.subject_cn || null,
      },
      csc: { id: String(l.csc_id), token: cscToken },
    }, l.chave_publica, { company_id: companyId, device_id: deviceId, versao, emitido_em: emitidoEm });
  } finally {
    if (Buffer.isBuffer(pfx)) pfx.fill(0);
    senha = null;
    cscToken = null;
  }

  try {
    await db.query(
      `UPDATE sync_cofre_fiscal
          SET ultima_entrega_em = $3, ultima_versao = $4, entregas = entregas + 1, atualizado_em = now()
        WHERE device_id = $1 AND company_id = $2`,
      [deviceId, companyId, agora, versao]
    );
  } catch (e) { throw traduzir(e); }
  if (auditar) await auditar('cofre_fiscal_entregue', `Certificado e CSC entregues (cifrados) ao computador ${deviceId}`, { device_id: deviceId, versao, user_id: userId, chave_impressao: selo.impressaoDaChave(l.chave_publica) });

  return {
    device_id: deviceId,
    versao,
    certificado: { not_before: iso(l.not_before), not_after: iso(l.not_after) },
    selo: selado,
  };
}

/**
 * Para a lista de aparelhos: device_id → { permitido, chave_registrada,
 * ultima_entrega_em }. Sem a 531: null.
 */
async function resumoDaEmpresa(companyId) {
  if (pareceAusente()) return null;
  try {
    const { rows } = await db.query(
      `SELECT device_id, permitido_em, chave_publica IS NOT NULL AS chave_registrada, ultima_entrega_em
         FROM sync_cofre_fiscal WHERE company_id = $1`,
      [companyId]
    );
    return {
      porAparelho: new Map(rows.map((r) => [r.device_id, {
        permitido: !!r.permitido_em,
        permitido_em: r.permitido_em || null,
        chave_registrada: !!r.chave_registrada,
        ultima_entrega_em: r.ultima_entrega_em || null,
      }])),
    };
  } catch (e) {
    if (migracaoAusente(e)) { marcarAusente(); return null; }
    throw e;
  }
}

/** Validade do A1 da empresa, sem decifrar nada (tela Aparelhos). */
async function certificadoDaEmpresa(companyId, agora = new Date()) {
  const { rows } = await db.query(
    'SELECT not_before, not_after FROM company_certificates WHERE company_id = $1',
    [companyId]
  );
  if (!rows.length) return { presente: false, not_before: null, not_after: null, vencido: false };
  return {
    presente: true,
    not_before: rows[0].not_before || null,
    not_after: rows[0].not_after || null,
    vencido: certificadoVencido(rows[0], agora),
  };
}

/** Ao bloquear o computador: a permissão cai junto (a chave fica, inútil). */
async function aoRevogar(companyId, deviceId, userId) {
  if (pareceAusente()) return;
  try {
    await db.query(
      `UPDATE sync_cofre_fiscal
          SET permitido_em = NULL, permitido_por = NULL, desligado_em = now(), desligado_por = $3, atualizado_em = now()
        WHERE device_id = $1 AND company_id = $2 AND permitido_em IS NOT NULL`,
      [deviceId, companyId, userId]
    );
  } catch (e) {
    if (migracaoAusente(e)) { marcarAusente(); return; }
    throw e;
  }
}

function _resetarParaTeste() { ausenteAte = 0; }

module.exports = {
  UFS_CONFIRMADAS,
  PENDENCIAS,
  estado,
  registrarChave,
  permitir,
  entregar,
  resumoDaEmpresa,
  certificadoDaEmpresa,
  aoRevogar,
  _resetarParaTeste,
};
