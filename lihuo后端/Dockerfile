# 运行期只需要 Node 内置能力：无编译步骤、无原生模块
FROM node:22-alpine AS deps

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production \
    LIHUO_DATA_DIR=/data

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

RUN mkdir -p /data && addgroup -S lihuo && adduser -S lihuo -G lihuo && chown -R lihuo:lihuo /data /app
USER lihuo

EXPOSE 3100

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3100/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--experimental-strip-types", "--experimental-sqlite", "src/index.ts"]
