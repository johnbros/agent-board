# agent-board as a container, for running it on a server. See docs/HOSTING.md.
# The board has no dependencies to install: the image is Node plus this repo's code.
FROM node:26-slim

ENV NODE_ENV=production \
    BOARD_DATA=/data \
    BOARD_CONTAINER=docker \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_CACHE=/tmp/.npm

WORKDIR /app
COPY package.json LICENSE ./
COPY bin ./bin
COPY src ./src
COPY public ./public
COPY mcp ./mcp

# The code belongs to root and the board runs as the image's `node` user
# (uid 1000), so it can write its data folder and nothing else.
RUN mkdir /data && chown node:node /data
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4747) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
