#!/usr/bin/env bash
set -euo pipefail
: "${DEPLOY_HOST:?DEPLOY_HOST is required}"
: "${GATEWAY_IMAGE:?GATEWAY_IMAGE is required}"
: "${GATEWAY_IMAGE_ARCHIVE:?GATEWAY_IMAGE_ARCHIVE is required}"
[[ "$GATEWAY_IMAGE" =~ ^[a-zA-Z0-9./:_-]+$ ]]
[[ -f "$GATEWAY_IMAGE_ARCHIVE" ]]
# Storage engine, PostgreSQL secrets and mounts are selected only by the root-owned server configuration.
# The request remains action/image; the forced command validates the immutable service image before loading it.
{
  printf '{"action":"deploy","image":"%s"}\n' "$GATEWAY_IMAGE"
  gzip -c "$GATEWAY_IMAGE_ARCHIVE"
} | ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 \
    -o StrictHostKeyChecking=yes -i ~/.ssh/harbor_deploy "harbor_deploy@$DEPLOY_HOST"
