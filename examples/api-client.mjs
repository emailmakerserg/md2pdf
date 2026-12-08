#!/usr/bin/env node
// Example automated client for the HTTP service: Markdown file → PDF file.
//
//   node examples/api-client.mjs document.md
//   node examples/api-client.mjs document.md --compact --numbers --out=document.pdf
//   node examples/api-client.mjs document.md --url=http://127.0.0.1:8080
//
// The request body is raw Markdown (Content-Type: text/markdown), and options are passed
// in the query string. Zero dependencies: uses built-in fetch from Node 20+.

import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2);
const flags = new Set(args.filter(a => a.startsWith('--')));
const positional = args.filter(a => !a.startsWith('--'));
const value = name => {
  const match = args.find(a => a.startsWith(`--${name}=`));
  return match ? match.slice(name.length + 3) : undefined;
};

const input = positional[0];
if (!input) {
  console.error('Usage: node examples/api-client.mjs <file.md> [--url=http://127.0.0.1:8080] [--out=file.pdf] [--compact] [--numbers]');
  process.exit(1);
}

const base = value('url') ?? process.env.MD2PDF_URL ?? 'http://127.0.0.1:8080';
const out = value('out') ?? input.replace(/\.(md|markdown|txt)$/i, '') + '.pdf';
const token = process.env.MD2PDF_API_TOKEN;

const query = new URLSearchParams();
if (flags.has('--compact') || flags.has('--mobile')) query.set('page', 'compact');
if (flags.has('--large')) query.set('page', 'large');
if (value('font-scale')) query.set('font-scale', value('font-scale'));
if (value('width')) query.set('width', value('width'));
if (value('height')) query.set('height', value('height'));
if (value('page')) query.set('page', value('page'));
if (flags.has('--numbers')) query.set('numbers', '1');
query.set('filename', path.basename(out, '.pdf'));

const response = await fetch(`${base}/api/pdf?${query}`, {
  method: 'POST',
  headers: {
    'Content-Type': 'text/markdown; charset=utf-8',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  },
  body: readFileSync(input),
});

if (!response.ok) {
  const detail = await response.text();
  console.error(`Error ${response.status}: ${detail}`);
  process.exit(2);
}

const bytes = Buffer.from(await response.arrayBuffer());
writeFileSync(out, bytes);
console.log(`Done: ${out} (${(bytes.length / 1024).toFixed(1)} KB, ${response.headers.get('x-render-ms')} ms on server)`);
