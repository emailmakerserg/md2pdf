// HTTP service tests: the contract the browser UI and any API client rely on.

import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { startServer } from '../src/server.mjs'

let server;
let base;

test.before(async () => {
  server = await startServer({ port: 0, host: '127.0.0.1', logFile: 'off' });
  const { port } = server.address();
  base = `http://127.0.0.1:${port}`;
});

test.after(() => {
  server?.close();
});

test('GET / serves the self-contained UI', async () => {
  const response = await fetch(base + '/');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  const html = await response.text();
  assert.match(html, /id="md"/);
  // A public page must not reference third-party origins.
  assert.ok(!/https?:\/\/(?!127\.0\.0\.1)/.test(html.replace(/https:\/\/example\.com[^"']*/g, '')), 'no external resources');
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
  // The result pane is an iframe with a blob: PDF — CSP must allow exactly that.
  assert.match(response.headers.get('content-security-policy'), /frame-src blob:/);
  // The page offers the large-print option.
  assert.match(html, /<option value="large">/);
});

test('the UI script is syntactically valid JavaScript', async () => {
  const html = await (await fetch(base + '/')).text();
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(script, 'no inline script found');
  // Compile only: the script needs browser globals at runtime.
  assert.doesNotThrow(() => new vm.Script(script));
});

test('GET /api/health reports fonts and limits', async () => {
  const response = await fetch(base + '/api/health');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.fonts) && body.fonts.length >= 2);
  assert.ok(body.limits.maxBodyBytes > 0);
});

test('POST /api/pdf returns a PDF for Markdown', async () => {
  const response = await fetch(base + '/api/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      markdown: '# Report\n\nBold **text**.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n',
      filename: 'report',
      options: { pageNumbers: true, title: 'Monthly Report' },
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.match(response.headers.get('content-disposition'), /filename\*=UTF-8''/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.subarray(0, 8).toString('latin1'), '%PDF-1.7');
  assert.ok(bytes.length > 5_000, 'PDF looks empty');
});

test('the service refuses requests without markdown', async () => {
  const response = await fetch(base + '/api/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ options: {} }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /markdown|Markdown/);
});

test('raw Markdown in the body is accepted (automation path)', async () => {
  const response = await fetch(base + '/api/pdf?page=compact&numbers=1&filename=fuses', {
    method: 'POST',
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
    body: '# Fuses\n\n| No. | A |\n| --- | --- |\n| 1 | 30 |\n',
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.subarray(0, 8).toString('latin1'), '%PDF-1.7');
  // Compact page: 390 px wide at 96 dpi → 292.5 pt.
  const mediaBox = /MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(bytes.toString('latin1'));
  assert.ok(Math.abs(Number(mediaBox[1]) - 292.5) < 0.5, `compact width, got ${mediaBox[1]}`);
});

test('pageSize "compact" is an alias of the narrow phone page', async () => {
  const compact = await fetch(base + '/api/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ markdown: 'text', options: { pageSize: 'compact' } }),
  });
  assert.equal(compact.status, 200);
  const bytes = Buffer.from(await compact.arrayBuffer());
  const mediaBox = /MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(bytes.toString('latin1'));
  assert.ok(Math.abs(Number(mediaBox[1]) - 292.5) < 0.5);
  assert.ok(Math.abs(Number(mediaBox[2]) - 633) < 0.5);
});

test('pageSize "large" keeps A4 geometry and reports pages', async () => {
  const response = await fetch(base + '/api/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ markdown: '# Large\n\nText for reading.', options: { pageSize: 'large' } }),
  });
  assert.equal(response.status, 200);
  assert.ok(Number(response.headers.get('x-pages')) >= 1);
  const bytes = Buffer.from(await response.arrayBuffer());
  const mediaBox = /MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(bytes.toString('latin1'));
  assert.ok(Math.abs(Number(mediaBox[1]) - 595.28) < 0.5, `A4 width, got ${mediaBox[1]}`);
  assert.ok(Math.abs(Number(mediaBox[2]) - 841.89) < 0.5);
});

test('fontScale is validated and applied', async () => {
  const ok = await fetch(base + '/api/pdf?font-scale=1.2', {
    method: 'POST',
    headers: { 'Content-Type': 'text/markdown' },
    body: 'Text',
  });
  assert.equal(ok.status, 200);

  const json = await fetch(base + '/api/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ markdown: 'Text', options: { fontScale: 1.2 } }),
  });
  assert.equal(json.status, 200);

  for (const bad of [0.2, 5, 'big']) {
    const response = await fetch(base + '/api/pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown: 'Text', options: { fontScale: bad } }),
    });
    assert.equal(response.status, 400, `fontScale=${bad} should be rejected`);
  }
});

test('an empty raw body is rejected', async () => {
  const response = await fetch(base + '/api/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '   \n  ',
  });
  assert.equal(response.status, 400);
});

test('invalid JSON is rejected with 400', async () => {
  const response = await fetch(base + '/api/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{oops',
  });
  assert.equal(response.status, 400);
});

test('a document over the size limit is rejected with 413', async () => {
  const response = await fetch(base + '/api/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ markdown: 'x'.repeat(6 * 1024 * 1024) }),
  });
  assert.equal(response.status, 413);
});

test('nonsensical page options are rejected, not silently ignored', async () => {
  for (const options of [{ pageSize: 'A0' }, { margin: 'huge' }, { mobileWidth: 5000 }]) {
    const response = await fetch(base + '/api/pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown: 'text', options }),
    });
    assert.equal(response.status, 400, `options ${JSON.stringify(options)} should be rejected`);
  }
});

test('unknown routes return JSON 404', async () => {
  const response = await fetch(base + '/nope');
  assert.equal(response.status, 404);
  assert.match(response.headers.get('content-type'), /application\/json/);
});

test('an API token, when configured, is required', async () => {
  const guarded = await startServer({ port: 0, host: '127.0.0.1', token: 's3cret', logFile: 'off' });
  const { port } = guarded.address();
  try {
    const unauthorized = await fetch(`http://127.0.0.1:${port}/api/pdf`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markdown: 'x' }),
    });
    assert.equal(unauthorized.status, 401);

    const authorized = await fetch(`http://127.0.0.1:${port}/api/pdf`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer s3cret' },
      body: JSON.stringify({ markdown: '# ok' }),
    });
    assert.equal(authorized.status, 200);
  } finally {
    guarded.close();
  }
});
