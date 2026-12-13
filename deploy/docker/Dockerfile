# syntax=docker/dockerfile:1.7
# =============================================================================
# Redstart Nest: the headless server as a container image.
#
#   docker build -f deploy/docker/Dockerfile -t redstart-nest:cpu .
#   docker build -f deploy/docker/Dockerfile --build-arg VARIANT=cuda -t redstart-nest:cuda .
#
# Built from the repository root. One Dockerfile, two variants:
#   cpu   upstream llama.cpp's CPU build (works anywhere, slowly)
#   cuda  upstream llama.cpp's CUDA 12.8 build + its cudart/cuBLAS libraries.
#         CUDA 12.8 rather than 13.x: it runs on older drivers, and a
#         self-hoster's driver is whatever their distro shipped. The NVIDIA
#         Container Toolkit injects libcuda and nvidia-smi at run time, so the
#         base stays plain Ubuntu, not nvidia/cuda.
#
# The layout under /opt/redstart is the desktop installers' resources/ layout
# (scripts/stage-shell-bundle.mjs), so the daemon runs as a packaged build
# with --resources and resolves llama-server, Caddy, the chat UI and the admin
# bundle exactly as it does on Windows and macOS:
#
#   /opt/redstart/app/{bin,daemon,dist,node_modules}   nestd, daemon, admin UI
#   /opt/redstart/app/product-docs, /opt/redstart/docs/configuration.md
#                                                       what redstart_info reads
#   /opt/redstart/shared                                shared modules
#   /opt/redstart/chat-ui                               the chat UI
#   /opt/redstart/bin/{llama-server,*.so*,caddy}        binaries
#
# State is one volume, /data (nestd --dir /data -> /data/config + /data/data).
# See deploy/docker/README.md and docs/notes/linux-docker-plan.md.
# =============================================================================

ARG VARIANT=cpu
# Must match LLAMA_TAG in .github/workflows/release.yml (test-packaging checks).
ARG LLAMA_TAG=b13002
ARG NODE_VERSION=26.13.0
ARG UV_VERSION=0.13.12

# -----------------------------------------------------------------------------
# Build: the chat UI, the admin UI, production dependencies, Caddy.
# -----------------------------------------------------------------------------
FROM node:${NODE_VERSION} AS build
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    npm_config_audit=false \
    npm_config_fund=false
WORKDIR /src

# Lockfiles first, so a source-only change reuses the dependency layers.
COPY chat-ui/package.json chat-ui/package-lock.json chat-ui/
RUN cd chat-ui && npm ci --ignore-scripts
COPY redstart-nest/package.json redstart-nest/package-lock.json redstart-nest/
RUN cd redstart-nest && npm ci

COPY . .
RUN cd chat-ui && npx svelte-kit sync && npm run build
RUN cd redstart-nest && npx vite build && npm run license:gen && node scripts/fetch-caddy.mjs

# Assemble /out in the resources/ layout. app/node_modules is production-only,
# installed fresh rather than copied, as stage-shell-bundle.mjs does.
RUN set -eux; \
    mkdir -p /out/app /out/bin /out/licenses /out/docs; \
    cp -r redstart-nest/bin redstart-nest/daemon redstart-nest/dist redstart-nest/product-docs redstart-nest/package.json redstart-nest/package-lock.json /out/app/; \
    cp docs/configuration.md /out/docs/configuration.md; \
    cd /out/app && npm ci --omit=dev --ignore-scripts; cd /src; \
    cp -r shared /out/shared; \
    cp -r chat-ui/dist /out/chat-ui; \
    cp redstart-nest/deps/caddy/caddy /out/bin/caddy; \
    cp redstart-nest/deps/caddy/caddy-NOTICES.txt /out/licenses/caddy-NOTICES.txt; \
    cp -r redstart-nest/licenses/. /out/licenses/; \
    cp LICENSE /out/LICENSE.txt; \
    cp THIRD-PARTY-NOTICES.md TRADEMARKS.md /out/

# -----------------------------------------------------------------------------
# llama.cpp: upstream's prebuilt release for the pinned tag, SHA-256 checked.
# Digests are GitHub's recorded digests for these assets
# (gh api repos/ggml-org/llama.cpp/releases/tags/<tag>).
# -----------------------------------------------------------------------------
FROM ubuntu:24.04 AS llama
ARG VARIANT
ARG LLAMA_TAG
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /dl
RUN set -eux; \
    base="https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_TAG}"; \
    case "${VARIANT}" in \
      cpu) \
        set -- "llama-${LLAMA_TAG}-bin-ubuntu-x64.tar.gz" 8d88cbbc5b1b9aa4071163146145c8099e3fb920c9b95dcb8c2efabc1f3a0bbf ;; \
      cuda) \
        set -- "llama-${LLAMA_TAG}-bin-ubuntu-cuda-12.8-x64.tar.gz" 12aa55a7011aa37c88c930a0b990caa56f3a9e1748c90a7e6a7df8a15fef2914 \
               "cudart-llama-${LLAMA_TAG}-bin-ubuntu-cuda-12.8-x64.tar.gz" 7de28d03b83699b938857a14202398a1de6ad3ff879ba603896ee85b4a337fe9 ;; \
      *) echo "VARIANT must be cpu or cuda, not '${VARIANT}'" >&2; exit 1 ;; \
    esac; \
    while [ "$#" -gt 0 ]; do \
      curl -fsSL -o "$1" "${base}/$1"; \
      echo "$2  $1" | sha256sum -c -; \
      tar -xzf "$1"; rm "$1"; \
      shift 2; \
    done; \
    mkdir -p /llama/bin /llama/licenses; \
    # llama-server and every shared library, following symlinks: the sonames
    # (libcudart.so.12 -> ...) are links, and copying only regular files loses them.
    find /dl \( -type f -o -type l \) \( -name llama-server -o -name llama-fit-params -o -name '*.so*' \) -exec cp -L {} /llama/bin/ \; ; \
    test -x /llama/bin/llama-server; test -x /llama/bin/llama-fit-params; \
    find /dl -maxdepth 3 -type f -iname 'LICENSE*' -exec cp {} /llama/licenses/llama.cpp-LICENSE \; -quit

# -----------------------------------------------------------------------------
# Pinned toolchains copied in as files: Node 26 (run_python's sandbox needs
# Node 25+, npm for npm-based plugins) and uv (Python/PyPI plugins).
# -----------------------------------------------------------------------------
FROM node:${NODE_VERSION}-slim AS node
FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv

# -----------------------------------------------------------------------------
# Runtime
# -----------------------------------------------------------------------------
# ubuntu:26.04, not 24.04: the image-generation runtime Nest downloads
# (stable-diffusion.cpp's Linux Vulkan build, sd-runtime.mjs) is only published
# built on Ubuntu 26.04 and needs glibc 2.43; on 24.04 it failed with
# "GLIBC_2.43 not found". A container carries its own glibc, so this runs on
# any host. llama.cpp's upstream builds target an older glibc and run here too.
FROM ubuntu:26.04
ARG VARIANT

# libgomp1: llama.cpp's CPU backend (not on a stock Ubuntu, found on the test VM).
# libatomic1: the official Node 26 binary links it (the first image build failed
# without it; a stock Ubuntu Server has it, the container base does not).
# libvulkan1: the image-generation runtime (sd.cpp's Linux build is Vulkan).
# tini: PID 1 that forwards signals and reaps llama-server/plugin children.
# libcap2-bin: setcap below, then removed.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates libgomp1 libatomic1 libvulkan1 tini libcap2-bin \
    && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node --version
COPY --from=uv /uv /uvx /usr/local/bin/

COPY --from=build /out/ /opt/redstart/
COPY --from=llama /llama/bin/ /opt/redstart/bin/
COPY --from=llama /llama/licenses/ /opt/redstart/licenses/

# Caddy, and only Caddy, may bind :443 and :80 as a normal user (plan U2).
# Nest itself never gets the capability: it spawns a user-configurable binary
# and runs third-party plugin code. Note: a compose file that sets
# `security_opt: no-new-privileges` makes the kernel ignore this file
# capability, and HTTPS on :443 then fails.
RUN setcap cap_net_bind_service=+ep /opt/redstart/bin/caddy \
 && apt-get purge -y libcap2-bin && apt-get autoremove -y

# Never root (the systemd unit's rule, for the same reason). A fixed UID so a
# bind-mounted /data can be chowned to it ahead of time: 10001.
RUN groupadd --system --gid 10001 redstart \
 && useradd --system --uid 10001 --gid redstart --home-dir /data/home --no-create-home --shell /usr/sbin/nologin redstart \
 && mkdir -p /data && chown redstart:redstart /data

ENV HOME=/data/home \
    NODE_ENV=production \
    REDSTART_IMAGE_VARIANT=${VARIANT} \
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics

USER redstart
VOLUME ["/data"]
# With host networking (the main compose file) these are informational.
EXPOSE 19080 443 80
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/opt/redstart/app/bin/nestd.mjs", "--dir", "/data", "--resources", "/opt/redstart"]
