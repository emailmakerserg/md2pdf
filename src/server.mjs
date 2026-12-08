// HTTP service: upload or paste Markdown, get a PDF back.
//
// No framework, no dependencies. Deliberate choices:
//   * JSON in, PDF out — the browser reads the .md file itself, so no multipart parser
//     and no filesystem writes on the server.
//   * Hard size, time and concurrency limits, because rendering is CPU-bound and
//     synchronous: one big document must not stall the process for everyone.
//   * Relative image paths are never read from disk here — only inline data: images.
//     A public service must not become a file-read oracle.

import { createServer } from 'node:http'
import { createConverter } from './convert.mjs'
import { renderUi } from './ui.mjs'
import { PAGE_SIZES } from './layout.mjs'
import { Stats } from './stats.mjs'

const VERSION = '1.0.0';

const DEFAULTS = {
  // ~900 pages of Markdown. Rendering is synchronous at roughly 3 s per megabyte, so a
  // larger default would let one request stall the process for the whole service.
  maxBodyBytes: 2 * 1024 * 1024,
  maxConcurrent: 2,
  rateLimit: 30,            // requests per window per IP
  rateWindowMs: 60_000,
  host: '127.0.0.1',
  port: 8080,
};

export async function startServer(options = {}) {
  const config = { ...DEFAULTS, ...options };
  const converter = options.converter ?? createConverter({});
  const token = options.token ?? process.env.MD2PDF_API_TOKEN ?? '';
  const rate = new Map();
  let active = 0;

  const stats = options.stats ?? new Stats({
    logFile: options.logFile ?? process.env.MD2PDF_LOG_FILE ?? null,
    metrikaId: options.metrikaId ?? process.env.MD2PDF_METRIKA_ID ?? null,
  });
  const accessLog = options.accessLog ?? process.env.MD2PDF_ACCESS_LOG !== '0';
  // The public footer counter can be switched off for a private deployment.
  const publicCounter = options.publicCounter ?? process.env.MD2PDF_COUNTER !== '0';
  // Stats endpoints are for the operator: either a token is configured, or the request
  // must come from the loopback interface without a proxy in front of it.
  const statsToken = options.statsToken ?? process.env.MD2PDF_STATS_TOKEN ?? token ?? '';

  const server = createServer((req, res) => {
    const startedAt = process.hrtime.bigint();
    const context = { route: 'other', pages: 0, renderMs: 0, bytes: 0 };
    // Count the payload as it is written: header lookup is unreliable after the
    // response has been flushed, and chunked responses have no Content-Length at all.
    const end = res.end;
    res.end = function patchedEnd(chunk, ...rest) {
      if (chunk) context.bytes += Buffer.byteLength(chunk);
      return end.call(this, chunk, ...rest);
    };
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
      const record = stats.record({
        route: context.route,
        method: req.method,
        status: res.statusCode,
        bytes: context.bytes,
        renderMs: context.renderMs || ms,
        pages: context.pages,
        ip: req.socket.remoteAddress,
        userAgent: req.headers['user-agent'] ?? '',
      });
      if (accessLog) {
        process.stdout.write(
          `${record.at} ${record.method.padEnd(4)} ${record.route} ${record.status} ` +
            `${record.pages ? `${record.pages}p ` : ''}${record.ms}ms ${formatBytes(record.bytes)} v=${record.visitor}\n`,
        );
      }
    });
    context.route = routeLabel(req.url);
    handle(req, res, context).catch(error => {
      logError(error);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
      else res.destroy();
    });
  });

  async function handle(req, res, context) {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' && path === '/') {
      const html = renderUi({ version: VERSION, metrikaId: stats.metrikaId });
      // The preview pane is an <iframe src="blob:..."> — without frame-src the strict
      // default-src 'none' blocks it and the pane stays blank.
      const base =
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
        "img-src data: blob:; frame-src blob:; object-src 'none'; connect-src 'self'; " +
        "base-uri 'none'; form-action 'none'";
      const csp = stats.metrikaId
        ? base
            .replace("script-src 'unsafe-inline'", "script-src 'unsafe-inline' https://mc.yandex.ru")
            .replace('img-src data: blob:', 'img-src data: blob: https://mc.yandex.ru')
            .replace("connect-src 'self'", "connect-src 'self' https://mc.yandex.ru")
        : base;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
        'Content-Security-Policy': csp,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(html);
      return;
    }

    if (path === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      const fonts = converter.describe?.().fonts ?? [];
      sendJson(res, 200, {
        ok: true,
        version: VERSION,
        fonts: fonts.map(f => f.label ?? f.key),
        limits: { maxBodyBytes: config.maxBodyBytes, maxConcurrent: config.maxConcurrent },
      });
      return;
    }

    if (path === '/api/counter' && req.method === 'GET') {
      if (!publicCounter) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      // Aggregate numbers only; cache for a few seconds so a busy page cannot hammer it.
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=5',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(stats.counter()));
      return;
    }

    if ((path === '/api/stats' || path === '/metrics') && req.method === 'GET') {
      if (!statsVisible(req, statsToken)) {
        sendJson(res, 403, {
          error: 'statistics are restricted to the operator',
          hint: 'set MD2PDF_STATS_TOKEN and pass it via Authorization: Bearer <token>',
        });
        return;
      }
      if (path === '/metrics') {
        const body = stats.prometheus();
        res.writeHead(200, {
          'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      sendJson(res, 200, stats.snapshot());
      return;
    }

    if (path === '/api/pdf') {
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' });
        res.end();
        return;
      }
      if (token && !authorized(req, token)) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      if (!allowRequest(req, res, rate, config)) return;

      const body = await readBody(req, res, config.maxBodyBytes);
      if (body === null) return;

      // Two ways in:
      //   application/json  {"markdown": "...", "options": {...}}
      //   anything else     the body *is* the Markdown; options come from the query string
      // The second form makes `curl --data-binary @doc.md` enough for automation.
      const isJson = /application\/json/i.test(req.headers['content-type'] ?? '');
      let markdown;
      let opts;
      let requestedName;
      if (isJson) {
        let payload;
        try {
          // Clients (and Windows tooling) sometimes prepend a UTF-8 BOM; JSON.parse chokes on it.
          payload = JSON.parse(body.replace(/^\uFEFF/, ''));
        } catch {
          sendJson(res, 400, { error: 'request body must be valid JSON' });
          return;
        }
        markdown = payload?.markdown;
        requestedName = payload?.filename;
        opts = sanitizeOptions(payload?.options ?? payload);
      } else {
        markdown = body.replace(/^\uFEFF/, '');
        requestedName = url.searchParams.get('filename') ?? undefined;
        opts = sanitizeOptions(optionsFromQuery(url.searchParams));
      }
      if (typeof markdown !== 'string' || !markdown.trim()) {
        sendJson(res, 400, { error: 'Markdown text is required: pass a markdown field (JSON) or raw body' });
        return;
      }
      if (opts.error) {
        sendJson(res, 400, { error: opts.error });
        return;
      }
      if (active >= config.maxConcurrent) {
        res.writeHead(429, { 'Retry-After': '1', 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'server is busy, please try again in a second' }));
        return;
      }

      active++;
      try {
        const renderStarted = Date.now();
        const { pdf, pages } = convert(markdown, opts);
        context.pages = pages;
        context.renderMs = Date.now() - renderStarted;
        const filename = safeFilename(requestedName || opts.title || 'document');
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Length': pdf.length,
          'Content-Disposition': contentDisposition(filename),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Render-Ms': String(context.renderMs),
          'X-Pages': String(pages),
        });
        res.end(pdf);
      } catch (error) {
        logError(error);
        sendJson(res, 500, { error: 'failed to build PDF' });
      } finally {
        active--;
      }
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  }

  function convert(markdown, opts) {
    return converter.convertWithInfo(markdown, {
      pageSize: opts.pageSize,
      fontScale: opts.fontScale,
      mobileWidth: opts.mobileWidth,
      mobileHeight: opts.mobileHeight,
      title: opts.title,
      author: opts.author,
      pageNumbers: opts.pageNumbers,
      outline: opts.outline,
      margin: opts.margin,
      allowLocalImages: false,
    });
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  server.stats = stats;
  const address = server.address();
  const where = typeof address === 'object' ? `http://${config.host}:${address.port}` : String(address);
  process.stdout.write(`md2pdf ${VERSION} listening on ${where}\n`);
  if (stats.logFile) process.stdout.write(`stats log: ${stats.logFile}\n`);
  return server;
}

// ── request plumbing ────────────────────────────────────────────────────────

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/** Short, stable route names so statistics do not blow up on arbitrary URLs. */function routeLabel(rawUrl) {
  let path;
  try {
    path = new URL(rawUrl, 'http://localhost').pathname.replace(/\/+$/, '') || '/';
  } catch {
    return 'other';
  }
  return ['/', '/api/pdf', '/api/health', '/api/stats', '/api/counter', '/metrics'].includes(path) ? path : 'other';
}

/** Who may read /api/stats and /metrics. */
function statsVisible(req, expectedToken) {
  if (expectedToken) {
    const header = req.headers.authorization ?? '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
    const key = req.headers['x-api-key'] ?? '';
    return timingSafeEqual(String(bearer), expectedToken) || timingSafeEqual(String(key), expectedToken);
  }
  // No token configured: a direct request from this machine may read stats, unless it
  // arrived through a proxy (then it is really a request from the internet).
  const ip = req.socket.remoteAddress ?? '';
  const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  return loopback && !req.headers['x-forwarded-for'];
}

function readBody(req, res, limit) {
  return new Promise(resolve => {
    const chunks = [];
    // Keep reading after the limit is crossed (up to a hard cap) so the client can finish
    // its upload and receive the 413 instead of hitting a connection reset.
    const hardCap = limit * 4;
    let size = 0;
    let tooLarge = false;
    let done = false;

    const reject = () => {
      done = true;
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `document exceeds ${Math.round(limit / 1024 / 1024)} MB` }));
      resolve(null);
    };

    req.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size > limit) tooLarge = true;
      if (tooLarge) {
        // Stop buffering, keep draining; hang up on clearly abusive uploads.
        if (size > hardCap) {
          reject();
          req.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      if (tooLarge) {
        reject();
        return;
      }
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', () => {
      if (done) return;
      done = true;
      resolve(null);
    });
  });
}

function allowRequest(req, res, rate, config) {
  const ip = req.socket.remoteAddress ?? 'unknown';
  const now = Date.now();
  const entry = rate.get(ip);
  if (!entry || entry.reset < now) {
    rate.set(ip, { count: 1, reset: now + config.rateWindowMs });
  } else if (++entry.count > config.rateLimit) {
    res.writeHead(429, { 'Retry-After': String(Math.ceil((entry.reset - now) / 1000)) });
    res.end();
    return false;
  }
  // Keep the map from growing without bound on a public deployment.
  if (rate.size > 10_000) {
    for (const [key, value] of rate) if (value.reset < now) rate.delete(key);
  }
  return true;
}

function authorized(req, token) {
  const header = req.headers.authorization ?? '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
  const key = req.headers['x-api-key'] ?? '';
  return timingSafeEqual(String(bearer), token) || timingSafeEqual(String(key), token);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Options for the "body is Markdown" form: /api/pdf?page=compact&numbers=1 */
function optionsFromQuery(params) {
  const numeric = key => {
    const value = params.get(key);
    if (value === null || value.trim() === '') return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  };
  return {
    pageSize: params.get('page') ?? params.get('pageSize') ?? undefined,
    fontScale: numeric('font-scale') ?? numeric('fontScale'),
    mobileWidth: numeric('width'),
    mobileHeight: numeric('height'),
    title: params.get('title') ?? undefined,
    author: params.get('author') ?? undefined,
    pageNumbers: params.has('page-numbers') || params.get('numbers') === '1' ? true : undefined,
    outline: params.get('outline') === '0' ? false : undefined,
    margin: numeric('margin'),
  };
}

function sanitizeOptions(raw) {
  const out = {};
  if (raw == null || typeof raw !== 'object') return out;

  const pageSize = raw.pageSize;
  if (pageSize !== undefined) {
    // 'compact' is the narrow phone page, 'large' is A4 with bigger type.
    const normalized = typeof pageSize === 'string' ? pageSize.toLowerCase() : pageSize;
    if (normalized === 'mobile' || normalized === 'compact') out.pageSize = 'mobile';
    else if (normalized === 'large') out.pageSize = 'large';
    else if (typeof pageSize === 'string' && PAGE_SIZES[pageSize]) out.pageSize = pageSize;
    else if (normalized && typeof normalized === 'object' && Number.isFinite(normalized.width) && Number.isFinite(normalized.height)) {
      out.pageSize = normalized;
    } else return { error: 'unknown page size' };
  }

  if (raw.fontScale !== undefined) {
    const scale = Number(raw.fontScale);
    if (Number.isFinite(scale) && scale >= 0.6 && scale <= 2.5) out.fontScale = scale;
    else return { error: 'fontScale: number between 0.6 and 2.5' };
  }

  if (raw.mobileWidth !== undefined || raw.mobileHeight !== undefined) {
    const w = Number(raw.mobileWidth ?? 390);
    const h = Number(raw.mobileHeight ?? 844);
    if (w >= 300 && w <= 500 && h >= 400 && h <= 4000) {
      out.mobileWidth = w;
      out.mobileHeight = h;
    } else return { error: 'mobile view: width 300–500, height 400–4000' };
  }

  if (raw.title !== undefined) {
    if (typeof raw.title !== 'string' || raw.title.length > 200) return { error: 'title: string up to 200 characters' };
    out.title = raw.title;
  }
  if (raw.author !== undefined) {
    if (typeof raw.author !== 'string' || raw.author.length > 200) return { error: 'author: string up to 200 characters' };
    out.author = raw.author;
  }
  if (raw.pageNumbers !== undefined) out.pageNumbers = Boolean(raw.pageNumbers);
  if (raw.outline !== undefined) out.outline = Boolean(raw.outline);

  if (raw.margin !== undefined) {
    const m = raw.margin;
    if (typeof m === 'number' && m >= 0 && m <= 100) {
      out.margin = { top: m, right: m, bottom: m, left: m };
    } else if (m && typeof m === 'object') {
      const sides = ['top', 'right', 'bottom', 'left'];
      if (sides.every(s => Number.isFinite(m[s]) && m[s] >= 0 && m[s] <= 200)) {
        out.margin = { top: m.top, right: m.right, bottom: m.bottom, left: m.left };
      } else return { error: 'margin: numbers 0–200 pt for top/right/bottom/left' };
    } else return { error: 'margin: number or object with sides' };
  }
  return out;
}

const RESERVED = /[\\/:*?"<>|\u0000-\u001f]/g;

function safeFilename(name) {
  const cleaned = String(name)
    .replace(/\.pdf$/i, '')
    .replace(RESERVED, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${cleaned || 'document'}.pdf`;
}

function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_');
  const encoded = encodeURIComponent(filename);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function logError(error) {
  process.stderr.write(`[md2pdf] ${error?.stack ?? error}\n`);
}

export { VERSION };
