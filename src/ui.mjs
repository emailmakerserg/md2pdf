// The browser UI, as one self-contained HTML string: no CDN, no build step, no fonts to
// fetch. It talks to the same origin only (POST /api/pdf).

export function renderUi({ version = '1.0.0', metrikaId = null } = {}) {
  // Metrika is opt-in: it is a third-party script, and the page promises not to call
  // out unless the operator asked for it.
  const metrika = /^\d{4,12}$/.test(String(metrikaId ?? '')) ? String(metrikaId) : null;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>md2pdf — Markdown to PDF</title>
<style>
  :root {
    --bg: #ffffff; --panel: #f6f8fa; --border: #d1d9e0; --text: #1f2328; --muted: #59636e;
    --accent: #0969da; --accent-text: #ffffff; --danger: #a40e26; --ok: #1a7f37;
    --mono: "Cascadia Mono", Consolas, "Liberation Mono", monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0d1117; --panel: #161b22; --border: #30363d; --text: #e6edf3; --muted: #9198a1;
      --accent: #2f81f7; --accent-text: #ffffff; --danger: #f85149; --ok: #3fb950;
    }
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0; background: var(--bg); color: var(--text);
    font: 15px/1.5 "Segoe UI", -apple-system, "Helvetica Neue", Arial, sans-serif;
    display: flex; flex-direction: column;
  }
  header {
    display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap;
    padding: 18px 24px 14px; border-bottom: 1px solid var(--border);
  }
  header h1 { font-size: 18px; margin: 0; letter-spacing: -0.01em; }
  header .tag {
    font: 600 11px/1 var(--mono); color: var(--muted);
    border: 1px solid var(--border); border-radius: 999px; padding: 4px 8px;
  }
  header p { margin: 0; color: var(--muted); font-size: 13px; }
  main {
    flex: 1; display: grid; gap: 16px; padding: 16px 24px 24px;
    grid-template-columns: minmax(0, 1fr) 300px;
    min-height: 0;
  }
  @media (max-width: 900px) { main { grid-template-columns: 1fr; } }
  .editor { display: flex; flex-direction: column; min-height: 320px; min-width: 0; }
  .drop {
    border: 2px dashed var(--border); border-radius: 10px; padding: 10px;
    display: flex; flex-direction: column; flex: 1; min-height: 0; position: relative;
    transition: border-color .15s, background .15s;
  }
  .drop.over { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 8%, transparent); }
  textarea {
    flex: 1; width: 100%; min-height: 260px; resize: none; border: 0; outline: none; padding: 8px;
    background: transparent; color: var(--text); font: 13.5px/1.65 var(--mono);
  }
  .hint {
    position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
    text-align: center; color: var(--muted); font-size: 14px; pointer-events: none; padding: 24px;
  }
  .hint b { color: var(--accent); }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  aside { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
  .card { border: 1px solid var(--border); border-radius: 10px; padding: 14px; background: var(--panel); }
  .card h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 0 0 10px; }
  label { display: block; font-size: 13px; margin: 10px 0 4px; color: var(--muted); }
  label:first-of-type { margin-top: 0; }
  input[type="text"], select {
    width: 100%; padding: 7px 9px; border-radius: 7px; border: 1px solid var(--border);
    background: var(--bg); color: var(--text); font-size: 13.5px;
  }
  .check { display: flex; align-items: center; gap: 8px; margin-top: 12px; font-size: 13.5px; color: var(--text); }
  button {
    font: 600 14px/1 inherit; padding: 11px 16px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--bg); color: var(--text); cursor: pointer;
  }
  button:hover:not(:disabled) { border-color: var(--muted); }
  button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
  button.primary:hover:not(:disabled) { filter: brightness(1.08); }
  button:disabled { opacity: .55; cursor: default; }
  .status { font-size: 12.5px; color: var(--muted); min-height: 18px; margin-top: 10px; }
  .status.error { color: var(--danger); }
  .status.ok { color: var(--ok); }
  .meta { display: flex; justify-content: space-between; font: 11.5px/1 var(--mono); color: var(--muted); padding: 6px 2px 0; }
  #result { display: none; flex-direction: column; gap: 10px; }
  #result.show { display: flex; }
  iframe { width: 100%; height: 420px; border: 1px solid var(--border); border-radius: 10px; background: #fff; }
  a.download { color: var(--accent); font-size: 13px; text-decoration: none; }
  a.download:hover { text-decoration: underline; }
  .result-links { justify-content: space-between; }
  footer { border-top: 1px solid var(--border); padding: 10px 24px; color: var(--muted); font-size: 12px; display: flex; gap: 16px; flex-wrap: wrap; align-items: center; }
  .foot-count { margin-left: auto; font-variant-numeric: tabular-nums; }
  .foot-count b { color: var(--text); font-weight: 600; }
  kbd { font: 11px var(--mono); border: 1px solid var(--border); border-bottom-width: 2px; border-radius: 4px; padding: 1px 5px; }
</style>
</head>
<body>
<header>
  <h1>md2pdf</h1>
  <span class="tag">v${version}</span>
  <p>Markdown → PDF. No browser, no external services: your text stays on this server.</p>
</header>

<main>
  <section class="editor">
    <div class="drop" id="drop">
      <textarea id="md" spellcheck="false" aria-label="Markdown"></textarea>
      <div class="hint" id="hint"><span>Drop a <b>.md</b> file here, <b>paste text</b>, or <b>click</b> to choose a file</span></div>
    </div>
    <div class="meta"><span id="count">0 characters</span><span id="fileName">—</span></div>
  </section>

  <aside>
    <div class="card">
      <h2>Options</h2>
      <label for="pageSize">Page size</label>
      <select id="pageSize">
        <option value="A4" selected>A4 — 210×297 mm</option>
        <option value="large">A4 — large print (easy reading)</option>
        <option value="A5">A5 — 148×210 mm</option>
        <option value="A3">A3 — 297×420 mm</option>
        <option value="Letter">Letter — 8.5×11 in</option>
        <option value="Legal">Legal — 8.5×14 in</option>
        <option value="mobile">Compact — narrow phone column</option>
      </select>
      <label for="title">PDF title</label>
      <input id="title" type="text" placeholder="from filename" maxlength="200">
      <label class="check"><input id="pageNumbers" type="checkbox"> Page numbers</label>
      <label class="check"><input id="outline" type="checkbox" checked> Heading bookmarks</label>
    </div>

    <div class="row">
      <button class="primary" id="convert">Build PDF</button>
      <button id="clear" title="Clear">Clear</button>
    </div>
    <div class="status" id="status"></div>

    <div id="result">
      <div class="row result-links">
        <a class="download" id="download" download>Download PDF</a>
        <a class="download" id="openTab" target="_blank" rel="noopener">Open in new tab</a>
      </div>
      <iframe id="preview" title="PDF preview"></iframe>
    </div>
  </aside>
</main>

<footer>
  <span class="foot-line"><kbd>Ctrl</kbd> + <kbd>Enter</kbd> — build PDF. Private: files are processed on this server and never stored.</span>
  <span class="foot-count" id="counter" title="Service counters: total page visits and PDFs built"></span>
</footer>
${metrika ? `<script>
  (function(m,e,t,r,i,k,a){m[i]=m[i]||function(){(m[i].a=m[i].a||[]).push(arguments)};
  m[i].l=1*new Date();
  for (var j = 0; j < document.scripts.length; j++) { if (document.scripts[j].src === r) { return; } }
  k=e.createElement(t), a=e.getElementsByTagName(t)[0], k.async=1, k.src=r, a.parentNode.insertBefore(k,a)})
  (window, document, "script", "https://mc.yandex.ru/metrika/tag.js", "ym");
  ym(${metrika}, "init", { clickmap: true, trackLinks: true, accurateTrackBounce: true, webvisor: false });
</script>
<noscript><div><img src="https://mc.yandex.ru/watch/${metrika}" style="position:absolute; left:-9999px;" alt=""></div></noscript>` : ''}

<script>
(() => {
  const $ = id => document.getElementById(id);
  const METRIKA_ID = ${metrika ?? 0};
  const goal = name => {
    try { if (METRIKA_ID && typeof window.ym === 'function') window.ym(METRIKA_ID, 'reachGoal', name); } catch {}
  };
  const md = $('md'), drop = $('drop'), hint = $('hint'), status = $('status');
  const count = $('count'), fileName = $('fileName'), result = $('result');
  const convert = $('convert'), clear = $('clear');
  const preview = $('preview'), download = $('download'), openTab = $('openTab');
  let currentUrl = null;
  let currentName = 'document.pdf';

  const setStatus = (text, kind) => { status.textContent = text || ''; status.className = 'status' + (kind ? ' ' + kind : ''); };
  const refreshCount = () => {
    count.textContent = md.value.length.toLocaleString('en-US') + ' characters';
    hint.style.display = md.value.trim() ? 'none' : '';
  };

  // Public, aggregate-only counters in the footer: PDFs built and page visits.
  const counterEl = $('counter');
  const refreshCounter = async () => {
    try {
      const response = await fetch('/api/counter', { cache: 'no-store' });
      if (!response.ok) throw new Error('off');
      const c = await response.json();
      let text = 'PDFs built: <b>' + c.pdfs.toLocaleString('en-US') + '</b>' +
        ' · visits: <b>' + c.visits.toLocaleString('en-US') + '</b>';
      if (c.today && (c.today.pdfs || c.today.visits)) {
        text += ' · today: <b>' + c.today.pdfs.toLocaleString('en-US') + '</b> PDF';
      }
      counterEl.innerHTML = text;
    } catch {
      counterEl.textContent = '';
    }
  };
  const showResult = (blob, name) => {
    if (currentUrl) URL.revokeObjectURL(currentUrl);
    currentUrl = URL.createObjectURL(blob);
    currentName = name;
    download.href = currentUrl;
    download.download = name;
    download.textContent = 'Download ' + name;
    openTab.href = currentUrl;
    preview.src = currentUrl;
    result.classList.add('show');
  };

  md.addEventListener('input', refreshCount);

  const loadFile = file => {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) { setStatus('File exceeds 2 MB', 'error'); return; }
    const reader = new FileReader();
    reader.onload = () => {
      md.value = String(reader.result || '');
      fileName.textContent = file.name;
      const base = file.name.replace(/\\.(md|markdown|txt)$/i, '');
      if (!$('title').value) $('title').value = base;
      refreshCount();
      setStatus('');
    };
    reader.onerror = () => setStatus('Failed to read file', 'error');
    reader.readAsText(file, 'utf-8');
  };

  ['dragenter', 'dragover'].forEach(type => drop.addEventListener(type, event => {
    event.preventDefault(); drop.classList.add('over');
  }));
  ['dragleave', 'drop'].forEach(type => drop.addEventListener(type, event => {
    event.preventDefault(); if (type === 'dragleave' && drop.contains(event.relatedTarget)) return;
    drop.classList.remove('over');
  }));
  drop.addEventListener('drop', event => {
    const file = event.dataTransfer?.files?.[0];
    if (file) loadFile(file);
  });
  drop.addEventListener('click', event => {
    if (event.target !== md && event.target !== hint) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.md,.markdown,.txt,text/markdown,text/plain';
    input.onchange = () => loadFile(input.files?.[0]);
    input.click();
  });

  const build = async () => {
    const markdown = md.value;
    if (!markdown.trim()) { setStatus('Paste or drop Markdown first', 'error'); return; }
    convert.disabled = true;
    setStatus('Building PDF…');
    const started = performance.now();
    try {
      const title = $('title').value.trim();
      const response = await fetch('/api/pdf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          markdown,
          filename: title || fileName.textContent || 'document',
          options: {
            pageSize: $('pageSize').value,
            title: title || undefined,
            pageNumbers: $('pageNumbers').checked,
            outline: $('outline').checked,
          },
        }),
      });
      if (!response.ok) {
        let message = 'Error ' + response.status;
        try { const data = await response.json(); if (data.error) message = data.error; } catch {}
        throw new Error(message);
      }
      const blob = await response.blob();
      const name = title ? title.replace(/[\\\\/:*?"<>|]/g, ' ').trim() + '.pdf' : 'document.pdf';
      showResult(blob, name || 'document.pdf');
      goal('pdf_created');
      refreshCounter();
      const ms = Math.round(performance.now() - started);
      setStatus('Done in ' + ms + ' ms, ' + Math.max(1, Math.round(blob.size / 1024)) + ' KB', 'ok');
    } catch (error) {
      setStatus(error.message || 'Failed to build PDF', 'error');
    } finally {
      convert.disabled = false;
      convert.textContent = 'Build PDF';
    }
  };

  convert.addEventListener('click', build);
  clear.addEventListener('click', () => {
    md.value = ''; fileName.textContent = '—'; $('title').value = '';
    refreshCount(); setStatus(''); result.classList.remove('show');
    if (currentUrl) { URL.revokeObjectURL(currentUrl); currentUrl = null; }
    md.focus();
  });
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); build(); }
  });

  refreshCount();
  refreshCounter();
})();
</script>
</body>
</html>`;
}
