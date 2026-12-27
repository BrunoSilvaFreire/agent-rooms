# The gateway image. Node runs the TypeScript sources directly, so there is no build step.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY gateway/package.json gateway/
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY gateway/src gateway/src
COPY gateway/config gateway/config
COPY ui ui
RUN mkdir /data && chown node:node /data
USER node
WORKDIR /app/gateway
CMD ["node", "src/main.ts"]
