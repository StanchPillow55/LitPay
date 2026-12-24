// Longer checks that do not belong in `npm test`. Same local stack, no real services.
//   npm run test:load   10 requests a second to /enrich for 60 s
//   npm run test:soak   20 live-progress connections held for 10 minutes
const { startStack, p95 } = require('./helper');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function load(s, seconds = Number(process.env.SECONDS || 60), rps = 10) {
  const id = await s.newSession();
  const samples = [];
  let failed = 0;
  const pending = [];
  const start = performance.now();
  for (let i = 0; i < seconds * rps; i++) {
    await sleep(Math.max(0, start + (i * 1000) / rps - performance.now()));
    const at = performance.now();
    pending.push(s.call('POST', `/api/session/${id}/enrich`, { dois: [`10.1234/load${i}`] }).then(
      (r) => { if (r.json?.successCount === 1) samples.push(performance.now() - at); else failed++; },
      () => { failed++; }));
  }
  await Promise.all(pending);
  const successPercent = (100 * samples.length) / (samples.length + failed);
  const result = { requests: samples.length + failed, successPercent, p95Ms: Math.round(p95(samples)) };
  return { result, ok: successPercent >= 95 && result.p95Ms <= 900 };
}

async function soak(s, seconds = Number(process.env.SECONDS || 600), clients = 20) {
  const id = await s.newSession();
  const stop = new AbortController();
  let dropped = 0;
  let slowestGapMs = 0;
  const watch = async () => {
    const res = await fetch(`${s.url}/api/session/${id}/events`, { signal: stop.signal });
    let last = performance.now();
    try {
      for await (const _ of res.body) {
        slowestGapMs = Math.max(slowestGapMs, performance.now() - last);
        last = performance.now();
      }
    } catch { /* closed below, or dropped */ }
    if (!stop.signal.aborted) dropped++;
  };
  const watchers = Array.from({ length: clients }, watch);
  await sleep(seconds * 1000);
  stop.abort();
  await Promise.all(watchers);
  const result = { seconds, clients, dropped, slowestGapMs: Math.round(slowestGapMs) };
  return { result, ok: dropped / clients < 0.01 && slowestGapMs <= 1000 };
}

(async () => {
  const s = await startStack();
  const log = console.log;
  console.log = () => {};
  const { result, ok } = await (process.argv.includes('--soak') ? soak : load)(s);
  console.log = log;
  await s.close();
  console.log(JSON.stringify(result), ok ? 'PASS' : 'FAIL');
  process.exitCode = ok ? 0 : 1;
})();
