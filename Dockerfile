# PaperFlow 容器镜像（R4-5）
# 说明：PaperFlow 是本地单用户工具；容器内绑定 0.0.0.0 仅用于端口映射，Host 白名单仍只接受 127.0.0.1/localhost/[::1]。
# 构建前请先在宿主机执行 npm run build 生成 web/dist（仓库已包含构建产物，可直接使用）。
FROM node:22-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    PAPERFLOW_DATA=/data \
    PAPERFLOW_TMP=/tmp/paperflow

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY server ./server
COPY scripts ./scripts
COPY web/dist ./web/dist
COPY README.md ./

RUN mkdir -p /data/pdfs /data/backups /tmp/paperflow
VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.mjs"]
