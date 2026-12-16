// ============================================================
// AURA. — Dono ou gerente da loja? (16/12/2026, Adegas e Bares fase 0)
//
// Para as acoes que a loja pode reservar ao dono e ao gerente (hoje: cancelar
// item e comanda no Caixa com pdv_settings.comanda_cancel_manager_only).
// requireCompanyAccess carimba req.companyRole: 'owner', 'admin' ou o
// role_label do membro. O modelo "Gerente" do convite grava role_label
// "Gerente" (aura-app components/MembersSection.tsx); o rotulo e texto
// livre, entao vale "Gerente" com qualquer caixa e acento, e tambem
// "Gerente da noite" etc. A equipe da Aura (role 'admin' no token) passa.
// ============================================================
'use strict';

function semAcento(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function ehDonoOuGerente(req) {
  if (!req) return false;
  if (req.user && req.user.role === 'admin') return true;
  const papel = semAcento(req.companyRole).trim().toLowerCase();
  if (papel === 'owner' || papel === 'admin') return true;
  return papel === 'manager' || papel === 'gerente' || papel.startsWith('gerente ');
}

module.exports = { ehDonoOuGerente };
