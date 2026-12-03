# syntax=docker/dockerfile:1

# ---------- deps ----------
# Dependency layer: only manifests, so npm ci is cached until deps actually change.
FROM node:22.14.0-alpine AS deps

RUN apk add --no-cache openssl libc6-compat
WORKDIR /app

COPY package.json package-lock.json ./

RUN npm ci

# ---------- dev ----------
# Hot-reload target used by compose.yaml: source is bind-mounted at /app.
FROM node:22.14.0-alpine AS dev

RUN apk add --no-cache openssl libc6-compat
WORKDIR /app

ENV NODE_ENV=development

COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./

EXPOSE 3000
CMD ["npm", "run", "dev"]

# ---------- build ----------
# Full deps + TS compilation. Never shipped.
FROM node:22.14.0-alpine AS build

RUN apk add --no-cache openssl libc6-compat
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.tests.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build

# ---------- prod ----------
# Compiled service, production dependencies only. Consumed by release.yml.
FROM node:22.14.0-alpine AS prod

RUN apk add --no-cache openssl libc6-compat
WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json ./
# --ignore-scripts: the "prepare" (husky) hook needs a dev dependency that
# --omit=dev excludes; the app has no other install-time codegen anymore.
RUN npm ci --omit=dev --ignore-scripts

COPY --from=build /app/dist ./dist

USER node

EXPOSE 3000
CMD ["node", "--import", "./dist/src/instrumentation.js", "dist/src/server.js"]