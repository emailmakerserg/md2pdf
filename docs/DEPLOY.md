# Deploying md2pdf on a VPS

This guide covers a typical Ubuntu/Debian VPS where nginx (or Caddy) already serves an
existing site on ports 80/443. Your existing site stays untouched: md2pdf gets its own
subdomain and runs as a dedicated process on `127.0.0.1:8080`.

If nginx is not installed yet, run `apt install nginx` first.

---

## 0. Inspect What Is Already Running

Run these read-only checks on your VPS:

```bash
lsb_release -a                       # OS version
whoami                               # current user
ss -tlnp                             # listening ports and processes
systemctl list-units --type=service --state=running | grep -E 'nginx|apache|caddy|docker'
nginx -T 2>/dev/null | grep -E '^\s*(server_name|listen|root|proxy_pass)' | head -40
caddy version; ls /etc/caddy 2>/dev/null   # if Caddy manages the site
docker ps                            # if services run in containers
ls /var/www /srv /etc/nginx/sites-enabled 2>/dev/null
node -v || echo "node is not installed"
```

Key things to check:

- **Web server** — nginx, Apache, Caddy, or Docker;
- **Existing domains** (`server_name`);
- **Node.js version** (20+ required);
- **Port 8080 availability** (`ss -tlnp`).

---

## 1. Install Location and System User

Create a dedicated unprivileged system user:

```bash
sudo useradd --system --create-home --home-dir /opt/md2pdf --shell /usr/sbin/nologin md2pdf
sudo mkdir -p /opt/md2pdf
```

Place the code in `/opt/md2pdf/app` (via `git clone` or `rsync`):

```bash
# Option A: clone from git
sudo -u md2pdf git clone <repository-url> /opt/md2pdf/app
# Option B: copy from a local machine
rsync -az --exclude .git --exclude data ./ md2pdf@<server-ip>:/opt/md2pdf/app/
```

No `npm install` is needed — there are zero runtime dependencies.

Verify it starts manually:

```bash
cd /opt/md2pdf/app
sudo -u md2pdf node bin/md2pdf.mjs --serve --port=8080 --host=127.0.0.1
# In another terminal:
curl -sS http://127.0.0.1:8080/api/health
```

Stop it with `Ctrl+C` and configure the systemd service.

---

## 2. Environment Configuration

```bash
sudo nano /etc/md2pdf.env
```

```ini
# Address the process listens on; exposed externally via reverse proxy
HOST=127.0.0.1
PORT=8080

# Statistics log (directory created automatically by systemd StateDirectory)
MD2PDF_LOG_FILE=/var/lib/md2pdf/usage.jsonl

# Operator token for /api/stats and /metrics — generate a strong random value
MD2PDF_STATS_TOKEN=replace-with-long-random-token

# Persistent salt so visitor hashes stay consistent across restarts
MD2PDF_STATS_SALT=replace-with-random-string

# Public counter in the web UI footer (0 to disable)
MD2PDF_COUNTER=1

# Optional: Yandex Metrika ID for the web UI page
# MD2PDF_METRIKA_ID=12345678

# Optional: API token if POST /api/pdf should be private
# MD2PDF_API_TOKEN=...
```

```bash
sudo chmod 640 /etc/md2pdf.env
sudo chown root:md2pdf /etc/md2pdf.env
```

Generate random tokens with `openssl rand -hex 32`.

---

## 3. systemd Service

```bash
sudo nano /etc/systemd/system/md2pdf.service
```

```ini
[Unit]
Description=md2pdf — Markdown to PDF service
After=network.target

[Service]
Type=simple
User=md2pdf
Group=md2pdf
WorkingDirectory=/opt/md2pdf/app
ExecStart=/usr/bin/node bin/md2pdf.mjs --serve
EnvironmentFile=/etc/md2pdf.env
StateDirectory=md2pdf
Restart=always
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/md2pdf

[Install]
WantedBy=multi-user.target
```

`StateDirectory=md2pdf` creates `/var/lib/md2pdf` with the right ownership for `usage.jsonl`.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now md2pdf
systemctl status md2pdf --no-pager
curl -sS http://127.0.0.1:8080/api/health
```

Follow live logs:

```bash
journalctl -u md2pdf -f
```

Each line represents one request: timestamp, method, route, status, page count, render time, size, and visitor hash.

---

## 4. Reverse Proxy

Add a **new `server` block** without touching existing sites.

### 4.1. Subdomain with nginx (Recommended)

Add a DNS `A` record: `md.example.com -> <server-ip>`.

```bash
sudo nano /etc/nginx/sites-available/md2pdf
```

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name md.example.com;

    client_max_body_size 3m;          # slightly above the service limit (2 MB)

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;       # allow large documents to finish rendering
        proxy_buffering off;          # stream PDF responses directly
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/md2pdf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

Issue a TLS certificate:

```bash
sudo apt install certbot python3-certbot-nginx
sudo certbot --nginx -d md.example.com
```

### 4.2. Subpath vs. Subdomain

The web UI uses root-relative paths (`/api/pdf`), so mounting under a subpath like
`/md2pdf/` is not supported without URL rewriting. Use a dedicated subdomain (recommended)
or a separate port.

### 4.3. Apache

```apache
<VirtualHost *:443>
    ServerName md.example.com
    SSLEngine on
    # ...TLS certificates...
    ProxyPreserveHost On
    ProxyPass / http://127.0.0.1:8080/
    ProxyPassReverse / http://127.0.0.1:8080/
    LimitRequestBody 3145728
</VirtualHost>
```

Requires `proxy`, `proxy_http`, and `ssl` modules.

### 4.4. Caddy

Caddy issues TLS certificates automatically. A ready-to-use snippet is included at
[`deploy/Caddyfile.md2pdf`](../deploy/Caddyfile.md2pdf):

```caddyfile
md.example.com {
	import security              # optional snippet: HSTS, nosniff, encode

	respond /healthz "ok" 200

	reverse_proxy 127.0.0.1:8080 {
		header_up X-Real-IP {remote_host}
	}

	@page path /
	header @page Cache-Control "no-cache"
}
```

Apply:

```bash
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
journalctl -u caddy -f
```

Port 8080 stays bound to `127.0.0.1` and is never exposed directly.

### 4.5. External Smoke Test

```bash
curl -sS https://md.example.com/api/health
curl -sS https://md.example.com/api/counter
curl -sS -o test.pdf -w '%{http_code} %{size_download}\n' \
  -X POST https://md.example.com/api/pdf \
  -H 'Content-Type: text/markdown' --data-binary '# Smoke test'
```

---

## 5. Firewall

Only ports 22, 80, and 443 need to be reachable externally:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
sudo ufw enable
sudo ufw status
```

---

## 6. Monitoring and Statistics

| Item | Command / Endpoint |
| --- | --- |
| Live log | `journalctl -u md2pdf -f` |
| Summary JSON | `curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8080/api/stats \| jq` |
| Prometheus | `curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8080/metrics` |
| Public counter | Footer on `/`, backed by `GET /api/counter` |
| Raw history | `/var/lib/md2pdf/usage.jsonl` — one JSON object per request |

The log grows by ~150 bytes per request (10,000 requests ≈ 1.5 MB). If you rotate it, use
`copytruncate` or keep totals in mind, as the service rebuilds totals from the log file on
startup.

Backup:

```bash
sudo cp /var/lib/md2pdf/usage.jsonl /root/backup/usage-$(date +%F).jsonl
```

---

## 7. Updating

```bash
cd /opt/md2pdf/app
sudo -u md2pdf git pull
sudo systemctl restart md2pdf
curl -sS http://127.0.0.1:8080/api/health
```

Totals survive restarts because they are restored from `usage.jsonl`.

Rollback:

```bash
sudo -u md2pdf git log --oneline -5
sudo -u md2pdf git checkout <previous-commit>
sudo systemctl restart md2pdf
```

---

## 8. Docker Deployment

```bash
docker build -t md2pdf:1.0.0 .
docker run -d --name md2pdf --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  -e HOST=0.0.0.0 \
  -e MD2PDF_STATS_TOKEN=secret \
  -e MD2PDF_STATS_SALT=salt \
  -v md2pdf-data:/data \
  md2pdf:1.0.0
docker logs -f md2pdf
```

The image sets `MD2PDF_LOG_FILE=/data/usage.jsonl` and declares `/data` as a volume.

Example `docker-compose.yml`:

```yaml
services:
  md2pdf:
    build: .
    restart: unless-stopped
    ports: ['127.0.0.1:8080:8080']
    environment:
      HOST: 0.0.0.0
      MD2PDF_STATS_TOKEN: ${MD2PDF_STATS_TOKEN}
      MD2PDF_STATS_SALT: ${MD2PDF_STATS_SALT}
    volumes: ['md2pdf-data:/data']

volumes:
  md2pdf-data:
```

---

## 9. Checklist

- [ ] Node.js 20+ installed (`node -v`)
- [ ] Code placed in `/opt/md2pdf/app`, dedicated `md2pdf` user
- [ ] `/etc/md2pdf.env` configured with token and salt, mode 640
- [ ] `systemctl status md2pdf` is `active (running)`
- [ ] `/api/health` responds locally
- [ ] DNS subdomain points to the VPS
- [ ] Reverse proxy configured and tested
- [ ] TLS certificate issued and HTTPS works
- [ ] `client_max_body_size 3m` set in the proxy block
- [ ] Firewall allows 22/80/443 only; port 8080 is not exposed
- [ ] `/api/stats` succeeds with token and returns 403 without it
- [ ] Footer counter renders on `/`
- [ ] Backup plan for `usage.jsonl` (or Docker volume)

---

## 10. Troubleshooting

| Symptom | Cause & Fix |
| --- | --- |
| `systemctl status` shows failed | Check `journalctl -u md2pdf -n 50`; usually wrong `WorkingDirectory` or permissions on `/var/lib/md2pdf` |
| 502 from nginx | Process is not listening on 8080; check `ss -tlnp \| grep 8080` and `HOST`/`PORT` in env |
| 413 from nginx instead of md2pdf | Increase `client_max_body_size` to at least `3m` |
| 504 on large documents | Increase `proxy_read_timeout` (60s is enough for 2 MB) |
| Footer counter is empty | `MD2PDF_COUNTER=0` or `/api/counter` is blocked by the proxy |
| Totals reset after update | `MD2PDF_LOG_FILE` path changed or log was truncated |
| `/api/stats` returns 403 remotely | Expected: pass `Authorization: Bearer <MD2PDF_STATS_TOKEN>` |
