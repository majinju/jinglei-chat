# 语音呼叫演示服务（信令 + 静态资源 + SFU 媒体，HTTPS 由上层 nginx 终结）
# 用 glibc 而非 alpine：mediasoup 预编译 worker 依赖 glibc，musl 下会回退源码编译而失败
FROM node:20-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    TZ=Asia/Shanghai

WORKDIR /app

# 仅安装运行依赖 ws；playwright-core 等测试依赖不进生产镜像
COPY package.json package-lock.json ./
RUN npm install --omit=dev --no-audit --no-fund \
    && npm cache clean --force

COPY server.js ./
COPY lib/ ./lib/
COPY public/ ./public/

EXPOSE 3000

CMD ["node", "server.js"]
