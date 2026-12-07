# Capy proxy as its own Capy device: the container runs the Dock CLI and the OpenAI-compatible proxy.
FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates curl git procps util-linux \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh

# Device identity, accounts, and dock state live on the volume.
ENV NODE_ENV=production \
    DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=8787

EXPOSE 8787

CMD ["/bin/sh", "./docker-entrypoint.sh"]
