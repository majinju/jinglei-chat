# 语音呼叫演示服务（信令 + 静态资源 + SFU 媒体，HTTPS 由上层 nginx 终结）
# 多阶段构建：builder 用 glibc + 编译工具链编译 mediasoup worker，
# runtime 只拷贝构建好的 node_modules，镜像小且不残留编译工具。
FROM node:22-bookworm-slim AS builder

WORKDIR /app
# mediasoup worker 需源码编译（预编译二进制对 glibc/ CPU 有兼容要求）
# APT_MIRROR：国内网络拉 deb.debian.org 常常只有几十 KB/s，装工具链能耗掉十几分钟，
#             可传 mirrors.aliyun.com / mirrors.tuna.tsinghua.edu.cn 换源。
ARG APT_MIRROR=
RUN set -eu; \
    if [ -n "$APT_MIRROR" ]; then \
      for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.sources /etc/apt/sources.list.d/*.list; do \
        if [ -f "$f" ]; then sed -i "s|deb.debian.org|$APT_MIRROR|g; s|security.debian.org|$APT_MIRROR|g" "$f"; fi; \
      done; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends python3 python3-pip make g++; \
    rm -rf /var/lib/apt/lists/*
ENV MEDIASOUP_SKIP_WORKER_PREBUILT_DOWNLOAD=true

COPY package.json package-lock.json ./
# 构建期可调参数（默认值适配小内存机器）：
#   NPM_REGISTRY  npm 源。国内网络用 https://registry.npmmirror.com，
#                 否则装依赖会卡在 registry.npmjs.org 直到超时。
#   BUILD_JOBS    编译并发。mediasoup / better-sqlite3 的 C++ 编译默认吃满核数，
#                 在 4 核 16G 且 swap 已满的机器上会把构建 OOM 掉；调成 1~2 可稳定通过。
ARG NPM_REGISTRY=
ARG BUILD_JOBS=2
ENV MAKEFLAGS="-j${BUILD_JOBS}"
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
