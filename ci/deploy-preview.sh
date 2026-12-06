#!/usr/bin/env bash
set -euo pipefail
: "${PREVIEW_DEPLOY_HOST:?PREVIEW_DEPLOY_HOST is required}"
: "${PREVIEW_DEPLOY_IMAGE:?PREVIEW_DEPLOY_IMAGE is required}"
# Same-host Preview needs its own declared endpoint before we open SSH.
: "${SERVICE_ORIGIN:?SERVICE_ORIGIN is required}"
[[ "$SERVICE_ORIGIN" =~ ^https?://([a-zA-Z0-9.-]+)(:([0-9]{1,5}))?/?$ ]]
production_host="${BASH_REMATCH[1],,}"
production_port="${BASH_REMATCH[3]}"
preview_host="${PREVIEW_DEPLOY_HOST,,}"
[[ "$preview_host" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]]
if [[ -n "${PREVIEW_DEPLOY_ORIGIN:-}" ]]; then
  [[ "$PREVIEW_DEPLOY_ORIGIN" =~ ^http://([a-zA-Z0-9.-]+):18094/?$ ]] || {
    printf '%s\n' 'Preview origin must use HTTP port 18094' >&2
    exit 1
  }
  preview_origin_host="${BASH_REMATCH[1],,}"
  [[ "${preview_origin_host%.}" == "$preview_host" ]] || {
    printf '%s\n' 'Preview origin does not match the SSH target' >&2
    exit 1
  }
fi
if [[ "${production_host%.}" == "$preview_host" ]]; then
  if [[ -z "${PREVIEW_DEPLOY_ORIGIN:-}" || "$production_port" == 18094 || "$production_port" == 18095 ]]; then
    printf '%s\n' 'Preview on the production host requires a separate Preview origin and free service ports' >&2
    exit 1
  fi
fi
[[ "$PREVIEW_DEPLOY_IMAGE" =~ ^[a-zA-Z0-9./:_-]+:[a-f0-9]{40}$ ]]
if [[ "${CI:-}" == true ]]; then
  [[ -n "${CI_COMMIT_BRANCH:-}" && -n "${CI_DEFAULT_BRANCH:-}" && "$CI_COMMIT_BRANCH" != "$CI_DEFAULT_BRANCH" ]]
  [[ "${CI_COMMIT_SHA:-}" =~ ^[a-f0-9]{40}$ && "${PREVIEW_DEPLOY_IMAGE##*:}" == "$CI_COMMIT_SHA" ]]
fi
printf '{"action":"deploy","image":"%s"}\n' "$PREVIEW_DEPLOY_IMAGE" |
  ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 \
    -o StrictHostKeyChecking=yes -i ~/.ssh/harbor_preview_deploy "harbor_preview_deploy@$PREVIEW_DEPLOY_HOST"
