#!/usr/bin/env node
// Schema drift check. Builds the schema from the SQL files in a temporary Postgres
// schema, compares it with the live one, then rolls back, so nothing is changed.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const REFERENCE = 'litpay_schema_check';
const root = path.join(__dirname, '..');

async function describe(client, schema) {
  const { rows } = await client.query(`
    SELECT 'column ' || table_name || '.' || column_name AS name,
           concat_ws(' ', data_type, is_nullable, column_default) AS definition
      FROM information_schema.columns WHERE table_schema = $1
    UNION ALL SELECT 'index ' || indexname, indexdef FROM pg_indexes WHERE schemaname = $1
    UNION ALL SELECT 'constraint ' || conrelid::regclass::text || '.' || conname, pg_get_constraintdef(oid)
      FROM pg_constraint WHERE connamespace = $1::regnamespace AND conrelid <> 0 AND contype <> 'n'
    UNION ALL SELECT 'function ' || proname, prosrc FROM pg_proc p WHERE pronamespace = $1::regnamespace
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    UNION ALL SELECT 'trigger ' || tgname, pg_get_triggerdef(oid) FROM pg_trigger
      WHERE NOT tgisinternal AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = $1::regnamespace)
    UNION ALL SELECT 'materialized view ' || matviewname, definition FROM pg_matviews WHERE schemaname = $1
  `, [schema]);
  const strip = (s) => (s || '').replaceAll(`${schema}.`, '');
  return new Map(rows.map((r) => [strip(r.name), strip(r.definition)]));
}

async function schemaDrift(connectionString) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE SCHEMA ${REFERENCE}`);
    await client.query(`SET LOCAL search_path TO ${REFERENCE}`);
    const migrations = path.join(root, 'migrations');
    const files = [path.join(root, 'schema.sql'),
      ...fs.readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort().map((f) => path.join(migrations, f))];
    for (const file of files) await client.query(fs.readFileSync(file, 'utf8'));
    // An empty path makes Postgres print every name with its schema, for both sides
    await client.query(`SET LOCAL search_path TO pg_catalog`);
    const expected = await describe(client, REFERENCE);
    const actual = await describe(client, 'public');
    const differences = [];
    for (const [name, definition] of expected) {
      if (!actual.has(name)) differences.push(`missing: ${name}`);
      else if (actual.get(name) !== definition) differences.push(`changed: ${name}`);
    }
    for (const name of actual.keys()) if (!expected.has(name)) differences.push(`unexpected: ${name}`);
    return { checked: expected.size, differences };
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
}

if (require.main === module) {
  schemaDrift(process.env.POSTGRES_URL).then(({ checked, differences }) => {
    differences.forEach((d) => console.error(d));
    console.log(`${checked} schema objects checked, ${differences.length} differences`);
    process.exitCode = differences.length ? 1 : 0;
  }).catch((err) => { console.error('Schema check failed:', err.message); process.exitCode = 1; });
}
module.exports = { schemaDrift };
