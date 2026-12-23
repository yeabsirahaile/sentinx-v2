# SentinX v2 API + co-located BullMQ worker + MCP Server
# Multi-stage build for Render Free Web Service (Node 20 + pnpm)

FROM node:20-alpine AS base
RUN corepack enable && corepack prepare pnpm@10.0.0 --activate
WORKDIR /app

# ---------------------------------------------------------------------------
# Stage 1: Install deps & build @sentinx/shared + @sentinx/api
# ---------------------------------------------------------------------------
FROM base AS builder
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY apps/api/package.json apps/api/tsconfig.json ./apps/api/

RUN pnpm install --frozen-lockfile --filter @sentinx/shared --filter @sentinx/api

COPY packages/shared/src ./packages/shared/src
COPY apps/api/src ./apps/api/src

RUN pnpm --filter @sentinx/shared build && pnpm --filter @sentinx/api build

# ---------------------------------------------------------------------------
# Stage 2: Minimal production runtime image
# ---------------------------------------------------------------------------
FROM base AS runner
ENV NODE_ENV=production
ENV PORT=3001
ENV HOST=0.0.0.0
ENV RUN_WORKER=true
ENV WORKER_CONCURRENCY=2

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/api/package.json ./apps/api/

RUN pnpm install --prod --frozen-lockfile --filter @sentinx/shared --filter @sentinx/api

COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/apps/api/dist ./apps/api/dist

# Runtime assets: ADRs (for re-indexing) & Promptfoo eval summary
COPY docs/adr ./docs/adr
COPY evals/results ./evals/results

EXPOSE 3001
CMD ["node", "apps/api/dist/index.js"]
