# 语音呼叫演示服务（信令 + 静态资源 + SFU 媒体，HTTPS 由上层 nginx 终结）
# 多阶段构建：builder 用 glibc + 编译工具链编译 mediasoup worker，
# runtime 只拷贝构建好的 node_modules，镜像小且不残留编译工具。
FROM node:22-bookworm-slim AS builder

WORKDIR /app
# mediasoup worker 需源码编译（预编译二进制对 glibc/ CPU 有兼容要求）
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip make g++ \
 && rm -rf /var/lib/apt/lists/*
ENV MEDIASOUP_SKIP_WORKER_PREBUILT_DOWNLOAD=true

COPY package.json package-lock.json ./
# 可选 npm 源：registry.npmjs.org 在部分网络下不可达，构建时可用
#   docker build --build-arg NPM_REGISTRY=https://registry.npmmirror.com -t jinglei-chat:local .
ARG NPM_REGISTRY=
RUN if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi \
 && npm install --omit=dev --no-audit --no-fund --fetch-retries=5 --fetch-timeout=120000

# ---------- runtime ----------
FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PORT=3000 \
    TZ=Asia/Shanghai

WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY package.json ./
COPY server.js ./
COPY lib/ ./lib/
COPY public/ ./public/

EXPOSE 3000 40000-40200/udp

CMD ["node", "server.js"]
