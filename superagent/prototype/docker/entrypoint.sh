#!/bin/sh
# DEPRECATED: superseded by harness/compose.superagent.yaml (image built from harness/Dockerfile.superagent). Kept for reference and for existing deployments; do not extend.
set -eu

PROFILE="${DSH_SUPERAGENT_PROFILE:-superagent-gitlab-test}"
PROFILE_DIR="${DSH_HOME:-/root/.dsh}/profiles/$PROFILE"
mkdir -p "$PROFILE_DIR"

if [ ! -f "$PROFILE_DIR/package.json" ]; then
  dsh "$PROFILE" --from-default-profile web --dump-config >/dev/null
fi
if [ ! -e "$PROFILE_DIR/node_modules/dsh-superagent" ]; then
  dsh plugin --profile "$PROFILE" add 'link:/app'
fi
cp /app/cordis.patch.yml "$PROFILE_DIR/cordis.patch.yml"

# The deployment check requires a signed-in GitHub account with push access to a repository, even for a GitLab-only deployment
# (src/deployment.ts, resolveDeployment). Without GITHUB_TOKEN this container still starts, but the orchestrator stays paused at
# `repositoryUnset` and processes nothing: say so here instead of looking like a healthy start.
if [ -n "${GITHUB_TOKEN:-}" ]; then
  mkdir -p /root/.config/gh-agent
  printf '%s\n' "$GITHUB_TOKEN" | env -u GITHUB_TOKEN -u GH_TOKEN GH_CONFIG_DIR=/root/.config/gh-agent gh auth login --with-token
  cat > /usr/local/bin/gh-agent <<'SH'
#!/bin/sh
export GH_CONFIG_DIR=/root/.config/gh-agent
exec gh "$@"
SH
else
  echo "WARNING: GITHUB_TOKEN is unset. The orchestrator will wait for setup and process nothing until a GitHub account with push access to a repository is configured." >&2
  cat > /usr/local/bin/gh-agent <<'SH'
#!/bin/sh
echo "gh-agent is unavailable: this deployment has no GitHub token" >&2
exit 1
SH
fi
chmod 0755 /usr/local/bin/gh-agent

umask 077
mkdir -p /root/.dsh/state/superagent-gitlab-test

dsh --profile "$PROFILE" --patch /app/docker/profile.patch.yml --no-open >>/var/log/dsh-superagent.log 2>&1 &
PID=$!
cleanup() { kill -TERM "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; }
trap cleanup INT TERM EXIT

SUPERAGENT_URL="http://127.0.0.1:3082" node /app/docker/configure.mjs
wait "$PID"
