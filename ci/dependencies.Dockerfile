FROM public.ecr.aws/docker/library/node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20
LABEL com.harbor.ci-dependencies="v1"
USER root
ARG HARBOR_BUILD_DEBIAN_MIRROR_ORIGIN
COPY ci/install-debian-test-dependencies.mjs ci/dependencies-manifest.mjs ci/dependencies.Dockerfile /opt/harbor-ci/
# Bump this maintenance epoch when refreshing signed Debian security packages.
# Application source and commit metadata do not invalidate this stable layer.
ARG HARBOR_CI_DEPENDENCIES_EPOCH=1
RUN HARBOR_TEST_DEBIAN_MIRROR_ORIGIN="${HARBOR_BUILD_DEBIAN_MIRROR_ORIGIN}" node /opt/harbor-ci/install-debian-test-dependencies.mjs openssl gcc libc6-dev python3 rsync systemd git openssh-client skopeo && rm -rf /var/lib/apt/lists/* && node /opt/harbor-ci/dependencies-manifest.mjs create && node /opt/harbor-ci/dependencies-manifest.mjs verify
WORKDIR /app
