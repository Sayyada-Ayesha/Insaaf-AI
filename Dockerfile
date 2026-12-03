# ============================================================================
# INSAaf AI — Cloud Run & Docker production image.
# Single cloud service: Express serves the built Vite frontend (dist/) AND /api.
# Uses node:20-slim (Debian glibc) for native binary compatibility (sharp / onnx)
# and npm install (no package-lock.json in repository).
# ============================================================================

# ---- Stage 1: build the React/Vite frontend into dist/ ----
FROM node:20-slim AS build
WORKDIR /app
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY . .
RUN npm run build

# ---- Stage 2: lean runtime — production deps + server + RAG corpus + dist ----
FROM node:20-slim AS runtime
ENV NODE_ENV=production
ENV PORT=8080
ENV HF_CACHE_DIR=/tmp/hf-cache
WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Backend, Pakistani legal RAG corpus, public Firebase web config, and built SPA.
COPY server ./server
COPY rag ./rag
COPY firebase-applet-config.json ./
COPY --from=build /app/dist ./dist

RUN chown -R node:node /app
USER node

EXPOSE 8080
CMD ["node", "server/index.js"]
