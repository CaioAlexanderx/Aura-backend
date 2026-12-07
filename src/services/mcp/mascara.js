// ============================================================
// AURA. — App da Aura no ChatGPT: máscara de dado pessoal dos clientes
//
// Regra da v1 (07/12/2026):
//   CPF   12345678909      -> ***.456.789-**
//   CNPJ  11222333000181   -> **.222.333/0001-**
//   outro documento        -> ***
//   telefone               -> só os 4 últimos (****-8877)
//   e-mail                 -> primeira letra + domínio (m***@exemplo.com)
//   endereço               -> nunca sai
// ============================================================
'use strict';

function mascararDocumento(raw) {
  const d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (!d) return null;
  if (d.length === 11) return `***.${d.slice(3, 6)}.${d.slice(6, 9)}-**`;
  if (d.length === 14) return `**.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-**`;
  return '***';
}

function mascararTelefone(raw) {
  const d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (!d) return null;
  if (d.length < 4) return '****';
  return `****-${d.slice(-4)}`;
}

function mascararEmail(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const at = s.lastIndexOf('@');
  if (at < 1) return '***';
  return `${s[0]}***@${s.slice(at + 1)}`;
}

module.exports = { mascararDocumento, mascararTelefone, mascararEmail };
