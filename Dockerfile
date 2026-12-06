# =============================================================================
# A3M Router — Adaptive Memory Multi-Model Router
# Multi-stage Docker build for minimal production image
# =============================================================================

# ---------------------------------------------------------------------------
# Stage 1: Build (compiles src/ -> dist/ from a clean context)
# ---------------------------------------------------------------------------
FROM node:20-slim AS build

WORKDIR /app

# Copy package manifests first for layer caching
COPY package.json package-lock.json ./
RUN npm ci

# Copy TypeScript configs + source. Requires tsconfig.build.json in the
# docker context — do not exclude it in .dockerignore.
COPY tsconfig.json tsconfig.build.json ./
COPY src/ src/

# Build TypeScript -> dist/ (produces dist/cli.js, the real entry point)
RUN npm run build

# ---------------------------------------------------------------------------
# Stage 2: Run
# ---------------------------------------------------------------------------
FROM node:20-alpine AS run

WORKDIR /app

# Create non-root user for security
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

# Copy built artifacts from build stage
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./

# Canonical server configuration — port 8787 everywhere.
# A3M_HOST=0.0.0.0 makes the container reachable from outside, so the
# insecure-startup guard (src/server/bootstrap.ts) REFUSES to start unless
# A3M_API_KEY is set. Pass it at runtime:
#   docker run -p 8787:8787 -e A3M_API_KEY=your-secret a3m-router
ENV A3M_PORT=8787 \
    A3M_HOST=0.0.0.0

EXPOSE 8787

USER appuser

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:8787/health || exit 1

# Real entry point — dist/cli.js is built from src/cli.ts.
# (dist/index.js is a library export with no listener; do not use it here.)
CMD ["node", "dist/cli.js", "serve"]
