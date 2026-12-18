// ============================================================
// AURA. — NF-e do fornecedor: o grupo rastro do item (lote e validade)
// (Perfumaria fase 1, migration 516). utils/nfeParser.js lê nLote, dVal e
// qLote do texto cru de cada <det>; o item sem rastro sai como sempre.
// ============================================================
'use strict';

const { parseNFeXML } = require('../src/utils/nfeParser');

const det = (n, rastro = '') => `
  <det nItem="${n}">
    <prod>
      <cProd>P${n}</cProd><cEAN>SEM GTIN</cEAN><xProd>Perfume ${n}</xProd><NCM>33030010</NCM>
      <uCom>UN</uCom><qCom>3.0000</qCom><vUnCom>50.00</vUnCom>
      ${rastro}
    </prod>
  </det>`;

const xml = (dets) => `<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe"><NFe><infNFe Id="NFe1">
  <ide><nNF>10</nNF><serie>1</serie><dhEmi>2026-12-01T10:00:00-03:00</dhEmi></ide>
  <emit><CNPJ>11222333000181</CNPJ><xNome>Fornecedor</xNome></emit>
  ${dets}
  <total><ICMSTot><vNF>300.00</vNF></ICMSTot></total>
</infNFe></NFe></nfeProc>`;

describe('rastro do item', () => {
  test('nLote com zeros à esquerda, dVal e vários rastros', () => {
    const r = parseNFeXML(xml(
      det(1, '<rastro><nLote>000123</nLote><qLote>2.000</qLote><dFab>2026-01-01</dFab><dVal>2028-01-31</dVal></rastro>'
        + '<rastro><nLote>B7</nLote><qLote>1.000</qLote><dFab>2026-02-01</dFab><dVal>2028-03-31</dVal></rastro>')
      + det(2)
    ));
    expect(r.items[0]).toMatchObject({
      lote: '000123', validade: '2028-01-31',
      rastros: [
        { lote: '000123', validade: '2028-01-31', quantidade: 2 },
        { lote: 'B7', validade: '2028-03-31', quantidade: 1 },
      ],
    });
    expect(r.items[1]).toEqual({
      idx: 1, description: 'Perfume 2', quantity: 3, unit_cost: 50, unit: 'UN',
      ncm: '33030010', supplier_code: 'P2', ean: null,
    });
  });

  test('prefixo de namespace e dVal fora do formato', () => {
    const r = parseNFeXML(xml(det(1, '<nfe:rastro><nfe:nLote>L9</nfe:nLote><nfe:dVal>31/01/2028</nfe:dVal></nfe:rastro>')));
    expect(r.items[0]).toMatchObject({ lote: 'L9', validade: null });
  });
});
