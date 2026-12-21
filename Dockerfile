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

# Install minimal runtime tools (Sharp uses its own prebuilt libvips binaries)
RUN apt-get update && apt-get install -y --no-install-recommends \
    wget \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && apt-get clean

# Copy dependencies from builder
COPY --from=builder /app/node_modules ./node_modules

# Copy application code
COPY . .

# Create non-root user
RUN groupadd --system --gid 1001 nodejs && \
    useradd --system --uid 1001 --gid nodejs --no-create-home bunuser && \
    chown -R bunuser:nodejs /app

USER bunuser

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3000/health || exit 1

ENV NODE_ENV=production
# Keep native libvips/GLib allocations bounded without LD_PRELOAD colliding with Bun's allocator
ENV VIPS_CONCURRENCY=1
ENV G_SLICE=always-malloc
ENV MALLOC_ARENA_MAX=2

EXPOSE 3000

CMD ["bun", "run", "start"]
