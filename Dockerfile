ARG HARBOR_GEMINI_CLI_SOURCE=gemini_official
FROM public.ecr.aws/docker/library/node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS gemini_official
COPY ci/install-gemini-cli.mjs /tmp/harbor-gemini-install.mjs
RUN node /tmp/harbor-gemini-install.mjs

FROM ${HARBOR_GEMINI_CLI_SOURCE} AS gemini_dependency

FROM public.ecr.aws/docker/library/node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20
LABEL com.harbor.data-contract="session-metadata-only-v1"
LABEL com.harbor.storage.postgres="postgres-conversation-v2" com.harbor.postgres-preflight="v1" com.harbor.extra-usage-dispatch="v1"
ARG CODEX_VERSION=0.160.1
ARG QODER_VERSION=1.1.81
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG HARBOR_BUILD_DEBIAN_MIRROR_ORIGIN
COPY ci/install-debian-test-dependencies.mjs /tmp/harbor-build-dependencies.mjs
RUN HARBOR_TEST_DEBIAN_MIRROR_ORIGIN="${HARBOR_BUILD_DEBIAN_MIRROR_ORIGIN}" node /tmp/harbor-build-dependencies.mjs openssl && rm -rf /var/lib/apt/lists/* /tmp/harbor-build-dependencies.mjs
RUN npm install --global @openai/codex@${CODEX_VERSION} --registry=${NPM_REGISTRY} --fetch-timeout=60000 --fetch-retries=1 --loglevel=info && npm cache clean --force
# Text-only Qoder uses the official JS fallback; do not download native helpers in postinstall.
RUN npm install --global @qoder-ai/qodercli@${QODER_VERSION} --ignore-scripts --registry=${NPM_REGISTRY} --fetch-timeout=60000 --fetch-retries=1 --loglevel=info && npm cache clean --force
COPY ci/install-gemini-cli.mjs /tmp/harbor-gemini-install.mjs
COPY --from=gemini_dependency /opt/harbor-gemini/agy /opt/harbor-gemini/agy
RUN node /tmp/harbor-gemini-install.mjs --verify-installed /opt/harbor-gemini/agy && rm /tmp/harbor-gemini-install.mjs
ENV HARBOR_GEMINI_CLI=/opt/harbor-gemini/agy
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --registry=${NPM_REGISTRY}
COPY *.mjs ./
COPY third-party/codex-models/ third-party/codex-models/
COPY storage-receiver-candidate-signal.py ./
COPY migrations/ migrations/
COPY public/ public/
COPY clients/image-mcp.mjs clients/image-mcp.mjs
COPY clients/harbor-setup/ clients/harbor-setup/
COPY ci/postgres-*.mjs ci/postgres-deploy.py ci/deploy-wrapper.py ci/harbor-material-storage.py ci/postgres-usage-cascade.py ci/postgres-department-release.py ci/
COPY tools/capacity/*.mjs tools/capacity/*.py tools/capacity/*.c ci/storage-operator-tools/
COPY tests/codex-client-fixture.mjs ci/postgres-client-fixture.mjs
COPY tests/device-fixture.mjs ci/postgres-device-fixture.mjs
COPY clients/harbor.example.toml clients/harbor.example.toml
ARG HARBOR_IMAGE_REVISION=0000000000000000000000000000000000000000
RUN HARBOR_IMAGE_REVISION=${HARBOR_IMAGE_REVISION} node ci/postgres-image-manifest.mjs --create
LABEL org.opencontainers.image.revision="${HARBOR_IMAGE_REVISION}"
ENV HARBOR_DATA_DIR=/app/data HARBOR_RUNTIME_DIR=/app/runtime
USER node
EXPOSE 43127
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.HARBOR_PORT||43127)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
