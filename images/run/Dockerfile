# The image behind `run_sheet`, `run_doc`, `run_python` and a workflow's throwaway code step: the standard Agentry
# sandbox image (Node, Python with pandas) plus one file, headless Univer and the runner bundled together.
#   docker build -t agentry/run:1 images/run
FROM node:24-bookworm-slim AS builder
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps
COPY src ./src
RUN npm run build

FROM ghcr.io/fakhrulfaiz/agentry-sandbox:1
COPY --from=builder --chmod=755 /build/dist/run.mjs /opt/agentry-run/run.mjs
