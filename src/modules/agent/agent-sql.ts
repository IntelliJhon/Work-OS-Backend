import { db } from '../../db';
import { logger } from '../../config/logger';

/**
 * Read-only database access for the Agent. Every query runs in a READ ONLY transaction with a time limit, is limited
 * to one SELECT/WITH statement, may not touch secret columns (passwords, tokens, keys, encrypted values), and its
 * rows are capped and trimmed before they go back to Claude.
 */

const SECRET_COLUMN = /(password|passwd|token|secret|api_?key|_enc\b|otp_code|hash\b|private_key|refresh)/i;
const MAX_ROWS = 200;
const MAX_JSON = 60_000;
// Tables with nothing useful to answer questions (or only secrets)
const HIDDEN_TABLES = new Set(['__drizzle_migrations', 'refresh_tokens', 'sessions', 'failed_jobs', 'agent_messages', 'ai_messages']);

let schemaCache: { text: string; at: number } | null = null;

const pool = (): any => (db as any).$client;

/** The database layout (public tables, columns and types), stable text for the Agent's system prompt */
export async function schemaText(): Promise<string> {
  if (schemaCache && Date.now() - schemaCache.at < 6 * 3600_000) return schemaCache.text;
  const { rows } = await pool().query(`
    select c.table_name, c.column_name, c.data_type
    from information_schema.columns c
    join information_schema.tables t on t.table_name = c.table_name and t.table_schema = c.table_schema
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
    order by c.table_name, c.ordinal_position`);
  const tables = new Map<string, string[]>();
  for (const r of rows as { table_name: string; column_name: string; data_type: string }[]) {
    if (HIDDEN_TABLES.has(r.table_name)) continue;
    if (SECRET_COLUMN.test(r.column_name)) continue;
    const type = r.data_type.replace('timestamp with time zone', 'timestamptz').replace('timestamp without time zone', 'timestamp').replace('character varying', 'varchar');
    (tables.get(r.table_name) ?? tables.set(r.table_name, []).get(r.table_name)!).push(`${r.column_name} ${type}`);
  }
  const text = [...tables.entries()].map(([t, cols]) => `${t}(${cols.join(', ')})`).join('\n');
  schemaCache = { text, at: Date.now() };
  return text;
}

export class SqlRejected extends Error {}

function check(sql: string) {
  const clean = sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').trim().replace(/;\s*$/, '');
  if (!/^(select|with)\b/i.test(clean)) throw new SqlRejected('Only one SELECT (or WITH … SELECT) query is allowed.');
  if (clean.includes(';')) throw new SqlRejected('Only one statement is allowed.');
  if (/\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|vacuum|call|do|set|reset|lock|listen|notify)\b/i.test(clean.replace(/'[^']*'/g, "''"))) {
    throw new SqlRejected('The query may only read data.');
  }
  if (/\b(pg_read|pg_ls_dir|pg_sleep|lo_|dblink|pg_stat_activity|current_setting|set_config)\w*/i.test(clean)) throw new SqlRejected('That function is not allowed.');
  const secret = clean.match(new RegExp(`\\b\\w*${SECRET_COLUMN.source}\\w*\\b`, 'i'));
  if (secret) throw new SqlRejected(`Secret columns cannot be read (${secret[0]}).`);
  if (/\bselect\s+(\w+\.)?\*/i.test(clean) && /\b(users|tenant_whatsapp_bots|directsms_clients|mcp_keys|client_notes)\b/i.test(clean)) {
    throw new SqlRejected('List the columns you need instead of * for this table.');
  }
  return clean;
}

const redact = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, SECRET_COLUMN.test(k) ? '[hidden]' : redact(x)]));
  }
  if (typeof v === 'string' && v.length > 1500) return `${v.slice(0, 1500)}…`;
  return v;
};

/** Runs one read-only query; returns rows (capped) as JSON text for Claude */
export async function runReadOnly(sql: string): Promise<string> {
  const query = check(sql);
  const client = await pool().connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '15s'");
    const res = await client.query(`select * from (${query}) as agent_q limit ${MAX_ROWS + 1}`);
    const rows = (res.rows as unknown[]).slice(0, MAX_ROWS).map(redact);
    let json = JSON.stringify({ rowCount: rows.length, truncated: res.rows.length > MAX_ROWS, rows });
    if (json.length > MAX_JSON) json = `${json.slice(0, MAX_JSON)}… [cut: ask for fewer columns or rows]`;
    return json;
  } catch (err: any) {
    if (err instanceof SqlRejected) throw err;
    logger.info({ err: err?.message }, '[Agent] Query failed');
    throw new SqlRejected(`Query error: ${String(err?.message ?? err).slice(0, 300)}`);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}
