// Usage statistics for the service.
//
// Two audiences:
//   * a human who wants to see "is anyone using this?" — access log on stdout, counters
//     on GET /api/stats;
//   * monitoring — Prometheus text on GET /metrics.
//
// Deliberately dependency-free and privacy-light: the client address is stored only as a
// salted hash (enough for "unique visitors", useless as an address trail), and the user
// agent is truncated. Every record is appended synchronously to a JSONL file and the file
// is re-read at startup, so totals survive restarts without a database.

import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

const MAX_RECENT = 100;
const MAX_UNIQUE = 200_000;
const MAX_RESTORE_BYTES = 64 * 1024 * 1024;

export class Stats {
  constructor({ logFile = null, salt = null, metrikaId = null, restore = true } = {}) {
    this.startedAt = Date.now();
    this.salt = salt || process.env.MD2PDF_STATS_SALT || randomBytes(8).toString('hex');
    // Durable by default: a JSONL file next to the project. `MD2PDF_LOG_FILE=off` keeps
    // everything in memory instead.
    this.logFile = logFile || process.env.MD2PDF_LOG_FILE || path.resolve('data', 'usage.jsonl');
    if (this.logFile === 'off' || this.logFile === '0') this.logFile = null;
    this.metrikaId = metrikaId ?? (process.env.MD2PDF_METRIKA_ID || null);
    this.logFailed = false;

    this.totals = {
      requests: 0,
      visits: 0,
      pdfs: 0,
      pages: 0,
      bytes: 0,
      errors: 0,
      renderMs: 0,
      renderMaxMs: 0,
    };
    this.byRoute = new Map(); // route -> count
    this.byStatus = new Map(); // status -> count
    this.byDay = new Map(); // 'YYYY-MM-DD' -> { requests, visits, pdfs }
    this.unique = new Set();
    this.recent = [];

    if (this.logFile && restore) this.restoreFromLog();
    if (this.logFile) this.openLog();
  }

  /** Create the log file (and its directory) eagerly so problems surface at startup. */
  openLog() {
    if (this.logFailed) return;
    try {
      mkdirSync(path.dirname(this.logFile), { recursive: true });
      if (!existsSync(this.logFile)) appendFileSync(this.logFile, '');
    } catch {
      this.logFailed = true;
    }
  }

  /** Client address → stable short hash; the address itself is never kept. */
  visitorId(ip) {
    return createHash('sha256').update(`${this.salt}|${ip ?? 'unknown'}`).digest('hex').slice(0, 12);
  }

  record(entry) {
    const {
      route = '/',
      method = 'GET',
      status = 200,
      bytes = 0,
      renderMs = 0,
      pages = 0,
      ip = null,
      userAgent = '',
    } = entry;
    const at = Date.now();
    const visitor = this.visitorId(ip);
    const isVisit = route === '/' && status === 200;

    this.totals.requests++;
    this.totals.bytes += bytes;
    if (isVisit) this.totals.visits++;
    if (status >= 400) this.totals.errors++;
    if (pages > 0) {
      this.totals.pdfs++;
      this.totals.pages += pages;
      this.totals.renderMs += renderMs;
      this.totals.renderMaxMs = Math.max(this.totals.renderMaxMs, renderMs);
    }
    this.byRoute.set(route, (this.byRoute.get(route) ?? 0) + 1);
    this.byStatus.set(status, (this.byStatus.get(status) ?? 0) + 1);
    const day = new Date(at).toISOString().slice(0, 10);
    const dayCount = this.byDay.get(day) ?? { requests: 0, visits: 0, pdfs: 0 };
    dayCount.requests++;
    if (isVisit) dayCount.visits++;
    if (pages > 0) dayCount.pdfs++;
    this.byDay.set(day, dayCount);
    if (this.unique.size < MAX_UNIQUE) this.unique.add(visitor);

    const record = {
      at: new Date(at).toISOString(),
      route,
      method,
      status,
      bytes,
      ms: Math.round(renderMs),
      pages,
      visitor,
      ua: String(userAgent).slice(0, 120),
    };
    this.recent.push(record);
    if (this.recent.length > MAX_RECENT) this.recent.shift();
    this.writeLog(record);
    return record;
  }

  /** Append one line. Synchronous on purpose: the record is on disk before we respond. */
  writeLog(record) {
    if (!this.logFile || this.logFailed) return;
    try {
      appendFileSync(this.logFile, `${JSON.stringify(record)}\n`);
    } catch {
      this.logFailed = true;
    }
  }

  /** Rebuild totals from a previous JSONL log, so numbers survive restarts. */
  restoreFromLog() {
    try {
      if (!existsSync(this.logFile) || statSync(this.logFile).size > MAX_RESTORE_BYTES) return;
      const lines = readFileSync(this.logFile, 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        this.totals.requests++;
        this.totals.bytes += Number(record.bytes) || 0;
        if (record.route === '/' && Number(record.status) === 200) this.totals.visits++;
        if (Number(record.status) >= 400) this.totals.errors++;
        if (record.pages > 0) {
          this.totals.pdfs++;
          this.totals.pages += Number(record.pages);
          this.totals.renderMs += Number(record.ms) || 0;
          this.totals.renderMaxMs = Math.max(this.totals.renderMaxMs, Number(record.ms) || 0);
        }
        this.byRoute.set(record.route, (this.byRoute.get(record.route) ?? 0) + 1);
        this.byStatus.set(record.status, (this.byStatus.get(record.status) ?? 0) + 1);
        const day = String(record.at ?? '').slice(0, 10);
        if (day) {
          const dayCount = this.byDay.get(day) ?? { requests: 0, visits: 0, pdfs: 0 };
          dayCount.requests++;
          if (record.route === '/' && Number(record.status) === 200) dayCount.visits++;
          if (record.pages > 0) dayCount.pdfs++;
          this.byDay.set(day, dayCount);
        }
        if (record.visitor && this.unique.size < MAX_UNIQUE) this.unique.add(record.visitor);
      }
    } catch {
      // A damaged or unreadable log must never stop the service.
    }
  }

  snapshot() {
    const uptimeSec = Math.round((Date.now() - this.startedAt) / 1000);
    const days = [...this.byDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(-30);
    const today = new Date().toISOString().slice(0, 10);
    return {
      ok: true,
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeSec,
      today: this.byDay.get(today) ?? { requests: 0, visits: 0, pdfs: 0 },
      totals: {
        ...this.totals,
        avgRenderMs: this.totals.pdfs ? Math.round(this.totals.renderMs / this.totals.pdfs) : 0,
      },
      uniqueVisitors: this.unique.size,
      byRoute: Object.fromEntries([...this.byRoute.entries()].sort((a, b) => b[1] - a[1])),
      byStatus: Object.fromEntries([...this.byStatus.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))),
      byDay: Object.fromEntries(days),
      recent: this.recent.slice(-20).reverse(),
      persistence: this.logFile ? { file: this.logFile, failed: this.logFailed } : null,
      metrikaId: this.metrikaId,
    };
  }

  /** Prometheus text exposition (no client library needed). */
  prometheus() {
    const t = this.totals;
    const lines = [];
    lines.push('# HELP md2pdf_requests_total HTTP requests handled');
    lines.push('# TYPE md2pdf_requests_total counter');
    lines.push(`md2pdf_requests_total ${t.requests}`);
    lines.push('# HELP md2pdf_route_requests_total Requests per route');
    lines.push('# TYPE md2pdf_route_requests_total counter');
    for (const [route, count] of this.byRoute) {
      lines.push(`md2pdf_route_requests_total{route="${escapeLabel(route)}"} ${count}`);
    }
    lines.push('# HELP md2pdf_status_requests_total Requests per status code');
    lines.push('# TYPE md2pdf_status_requests_total counter');
    for (const [status, count] of this.byStatus) {
      lines.push(`md2pdf_status_requests_total{status="${status}"} ${count}`);
    }
    lines.push('# HELP md2pdf_pdfs_total PDF documents produced');
    lines.push('# TYPE md2pdf_pdfs_total counter');
    lines.push(`md2pdf_pdfs_total ${t.pdfs}`);
    lines.push('# HELP md2pdf_pages_total Pages produced');
    lines.push('# TYPE md2pdf_pages_total counter');
    lines.push(`md2pdf_pages_total ${t.pages}`);
    lines.push('# HELP md2pdf_bytes_total Bytes sent');
    lines.push('# TYPE md2pdf_bytes_total counter');
    lines.push(`md2pdf_bytes_total ${t.bytes}`);
    lines.push('# HELP md2pdf_render_seconds Render time summary');
    lines.push('# TYPE md2pdf_render_seconds summary');
    lines.push(`md2pdf_render_seconds_sum ${(t.renderMs / 1000).toFixed(3)}`);
    lines.push(`md2pdf_render_seconds_count ${t.pdfs}`);
    lines.push('# HELP md2pdf_render_seconds_max Slowest render');
    lines.push('# TYPE md2pdf_render_seconds_max gauge');
    lines.push(`md2pdf_render_seconds_max ${(t.renderMaxMs / 1000).toFixed(3)}`);
    lines.push('# HELP md2pdf_unique_visitors Unique client hashes seen');
    lines.push('# TYPE md2pdf_unique_visitors gauge');
    lines.push(`md2pdf_unique_visitors ${this.unique.size}`);
    lines.push('# HELP md2pdf_uptime_seconds Process uptime');
    lines.push('# TYPE md2pdf_uptime_seconds gauge');
    lines.push(`md2pdf_uptime_seconds ${Math.round((Date.now() - this.startedAt) / 1000)}`);
    return `${lines.join('\n')}\n`;
  }

  /**
   * Public, aggregate-only numbers for the page footer. No addresses, no routes, no
   * per-request data — just "how many people came and how many PDFs they made".
   */
  counter() {
    const today = new Date().toISOString().slice(0, 10);
    const day = this.byDay.get(today) ?? { visits: 0, pdfs: 0 };
    return {
      visits: this.totals.visits,
      pdfs: this.totals.pdfs,
      today: { visits: day.visits, pdfs: day.pdfs },
      since: new Date(this.startedAt).toISOString().slice(0, 10),
    };
  }

  /** Nothing to flush: records are written synchronously. Kept for a symmetric API. */
  close() {
    return Promise.resolve();
  }
}

function escapeLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}
