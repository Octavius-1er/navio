FROM node:22-bookworm-slim

ENV NODE_ENV=production HOST=0.0.0.0
WORKDIR /navio

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY . .

USER node
# 3000: app origin. 3001: content origin. Each needs its own public hostname.
EXPOSE 3000 3001
HEALTHCHECK CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT || 3000}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server/index.js"]
