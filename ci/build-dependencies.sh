#!/bin/sh
set -eu
fail() { printf '%s\n' 'harbor_ci_dependencies_invalid' >&2; exit 1; }
number() { case "$1" in ''|0|*[!0-9]*) fail;; esac; }
word() { case "$1" in ''|*[!a-z0-9._-]*) fail;; esac; }
digest() { case "$1" in sha256:*) value=${1#sha256:};; *) fail;; esac; test "${#value}" = 64 || fail; case "$value" in *[!a-f0-9]*) fail;; esac; }
test "${HARBOR_CI_DEPENDENCIES_ONLY-}" = 1 || fail
test "${HARBOR_CI_DEPENDENCIES_ACTION-build}" = build || fail
test "${HARBOR_ENTRY_INSTALLED_RELEASE-}" != 1 || fail
number "$CI_PROJECT_ID"; number "$CI_PIPELINE_ID"; number "$CI_JOB_ID"
word "$HARBOR_PROJECT"; word "$CI_PROJECT_NAME"
case "$HARBOR_REGISTRY_HOST" in ''|*[!a-z0-9.:-]*) fail;; esac
case "$CI_COMMIT_SHA" in ''|*[!a-f0-9]*) fail;; esac
test "${#CI_COMMIT_SHA}" = 40 || fail
test -d "$CI_PROJECT_DIR" && test ! -L "$CI_PROJECT_DIR" || fail
cd "$CI_PROJECT_DIR"
for name in dependencies.Dockerfile dependencies-manifest.mjs install-debian-test-dependencies.mjs; do
  test -f "ci/$name" && test ! -L "ci/$name" || fail
done
repository="$HARBOR_REGISTRY_HOST/$HARBOR_PROJECT/$CI_PROJECT_NAME-ci-dependencies"
output=".ci-dependencies/$CI_PIPELINE_ID-$CI_JOB_ID"
test ! -e "$output" || fail
mkdir -p "$output"
# Include only the three build inputs: no application, fixtures or credentials.
mkdir "$output/context" "$output/context/ci"
for name in dependencies.Dockerfile dependencies-manifest.mjs install-debian-test-dependencies.mjs; do
  cp "ci/$name" "$output/context/ci/$name"
done
sha256sum "$output/context/ci/"* > "$output/input-sha256.txt"
raw="$CI_PROJECT_DIR/$output/digest.raw"
GODEBUG="${GODEBUG:+$GODEBUG,}http2client=0" /kaniko/executor --context "$CI_PROJECT_DIR/$output/context" --dockerfile "$CI_PROJECT_DIR/$output/context/ci/dependencies.Dockerfile" --build-arg "HARBOR_BUILD_DEBIAN_MIRROR_ORIGIN=${HARBOR_TEST_DEBIAN_MIRROR_ORIGIN-}" --destination "$repository:build-$CI_PIPELINE_ID-$CI_JOB_ID" --digest-file "$raw" --cache=true --cache-repo "$repository-build-cache" --cache-run-layers=true --cache-copy-layers=true --reproducible --insecure --insecure-pull --skip-tls-verify
result=$(cat "$raw"); digest "$result"
printf 'schema=1\nproject=%s\npipeline=%s\nproducer=%s\ncommit=%s\nrepository=%s\ndigest=%s\nversions=/opt/harbor-ci/dependencies.json\n' "$CI_PROJECT_ID" "$CI_PIPELINE_ID" "$CI_JOB_ID" "$CI_COMMIT_SHA" "$repository" "$result" > "$output/build.manifest"
printf 'Built CI-only dependency image: %s@%s\n' "$repository" "$result"
rm "$raw"
