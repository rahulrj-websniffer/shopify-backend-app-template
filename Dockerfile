# syntax=docker/dockerfile:1

# ---- dependencies (including dev, for the build) ----
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# ---- build, then drop dev dependencies ----
FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

# ---- runtime ----
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app
# Files stay owned by root and read-only to the app user.
COPY package.json ./
COPY migrations ./migrations
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# Apply pending migrations, then start the app. The migrator holds an advisory
# lock, so several instances starting at once is safe; a failed migration
# exits non-zero and the container doesn't start. `exec` makes Node PID 1, so
# it receives SIGTERM itself (graceful shutdown in src/app.factory.ts).
CMD ["sh", "-c", "node dist/db/migrate.js && exec node dist/main.js"]
