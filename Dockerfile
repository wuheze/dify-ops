# Dify 工作流运营台（Vue 3 前端）
# 需要 Node >= 22（后端 node:sqlite）+ npm 构建
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --ignore-scripts
COPY web ./web
COPY vite.config.mjs ./
RUN npm run build

FROM node:22-bookworm-slim
ENV NODE_ENV=production TZ=Asia/Shanghai HOST=0.0.0.0 PORT=4190 DIFY_OPS_DATA_DIR=/app/data
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY mock ./mock
COPY --from=build /app/web/dist ./web/dist
RUN mkdir -p /app/data && chown -R node:node /app
USER node
EXPOSE 4190
VOLUME ["/app/data"]
CMD ["node", "--no-warnings", "src/server.mjs"]
