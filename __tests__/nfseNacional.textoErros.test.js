// 02/12/2026: o texto da recusa que o lojista lê sai em português; o
// complemento em inglês do Sefin fica só nos códigos (error_codes).
const { _textoErros } = require('../src/services/nfseNacional');

test('E1235 (esquema): frase em português, sem o inglês do validador', () => {
  const t = _textoErros([{
    codigo: 'E1235', descricao: 'Falha no esquema XML do DF-e.',
    complemento: "The element 'infDPS' in namespace 'x' has invalid child element 'serv'. List of possible elements expected: 'toma, indDest'.",
  }]);
  expect(t).toBe('E1235 - A nota saiu com um erro de formato do lado da Aura, não do seu cadastro. Fale com o suporte da Aura para emitir esta nota.');
  expect(t).not.toMatch(/element|expected/i);
});

test('recusa em português segue igual; complemento em inglês sai, em português fica', () => {
  expect(_textoErros([{ codigo: 'E0312', descricao: 'Código de tributação não administrado pelo município.', complemento: null }]))
    .toBe('E0312 - Código de tributação não administrado pelo município.');
  expect(_textoErros([{ codigo: 'E0084', descricao: 'CNPJ sem estabelecimento no município.', complemento: 'Value must be numeric' }]))
    .toBe('E0084 - CNPJ sem estabelecimento no município.');
  expect(_textoErros([{ codigo: 'E0001', descricao: 'Recusa.', complemento: 'Confira a inscrição municipal.' }]))
    .toBe('E0001 - Recusa. - Confira a inscrição municipal.');
  expect(_textoErros([])).toBe('');
});
