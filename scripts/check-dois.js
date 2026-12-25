#!/usr/bin/env node
// Check that the DOIs in a report resolve:  node scripts/check-dois.js report.md
const fs = require('fs');
const { extractDois } = require('../lib/synthesis');

async function checkDois(dois, resolver = 'https://doi.org') {
  const results = await Promise.all(dois.map(async (doi) => {
    try {
      const res = await fetch(`${resolver}/${encodeURI(doi)}`, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
      return res.ok;
    } catch {
      return false;
    }
  }));
  const failed = dois.filter((_, i) => !results[i]);
  return {
    checked: dois.length,
    failed,
    resolvedPercent: dois.length ? (100 * (dois.length - failed.length)) / dois.length : null
  };
}

if (require.main === module) {
  if (!process.argv[2]) {
    console.error('Usage: node scripts/check-dois.js <report.md>');
    process.exit(2);
  }
  checkDois(extractDois(fs.readFileSync(process.argv[2], 'utf8'))).then((result) => {
    console.log(JSON.stringify(result, null, 2));
    // Some publishers refuse automated HEAD requests, so read `failed` before blaming the report
    process.exit(result.checked && result.resolvedPercent >= 90 ? 0 : 1);
  });
}
module.exports = { checkDois };
