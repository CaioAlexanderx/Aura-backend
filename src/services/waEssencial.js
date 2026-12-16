// ============================================================
// AURA — WhatsApp no Essencial: 15 dias, fim "adormecido", e-mail e eventos
// (28/11/2026, estrategia de planos aprovada pelo Caio)
//
//   TRAVA     WA_ESSENCIAL_14D_LIGADO (desligada por padrao). O WA_SALDO_ATIVO ja
//             esta ligado em producao; esta trava e propria do B2. Desligada:
//             nada concede, nada adormece, nenhum e-mail sai e nenhum marco e
//             gravado para loja real. EXCECAO: empresa sandbox (is_sandbox) roda
//             como se estivesse ligada, para a prova ao vivo na Aura sandbox. (O
//             e-mail em si nao chega a sandbox: o destinatario da cobranca
//             recusa conta sandbox; o status fica em wa_essencial.email_fim_status.)
//             Vale so a PROPRIA loja sandbox (filial real de matriz sandbox nao roda).
//             ACORDAR nao depende da trava: loja paga adormecida sempre acorda.
//   15 dias   (29/11/2026, regra do dono) TODO assinante do Essencial ativo ganha
//             15 dias de WhatsApp, uma vez so por empresa (o hub inteiro, sem saldo de mensagem paga),
//             sem exigir "usou" nem numero conectado (a loja precisa ver o item para
//             conectar). Assinante e quem tem plano essencial e assinatura Asaas ou
//             billing active (filial, pela matriz). Quem ja assina ganha na 1a rodada
//             da trava ligada; quem assina depois, na rodada seguinte (de hora em
//             hora). Cancelar e reassinar, ou sair e voltar, nao da de novo (a linha
//             wa_essencial guarda bonus_inicio). Fora: conta interna (sandbox, dono
//             da equipe, dono @getaura.com.br), dojo/federacao, add-on pago e loja com
//             module_overrides.whatsapp === false. Quem desce do Negocio para o
//             Essencial entra pela mesma regra: ganha uma vez, contando da descida.
//             O fim e as 23:59:59 (America/Sao_Paulo) do 15o dia depois do dia da
//             concessao (nunca menos de 15 dias cheios; "ate DD/MM" bate).
//   fim       nada mais sai pela Aura (sem saldo, as automaticas param), a
//             loja fica ADORMECIDA: as credenciais ficam guardadas, o
//             webhook so trata opt-out e descarta o resto, e a fila nao envia
//             (nem origem FORA_DO_SALDO). NAO se chama o /whatsapp/disconnect
//             (ele apaga o token). Quem ja subiu para o Negocio, tem add-on
//             pago ou e dojo nunca adormece.
//             Loja que nunca conectou numero: nao recebe e-mail (status
//             'nunca_conectou') e o item some (fase encerrada); adormece igual.
//   e-mail    "termina hoje": sai no ULTIMO dia, a partir das 09:00 de Sao Paulo, e
//             as retentativas so valem dentro desse dia. Passado o dia, nao manda
//             e-mail dizendo "hoje": registra no log e marca o status proprio
//             'fora_do_dia'. Por tipo de numero: coexistencia so sai se houve
//             conversa ou aviso; numero novo sai SEMPRE. NAO promete "volta sem
//             conectar de novo" (nao foi provado).
//   Negocio   a loja adormecida que sobe para o Negocio (ou passa a ter o
//             add-on pago) acorda: tira a marca e chama subscribed_apps.
//   filial    a loja cobrada pela matriz (billing_owner_company_id) segue a
//             matriz para plano, teste, assinatura e add-on, igual ao waSaldo.
//   eventos   audit_log, uma vez por loja e acao: wa.teste.liberou,
//             wa.teste.ligou, wa.teste.usou, wa.essencial.ganhou15dias,
//             wa.essencial.encerrou, wa.essencial.email_fora_do_dia,
//             wa.essencial.subiu_negocio (ate 30 dias depois do fim).
//
// Atencao ao SQL: companies.plan e o enum plan_type; aplicar lower() nele da erro 42883.
// Use plan::text.
//
// Tudo atras de WA_SALDO_ATIVO e da trava propria: desligado, nenhuma funcao daqui escreve.
// ============================================================
'use strict';

const L = require('./emailLayout');

const DIAS_BONUS = 15;
const DIAS_SUBIDA = 30;
// Nome historico do grupo gravado no livro-razao (wa_saldo_lancamentos.grupo): nao muda.
const HORA_EMAIL_SP = 9;

function dbPadrao() { return require('../config/database'); }
function saldo() { return require('./waSaldo'); }
function ativo() { return saldo().ativo(); }

// Trava propria do B2 (desligada por padrao). Sandbox roda mesmo desligada.
function ligado14d(env = process.env) {
  return ['1', 'true', 'sim', 'on'].includes(String(env.WA_ESSENCIAL_14D_LIGADO || '').trim().toLowerCase());
}

function schemaMissing(e) { return !!e && (e.code === '42P01' || e.code === '42703'); }

// ── Filial segue a matriz (billing_owner_company_id), como o waSaldo ──
// Toda consulta usa `c` (a loja) e `m` (a matriz, se houver) e le a SITUACAO
// (plano, teste, assinatura, add-on) pelo valor efetivo.
const JOIN_MATRIZ = 'LEFT JOIN companies m ON m.id = c.billing_owner_company_id AND m.id <> c.id';
const ef = (col) => `(CASE WHEN m.id IS NOT NULL THEN m.${col} ELSE c.${col} END)`;
const SANDBOX_EF = '(COALESCE(c.is_sandbox, false) OR COALESCE(m.is_sandbox, false))';

// Add-on do WhatsApp PAGO (preco > 0 e fora de trial), da loja ou da matriz.
// "Assinante ativo" (helper unico, 29/11/2026): billing_status 'active' EFETIVO (o da matriz,
// na filial). Assinatura Asaas sozinha nao basta: overdue, pending (Pix nunca pago), trial com
// cupom (tem assinatura mas ainda nao pagou), cancelled, refunded e chargeback nao contam.
// Vale para conceder os 15 dias e para acordar quem subiu para o Negocio.
const SQL_ASSINANTE_ATIVO = `${ef('billing_status')} = 'active'`;

const SQL_ADDON_PAGO = `EXISTS (SELECT 1 FROM company_addons a
          WHERE a.company_id IN (c.id, m.id) AND a.addon_key = 'whatsapp_auto' AND a.status = 'active'
            AND COALESCE(a.price_cents, 0) > 0 AND COALESCE(a.source, '') <> 'trial')`;

// Escopo da trava: ligada = todas as lojas; desligada = so a PROPRIA loja sandbox
// (filial real de matriz sandbox nao roda; o waSaldo segue herdando a matriz).
function escopo(env = process.env) {
  return ligado14d(env) ? '' : 'AND COALESCE(c.is_sandbox, false)';
}

// ── Eventos (audit_log), uma vez por loja e acao ───────────────
async function registrarEvento(db, { companyId, action, detail, metadata = null }) {
  try {
    const r = await db.query(
      `INSERT INTO audit_log (user_id, company_id, action, detail, metadata)
       SELECT NULL::uuid, $1::uuid, $2::text, $3::text, $4::jsonb
        WHERE NOT EXISTS (SELECT 1 FROM audit_log WHERE company_id = $1::uuid AND action = $2::text)`,
      [companyId, action, detail, metadata ? JSON.stringify(metadata) : null]
    );
    return !!(r && r.rowCount);
  } catch (e) {
    console.error(`[waEssencial] evento ${action} falhou:`, e.code || '', e.message);
    return false;
  }
}

// ── Datas em America/Sao_Paulo (UTC-3, sem horario de verao) ───
function partesSP(data) {
  const d = new Date(new Date(data).getTime() - 3 * 3600000);
  return { ano: d.getUTCFullYear(), mes: d.getUTCMonth(), dia: d.getUTCDate(), hora: d.getUTCHours() };
}

/** 23:59:59 de Sao Paulo do 15o dia depois do dia da concessao. */
function fimDoBonus(agora = new Date()) {
  const p = partesSP(agora);
  // 23:59:59 SP de (dia + 15) = 02:59:59 UTC de (dia + 16)
  return new Date(Date.UTC(p.ano, p.mes, p.dia + DIAS_BONUS + 1, 3, 0, 0) - 1000);
}

function mesmoDiaSP(a, b) {
  const x = partesSP(a); const y = partesSP(b);
  return x.ano === y.ano && x.mes === y.mes && x.dia === y.dia;
}

/** Dentro do ULTIMO dia do bonus, a partir das 09:00 de SP e antes do fim: pode mandar o "termina hoje". */
function dentroDaJanelaDoEmail(bonusFim, agora) {
  const fim = new Date(bonusFim);
  if (!(agora < fim)) return false;
  if (!mesmoDiaSP(fim, agora)) return false;
  return partesSP(agora).hora >= HORA_EMAIL_SP;
}

// Marcos do teste (so metrica): liberou (a equipe liberou a loja: module_overrides.whatsapp),
// ligou (numero conectado), usou (a Aura mandou ao menos 1 mensagem). Quem ainda esta em teste pela MESMA conta do
// waSaldo (emTeste: data de fim, ou created_at + 14 dias sem data; sem
// sandbox nem equipe), filtrada em JS para nao duplicar a regra no SQL. Filial
// segue a matriz.
const SQL_TESTE = `
  SELECT c.id,
         ${ef('trial_ends_at')} AS trial_ends_at, ${ef('billing_status')} AS billing_status,
         ${ef('asaas_subscription_id')} AS asaas_subscription_id, ${ef('created_at')} AS created_at,
         ${ef('last_payment_date')} AS last_payment_date,
         ${SANDBOX_EF} AS is_sandbox,
         (COALESCE((SELECT u.is_staff FROM users u WHERE u.id = c.owner_id), false)
          OR COALESCE((SELECT u.is_staff FROM users u WHERE u.id = m.owner_id), false)) AS dono_staff,
         (COALESCE(to_jsonb(c) -> 'module_overrides' ->> 'whatsapp', '') = 'true'
          OR COALESCE(to_jsonb(m) -> 'module_overrides' ->> 'whatsapp', '') = 'true') AS liberou,
         (c.wa_phone_number_id IS NOT NULL) AS ligou,
         (c.wa_phone_number_id IS NOT NULL
          AND (EXISTS (SELECT 1 FROM hub_messages hm
                        WHERE hm.company_id = c.id AND hm.channel = 'whatsapp' AND hm.direction = 'outbound'
                          AND hm.metadata->>'source_type' IS NOT NULL
                          AND COALESCE(hm.metadata->>'source', '') <> 'smb_app')
               OR EXISTS (SELECT 1 FROM wa_outbox o
                           WHERE o.company_id = c.id AND o.status IN ('sent', 'delivered', 'read')
                             AND COALESCE(o.source_type, '') <> 'teste'))) AS usou
    FROM companies c
    ${JOIN_MATRIZ}
   WHERE COALESCE(${ef('billing_status')}, 'trial') <> 'active'
     AND c.is_active IS NOT FALSE
     AND NOT ${SANDBOX_EF}`;

async function marcosDoTeste(db, agora = new Date()) {
  // Marco e metrica de loja real: com a trava desligada nao grava nada.
  if (!ligado14d()) return 0;
  const { rows } = await db.query(SQL_TESTE);
  const { emTeste } = saldo();
  let n = 0;
  for (const r of rows) {
    if (!emTeste(r, agora)) continue;
    if (r.liberou && await registrarEvento(db, { companyId: r.id, action: 'wa.teste.liberou', detail: 'WhatsApp liberado no teste (pela equipe)' })) n++;
    if (r.ligou && await registrarEvento(db, { companyId: r.id, action: 'wa.teste.ligou', detail: 'Ligou o numero no teste' })) n++;
    if (r.usou && await registrarEvento(db, { companyId: r.id, action: 'wa.teste.usou', detail: 'Usou o WhatsApp no teste (a Aura mandou mensagem)' })) n++;
  }
  return n;
}

// ── 15 dias: todo assinante do Essencial, uma vez so por empresa ─
// Conta interna nao ganha: sandbox, dono da equipe (users.is_staff) e dono com
// e-mail @getaura.com.br (a conta de dojo da casa pode ter is_staff = false).
// So vale com a trava LIGADA; desligada, o escopo ja limita a sandbox (prova ao vivo).
const DOMINIO_INTERNO = '@getaura.com.br';
const DONO_EF = `COALESCE((SELECT u.is_staff FROM users u WHERE u.id IN (c.owner_id, m.owner_id) AND u.is_staff IS TRUE LIMIT 1), false)`;
const SQL_CONTA_INTERNA = `(${SANDBOX_EF}
          OR ${DONO_EF}
          OR EXISTS (SELECT 1 FROM users u WHERE u.id IN (c.owner_id, m.owner_id)
                      AND lower(COALESCE(u.email, '')) LIKE '%${DOMINIO_INTERNO}'))`;
// module_overrides.whatsapp === false (loja ou matriz) fecha sempre. to_jsonb(c): a coluna
// nasce fora de migrations/ (o CI nao a tem).
const SQL_OVERRIDE_FALSE = `(COALESCE(to_jsonb(c) -> 'module_overrides' ->> 'whatsapp', '') = 'false'
          OR COALESCE(to_jsonb(m) -> 'module_overrides' ->> 'whatsapp', '') = 'false')`;

function exclusoesInternas(env = process.env) {
  return ligado14d(env) ? `AND NOT ${SQL_CONTA_INTERNA}` : '';
}

function sqlElegiveis(env = process.env) {
  return `
  SELECT c.id
    FROM companies c
    ${JOIN_MATRIZ}
    LEFT JOIN wa_essencial e ON e.company_id = c.id
   WHERE e.bonus_inicio IS NULL
     AND ${ef('plan')}::text = 'essencial'
     AND ${SQL_ASSINANTE_ATIVO}
     AND c.is_active IS NOT FALSE
     AND COALESCE(c.vertical::text, '') NOT IN ('karate_dojo', 'karate_federation')
     AND COALESCE(c.vertical_active::text, '') NOT IN ('karate_dojo', 'karate_federation')
     AND NOT ${SQL_ADDON_PAGO}
     AND NOT ${SQL_OVERRIDE_FALSE}
     ${exclusoesInternas(env)}
     ${escopo(env)}`;
}

async function concederUma(db, companyId, agora = new Date()) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '3s'");
    const fim = fimDoBonus(agora);
    // Uma vez so: a linha guarda bonus_inicio para sempre (cancelar e voltar nao reabre).
    const up = await client.query(
      `INSERT INTO wa_essencial (company_id, bonus_inicio, bonus_fim) VALUES ($1, $2, $3)
       ON CONFLICT (company_id) DO UPDATE
          SET bonus_inicio = EXCLUDED.bonus_inicio, bonus_fim = EXCLUDED.bonus_fim, adormecida_em = NULL, updated_at = NOW()
        WHERE wa_essencial.bonus_inicio IS NULL
       RETURNING company_id`,
      [companyId, agora, fim]
    );
    if (!up.rows.length) { await client.query('ROLLBACK'); return false; }
    await client.query('COMMIT');
    cache.delete(companyId); // a conexao que adormeceu no fim do teste acorda com os dias concedidos
    return fim;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ja caiu */ }
    throw e;
  } finally {
    client.release();
  }
}

async function conceder(db, agora = new Date()) {
  const { rows } = await db.query(sqlElegiveis());
  let n = 0;
  for (const r of rows) {
    try {
      const fim = await concederUma(db, r.id, agora);
      if (fim) {
        n++;
        await registrarEvento(db, { companyId: r.id, action: 'wa.essencial.ganhou15dias', detail: 'Ganhou 15 dias de WhatsApp', metadata: { ate: fim.toISOString() } });
      }
    } catch (e) {
      console.error('[waEssencial] conceder falhou:', r.id, e.code || '', e.message);
    }
  }
  return n;
}

// ── Fim: e-mail "termina hoje" (no ultimo dia) e adormecimento ──
// Conversas: so as em que a loja respondeu PELA AURA (ao menos 1 mensagem de
// saida que nao seja eco do celular nem aviso automatico). Avisos: os
// consumidos do saldo dos 15 dias, ja sem os estornados.
async function numerosDoPeriodo(db, companyId, inicio, fim) {
  const c = await db.query(
    `SELECT COUNT(DISTINCT conversation_id)::int AS n FROM hub_messages
      WHERE company_id = $1 AND channel = 'whatsapp' AND direction = 'outbound' AND author = 'humano'
        AND metadata->>'source_type' = 'humano' AND COALESCE(metadata->>'source', '') <> 'smb_app'
        AND created_at >= $2 AND created_at <= $3`,
    [companyId, inicio, fim]
  );
  return { clientes: c.rows[0].n };
}

/**
 * Telefone da conexao no padrao (DD) 9XXXX-XXXX. Aceita com ou sem 55 na frente e
 * com qualquer pontuacao; celular de 11 digitos ou fixo de 10. Fora disso, null
 * (o e-mail cai no texto sem o numero).
 */
function formatarTelefone(bruto) {
  let d = String(bruto || '').replace(/\D/g, '');
  if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2);
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return null;
}

function plural(n, um, varios) { return `${n} ${n === 1 ? um : varios}`; }

/** A frase dos numeros. Zero some; os dois zeros, a frase inteira some. */
function fraseDosNumeros({ clientes }) {
  if (!(clientes > 0)) return null;
  return `Nesses 15 dias você conversou com ${plural(clientes, 'cliente', 'clientes')} pela Aura.`;
}

/**
 * Conteudo do e-mail do fim (puro). `coexistencia`: numero de hoje (continua no
 * celular) ou numero novo (so API, as mensagens deixam de chegar). Sem promessa
 * de "voltar sem conectar de novo".
 */
function emailDoFim({ nome, clientes = 0, coexistencia = true, telefone = null }) {
  // Numero novo tem assunto proprio: e o aviso de que as mensagens vao parar.
  const assunto = coexistencia ? 'Seus 15 dias de WhatsApp na Aura, em números' : 'O WhatsApp da loja na Aura termina hoje';
  const oi = `Oi, ${nome}.`;
  const numeros = fraseDosNumeros({ clientes });
  const blocos = [oi];
  if (numeros) blocos.push(numeros);
  if (coexistencia) {
    blocos.push('A partir de hoje, o WhatsApp da loja fica só no seu celular, como era antes.');
    blocos.push('O WhatsApp do celular continua funcionando como sempre, e o botão de chamar a cliente pelo celular fica na Aura.');
    blocos.push('Se quiser as conversas, as respostas da Aura e a fila do dia de novo, o WhatsApp da loja faz parte do plano Negócio. A troca é na página de Planos.');
  } else {
    const fone = formatarTelefone(telefone);
    const abertura = fone
      ? `O número ${fone} foi ligado só na Aura, por isso ele não aparece no WhatsApp do celular.`
      : 'O número que você ligou na Aura não aparece no WhatsApp do celular, porque foi ligado só nela.';
    blocos.push(abertura + ' A partir de hoje, as mensagens que as clientes mandarem para ele deixam de chegar até você. Para voltar a receber e responder, é só passar para o plano Negócio na página de Planos.');
  }
  blocos.push('Qualquer dúvida, é só responder este e-mail.');
  blocos.push('Caio, da Aura');
  return {
    assunto,
    html: L.montarEmail({
      variante: 'aura-carta',
      assunto,
      previa: numeros || (coexistencia ? 'O WhatsApp da loja fica só no seu celular' : 'As mensagens deste número deixam de chegar'),
      corpo: blocos.map((t) => L.p(t)).join('\n'),
      whatsapp: false,
      assinatura: false,
    }),
    text: blocos.join('\n\n'),
  };
}

// Quem pode ser adormecido / receber o e-mail do fim: Essencial (da matriz, se
// houver) que nao subiu, nao tem add-on pago e nao e dojo.
const SQL_ELEGIVEL_AO_FIM = `
     AND ${ef('plan')}::text = 'essencial'
     AND COALESCE(c.vertical::text, '') NOT IN ('karate_dojo', 'karate_federation')
     AND COALESCE(c.vertical_active::text, '') NOT IN ('karate_dojo', 'karate_federation')
     AND NOT ${SQL_ADDON_PAGO}`;

// 1. E-mail do ULTIMO dia (a partir das 09:00 de SP, antes do fim), com retentativa
//    nas rodadas seguintes dentro do mesmo dia. Falha deixa 'pendente'.
async function enviarPendentes(db, { enviar, agora = new Date() } = {}) {
  const { rows } = await db.query(
    `SELECT e.company_id, e.bonus_inicio, e.bonus_fim, COALESCE(c.wa_coexistence, false) AS coexistencia,
            c.wa_phone_display, ${ef('billing_status')} AS billing_status_ef
       FROM wa_essencial e JOIN companies c ON c.id = e.company_id
       ${JOIN_MATRIZ}
      WHERE e.bonus_fim IS NOT NULL AND e.bonus_fim > $1 AND e.bonus_fim <= $1::timestamptz + INTERVAL '24 hours'
        AND e.adormecida_em IS NULL AND e.email_fim_em IS NULL
        AND (e.email_fim_status IS NULL OR e.email_fim_status = 'pendente')
        AND c.wa_phone_number_id IS NOT NULL
        ${SQL_ELEGIVEL_AO_FIM}
        ${escopo()}`,
    [agora]
  );
  const out = { emails: 0, semEmail: 0, pendentes: 0 };
  for (const r of rows) {
    if (!dentroDaJanelaDoEmail(r.bonus_fim, agora)) continue; // ainda antes das 09:00 do ultimo dia
    let status = 'pendente';
    try {
      const n = await numerosDoPeriodo(db, r.company_id, r.bonus_inicio, agora);
      // Assinatura fora de dia (pausada, cancelada, Pix pendente): o "termina hoje" nao sai.
      if (!(await saldo().assinaturaEmDia(db, r.company_id, r.billing_status_ef, agora))) {
        status = 'sem_assinatura';
      // Coexistencia sem conversa: nao sai. Numero novo: sai sempre.
      } else if (r.coexistencia && n.clientes === 0) {
        status = 'sem_numeros';
      } else {
        const C = require('./cobrancaAssinatura');
        const { enviarEmailRegistrado } = require('./emailLog');
        const destino = await C.destinatarioDaEmpresa(db, r.company_id, { tipo: 'wa_essencial_fim' });
        if (!destino || !destino.email) {
          status = 'sem_destino';
        } else {
          const c = emailDoFim({ nome: destino.nome, clientes: n.clientes, coexistencia: r.coexistencia, telefone: r.wa_phone_display });
          const env = await enviarEmailRegistrado({
            db, enviar, chave: `wa-essencial-fim:${r.company_id}`, tipo: 'wa_essencial_fim',
            companyId: r.company_id, userId: destino.userId, metadata: { ...n, coexistencia: r.coexistencia },
            to: destino.email, subject: c.assunto, html: c.html, text: c.text,
          });
          if (env.status === 'sent') status = 'enviado';
          else if (env.status === 'suprimido') status = 'suprimido';
          else if (env.status === 'duplicate') status = 'duplicado';
          else status = 'pendente'; // failed / sem_registro: tenta de novo na proxima rodada do dia
        }
      }
    } catch (e) {
      console.error('[waEssencial] e-mail do fim falhou (tenta de novo hoje):', r.company_id, e.code || '', e.message);
      status = 'pendente';
    }
    // 'pendente' tambem e gravado (a linha mostra que tentou e vai retentar dentro do dia).
    if (status === 'pendente') out.pendentes++;
    else if (status === 'enviado') out.emails++;
    else out.semEmail++;
    await db.query(
      `UPDATE wa_essencial SET email_fim_em = CASE WHEN $2 = 'enviado' THEN NOW() ELSE email_fim_em END,
              email_fim_status = $2, updated_at = NOW() WHERE company_id = $1`,
      [r.company_id, status]
    ).catch((e) => console.error('[waEssencial] status do e-mail nao gravado:', e.message));
  }
  return out;
}

// 2. Adormece quando o bonus acaba (23:59:59 do ultimo dia). Quem ainda estava com
//    o e-mail por mandar NAO recebe um "hoje" fora do dia: status proprio
//    'fora_do_dia' + log. Sem numero conectado: sem e-mail; status 'nunca_conectou' so para quem nunca
//    teve conversa nem fila, 'desconectou' para quem conectou e saiu. Nunca adormece quem ja subiu para o Negocio, tem add-on
//    pago ou e dojo.
function sqlAdormecer(env = process.env) {
  return `
  UPDATE wa_essencial e
     SET adormecida_em = $1,
         email_fim_status = CASE WHEN e.email_fim_em IS NULL AND (e.email_fim_status IS NULL OR e.email_fim_status = 'pendente')
                                 THEN (CASE WHEN c.wa_phone_number_id IS NOT NULL THEN 'fora_do_dia'
                                            WHEN EXISTS (SELECT 1 FROM hub_messages hm WHERE hm.company_id = c.id AND hm.channel = 'whatsapp')
                                              OR EXISTS (SELECT 1 FROM wa_outbox o WHERE o.company_id = c.id) THEN 'desconectou'
                                            ELSE 'nunca_conectou' END)
                                 ELSE e.email_fim_status END,
         updated_at = NOW()
    FROM companies c
    ${JOIN_MATRIZ}
   WHERE c.id = e.company_id
     AND e.bonus_fim IS NOT NULL AND e.bonus_fim <= $1 AND e.adormecida_em IS NULL
     ${SQL_ELEGIVEL_AO_FIM}
     ${escopo(env)}
  RETURNING e.company_id, e.email_fim_status`;
}

async function adormecer(db, agora) {
  const { rows } = await db.query(sqlAdormecer(), [agora]);
  for (const r of rows) {
    cache.delete(r.company_id);
    await registrarEvento(db, { companyId: r.company_id, action: 'wa.essencial.encerrou', detail: 'Fim dos 15 dias: loja adormecida' });
    if (r.email_fim_status === 'fora_do_dia') {
      console.warn(`[waEssencial] e-mail do fim nao saiu no ultimo dia (nao manda "hoje" depois): company=${r.company_id}`);
      await registrarEvento(db, { companyId: r.company_id, action: 'wa.essencial.email_fora_do_dia', detail: 'O e-mail do fim nao saiu dentro do ultimo dia' });
    }
  }
  return rows.length;
}

async function encerrar(db, { agora = new Date(), enviar } = {}) {
  // Primeiro o e-mail (dentro do ultimo dia), depois o adormecimento.
  const env = await enviarPendentes(db, { enviar, agora });
  const encerradas = await adormecer(db, agora);
  return { encerradas, ...env };
}

// ── Subiu para o Negocio (ou add-on pago): acorda e conta ───────
// SEMPRE seguro: roda sem o escopo da trava. Se a trava for ligada e depois desligada
// como recuo, a loja paga que estava adormecida nao pode ficar sem WhatsApp.
async function acordar(db, { agora = new Date(), companyId = null } = {}) {
  const { rows } = await db.query(
    `SELECT e.company_id, e.bonus_fim, e.adormecida_em, c.wa_waba_id,
            ${ef('plan')}::text IN ('negocio', 'expansao') AND ${SQL_ASSINANTE_ATIVO} AS subiu,
            ${ef('billing_status')} AS billing_status_ef,
            ${SQL_ADDON_PAGO} AS addon_pago
       FROM wa_essencial e JOIN companies c ON c.id = e.company_id
       ${JOIN_MATRIZ}
      WHERE e.bonus_inicio IS NOT NULL
        AND ((${ef('plan')}::text IN ('negocio', 'expansao') AND ${SQL_ASSINANTE_ATIVO})
             OR ${SQL_ADDON_PAGO})
        ${companyId ? 'AND (e.company_id = $1 OR c.billing_owner_company_id = $1)' : ''}`,
    companyId ? [companyId] : []
  );
  let n = 0;
  for (const r of rows) {
    // So billing 'active' conta como "subiu" (o Pix gerado ja troca o plano, mas so o pagamento acorda).
    if (!r.subiu && !r.addon_pago) continue;
    if (r.subiu) {
      const diasDepois = r.bonus_fim ? (agora.getTime() - new Date(r.bonus_fim).getTime()) / 86400000 : 0;
      if (diasDepois <= DIAS_SUBIDA) {
        await registrarEvento(db, { companyId: r.company_id, action: 'wa.essencial.subiu_negocio', detail: 'Subiu para o Negocio ate 30 dias depois do fim dos 15 dias', metadata: { dias_depois_do_fim: Math.round(diasDepois) } });
      }
    }
    if (!r.adormecida_em) continue;
    await db.query('UPDATE wa_essencial SET adormecida_em = NULL, updated_at = NOW() WHERE company_id = $1', [r.company_id]);
    cache.delete(r.company_id);
    n++;
    // subscribed_apps de novo (idempotente na Meta); sem novo Embedded Signup.
    try {
      if (r.wa_waba_id) {
        const wa = require('./whatsapp');
        const waOutbox = require('./waOutbox');
        const { rows: tok } = await db.query('SELECT wa_access_token FROM companies WHERE id = $1', [r.company_id]);
        const stored = tok[0] && tok[0].wa_access_token;
        if (stored) await wa.subscribeApp(r.wa_waba_id, waOutbox.decryptToken(stored));
      }
    } catch (e) {
      console.error('[waEssencial] subscribed_apps ao acordar falhou:', r.company_id, e.message);
    }
  }
  return n;
}

// ── Adormecida? (webhook e fila ignoram) ────────────────────────
const cache = new Map(); // companyId -> { v, ate }
const TTL_MS = 60 * 1000;

// Sem WA_SALDO_ATIVO nada fica adormecido e nenhuma consulta e feita (a fila e
// o webhook seguem como sempre).
async function estaAdormecida(companyId, { db = dbPadrao(), agora = Date.now(), forcar = false } = {}) {
  if (!companyId) return false;
  if (!forcar && !ativo()) return false;
  const c = cache.get(companyId);
  if (c && c.ate > agora) return c.v;
  let v = false;
  try {
    const { rows } = await db.query('SELECT adormecida_em FROM wa_essencial WHERE company_id = $1 LIMIT 1', [companyId]);
    v = !!(rows && rows[0] && rows[0].adormecida_em);
  } catch (e) {
    if (!schemaMissing(e)) console.error('[waEssencial] estaAdormecida falhou:', e.code || '', e.message);
    v = false;
  }
  cache.set(companyId, { v, ate: agora + TTL_MS });
  return v;
}

// ── Fim do teste sem assinatura: a CONEXAO adormece (30/11/2026) ──
// Teste vencido (waSaldo.testeVencido: trial/pending sem pagamento) com numero conectado: marca
// adormecida_em (webhook so trata opt-out, a fila nao envia), sem disconnect e sem apagar credencial,
// sem e-mail. O item some (fase 'encerrado'). Depende so de WA_SALDO_ATIVO, nao da trava dos 15 dias.
// Fora: sandbox, dono da equipe ou @getaura.com.br, dojo/federacao, add-on pago.
async function adormecerTestes(db, { agora = new Date() } = {}) {
  const { rows } = await db.query(
    `SELECT c.id
       FROM companies c
       ${JOIN_MATRIZ}
      WHERE c.wa_phone_number_id IS NOT NULL AND c.is_active IS NOT FALSE
        AND COALESCE(${ef('billing_status')}, '') IN ('trial', 'pending', 'overdue')
        AND NOT ${SANDBOX_EF}
        AND COALESCE(c.vertical::text, '') NOT IN ('karate_dojo', 'karate_federation')
        AND COALESCE(c.vertical_active::text, '') NOT IN ('karate_dojo', 'karate_federation')
        AND NOT ${SQL_ADDON_PAGO}
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id IN (c.owner_id, m.owner_id)
                         AND (u.is_staff IS TRUE OR lower(COALESCE(u.email, '')) LIKE '%@getaura.com.br'))
        AND NOT EXISTS (SELECT 1 FROM wa_essencial e WHERE e.company_id = c.id
                         AND (e.adormecida_em IS NOT NULL OR e.bonus_inicio IS NOT NULL))`
  );
  let n = 0;
  for (const r of rows) {
    try {
      const e = await saldo().lerEmpresa(db, r.id, agora);
      if (!e.testeEncerrado) continue;
      await db.query(
        `INSERT INTO wa_essencial (company_id, adormecida_em) VALUES ($1, $2)
         ON CONFLICT (company_id) DO UPDATE SET adormecida_em = EXCLUDED.adormecida_em, updated_at = NOW()
          WHERE wa_essencial.adormecida_em IS NULL AND wa_essencial.bonus_inicio IS NULL`,
        [r.id, agora]
      );
      cache.delete(r.id);
      n++;
      await registrarEvento(db, { companyId: r.id, action: 'wa.teste.encerrou', detail: 'Fim do teste sem assinatura: conexao adormecida' });
    } catch (e) {
      console.error('[waEssencial] adormecer teste falhou:', r.id, e.code || '', e.message);
    }
  }
  return n;
}

// Acorda a conexao adormecida pelo fim do teste quando a loja volta a ter o WhatsApp: assinou o
// Negocio (ou add-on pago), ou o teste foi prorrogado. Assinou o Essencial: acorda quando os 15
// dias forem concedidos (o conceder limpa adormecida_em). Sem novo Embedded Signup.
async function acordarTestes(db, { agora = new Date(), companyId = null } = {}) {
  const { rows } = await db.query(
    `-- wa:acordar-teste
     SELECT e.company_id, c.wa_waba_id
       FROM wa_essencial e JOIN companies c ON c.id = e.company_id
      WHERE e.adormecida_em IS NOT NULL AND e.bonus_inicio IS NULL
        ${companyId ? 'AND (e.company_id = $1 OR c.billing_owner_company_id = $1)' : ''}`,
    companyId ? [companyId] : []
  );
  let n = 0;
  for (const r of rows) {
    try {
      const e = await saldo().lerEmpresa(db, r.company_id, agora);
      if (!saldo().liberacaoDe(e).liberado) continue; // continua vencido (ou Essencial sem os 15 dias ainda)
      await db.query('UPDATE wa_essencial SET adormecida_em = NULL, updated_at = NOW() WHERE company_id = $1', [r.company_id]);
      cache.delete(r.company_id);
      n++;
      try {
        if (r.wa_waba_id) {
          const wa = require('./whatsapp');
          const waOutbox = require('./waOutbox');
          const { rows: tok } = await db.query('SELECT wa_access_token FROM companies WHERE id = $1', [r.company_id]);
          const stored = tok[0] && tok[0].wa_access_token;
          if (stored) await wa.subscribeApp(r.wa_waba_id, waOutbox.decryptToken(stored));
        }
      } catch (err) {
        console.error('[waEssencial] subscribed_apps ao acordar teste falhou:', r.company_id, err.message);
      }
    } catch (e) {
      console.error('[waEssencial] acordar teste falhou:', r.company_id, e.code || '', e.message);
    }
  }
  return n;
}

// Confirmacao do pagamento (webhook da Asaas, DEPOIS da resposta): concede os 15 dias se for Essencial elegivel
// e acorda quem voltou a ter o WhatsApp (teste vencido que pagou, Essencial adormecido que subiu).
// Cobre a propria loja e as filiais cobradas por ela. Nunca lanca (nao pode derrubar nem atrasar o webhook).
async function aoConfirmarPagamento(db, companyId, { agora = new Date() } = {}) {
  const out = { concedidas: 0, acordadas: 0 };
  try {
    if (ativo() && companyId) {
      const { rows } = await db.query(
        `SELECT x.id FROM (${sqlElegiveis()}) x
          WHERE x.id = $1 OR x.id IN (SELECT id FROM companies WHERE billing_owner_company_id = $1)`,
        [companyId]
      );
      for (const r of rows) {
        const fim = await concederUma(db, r.id, agora);
        if (fim) {
          out.concedidas++;
          await registrarEvento(db, { companyId: r.id, action: 'wa.essencial.ganhou15dias', detail: 'Ganhou 15 dias de WhatsApp', metadata: { ate: fim.toISOString() } });
        }
      }
    }
    out.acordadas = (await acordarTestes(db, { agora, companyId })) + (await acordar(db, { agora, companyId }));
  } catch (e) {
    console.error('[waEssencial] ao confirmar pagamento falhou:', companyId, e.code || '', e.message);
  }
  return out;
}

async function tick({ db = dbPadrao(), agora = new Date(), enviar } = {}) {
  if (!ativo()) return { desligado: true };
  const r = { trava14d: ligado14d() ? 'ligada' : 'so_sandbox' };
  r.testesAcordados = await acordarTestes(db, { agora });
  r.testesAdormecidos = await adormecerTestes(db, { agora });
  r.marcos = await marcosDoTeste(db, agora);
  r.concedidas = await conceder(db, agora);
  Object.assign(r, await encerrar(db, { agora, enviar }));
  r.acordadas = await acordar(db, { agora });
  return r;
}

function _limparCache() { cache.clear(); }

module.exports = {
  DIAS_BONUS, DIAS_SUBIDA, HORA_EMAIL_SP,
  ligado14d, escopo, sqlElegiveis, sqlAdormecer, fimDoBonus, dentroDaJanelaDoEmail, partesSP,
  registrarEvento, marcosDoTeste, adormecerTestes, acordarTestes, conceder, concederUma, aoConfirmarPagamento, encerrar, adormecer, enviarPendentes, acordar, numerosDoPeriodo,
  fraseDosNumeros, formatarTelefone, emailDoFim, estaAdormecida, tick, _limparCache,
};
