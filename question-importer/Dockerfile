# ──────────────────────────────────────────────────────────────────────────────
# Question Importer Container
# ──────────────────────────────────────────────────────────────────────────────
# Two stages. canvas needs a full C/C++ toolchain and the cairo/pango *-dev
# headers to build, but only the matching shared libraries to run. The
# single-stage build shipped build-essential, python3 and every -dev package to
# production, which is where the debian/python3.11 and expat findings came from.
#
# Base is trixie (Debian 13). The bookworm base carried the exact package
# versions on the CVE report — glibc 2.36-9+deb12u14, expat 2.5.0-1+deb12u2,
# openssl 3.0.20-1~deb12u2, python3.11 3.11.2-6+deb12u8.
# ──────────────────────────────────────────────────────────────────────────────

# ── Stage 1: build native modules ─────────────────────────────────────────────
FROM node:22-trixie-slim AS builder

# canvas native build deps
RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends \
    build-essential \
    libcairo2-dev \
    libpango1.0-dev \
    libjpeg-dev \
    libgif-dev \
    librsvg2-dev \
    python3 \
    make \
    g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install exactly what package-lock.json records (no floating versions).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev


# ── Stage 2: runtime ──────────────────────────────────────────────────────────
FROM node:22-trixie-slim AS runtime

# Runtime shared libraries only — the -dev headers and the compiler stay in the
# builder stage. These are the .so files canvas links against at load time.
RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends \
    libcairo2 \
    libpango-1.0-0 \
    libpangocairo-1.0-0 \
    libjpeg62-turbo \
    libgif7 \
    librsvg2-2 \
    fontconfig \
  && rm -rf /var/lib/apt/lists/*

# Drop the npm CLI from the runtime image. The container runs `node server.js`,
# so npm is never invoked here — but its vendored dependencies (tar, pacote,
# sigstore, brace-expansion) are what an image scanner reports against this
# image. Removing it deletes that whole class of finding along with a package
# manager an attacker could otherwise use.
RUN rm -rf /usr/local/lib/node_modules/npm && rm -f /usr/local/bin/npm /usr/local/bin/npx

WORKDIR /app

COPY . .

# Prebuilt dependency tree from the builder — no compiler in this image. Copied
# after `COPY . .` so a node_modules in the build context can never shadow it.
COPY --from=builder /app/node_modules ./node_modules

# Writable dirs for uploads and image extraction results
RUN mkdir -p /tmp/qimport-uploads /tmp/qimport-results \
 && chown -R node:node /tmp/qimport-uploads /tmp/qimport-results /app

USER node

ENV IMPORTER_PORT=3003 \
    UPLOAD_DIR=/tmp/qimport-uploads \
    RESULTS_DIR=/tmp/qimport-results

EXPOSE 3003

HEALTHCHECK --interval=20s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://localhost:3003/health').then(r=>r.ok?process.exit(0):process.exit(1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
