// ============================================================
// AURA. — ZIP mínimo (18/12/2026, relatório de notas fiscais)
//
// Escreve um .zip (PKZIP 2.0, sem ZIP64) a partir de uma lista de arquivos
// em memória: deflate com zlib.deflateRawSync e CRC-32 em tabela. Nenhuma
// dependência nova: o repo não tinha lib de zip instalada.
//
// Limites (de propósito, cabem no relatório): menos de 65.535 arquivos e
// menos de 4 GiB no total. Nomes em UTF-8 (bit 11 ligado).
// ============================================================
'use strict';

const zlib = require('zlib');

const TABELA_CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = TABELA_CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Data/hora no formato MS-DOS (hora local do arquivo; o zip não tem fuso).
function dataDos(d) {
  const ano = Math.max(1980, d.getFullYear());
  const hora = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const dia = ((ano - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { hora, dia };
}

/**
 * @param {Array<{ nome: string, conteudo: Buffer|string }>} arquivos
 * @param {{ data?: Date }} [opts]
 * @returns {Buffer}
 */
function criarZip(arquivos, { data = new Date() } = {}) {
  if (arquivos.length >= 0xffff) throw new Error('zipMinimo: arquivos demais');
  const { hora, dia } = dataDos(data);
  const locais = [];
  const centrais = [];
  let offset = 0;

  for (const a of arquivos) {
    const nome = Buffer.from(String(a.nome), 'utf8');
    const bruto = Buffer.isBuffer(a.conteudo) ? a.conteudo : Buffer.from(String(a.conteudo), 'utf8');
    const comprimido = zlib.deflateRawSync(bruto);
    // Deflate que não ganha nada: guarda sem compressão (método 0).
    const guardar = comprimido.length >= bruto.length;
    const dados = guardar ? bruto : comprimido;
    const metodo = guardar ? 0 : 8;
    const crc = crc32(bruto);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);          // versão para extrair
    local.writeUInt16LE(0x0800, 6);      // bit 11: nome em UTF-8
    local.writeUInt16LE(metodo, 8);
    local.writeUInt16LE(hora, 10);
    local.writeUInt16LE(dia, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dados.length, 18);
    local.writeUInt32LE(bruto.length, 22);
    local.writeUInt16LE(nome.length, 26);
    local.writeUInt16LE(0, 28);
    locais.push(local, nome, dados);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);        // feito por (2.0)
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(metodo, 10);
    central.writeUInt16LE(hora, 12);
    central.writeUInt16LE(dia, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dados.length, 20);
    central.writeUInt32LE(bruto.length, 24);
    central.writeUInt16LE(nome.length, 28);
    central.writeUInt16LE(0, 30);        // extra
    central.writeUInt16LE(0, 32);        // comentário
    central.writeUInt16LE(0, 34);        // disco
    central.writeUInt16LE(0, 36);        // atributos internos
    central.writeUInt32LE(0, 38);        // atributos externos
    central.writeUInt32LE(offset, 42);
    centrais.push(central, nome);

    offset += local.length + nome.length + dados.length;
  }

  const tamanhoCentral = centrais.reduce((s, b) => s + b.length, 0);
  const fim = Buffer.alloc(22);
  fim.writeUInt32LE(0x06054b50, 0);
  fim.writeUInt16LE(0, 4);
  fim.writeUInt16LE(0, 6);
  fim.writeUInt16LE(arquivos.length, 8);
  fim.writeUInt16LE(arquivos.length, 10);
  fim.writeUInt32LE(tamanhoCentral, 12);
  fim.writeUInt32LE(offset, 16);
  fim.writeUInt16LE(0, 20);

  return Buffer.concat([...locais, ...centrais, fim]);
}

/**
 * Lê de volta um zip escrito por criarZip (pelo diretório central).
 * Usado nos testes; não é um leitor genérico.
 * @returns {Array<{ nome: string, conteudo: Buffer }>}
 */
function lerZip(buf) {
  const fimEm = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (fimEm < 0) throw new Error('zipMinimo: fim do diretório central não encontrado');
  const total = buf.readUInt16LE(fimEm + 10);
  let p = buf.readUInt32LE(fimEm + 16);
  const saida = [];
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zipMinimo: entrada central inválida');
    const metodo = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const tamComp = buf.readUInt32LE(p + 20);
    const lenNome = buf.readUInt16LE(p + 28);
    const lenExtra = buf.readUInt16LE(p + 30);
    const lenCom = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const nome = buf.slice(p + 46, p + 46 + lenNome).toString('utf8');
    const lnome = buf.readUInt16LE(off + 26);
    const lextra = buf.readUInt16LE(off + 28);
    const ini = off + 30 + lnome + lextra;
    const dados = buf.slice(ini, ini + tamComp);
    const conteudo = metodo === 8 ? zlib.inflateRawSync(dados) : Buffer.from(dados);
    if (crc32(conteudo) !== crc) throw new Error(`zipMinimo: CRC não confere em ${nome}`);
    saida.push({ nome, conteudo });
    p += 46 + lenNome + lenExtra + lenCom;
  }
  return saida;
}

module.exports = { criarZip, lerZip, crc32 };
