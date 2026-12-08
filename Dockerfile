# md2pdf runs on Node only: no dependencies to install at build time.
FROM node:22-alpine

WORKDIR /app

# Source and assets only — no lockfile, no node_modules, nothing to fetch.
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY assets ./assets

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    MD2PDF_LOG_FILE=/data/usage.jsonl

# Usage statistics survive restarts when /data is a volume.
VOLUME ["/data"]
RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1 || exit 1

CMD ["node", "bin/md2pdf.mjs", "--serve"]
