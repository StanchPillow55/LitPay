#!/usr/bin/env node
// Uploads and reports are kept for 90 days.
//   npm run retention              list what is due, change nothing
//   npm run retention -- --apply   mark the database rows expired, then delete the files
require('dotenv').config();
const storage = require('../lib/storage');

async function main() {
  const days = Number(process.env.RETENTION_DAYS || 90);
  if (!Number.isInteger(days) || days < 1) throw new Error('RETENTION_DAYS must be a whole number above 0');
  const apply = process.argv.includes('--apply');
  const due = await storage.findExpired(days);
  for (const o of due) console.log(`${o.modifiedAt.toISOString().slice(0, 10)}  ${o.key}`);
  console.log(`${due.length} objects are ${days} or more days old${apply ? '' : ' (dry run, nothing changed)'}`);
  if (!apply || !due.length) return;

  const db = require('../db');
  await db.query(
    `UPDATE artifacts SET metadata = COALESCE(metadata, '{}') || '{"expired": true}' WHERE s3_key = ANY($1)`,
    [due.map((o) => o.key)]
  );
  for (const o of due) await storage.remove(o.key);
  await db.pool.end();
}

main().catch((err) => { console.error(err.message); process.exit(1); });
