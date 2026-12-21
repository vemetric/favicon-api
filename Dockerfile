# Multi-stage Dockerfile for Favicon API
# Uses Bun runtime for fast TypeScript execution

# Build stage
FROM oven/bun:1.5.0-slim AS builder
WORKDIR /app

# Copy package files
COPY package.json bun.lock ./

# Install dependencies
RUN bun install --frozen-lockfile --production

# Production stage
FROM oven/bun:1.5.0-slim AS production
WORKDIR /app

# Install runtime dependencies for Sharp and jemalloc (avoids glibc arena fragmentation with libvips)
RUN apt-get update && apt-get install -y --no-install-recommends \
    libvips42 \
    libjemalloc2 \
    wget \
    ca-certificates \
    && JEMALLOC_PATH="$(find /usr/lib -name 'libjemalloc.so.2' -print -quit)" \
    && test -n "$JEMALLOC_PATH" \
    && ln -s "$JEMALLOC_PATH" /usr/local/lib/libjemalloc.so.2 \
    && rm -rf /var/lib/apt/lists/* \
    && apt-get clean

# Copy dependencies from builder
COPY --from=builder /app/node_modules ./node_modules

# Copy application code
COPY . .

# Create non-root user
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 bunuser && \
    chown -R bunuser:nodejs /app

USER bunuser

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3000/health || exit 1

ENV NODE_ENV=production
# Preload jemalloc with a 5s decay window so native allocations (Sharp/libvips)
# are returned to the OS instead of accumulating in glibc malloc arenas.
ENV LD_PRELOAD=/usr/local/lib/libjemalloc.so.2
ENV MALLOC_CONF="dirty_decay_ms:5000,muzzy_decay_ms:5000"
ENV VIPS_CONCURRENCY=1

EXPOSE 3000

CMD ["bun", "run", "start"]
