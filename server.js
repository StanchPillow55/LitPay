require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const os = require('os');
const path = require('path');
const fs = require('fs');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const db = require('./db');
const discovery = require('./discovery');
const policy = require('./policy');
const x402Buyer = require('./x402-buyer');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const storage = require('./lib/storage');
const synthesis = require('./lib/synthesis');
const metering = require('./lib/metering');
const analytics = require('./lib/analytics');
const { FORMATS } = require('./lib/exporter');
const { processEvent, UUID } = require('./lib/webhooks');

const app = express();
const PORT = process.env.PORT || 3000;

// Enable CORS for frontend
app.use(cors({
  origin: function(origin, callback) {
    const allowedOrigins = [
      'http://localhost:3001',
      'http://localhost:3002',
      'http://127.0.0.1:3001',
      'http://127.0.0.1:3002'
    ];
    
    // Allow env override
    if (process.env.CORS_ORIGIN) {
      allowedOrigins.push(process.env.CORS_ORIGIN);
    }
    
    // Allow requests with no origin (like mobile apps or curl requests)
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
}));

// Stripe webhook endpoint needs raw body for signature verification
app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;

  try {
    // Verify webhook signature
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    console.error(`⚠️  Webhook signature verification failed: ${err.message}`);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    const status = await processEvent(event);
    res.json(status === 'duplicate' ? { received: true, status } : { received: true });
  } catch (err) {
    console.error('Webhook processing failed:', err.message);
    res.status(500).json({ error: 'Webhook processing failed' }); // Stripe will retry
  }
});

// Other routes need JSON parsing
app.use(express.json());

// Health check
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'LitPay', version: '1.0.0' });
});

// Comprehensive health check
app.get('/health', async (req, res) => {
  try {
    // Check database connection
    await db.query('SELECT 1');
    
    res.json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      database: 'connected',
      version: '1.0.0',
      environment: process.env.NODE_ENV || 'development'
    });
  } catch (err) {
    res.status(503).json({
      status: 'unhealthy',
      error: err.message,
      timestamp: new Date().toISOString()
    });
  }
});

// Shapes the frontend expects
const sessionView = (s, budget) => ({
  id: s.id,
  userId: s.user_id,
  status: s.status,
  totalCostCents: s.total_cost_cents,
  createdAt: s.created_at,
  updatedAt: s.updated_at,
  budget
});
const ledgerView = (e) => ({
  id: e.id,
  sessionId: e.session_id,
  provider: e.provider,
  amountCents: e.amount_cents,
  status: e.status,
  metadata: e.metadata || {},
  createdAt: e.created_at
});
const artifactView = (a) => ({
  id: a.id,
  sessionId: a.session_id,
  type: a.type,
  s3Key: a.s3_key,
  metadata: a.metadata || {},
  createdAt: a.created_at
});

// Progress events per session, streamed to the browser by /events
const progress = new EventEmitter();
progress.setMaxListeners(0);
function report(sessionId, type, status, message, metadata) {
  progress.emit(sessionId, { type, status, message, metadata, timestamp: new Date().toISOString() });
}

app.param('id', (req, res, next, id) => {
  if (!UUID.test(id)) return res.status(404).json({ error: 'Session not found' });
  next();
});

// Session routes
app.post('/api/session', async (req, res) => {
  try {
    const { userId } = req.body || {};
    const session = await db.sessions.create(userId);
    const budget = await policy.getBudgetStatus(session.id);
    
    res.json(sessionView(session, budget));
  } catch (err) {
    console.error('Error creating session:', err);
    res.status(500).json({ error: 'Failed to create session' });
  }
});

app.get('/api/session/:id', async (req, res) => {
  try {
    const session = await db.sessions.getById(req.params.id);
    
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const budget = await policy.getBudgetStatus(session.id);

    res.json(sessionView(session, budget));
  } catch (err) {
    console.error('Error fetching session:', err);
    res.status(500).json({ error: 'Failed to fetch session' });
  }
});

app.get('/api/session/:id/ledger', async (req, res) => {
  try {
    const ledger = await db.ledger.listBySession(req.params.id);
    res.json(ledger.map(ledgerView));
  } catch (err) {
    console.error('Error fetching ledger:', err);
    res.status(500).json({ error: 'Failed to fetch ledger' });
  }
});

app.get('/api/session/:id/artifacts', async (req, res) => {
  try {
    const artifacts = await db.artifacts.listBySession(req.params.id, req.query.type || null);
    res.json({ artifacts: artifacts.map(artifactView) });
  } catch (err) {
    console.error('Error fetching artifacts:', err);
    res.status(500).json({ error: 'Failed to fetch artifacts' });
  }
});

// Live progress over server-sent events: workflow events as they happen, plus a
// session snapshot every half second.
app.get('/api/session/:id/events', async (req, res) => {
  const { id } = req.params;
  let session;
  try {
    session = await db.sessions.getById(id);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch session' });
  }
  if (!session) return res.status(404).json({ error: 'Session not found' });

  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const onProgress = (event) => send('progress', event);
  progress.on(id, onProgress);

  let timer;
  let open = true;
  const tick = async () => {
    try {
      const current = await db.sessions.getById(id);
      if (open && current) send('session', sessionView(current));
    } catch (err) {
      if (open) res.write(': database unavailable\n\n');
    }
    if (open) timer = setTimeout(tick, 500);
  };
  res.on('close', () => {
    open = false;
    clearTimeout(timer);
    progress.off(id, onProgress);
  });
  tick();
});

app.get('/api/session/:id/export', async (req, res) => {
  const format = String(req.query.format || 'md');
  if (!Object.hasOwn(FORMATS, format)) {
    return res.status(400).json({ error: 'format must be md, html or pdf' });
  }
  try {
    const [artifact] = await db.artifacts.listBySession(req.params.id, 'report');
    const markdown = artifact?.metadata?.report?.markdown;
    if (!markdown) return res.status(404).json({ error: 'No report for this session yet' });

    const { contentType, render } = FORMATS[format];
    const body = render(markdown);
    await storage.put(`outputs/${req.params.id}/report.${format}`, body);
    res.set('Content-Disposition', `attachment; filename="report-${req.params.id}.${format}"`);
    res.type(contentType).send(body);
  } catch (err) {
    console.error('Export error:', err);
    res.status(500).json({ error: 'Export failed' });
  }
});

// Right to delete: files, artifacts and the user id go. The ledger stays, because
// financial records have to be kept (see specs/compliance.md).
app.delete('/api/session/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const session = await db.sessions.getById(id);
    if (!session) return res.status(404).json({ error: 'Session not found' });

    const filesDeleted = await storage.removeSession(id);
    const artifactsDeleted = await db.transaction(async (client) => {
      const { rowCount } = await client.query('DELETE FROM artifacts WHERE session_id = $1', [id]);
      await client.query('UPDATE sessions SET user_id = NULL WHERE id = $1', [id]);
      return rowCount;
    });
    res.json({ deleted: true, filesDeleted, artifactsDeleted, ledgerRetained: true });
  } catch (err) {
    console.error('Delete error:', err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

app.get('/api/policy/budget', async (req, res) => {
  try {
    const { daily, session, perCallMax } = await policy.getBudgetStatus(null);
    res.json({
      dailyBudgetCents: daily.limit,
      dailySpentCents: daily.spent,
      remainingCents: daily.remaining,
      sessionCapCents: session.limit,
      perCallMaxCents: perCallMax
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch budget' });
  }
});

// Policy check endpoint
app.post('/api/policy/can-spend', async (req, res) => {
  try {
    const { amountCents, sessionId, provider, tag } = req.body;
    
    if (!amountCents || !sessionId || !provider) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    if (!UUID.test(sessionId) || !await db.sessions.getById(sessionId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const result = await policy.canSpend(amountCents, { sessionId, provider, tag });
    res.json(result);
  } catch (err) {
    console.error('Error checking policy:', err);
    res.status(500).json({ error: 'Policy check failed' });
  }
});

// Research workflow routes
app.post('/api/session/:id/search', async (req, res) => {
  try {
    const { query, maxResults, minScore } = req.body || {};

    if (!query) {
      return res.status(400).json({ error: 'Query parameter required' });
    }

    const session = await db.sessions.getById(req.params.id);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }

    report(session.id, 'discovery', 'started', `Searching for "${query}"`);

    // Perform discovery
    const articles = await discovery.discover(query, {
      maxResults: maxResults || 20,
      minScore: minScore ?? 0.62
    });

    // Estimate costs
    const costEstimate = discovery.estimateCost(articles, 1); // 1¢ per article

    // Store search results as artifact
    await db.artifacts.create(session.id, 'upload', null, {
      query,
      articleCount: articles.length,
      timestamp: new Date().toISOString()
    });

    report(session.id, 'discovery', 'completed', `Found ${articles.length} papers`, { count: articles.length });
    res.json({
      sessionId: session.id,
      query,
      articles,
      costEstimate
    });
  } catch (err) {
    console.error('Search error:', err);
    res.status(500).json({ error: 'Search failed', message: err.message });
  }
});

app.post('/api/session/:id/enrich', async (req, res) => {
  try {
    const { dois } = req.body || {};

    if (!Array.isArray(dois) || dois.length === 0 || dois.length > 50 ||
        !dois.every((d) => typeof d === 'string' && d.trim())) {
      return res.status(400).json({ error: 'dois must be an array of 1 to 50 DOI strings' });
    }

    const session = await db.sessions.getById(req.params.id);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const sellerUrl = process.env.X402_SELLER_URL || 'http://localhost:3001/enrich/claims';
    const outcome = await x402Buyer.batchEnrich(sellerUrl, dois, session.id, {
      onResult: async (result) => {
        const { doi, success, cost, txHash, error } = result;
        if (success) {
          const { title, abstract, claims, mock } = result.data;
          await db.artifacts.create(session.id, 'receipt', null, { doi, title, abstract, claims, mock, cost, txHash });
          await metering.record(stripe, metering.EVENTS.enrich, 1, session.id, { doi });
        }
        report(session.id, 'enrichment', success ? 'completed' : 'failed',
          success ? `Enriched ${doi}` : `Failed: ${error}`, { doi, cost, txHash });
      }
    });

    res.json({ sessionId: session.id, ...outcome });
  } catch (err) {
    console.error('Enrichment error:', err);
    res.status(500).json({ error: 'Enrichment failed', message: err.message });
  }
});

// File upload configuration
const upload = multer({
  storage: multer.diskStorage({
    // The session is not known yet: form fields may follow the file
    destination: (req, file, cb) => cb(null, os.tmpdir()),
    filename: (req, file, cb) => {
      const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
      cb(null, uniqueSuffix + path.extname(file.originalname));
    }
  }),
  limits: {
    fileSize: 20 * 1024 * 1024 + 1 // the parser rejects a file that reaches the limit, and 20 MB is allowed
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['.pdf', '.md'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowedTypes.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Only PDF and Markdown files are allowed'));
    }
  }
});

// File upload endpoint
const receiveFile = (req, res, next) => upload.single('file')(req, res, (err) => {
  if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.message });
  next();
});

app.post('/api/upload', receiveFile, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const { sessionId } = req.body;
    if (!UUID.test(sessionId || '')) {
      fs.unlinkSync(req.file.path);
      return res.status(400).json({ error: 'Session ID required' });
    }

    // Verify session exists
    const session = await db.sessions.getById(sessionId);
    if (!session) {
      // Clean up uploaded file
      fs.unlinkSync(req.file.path);
      return res.status(404).json({ error: 'Session not found' });
    }

    const content = fs.readFileSync(req.file.path);
    fs.unlinkSync(req.file.path);
    const isPdf = path.extname(req.file.originalname).toLowerCase() === '.pdf';
    const key = await storage.put(`uploads/${sessionId}/${req.file.filename}`, content);

    // Without a query the user cannot continue, so report the reason
    let extractedQuery = null;
    let extractionError;
    try {
      extractedQuery = await synthesis.extractQuery(content, isPdf);
    } catch (err) {
      console.error('Query extraction error:', err.message);
      extractionError = 'Could not read a research query from this file';
    }

    const artifact = await db.artifacts.create(sessionId, 'upload', key, {
      originalName: req.file.originalname,
      size: req.file.size,
      mimetype: req.file.mimetype,
      uploadedAt: new Date().toISOString(),
      extractedQuery
    });

    res.json({ ...artifactView(artifact), extractedQuery, extractionError });
  } catch (err) {
    console.error('Upload error:', err);
    // Clean up file if upload failed
    if (req.file) {
      try {
        fs.unlinkSync(req.file.path);
      } catch (e) {
        // Ignore cleanup errors
      }
    }
    res.status(500).json({ error: 'Upload failed', message: err.message });
  }
});

app.post('/api/session/:id/synthesize', async (req, res) => {
  try {
    const { prompt } = req.body || {};

    const session = await db.sessions.getById(req.params.id);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    report(session.id, 'synthesis', 'started', 'Generating research report...');

    const [ledger, artifacts] = await Promise.all([
      db.ledger.listBySession(session.id), db.artifacts.listBySession(session.id)
    ]);
    const uploaded = artifacts.find(a => a.type === 'upload');
    const query = artifacts.find(a => a.metadata?.query)?.metadata.query ||
      uploaded?.metadata?.extractedQuery || 'Research report';
    const papers = artifacts.filter(a => a.type === 'receipt').reverse().map(({ metadata: m }) => ({
      doi: m.doi, title: m.title, abstract: m.abstract, claims: m.claims, costCents: m.cost, txHash: m.txHash
    }));
    const decisions = ledger.filter(e => e.provider === 'x402').reverse().map(e => {
      const { doi = 'unknown DOI', error, simulated, delivered } = e.metadata || {};
      const price = `$${(e.amount_cents / 100).toFixed(2)}`;
      if (e.status !== 'committed') return `Did not buy ${doi} (${price}): ${error || e.status}`;
      if (delivered === false) return `Paid ${price} for ${doi}, but it was not delivered: ${error}`;
      return `Bought ${doi} for ${price}: within the daily, session and per-call limits` +
        (simulated ? ' (simulated payment)' : '');
    });

    const result = await synthesis.synthesize({
      query, papers, decisions, instructions: prompt,
      totalCostCents: papers.reduce((sum, p) => sum + p.costCents, 0)
    });
    const tokensUsed = result.usage.input_tokens + result.usage.output_tokens;

    const reportData = {
      id: `report-${session.id}`,
      sessionId: session.id,
      markdown: result.markdown,
      query,
      generatedAt: new Date().toISOString(),
      citations: papers.map(p => ({ doi: p.doi, title: p.title, cost: p.costCents, txHash: p.txHash })),
      decisionLog: decisions,
      metadata: {
        totalCost: session.total_cost_cents,
        articlesProcessed: papers.length,
        model: result.model,
        tokensUsed,
        outputTokens: result.usage.output_tokens,
        structureOk: result.structureOk,
        unknownDois: result.unknownDois // cited by the model but never purchased
      }
    };

    const key = await storage.put(`outputs/${session.id}/report.md`, result.markdown);
    await db.artifacts.create(session.id, 'report', key, { report: reportData });
    await metering.record(stripe, metering.EVENTS.tokens, tokensUsed, session.id);
    await db.sessions.updateStatus(session.id, 'completed');

    report(session.id, 'synthesis', 'completed', 'Report generated successfully');
    res.json(reportData);
  } catch (err) {
    console.error('Synthesis error:', err.message);
    report(req.params.id, 'synthesis', 'failed', 'Report generation failed');
    res.status(500).json({ error: 'Synthesis failed', message: err.message });
  }
});

// Admin routes read across sessions, so they need ADMIN_TOKEN and are off without it
function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) return res.status(404).json({ error: 'Not found' });
  const hash = (s) => crypto.createHash('sha256').update(s).digest();
  const given = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!crypto.timingSafeEqual(hash(given), hash(expected))) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

const admin = (handler) => [requireAdmin, async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    console.error('Admin route error:', err);
    res.status(500).json({ error: 'Request failed' });
  }
}];

app.get('/api/admin/costs', ...admin(async (req, res) => res.json(await analytics.dashboard())));
app.get('/api/admin/forecast', ...admin(async (req, res) => res.json(await analytics.forecast())));
app.get('/api/admin/audit', ...admin(async (req, res) => {
  const rows = await analytics.auditRows();
  if (req.query.format !== 'csv') return res.json({ exportedAt: new Date(), count: rows.length, entries: rows });
  res.set('Content-Disposition', 'attachment; filename="litpay-audit.csv"');
  res.type('text/csv').send(analytics.toCsv(rows));
}));

/** Create storage folders, start the background jobs and listen. */
function start(port = PORT) {
  storage.init();
  const every = (ms, job, name) => setInterval(
    () => job().catch(err => console.error(`${name} failed:`, err.message)), ms
  ).unref();
  every(5 * 60 * 1000, policy.cleanupExpiredReservations, 'Reservation cleanup');
  every(analytics.REFRESH_SECONDS * 1000, analytics.refreshDashboard, 'Dashboard refresh');
  return app.listen(port);
}

if (require.main === module) {
  start().on('listening', () => {
    console.log(`🚀 LitPay server running on http://localhost:${PORT}`);
    console.log(`📡 Webhook endpoint: http://localhost:${PORT}/webhooks/stripe`);
    console.log(`💳 x402 payments: ${process.env.X402_PAYMENT_MODE || 'mock'}`);
    console.log(`📊 Limits: daily ${policy.LIMITS.DAILY_BUDGET}¢, session ${policy.LIMITS.SESSION_CAP}¢, ` +
      `per call ${policy.LIMITS.PER_CALL_MAX}¢, x402 daily ${policy.LIMITS.X402_DAILY_CEILING}¢`);
  });
}

module.exports = { app, start };
