require('dotenv').config();
const { Coinbase, Wallet } = require('@coinbase/coinbase-sdk');
const axios = require('axios');
const policy = require('./policy');
const crypto = require('crypto');
const db = require('./db');

const TIMEOUT_MS = 15000;

// Initialize Coinbase SDK
let coinbaseConfigured = false;
let buyerWallet = null;

async function initializeCDP() {
  if (coinbaseConfigured) return;

  try {
    Coinbase.configure({
      apiKeyName: process.env.CDP_API_KEY_ID,
      privateKey: process.env.CDP_API_KEY_SECRET
    });

    // Import existing wallet or create new one
    if (process.env.X402_BUYER_WALLET_ID) {
      // Import from wallet data file if exists
      const fs = require('fs');
      const walletFile = `buyer-wallet-${process.env.X402_BUYER_WALLET_ID}.json`;
      
      if (fs.existsSync(walletFile)) {
        const walletData = JSON.parse(fs.readFileSync(walletFile, 'utf8'));
        buyerWallet = await Wallet.import(walletData);
        console.log('✅ Imported existing CDP buyer wallet');
      }
    }

    if (!buyerWallet) {
      // Create new wallet
      buyerWallet = await Wallet.create({
        networkId: process.env.CDP_NETWORK || 'base-sepolia'
      });
      
      // Save wallet data
      const walletData = buyerWallet.export();
      const fs = require('fs');
      const walletFile = `buyer-wallet-${buyerWallet.getId()}.json`;
      // Holds the wallet seed: readable by the owner only
      fs.writeFileSync(walletFile, JSON.stringify(walletData, null, 2), { mode: 0o600 });
      
      console.log('✅ Created new CDP buyer wallet:', buyerWallet.getId());
      console.log('   Address:', await buyerWallet.getDefaultAddress());
    }

    coinbaseConfigured = true;
  } catch (err) {
    console.error('❌ Failed to initialize CDP:', err.message);
    throw err;
  }
}

// How to pay. Each payer returns a transaction hash once the payment is final.
const payers = {
  // No money moves. The hash is random and only the mock seller accepts it.
  async mock() {
    return `0x${crypto.randomBytes(32).toString('hex')}`;
  },

  // Sends USDC from the CDP wallet. Refuses mainnet unless explicitly allowed.
  async cdp({ price, payTo }) {
    const network = process.env.CDP_NETWORK || 'base-sepolia';
    if (!network.endsWith('-sepolia') && process.env.X402_ALLOW_MAINNET !== 'true') {
      throw new Error(`Refusing to pay on ${network}: set X402_ALLOW_MAINNET=true to spend real money`);
    }
    await initializeCDP();
    const transfer = await buyerWallet.createTransfer({
      amount: price,
      assetId: Coinbase.assets.Usdc,
      destination: payTo
    });
    try {
      await transfer.wait();
    } catch (err) {
      // A transfer that was broadcast may still land after a timeout, so treat
      // it as spent. Only a transfer with no hash is safe to call unpaid.
      if (!transfer.getTransactionHash()) throw err;
    }
    if (transfer.getStatus() === 'failed') throw new Error('Transfer failed on chain');
    return transfer.getTransactionHash();
  }
};

function defaultPayer() {
  const mode = process.env.X402_PAYMENT_MODE || 'mock';
  if (!Object.hasOwn(payers, mode)) throw new Error(`Unknown X402_PAYMENT_MODE: ${mode}`);
  return payers[mode];
}

/**
 * Buy one resource: request, 402, policy check, pay, retry with proof, commit.
 *
 * @param {string} url - Enrichment endpoint URL
 * @param {string} sessionId - Session ID for tracking
 * @param {Object} params - Query parameters (e.g., { doi: '10.1234/xyz' })
 * @param {Object} [options]
 * @param {Function} [options.pay] - Payer; defaults to X402_PAYMENT_MODE
 * @returns {Promise<{success: boolean, cost: number, data?: any, txHash?: string, error?: string}>}
 *   `cost` is what was actually spent, which can be above 0 when `success` is false.
 */
async function executePaymentFlow(url, sessionId, params = {}, { pay = defaultPayer() } = {}) {
  const startTime = Date.now();
  const headers = { 'x-client-id': 'litpay-buyer' };
  let reservationId = null;
  let txHash = null;
  let costCents = 0;
  let receipt = {};

  try {
    const first = await axios.get(url, {
      params, headers, timeout: TIMEOUT_MS,
      validateStatus: (status) => status === 402 || status === 200
    });
    if (first.status === 200) { // open access
      return { success: true, data: first.data, cost: 0, duration: Date.now() - startTime };
    }

    const { price, payTo } = first.data;
    costCents = Math.ceil(Math.round(Number(price) * 1e6) / 1e4); // dollars to whole cents, never under
    if (!payTo || !(costCents > 0)) {
      throw new Error('Invalid 402 response: missing price or payTo');
    }

    const decision = await policy.canSpend(costCents, { sessionId, provider: 'x402', tag: 'enrichment' });
    if (!decision.allow) {
      return { success: false, error: `Budget check failed: ${decision.reason}`, cost: 0 };
    }
    reservationId = decision.reservationId;

    txHash = await pay({ price: Number(price), payTo, network: first.data.network });
    receipt = { ...params, txHash, simulated: pay === payers.mock, url, price, payTo, timestamp: new Date().toISOString() };

    const paid = await axios.get(url, {
      params, timeout: TIMEOUT_MS,
      headers: {
        ...headers,
        'X-PAYMENT': txHash,
        'X-PAYMENT-AMOUNT': String(price),
        'X-PAYMENT-NETWORK': process.env.CDP_NETWORK || 'base-sepolia'
      }
    });

    await settle(reservationId, sessionId, costCents, receipt);
    return { success: true, data: paid.data, cost: costCents, txHash, duration: Date.now() - startTime };
  } catch (err) {
    const error = err.response?.data?.error || err.message;
    if (txHash && reservationId) {
      // The money is gone even though the content did not arrive. Count it.
      await settle(reservationId, sessionId, costCents, { ...receipt, delivered: false, error });
      return { success: false, error: `Paid but not delivered: ${error}`, cost: costCents, txHash };
    }
    if (reservationId) {
      await policy.releaseReservation(reservationId, sessionId, { ...params, error });
    }
    return { success: false, error, cost: 0 };
  }
}

/** Record a completed payment, even if its reservation expired while paying. */
async function settle(reservationId, sessionId, costCents, metadata) {
  try {
    await policy.commitReservation(reservationId, sessionId, metadata);
  } catch (err) {
    if (!/expired or already committed/.test(err.message)) throw err;
    const { rows } = await db.query(
      "SELECT 1 FROM spend_ledger WHERE session_id = $1 AND metadata->>'txHash' = $2",
      [sessionId, metadata.txHash]
    );
    if (!rows.length) await policy.recordUnreservedSpend(sessionId, 'x402', costCents, metadata);
  }
}

/**
 * Enrich several DOIs in order.
 * @param {Object} [options] - `pay`, plus `onResult(result)` after each DOI
 */
async function batchEnrich(baseUrl, dois, sessionId, { onResult = () => {}, ...options } = {}) {
  const results = [];
  for (const doi of dois) {
    const result = { doi, provider: 'x402', ...await executePaymentFlow(baseUrl, sessionId, { doi }, options) };
    results.push(result);
    await onResult(result);
  }
  const successCount = results.filter((r) => r.success).length;
  return {
    results,
    totalCost: results.reduce((sum, r) => sum + r.cost, 0),
    successCount,
    failureCount: results.length - successCount
  };
}

/**
 * Get buyer wallet info
 */
async function getWalletInfo() {
  await initializeCDP();
  
  const address = await buyerWallet.getDefaultAddress();
  const balance = await address.getBalance('eth');

  return {
    walletId: buyerWallet.getId(),
    address: address.getId(),
    network: buyerWallet.getNetworkId(),
    balance: balance.toString()
  };
}

module.exports = {
  payers,
  executePaymentFlow,
  batchEnrich,
  getWalletInfo,
  initializeCDP
};
