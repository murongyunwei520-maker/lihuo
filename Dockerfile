FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS official-plugins
WORKDIR /plugins/canvas/registry
COPY plugins/canvas /plugins/canvas
RUN npm ci --no-audit --no-fund && npm run build

# 构建 Vite 前端产物。
FROM oven/bun:1.3.13@sha256:87416c977a612a204eb54ab9f3927023c2a3c971f4f345a01da08ea6262ae30e AS web-build

WORKDIR /app/web
COPY web/package.json web/bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile --cache-dir=/root/.bun/install/cache
COPY VERSION /app/VERSION
COPY CHANGELOG.md /app/CHANGELOG.md
COPY web ./

# 同域部署：显式给空串，前端才会请求同源的 /api（而不是默认的 127.0.0.1:3100）
ARG VITE_LIHUO_SERVER_URL=""
ENV VITE_LIHUO_SERVER_URL=${VITE_LIHUO_SERVER_URL}
ENV VITE_PLUGIN_REGISTRY_URL=/official-plugins/official-plugins.json
COPY --from=official-plugins /plugins/canvas/registry/dist /app/web/public/official-plugins
RUN bun run build && bun scripts/ffmpeg-worker-policy.mjs dist /tmp/ffmpeg-worker.map

# 运行镜像：静态前端 + /api 反代到后端容器（同域，Cookie 才成立）
FROM ghcr.io/nginx/nginx-unprivileged:stable-alpine@sha256:6d0c064fead7c19190cfaefb10a39281936be40cf2420da36596c74b4ebd82fd
USER root
RUN apk add --no-cache --upgrade busybox=1.37.0-r32 busybox-binsh=1.37.0-r32 ssl_client=1.37.0-r32

ENV API_UPSTREAM=http://api:3100

COPY --from=web-build /app/web/dist /usr/share/nginx/html
# 官方镜像启动时会用环境变量渲染 templates/ 下的模板
COPY --from=web-build /tmp/ffmpeg-worker.map /etc/nginx/movra-workers/ffmpeg-worker.map
COPY nginx.conf.template /etc/nginx/templates/default.conf.template
COPY web/docker-entrypoint.sh /docker-entrypoint.d/40-runtime-config.sh
RUN chmod +x /docker-entrypoint.d/40-runtime-config.sh && rm -f /etc/nginx/conf.d/default.conf \
    && chown -Rh 0:0 /etc/nginx \
    && chown 101:101 /etc/nginx/conf.d \
    && touch /usr/share/nginx/html/config.js \
    && chown 101:101 /usr/share/nginx/html/config.js
USER 101:101

EXPOSE 3000
