require('dotenv').config();

// Only what the server actually reads. Values are never printed.
const required = ['POSTGRES_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'ANTHROPIC_API_KEY', 'RESEARCH_CONTACT_EMAIL'];
if (process.env.X402_PAYMENT_MODE === 'cdp') required.push('CDP_API_KEY_ID', 'CDP_API_KEY_SECRET');

const missing = required.filter((name) => !process.env[name] || process.env[name].includes('<YOUR_'));
for (const name of required) console.log(`${missing.includes(name) ? '❌' : '✅'} ${name}`);
if (missing.length) {
  console.log('\nSet the missing values in .env. See .env.example.');
  process.exit(1);
}

// Test Stripe initialization
console.log('\n🧪 Testing Stripe initialization...');
try {
  const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
  console.log('✅ Stripe SDK initialized successfully');
} catch (err) {
  console.log(`❌ Stripe SDK failed: ${err.message}`);
  allGood = false;
}

console.log('\n✨ Environment verification complete!\n');
