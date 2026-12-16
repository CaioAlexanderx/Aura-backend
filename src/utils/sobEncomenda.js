// Peça personalizável com configuração é feita sob encomenda: não sai em
// condicional. A mesma regra serve ao Estoque (GET /products) e ao bipe
// do Caixa (/pdv/scan), para o app barrar já no passo da peça.
const sobEncomendaSql = (alias = '') =>
  `(${alias}is_personalizable IS TRUE AND ${alias}customization_config IS NOT NULL) AS sob_encomenda`;

module.exports = { sobEncomendaSql };
