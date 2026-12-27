# Agentry API: DeepSeek Harness at the pinned tag (dsh.pin) with this plugin, in one image.
# Build: docker build --build-arg DSH_TAG=$(cat dsh.pin) -t agentry-api .
# Run:   see docker/README.md (Postgres, keys, the data volume).
# No configuration is baked in: keys, the database URL and the model credentials come from the
# environment when the container starts.

ARG DSH_TAG=dsh-v0.3.0-rc.4
ARG SANDBOX_REF=main

FROM node:24.19.0-bookworm AS build
ARG DSH_TAG
ARG SANDBOX_REF
# The exact commit (CI passes it) so the cached clone layer below is rebuilt when the sandbox moves.
ARG SANDBOX_SHA
RUN npm install -g pnpm@11.28.5
WORKDIR /opt

# DeepSeek Harness, built once (about 5 minutes; cached while the tag stays the same).
RUN git clone --depth 1 --branch "$DSH_TAG" https://github.com/deepseek-ai/deepseek-harness.git dsh
RUN cd dsh && pnpm install --frozen-lockfile && pnpm run build:artifacts
# The Office runtime (pinned Python, Node and pnpm with python-docx, openpyxl, ...) and the Office
# skills, for `skill-office` and `workspace-dependencies` (AGENTRY_OFFICE_RUNTIME below).
RUN cd dsh && pnpm run prepare:primary-runtime --target linux-x64 --output /opt/office-runtime --cache /tmp/runtime-cache \
 && rm -rf /tmp/runtime-cache

# The Agentry Sandbox client, a sibling the plugin links (`link:../agentry-sandbox`) and bundles.
RUN git clone https://github.com/fakhrulfaiz/agentry-sandbox.git agentry-sandbox \
 && cd agentry-sandbox && git checkout "${SANDBOX_SHA:-$SANDBOX_REF}" && pnpm install --frozen-lockfile

# This plugin.
COPY . /opt/dsh-agents-api
RUN cd dsh-agents-api && pnpm install --frozen-lockfile && DSH_ROOT=/opt/dsh pnpm build

# The plugin as its published form (package.json "files"), for the runtime stage.
RUN cd dsh-agents-api && npm pack --pack-destination /opt >/dev/null && mv /opt/agentry-api-*.tgz /opt/agentry-api.tgz
# The Chat SDK channel packages at the versions package.json pins. They are optional peers (a host
# without channels needs none), so npm skips them; the image must carry them for Settings > Channels.
RUN cd dsh-agents-api && node -p "Object.entries(require('./package.json').peerDependencies).filter(([n]) => n === 'chat' || n.startsWith('@chat-adapter/')).map(([n, v]) => n + '@' + v).join(' ')" > /opt/channel-packages

# The plugin that lets Claude Code answer a chat itself (`@agentry/brains`), when it is given:
#   (cd ../agentry-brains && pnpm build && npm pack --pack-destination dist)
#   docker build --build-context brains=../agentry-brains/dist ...
# Without it the image is the same but for that. Claude Code is never in the image: an admin installs it from Agentry.
FROM scratch AS brains

FROM node:24.19.0-bookworm-slim
ARG DSH_TAG
# bubblewrap makes the locked room in which Claude Code answers a chat without a sandbox (docker/README.md).
RUN apt-get update \
 && apt-get install -y --no-install-recommends bubblewrap ca-certificates git tini procps \
 && rm -rf /var/lib/apt/lists/*
# DeepSeek Harness as published on npm at the pinned version (dsh-v0.3.0-rc.4 -> 0.3.0-rc.4): the
# built packages only, without the source tree, its dev dependencies and the build toolchain.
RUN npm install -g "@deepseek-ai/dsh@${DSH_TAG#dsh-v}" --no-fund --no-audit && npm cache clean --force
# The sandbox runtime (`@agentry/api/sandbox-runtime`) drives DSH's SSH-family providers. They are
# separate packages `@deepseek-ai/dsh` does not depend on, so npm leaves them out; unpack them at the
# same version into DSH's own node_modules (their cordis, fs, subprocess and sandbox peers are DSH's
# copies there; `npm install --no-save` would prune DSH's tree, so pack and extract). Keep this list
# equal to the imports of src/sandbox (tests/dockerfile-sandbox-packages.spec.ts checks it).
RUN set -eu; dsh=/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai; v="${DSH_TAG#dsh-v}"; cd /tmp; \
 for p in dsh-ssh dsh-fs-ssh dsh-subprocess-ssh dsh-sandbox-ssh; do \
   npm pack --silent "@deepseek-ai/$p@$v" >/dev/null; mkdir -p "$dsh/$p"; tar xzf "deepseek-ai-$p-$v.tgz" -C "$dsh/$p" --strip-components=1; rm "deepseek-ai-$p-$v.tgz"; \
 done; npm cache clean --force
# The plugin with its own runtime dependencies; its @deepseek-ai peers are the host's (above).
COPY --from=build /opt/agentry-api.tgz /tmp/agentry-api.tgz
COPY --from=build /opt/channel-packages /tmp/channel-packages
RUN mkdir -p /opt/agentry-plugin && cd /opt/agentry-plugin \
 && npm install --omit=dev --legacy-peer-deps --no-fund --no-audit /tmp/agentry-api.tgz $(cat /tmp/channel-packages) \
 && rm /tmp/agentry-api.tgz /tmp/channel-packages && npm cache clean --force
# The plugin's files import `@deepseek-ai/*` as peers, and Node resolves them from the plugin's own
# node_modules: point that at DSH's tree so there is one copy of cordis and the providers.
RUN ln -s /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai /opt/agentry-plugin/node_modules/@deepseek-ai
COPY --from=brains / /tmp/brains/
RUN set -eu; for f in /tmp/brains/agentry-brains-*.tgz; do [ -f "$f" ] || continue; \
   to=/opt/agentry-plugin/node_modules/@agentry/brains; mkdir -p "$to"; tar xzf "$f" -C "$to" --strip-components=1; \
 done; rm -rf /tmp/brains
COPY --from=build --chown=node:node /opt/office-runtime /opt/office-runtime
COPY --chown=node:node docker/profile /opt/agentry/profile
COPY --chown=node:node docker/entrypoint.sh /opt/agentry/entrypoint.sh
RUN mkdir -p /data && chown node:node /data
USER node
ENV HOME=/home/node DSH_HOME=/data/dsh AGENTRY_WORKSPACES=/data/workspaces AGENTRY_UPLOADS_DIR=/data/uploads \
    AGENTRY_OFFICE_RUNTIME=/opt/office-runtime/primary-runtime \
    PORT=3080 DSH_TELEMETRY_DISABLED=1 NODE_ENV=production
VOLUME /data
EXPOSE 3080
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
  CMD node -e "fetch('http://'+require('os').hostname()+':'+(process.env.PORT||3080)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/agentry/entrypoint.sh"]
