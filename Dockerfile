# upfund — Fastify + node:sqlite. Node 24 (LTS) for the built-in SQLite module.
FROM node:24-bookworm-slim

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml ./
# Only what the server runs on: no test tools, compiler or browser driver in the image.
RUN pnpm install --frozen-lockfile --prod

COPY . .

ENV NODE_ENV=production
ENV PORT=8080
# The server binds loopback unless told otherwise; the platform proxy needs all interfaces.
ENV HOST=0.0.0.0
EXPOSE 8080

# The SQLite file: /app/data/hub.sqlite by default, or wherever UPFUND_DB_PATH points (its folder
# is created at start-up). Put it on a volume in production, or every redeploy starts empty:
#   Fly     — fly.toml mounts the volume at /app/data and names the file.
#   Railway — mount the volume at /app/data too (docs/deploy-railway.md).
# Node itself is the container's main process, not `pnpm start`: pnpm as the main process ignores
# SIGINT (what Fly sends to stop a machine) and exits on SIGTERM without waiting for node, so a stop
# cut off a ship that was mid-charge and left the database's writer lease behind.
CMD ["node", "--experimental-sqlite", "--no-warnings", "--import", "tsx", "src/server.ts"]
