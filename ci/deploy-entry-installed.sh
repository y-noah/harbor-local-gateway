#!/usr/bin/env bash
set -euo pipefail
[[ "${HARBOR_ENTRY_INSTALLED_RELEASE:-}" == '1' ]]
: "${DEPLOY_HOST:?DEPLOY_HOST is required}"
: "${ENTRY_INSTALLED_IMAGE:?ENTRY_INSTALLED_IMAGE must be the approved installed business tag}"
: "${HARBOR_REGISTRY_HOST:?HARBOR_REGISTRY_HOST is required}"
: "${HARBOR_PROJECT:?HARBOR_PROJECT is required}"
: "${CI_PROJECT_NAME:?CI_PROJECT_NAME is required}"
[[ "$DEPLOY_HOST" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]]
[[ "$ENTRY_INSTALLED_IMAGE" =~ ^[a-zA-Z0-9./:_-]+:[a-f0-9]{40}$ ]]
[[ "${ENTRY_INSTALLED_IMAGE%:*}" == "$HARBOR_REGISTRY_HOST/$HARBOR_PROJECT/$CI_PROJECT_NAME" ]]
# The fixed root endpoint independently requires installed mode, image proof,
# activation, source fencing, and entry control. Only this JSON line is sent.
# Older installed wrappers fail immediately if the supervisor has the lock.
# Permit only the exact pre-receipt refusal. Any other output (including a
# progress marker), transport error or newer wrapper timeout is final.
umask 077
capture=$(mktemp)
trap 'rm -f "$capture"' EXIT
legacy_busy='{"code": "deployment_failed", "event": "harbor_deployment_failure", "exceptionType": "BlockingIOError", "phase": "request"}'
deadline=$((SECONDS+10))
for attempt in 1 2 3; do
  if ssh -T -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 \
    -o StrictHostKeyChecking=yes -i ~/.ssh/harbor_deploy "harbor_deploy@$DEPLOY_HOST" \
    <<<"{\"action\":\"deploy-entry-postgres\",\"image\":\"$ENTRY_INSTALLED_IMAGE\"}" 2>&1 | tee "$capture"; then
    exit 0
  else
    statuses=("${PIPESTATUS[@]}")
  fi
  ((statuses[1]==0)) || exit "${statuses[1]}"
  if ((statuses[0]!=1)) || ! cmp -s "$capture" - <<<"$legacy_busy"; then
    exit "${statuses[0]}"
  fi
  if ((attempt==3 || SECONDS+1>=deadline)); then
    echo '{"event":"harbor_deployment_failure","phase":"request","code":"deployment_lock_busy"}' >&2
    exit 1
  fi
  echo '{"event":"harbor_deployment_lock_wait","phase":"request"}' >&2
  sleep 1
done
