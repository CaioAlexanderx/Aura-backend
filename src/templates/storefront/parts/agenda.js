// ============================================================
// AURA. — Vitrine: secao "Agenda" das noites (Adegas e Bares fase 3,
// migration 514, 16/12/2026)
//
// As proximas noites (no maximo 6) que a loja marcou para publicar na loja
// on-line, logo depois do banner, no modo home. Cada noite: dia ("Sex
// 18/12"), hora ("21h"), atracao e couvert ("couvert R$ 15" ou "sem
// couvert"). Nunca o cache: a lista chega pronta de
// services/noites.js#noitesDaVitrine, so com data, hora, atracao e couvert.
//
// Sem noites (loja sem plano Negocio, sem noite marcada ou sem a 514):
// nenhum HTML e nenhum CSS novo, e a pagina sai byte a byte igual
// (__tests__/vitrineAgendaDasNoites.test.js e
// __tests__/lojaSemPersonalizavel.fixture.test.js).
// ============================================================
'use strict';

const { diaDaSemana, horaCurta, reais, NOITES_NA_VITRINE } = require('../../../services/noites');

function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const DATA_RE = /^\d{4}-\d{2}-\d{2}$/;
const HORA_RE = /^\d{2}:\d{2}$/;

/** As noites que a pagina mostra: validas e no maximo 6. */
function noitesDaAgenda(noites) {
  if (!Array.isArray(noites)) return [];
  return noites
    .filter((n) => n && DATA_RE.test(String(n.data)) && HORA_RE.test(String(n.hora)) && String(n.atracao || '').trim())
    .slice(0, NOITES_NA_VITRINE);
}

// "Sex 18/12".
function diaCurto(data) {
  const [, m, d] = String(data).split('-');
  return `${diaDaSemana(data)} ${d}/${m}`;
}

function couvertDe(n) {
  const v = Number(n.couvert) || 0;
  return v > 0 ? `couvert R$ ${reais(v)}` : 'sem couvert';
}

function htmlDe(noites) {
  const itens = noites.map((n) => `  <li class="agenda-noite">
    <div class="agenda-quando"><span class="agenda-dia">${escHtml(diaCurto(n.data))}</span><span class="agenda-hora mono">${escHtml(horaCurta(n.hora))}</span></div>
    <div class="agenda-atracao">${escHtml(n.atracao)}</div>
    <div class="agenda-couvert">${escHtml(couvertDe(n))}</div>
  </li>`).join('\n');
  return `<section class="home-sec agenda-sec" id="agendaNoites" aria-label="Agenda">
  <div class="home-sec-head"><div><h2 class="home-sec-tit">Agenda</h2><span class="agenda-sub">Próximas noites</span></div></div>
  <ul class="agenda-lista">
${itens}
  </ul>
</section>
`;
}

// Discreto: cartoes finos com a borda da marca, tres por linha no computador
// e um por linha no celular. Sem hover (nada a revelar no toque).
const CSS = `
.agenda-sec{padding-bottom:4px}
.agenda-sec .home-sec-head{margin-bottom:16px}
.agenda-sub{font-size:13.5px;color:var(--sf-ink-2)}
.agenda-lista{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
.agenda-noite{background:var(--sf-bg-card);border:1px solid var(--sf-border);border-radius:var(--sf-r);padding:14px 16px;display:flex;flex-direction:column;gap:4px;min-width:0}
.agenda-quando{display:flex;align-items:baseline;gap:10px;font-size:12.5px;font-weight:600;color:var(--sf-brand);letter-spacing:.02em}
.agenda-hora{color:var(--sf-ink-2);font-weight:500}
.agenda-atracao{font-size:16px;font-weight:600;color:var(--sf-ink);overflow-wrap:anywhere}
.agenda-couvert{font-size:13px;color:var(--sf-ink-2)}
@media(max-width:900px){.agenda-lista{grid-template-columns:repeat(2,1fr)}}
@media(max-width:600px){.agenda-lista{grid-template-columns:1fr;gap:8px}.agenda-noite{padding:12px 14px}}
`;

// A secao entra depois do banner, antes dos blocos da home.
const ANCORA = '<!-- Os blocos da home. Nascem escondidos; o JS decide o que tem dado. -->\n';

/** O corpo da pagina com a agenda. `noites` ja passou por noitesDaAgenda. */
function aplicarNoCorpo(body, noites) {
  const n = body.split(ANCORA).length - 1;
  if (n !== 1) throw new Error(`agenda: ancora encontrada ${n} vezes (esperado 1)`);
  // Funcao no replace: "$&" no nome da atracao nao vira padrao de troca.
  return body.replace(ANCORA, () => htmlDe(noites) + '\n' + ANCORA);
}

module.exports = { noitesDaAgenda, htmlDe, CSS, aplicarNoCorpo, couvertDe, diaCurto };
