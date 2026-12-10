# Ratchet: the on-chain agent, its API and the dashboard in one Node process.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev
ENV NODE_ENV=production
ENV DATA_DIR=/data
# Runs as root: Railway mounts the /data volume owned by root, and the agents must write their books
# there. Dropping to an unprivileged user needs a chown and a privilege drop at start, to be tested
# on Railway before it ships.
EXPOSE 8787
CMD ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "server/index.ts"]
