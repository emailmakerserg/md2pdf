// Operator-facing endpoints: usage counters, Prometheus metrics, and the optional
// Yandex Metrika counter on the UI page.

import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { startServer } from '../src/server.mjs'

let server;
let base;

test.before(async () => {
  server = await startServer({ port: 0, host: '127.0.0.1', accessLog: false, logFile: 'off' });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await server?.stats?.close();
  server?.close();
});

test('requests are counted and reported in /api/stats', async () => {
  await fetch(base + '/api/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'text/markdown' },
    body: '# One\n\nText',
  });
  await fetch(base + '/api/health');

  const response = await fetch(base + '/api/stats');
  assert.equal(response.status, 200);
  const stats = await response.json();
  assert.equal(stats.ok, true);
  assert.ok(stats.totals.requests >= 2, `requests=${stats.totals.requests}`);
  assert.ok(stats.totals.pdfs >= 1);
  assert.ok(stats.totals.pages >= 1);
  assert.ok(stats.byRoute['/api/pdf'] >= 1);
  assert.ok(stats.byRoute['/api/health'] >= 1);
  assert.ok(stats.today.requests >= 1);
  assert.ok(Array.isArray(stats.recent));
  // Recent entries expose a visitor hash, never an address.
  for (const entry of stats.recent) {
    assert.match(entry.visitor, /^[0-9a-f]{12}$/);
    assert.ok(!('ip' in entry));
  }
});

test('/metrics speaks the Prometheus text format', async () => {
  await fetch(base + '/api/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'text/markdown' },
    body: '# Metrics\n\nText',
  });
  const response = await fetch(base + '/metrics');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/plain/);
  const text = await response.text();
  assert.match(text, /^# TYPE md2pdf_requests_total counter$/m);
  assert.match(text, /^md2pdf_pdfs_total \d+$/m);
  assert.match(text, /^md2pdf_pages_total \d+$/m);
  assert.match(text, /^md2pdf_uptime_seconds \d+$/m);
  for (const line of text.trim().split('\n')) {
    assert.ok(/^(#|md2pdf_)/.test(line), `unexpected metrics line: ${line}`);
  }
});

test('/api/counter is public and aggregate-only', async () => {
  await fetch(base + '/');
  await fetch(base + '/api/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'text/markdown' },
    body: '# Counter\n\nText',
  });
  const response = await fetch(base + '/api/counter');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /max-age/);
  const counter = await response.json();
  assert.ok(counter.visits >= 1, `visits=${counter.visits}`);
  assert.ok(counter.pdfs >= 1, `pdfs=${counter.pdfs}`);
  assert.ok(counter.today && typeof counter.today.pdfs === 'number');
  assert.equal('recent' in counter, false, 'the public counter must not expose requests');
  assert.equal('byRoute' in counter, false);
});

test('the page has a footer counter and script fetches it', async () => {
  const html = await (await fetch(base + '/')).text();
  assert.match(html, /id="counter"/);
  assert.match(html, /\/api\/counter/);
});

test('stats are closed to the internet when a token is required', async () => {
  const guarded = await startServer({ port: 0, host: '127.0.0.1', token: 's3cret', accessLog: false, logFile: 'off' });
  const { port } = guarded.address();
  try {
    const denied = await fetch(`http://127.0.0.1:${port}/api/stats`);
    assert.equal(denied.status, 403);
    const deniedMetrics = await fetch(`http://127.0.0.1:${port}/metrics`);
    assert.equal(deniedMetrics.status, 403);

    const allowed = await fetch(`http://127.0.0.1:${port}/api/stats`, {
      headers: { Authorization: 'Bearer s3cret' },
    });
    assert.equal(allowed.status, 200);
  } finally {
    await guarded.stats?.close();
    guarded.close();
  }
});

test('Metrika is off by default and injected only when configured', async () => {
  const response = await fetch(base + '/');
  const plain = await response.text();
  assert.equal(plain.includes('mc.yandex.ru'), false, 'no third-party script by default');
  const csp = response.headers.get('content-security-policy');
  assert.ok(csp.includes("default-src 'none'"));
  assert.equal(csp.includes('yandex'), false, 'CSP must not allow Yandex by default');

  const measured = await startServer({ port: 0, host: '127.0.0.1', metrikaId: '12345678', accessLog: false, logFile: 'off' });
  const { port } = measured.address();
  try {
    const pageResponse = await fetch(`http://127.0.0.1:${port}/`);
    const page = await pageResponse.text();
    assert.match(page, /mc\.yandex\.ru\/metrika\/tag\.js/);
    assert.match(page, /ym\(12345678, "init"/);
    assert.match(page, /reachGoal/);
    assert.match(page, /goal\('pdf_created'\)/);
    assert.match(pageResponse.headers.get('content-security-policy'), /script-src 'unsafe-inline' https:\/\/mc\.yandex\.ru/);
    // The injected counter must not break the page script.
    const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    assert.equal(scripts.length, 2);
    for (const script of scripts) assert.doesNotThrow(() => new vm.Script(script));
  } finally {
    await measured.stats?.close();
    measured.close();
  }
});
