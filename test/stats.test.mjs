// Usage statistics: counters, persistence and the operator endpoints.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Stats } from '../src/stats.mjs'

test('records requests, PDFs, pages and errors', () => {
  const stats = new Stats({ salt: 'test', logFile: 'off' });
  stats.record({ route: '/api/pdf', status: 200, bytes: 1000, renderMs: 80, pages: 4, ip: '10.0.0.1' });
  stats.record({ route: '/api/pdf', status: 200, bytes: 2000, renderMs: 120, pages: 2, ip: '10.0.0.2' });
  stats.record({ route: '/api/pdf', status: 413, bytes: 50, ip: '10.0.0.1' });
  stats.record({ route: '/', status: 200, bytes: 5000, ip: '10.0.0.1' });

  const snapshot = stats.snapshot();
  assert.equal(snapshot.totals.requests, 4);
  assert.equal(snapshot.totals.pdfs, 2);
  assert.equal(snapshot.totals.pages, 6);
  assert.equal(snapshot.totals.errors, 1);
  assert.equal(snapshot.totals.bytes, 8050);
  assert.equal(snapshot.totals.avgRenderMs, 100);
  assert.equal(snapshot.byRoute['/api/pdf'], 3);
  assert.equal(snapshot.byStatus['413'], 1);
  assert.equal(snapshot.recent.length, 4);
});

test('visitor ids are stable per address and do not contain the address', () => {
  const stats = new Stats({ salt: 'fixed', logFile: 'off' });
  const a = stats.visitorId('192.168.1.10');
  const b = stats.visitorId('192.168.1.10');
  const c = stats.visitorId('192.168.1.11');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(!a.includes('192.168'));
  assert.match(a, /^[0-9a-f]{12}$/);
  assert.equal(stats.snapshot().uniqueVisitors, 0, 'counting happens on record(), not on hashing');
});

test('unique visitors are counted once per address hash', () => {
  const stats = new Stats({ salt: 'test', logFile: 'off' });
  for (let i = 0; i < 5; i++) stats.record({ route: '/api/pdf', status: 200, pages: 1, ip: '10.1.1.1' });
  stats.record({ route: '/api/pdf', status: 200, pages: 1, ip: '10.1.1.2' });
  assert.equal(stats.snapshot().uniqueVisitors, 2);
});

test('JSONL log is appended and totals survive a restart', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'md2pdf-stats-'));
  const file = path.join(dir, 'usage.jsonl');
  const first = new Stats({ salt: 'test', logFile: file });
  first.record({ route: '/api/pdf', status: 200, bytes: 100, renderMs: 50, pages: 3, ip: '10.0.0.9' });
  first.record({ route: '/', status: 200, bytes: 400, ip: '10.0.0.9' });
  await first.close();
  assert.ok(existsSync(file), 'log file must exist');
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 2);

  // A new process reads the log back and continues counting.
  const second = new Stats({ salt: 'test', logFile: file });
  assert.equal(second.snapshot().totals.requests, 2);
  assert.equal(second.snapshot().totals.pdfs, 1);
  assert.equal(second.snapshot().totals.pages, 3);
  second.record({ route: '/api/pdf', status: 200, bytes: 100, renderMs: 50, pages: 1, ip: '10.0.0.9' });
  assert.equal(second.snapshot().totals.requests, 3);
  await second.close();
});

test('a damaged log does not stop the service', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'md2pdf-stats-'));
  const file = path.join(dir, 'usage.jsonl');
  writeFileSync(file, '{"broken": \nnot json at all\n');
  const stats = new Stats({ salt: 'test', logFile: file });
  assert.equal(stats.snapshot().totals.requests, 0);
  stats.record({ route: '/', status: 200 });
  assert.equal(stats.snapshot().totals.requests, 1);
  await stats.close();
});

test('page views are counted as visits, separately from PDFs', () => {
  const stats = new Stats({ salt: 'test', logFile: 'off' });
  stats.record({ route: '/', status: 200, bytes: 10, ip: '10.0.0.1' });
  stats.record({ route: '/', status: 200, bytes: 10, ip: '10.0.0.2' });
  stats.record({ route: '/api/pdf', status: 200, pages: 3, renderMs: 40, bytes: 900, ip: '10.0.0.1' });
  // Failed page loads are not visits.
  stats.record({ route: '/', status: 500, bytes: 10, ip: '10.0.0.3' });

  const counter = stats.counter();
  assert.equal(counter.visits, 2);
  assert.equal(counter.pdfs, 1);
  assert.equal(counter.today.visits, 2);
  assert.equal(counter.today.pdfs, 1);
  assert.match(counter.since, /^\d{4}-\d{2}-\d{2}$/);
  // The public counter must not leak per-route or per-visitor data.
  assert.deepEqual(Object.keys(counter).sort(), ['pdfs', 'since', 'today', 'visits']);
});

test('"off" disables the log file explicitly', () => {
  const stats = new Stats({ salt: 'test', logFile: 'off' });
  assert.equal(stats.logFile, null);
  stats.record({ route: '/', status: 200 });
  assert.equal(stats.snapshot().persistence, null);
});

test('Prometheus output is parseable and exposes the main counters', () => {
  const stats = new Stats({ salt: 'test', logFile: 'off' });
  stats.record({ route: '/api/pdf', status: 200, bytes: 10, renderMs: 90, pages: 5, ip: '1.1.1.1' });
  stats.record({ route: '/', status: 200, bytes: 10 });
  const text = stats.prometheus();
  assert.match(text, /^# HELP md2pdf_requests_total/m);
  assert.match(text, /^md2pdf_requests_total 2$/m);
  assert.match(text, /^md2pdf_pdfs_total 1$/m);
  assert.match(text, /^md2pdf_pages_total 5$/m);
  assert.match(text, /^md2pdf_route_requests_total\{route="\/api\/pdf"\} 1$/m);
  assert.match(text, /^md2pdf_status_requests_total\{status="200"\} 2$/m);
  assert.match(text, /^md2pdf_render_seconds_sum 0\.090$/m);
  assert.match(text, /^md2pdf_unique_visitors 2$/m);
  assert.match(text, /^# TYPE md2pdf_pdfs_total counter$/m);
});

