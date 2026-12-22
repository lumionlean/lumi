/**
 * Storage: plans (what each vault's owner asked for) and events (every trade, skip and note, with its reason).
 * Postgres when DATABASE_URL is set; otherwise PGlite, the same SQL embedded, in agent/.data.
 */
import path from "node:path";
import { PRO_SCHEMA } from "./pro";
import { fileURLToPath } from "node:url";

export type Db = {
  query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
  /** Only one agent may trade on each network at a time; false if another copy holds the lock. */
  lock: () => Promise<boolean>;
};

const SCHEMA = `
create table if not exists plans (
  vault text primary key,
  owner text not null,
  goal text not null,
  updated_at bigint not null
);
create table if not exists events (
  id bigserial primary key,
  vault text not null,
  at bigint not null,
  kind text not null,          -- buy | sell | skip | note | error
  sym text,
  usd double precision,
  qty double precision,
  price double precision,
  sig text,
  why text not null
);
alter table events add column if not exists note text; -- the AI's plain-words note, added after the trade
create index if not exists events_vault_at on events (vault, at desc);
create table if not exists basis (
  vault text not null,
  sym text not null,
  qty double precision not null,  -- tokens the agent bought and still counts as held
  cost double precision not null, -- dollars paid for them
  primary key (vault, sym)
);
` + PRO_SCHEMA;

export async function openDb(url: string, mainnet = false): Promise<Db> {
  if (url) {
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({ connectionString: url, max: 4, ssl: url.includes("localhost") ? undefined : { rejectUnauthorized: false } });
    await pool.query(SCHEMA);
    let held: import("pg").PoolClient | null = null;
    return {
      query: async (sql, params) => (await pool.query(sql, params as unknown[])).rows,
      lock: async () => {
        // a session-level advisory lock, held for as long as this process keeps its connection
        held ??= await pool.connect();
        const r = await held.query("select pg_try_advisory_lock($1) as ok", [mainnet ? 7716 : 7715]);
        return r.rows[0].ok === true;
      },
    };
  }
  const { PGlite } = await import("@electric-sql/pglite");
  const dir = process.env.PGLITE_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", mainnet ? ".data-mainnet" : ".data");
  const db = new PGlite(dir);
  await db.exec(SCHEMA);
  return {
    query: async (sql, params) => (await db.query(sql, params as unknown[])).rows as never,
    lock: async () => true, // PGlite is one process by nature
  };
}
