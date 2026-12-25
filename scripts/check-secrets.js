#!/usr/bin/env node
// Look for real credentials. Prints file and rule only, never the value.
//   node scripts/check-secrets.js            every tracked file
//   node scripts/check-secrets.js --staged   what is about to be committed
const { execFileSync } = require('child_process');

const RULES = {
  'Stripe key': /\b[srp]k_(live|test)_[A-Za-z0-9]{24,}/,
  'Stripe webhook secret': /\bwhsec_[A-Za-z0-9]{32,}/,
  'Anthropic key': /\bsk-ant-[A-Za-z0-9_-]{32,}/,
  'AWS access key': /\bAKIA[0-9A-Z]{16}\b/,
  'Google API key': /\bAIza[0-9A-Za-z_-]{35}/,
  'GitHub token': /\bgh[pousr]_[A-Za-z0-9]{36,}/,
  'Private key': /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----\s*[A-Za-z0-9+/]{16}/,
  '32-byte hex key': /\b0x[a-fA-F0-9]{64}\b/
};
const FORBIDDEN = /(^|\/)(\.env(\.(?!.*example)[^/]*)?|(seller|buyer)-wallet-[^/]*\.json|private_keys\.json|credentials\.json|service-account\.json|[^/]*\.pem)$/;
const SKIP = /(package-lock\.json|\.(png|jpe?g|gif|ico|pdf|db))$/;

const scan = (text) => Object.keys(RULES).filter((name) => RULES[name].test(text));

function main() {
  const git = (...args) => execFileSync('git', args, { maxBuffer: 1 << 28 }).toString();
  const staged = process.argv.includes('--staged');
  const files = (staged
    ? git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z')
    : git('ls-files', '-z')).split('\0').filter(Boolean);
  const problems = [];
  for (const file of files) {
    if (FORBIDDEN.test(file)) problems.push(`${file}: this kind of file must not be committed`);
    else if (!SKIP.test(file)) {
      for (const rule of scan(git('show', `:${file}`))) problems.push(`${file}: ${rule}`);
    }
  }
  if (problems.length) {
    console.error(`Possible secrets:\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`No secrets found in ${files.length} ${staged ? 'staged' : 'tracked'} files`);
}

if (require.main === module) main();
module.exports = { scan };
