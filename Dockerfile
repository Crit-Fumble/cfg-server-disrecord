# syntax=docker/dockerfile:1.7
#
# cfg-server-disrecord — unified Discord voice recording container.
#
# One `serve` mode: own bot, own voice capture + mp3 mix + transcription,
# HTTP control API. Runs local-only, or CFG-hosted when CORE_SERVER_URL is
# set (core-server spawns it and proxies the control API). Operate via:
#   docker run -p 127.0.0.1:8080:8080 --env-file .env <img> serve
#
# Private @crit-fumble/* packages from GitHub Packages (per .npmrc) need a
# GitHub token at install time. Pass it as a BuildKit secret named `npmrc`:
#
#   docker build \
#     --secret id=npmrc,src=<(echo "//npm.pkg.github.com/:_authToken=$(gh auth token)") \
#     -t cfg-server-disrecord:local .
#
# Base: node:24-slim (Debian/glibc). Matches cfg-core-server. @discordjs/opus is
# compiled from source with the toolchain in deps.

# Pinned by digest: the tag is rebuilt in place with a new Node patch and CA store. Dependabot's docker ecosystem bumps it.
FROM node:24-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9 AS base
WORKDIR /app

# ── Stage 1: deps ────────────────────────────────────────────────────────────
FROM base AS deps

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && \
    apt-get install -y --no-install-recommends python3 make g++ ca-certificates

COPY .npmrc ./.npmrc.public
COPY package.json package-lock.json ./

RUN --mount=type=secret,id=npmrc \
    if [ -s /run/secrets/npmrc ]; then \
      cat .npmrc.public /run/secrets/npmrc > .npmrc; \
    fi && \
    npm ci --ignore-scripts && \
    if [ -f .npmrc.public ]; then mv .npmrc.public .npmrc; fi

# Rebuild native modules whose postinstall was skipped above. From source: the library's download step cannot use tar 8.
RUN npm_config_build_from_source=true npm rebuild @discordjs/opus

# ── Stage 2: builder ─────────────────────────────────────────────────────────
FROM deps AS builder

COPY tsconfig.json ./
COPY scripts/check-dist-aliases.mjs ./scripts/
COPY src ./src
RUN npm run build

# ── Stage 3: runtime ─────────────────────────────────────────────────────────
FROM base AS runtime

# ffmpeg + ffprobe are required for the mp3 mix, silence trim, and split steps.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg ca-certificates

COPY --from=deps    /app/node_modules ./node_modules
COPY --from=builder /app/dist          ./dist
COPY --from=builder /app/package.json  ./package.json

ENV NODE_ENV=production

# The HTTP control server runs on this port (default 8080). The image binds
# 0.0.0.0 in both modes — publish it with `-p 127.0.0.1:8080:8080`; CFG-hosted
# it verifies a per-session JWT, local-only it requires CONTROL_TOKEN.
# ⛔ A loopback bind inside a container is unreachable through `docker run -p`:
# Docker forwards to the container's eth0, not its loopback. With the app's
# bare-metal default (127.0.0.1) the container boots, connects to Discord,
# reports healthy from inside — and serves nothing at all to the host: the
# dashboard and the entire control API are dead, so there is no way to start a
# recording.
#
# `assertOpenSurfaceBindIsSafe` is what keeps this honest: with a wide bind the
# container REFUSES to boot unless CONTROL_TOKEN is set. Publishing a port makes
# the surface reachable, so it has to be authenticated.
ENV CONTROL_HOST=0.0.0.0

EXPOSE 8080

# Finalized recordings land here — mount a volume so they survive the
# container: `-v disrecord-data:/data/recordings`.
VOLUME ["/data/recordings"]

ENTRYPOINT ["node", "dist/index.js"]
CMD ["serve"]
