# Multi-stage Dockerfile for NestJS Server
FROM node:20-alpine AS builder

WORKDIR /app

# Copy dependency specifications & Prisma auto-sync script
COPY package*.json ./
COPY prisma ./prisma/
COPY scripts ./scripts/

# Install all dependencies (including devDependencies for build)
RUN npm ci --legacy-peer-deps

# Default production provider is PostgreSQL (có thể truyền --build-arg DATABASE_URL=... khi build)
ARG DATABASE_URL="postgresql://postgres:postgres@localhost:5432/chat_db"
ENV DATABASE_URL=${DATABASE_URL}

# Generate Prisma Client khớp với DATABASE_URL
RUN node scripts/prisma-sync.js --force

# Copy source code
COPY . .

# Build application
RUN npm run build

# Production Runner
FROM node:20-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8000

# Copy necessary runtime files
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma

# Create upload directory and set permissions
RUN mkdir -p uploads && chown -R node:node /app

USER node

EXPOSE 8000

CMD ["node", "dist/main.js"]

