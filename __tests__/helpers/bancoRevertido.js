// Um banco Postgres real dentro de UMA transação, revertida no fim. A transação
// do serviço (BEGIN/COMMIT/ROLLBACK) vira um SAVEPOINT; uma consulta que falha
// não envenena as outras. Mesmo desenho de permissaoPainelEquipe.banco.test.js.
'use strict';

const { Pool } = require('pg');

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';

async function abrir(db) {
  const pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 2 });
  const client = await pool.connect();
  await client.query('BEGIN');
  let fila = Promise.resolve();
  let n = 0;
  const executar = (sql, params) => {
    const p = fila.then(async () => {
      const sp = `t_${++n}`;
      await client.query(`SAVEPOINT ${sp}`);
      try {
        const r = await client.query(sql, params);
        await client.query(`RELEASE SAVEPOINT ${sp}`);
        return r;
      } catch (e) {
        await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        throw e;
      }
    });
    fila = p.catch(() => {});
    return p;
  };
  const cru = (sql) => { const p = fila.then(() => client.query(sql)); fila = p.catch(() => {}); return p; };
  db.query.mockImplementation(executar);
  // Uma transação de serviço por vez: SAVEPOINTs de duas abertas juntas se
  // atropelariam na mesma conexão.
  let vez = Promise.resolve();
  db.connect.mockImplementation(async () => {
    const anterior = vez;
    let soltar;
    vez = new Promise((r) => { soltar = r; });
    await anterior;
    const nome = `servico_${++n}`;
    return {
      release: () => soltar(),
      query: (sql, params) => {
        if (sql === 'BEGIN') return cru(`SAVEPOINT ${nome}`);
        // A venda rápida abre a transação junto da 1ª consulta ("BEGIN; SELECT …").
        const junto = /^\s*BEGIN;\s*/i.exec(String(sql));
        if (junto) { cru(`SAVEPOINT ${nome}`); return executar(String(sql).slice(junto[0].length), params).then((r) => [{ rows: [] }, r]); }
        if (sql === 'COMMIT') return cru(`RELEASE SAVEPOINT ${nome}`);
        if (sql === 'ROLLBACK') return cru(`ROLLBACK TO SAVEPOINT ${nome}`);
        // Dentro do serviço, o SAVEPOINT dele é dele: vai cru.
        if (/^\s*(SAVEPOINT|RELEASE|ROLLBACK TO)/i.test(String(sql))) return cru(sql);
        return executar(sql, params);
      },
    };
  });
  return {
    q: async (sql, params) => (await executar(sql, params)).rows,
    fechar: async () => { await fila; await client.query('ROLLBACK'); client.release(); await pool.end(); },
  };
}

module.exports = { abrir, CONN };
