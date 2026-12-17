/** A tiny database interface so the same SQL runs on a Postgres server and on PGlite (embedded Postgres). */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface Db extends Queryable {
  exec(sql: string): Promise<void>;
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Production: a real Postgres server through `pg`. */
export async function postgres(connectionString: string, schema?: string): Promise<Db> {
  const { default: pg } = await import("pg");
  if (schema && !/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error("Invalid schema name");
  const pool = new pg.Pool({ connectionString, max: 20, ...(schema ? { options: `-c search_path=${schema}` } : {}) });
  if (schema) await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  return {
    query: async <T>(sql: string, params: unknown[] = []) => ({ rows: (await pool.query(sql, params)).rows as T[] }),
    exec: async (sql) => void (await pool.query(sql)),
    async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn({
          query: async <R>(sql: string, params: unknown[] = []) => ({ rows: (await client.query(sql, params)).rows as R[] }),
        });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** Demo and tests: Postgres compiled to WebAssembly, in memory, no server to install. */
export async function embedded(): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const lite = new PGlite();
  return {
    query: async <T>(sql: string, params: unknown[] = []) => ({ rows: (await lite.query(sql, params)).rows as T[] }),
    exec: async (sql) => void (await lite.exec(sql)),
    tx: <T>(fn: (q: Queryable) => Promise<T>) =>
      lite.transaction((t) =>
        fn({ query: async <R>(sql: string, params: unknown[] = []) => ({ rows: (await t.query(sql, params)).rows as R[] }) }),
      ) as Promise<T>,
    close: () => lite.close(),
  };
}
