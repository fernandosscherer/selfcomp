import { readFile } from 'node:fs/promises';
import { createPool } from 'mysql2/promise';

function mysqlQueries(connection) {
  return {
    async get(sql, params = []) {
      const [rows] = await connection.execute(sql, params);
      return rows[0];
    },
    async all(sql, params = []) {
      const [rows] = await connection.execute(sql, params);
      return rows;
    },
    async run(sql, params = []) {
      const [result] = await connection.execute(sql, params);
      return result.affectedRows;
    },
  };
}

export async function sqliteDatabase(path, schema) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  db.exec(schema);
  let operations = Promise.resolve();
  const queries = {
    get: (sql, params = []) => db.prepare(sql).get(...params),
    all: (sql, params = []) => db.prepare(sql).all(...params),
    run: (sql, params = []) => db.prepare(sql).run(...params).changes,
  };

  function serial(action) {
    const next = operations.then(action);
    operations = next.catch(() => {});
    return next;
  }

  return {
    duplicate: (error) => [1555, 2067].includes(error.errcode),
    lock: '',
    query: (action) => serial(() => action(queries)),
    transaction: (action) => serial(async () => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = await action(queries);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }),
    close: () => serial(() => db.close()),
  };
}

export async function mysqlDatabase(env) {
  const { DB_HOST, DB_PORT = '3306', DB_USER, DB_PASSWORD, DB_NAME, CONNECT_DB_SOCKET } = env;
  const port = Number(DB_PORT);
  if ((!DB_HOST && !CONNECT_DB_SOCKET) || !DB_USER || DB_PASSWORD === undefined || !DB_NAME
    || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Configuração do banco incompleta.');
  const pool = createPool({
    host: DB_HOST === 'localhost' ? '127.0.0.1' : DB_HOST, port, socketPath: CONNECT_DB_SOCKET, user: DB_USER, password: DB_PASSWORD, database: DB_NAME,
    charset: 'utf8mb4', connectionLimit: 4, queueLimit: 20, connectTimeout: 5000, timezone: 'Z',
  });
  try {
    const schema = await readFile(new URL('./mysql.sql', import.meta.url), 'utf8');
    for (const ddl of schema.split(';').map((sql) => sql.trim()).filter(Boolean)) await pool.query(ddl);
  } catch (error) {
    await pool.end();
    throw error;
  }

  return {
    duplicate: (error) => error.code === 'ER_DUP_ENTRY',
    lock: ' FOR UPDATE',
    query: (action) => action(mysqlQueries(pool)),
    async transaction(action) {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const result = await action(mysqlQueries(connection));
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    },
    close: () => pool.end(),
  };
}
