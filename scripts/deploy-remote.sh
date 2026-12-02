#!/usr/bin/env bash
# Runs ON THE SERVER (EC2). Called by .github/workflows/deploy.yml after the new build has been copied over,
# or by hand:
#     bash scripts/deploy-remote.sh deploy     # install deps, restart the bot, check it is healthy
#     bash scripts/deploy-remote.sh rollback   # put the previous build (dist.prev) back and restart
#
# Settings (all optional — the defaults match the current server):
#     APP_DIR            project folder on the server              (default: current directory)
#     PM2_NAME           pm2 app name                              (default: devops-taskbot)
#     NODE_APP_VERSION   Node the bot runs on (nvm version)        (default: 22.23.2)
#     NODE_PM2_VERSION   Node whose global install provides pm2    (default: 24.16.0)
set -euo pipefail

ACTION="${1:-deploy}"
APP_DIR="${APP_DIR:-$PWD}"
PM2_NAME="${PM2_NAME:-devops-taskbot}"
NODE_APP_VERSION="${NODE_APP_VERSION:-22.23.2}"
NODE_PM2_VERSION="${NODE_PM2_VERSION:-24.16.0}"
NVM_DIR="${NVM_DIR:-$HOME/.nvm}"

bin_of() { echo "$NVM_DIR/versions/node/v$1/bin"; }
APP_BIN="$(bin_of "$NODE_APP_VERSION")"

if [ ! -x "$APP_BIN/node" ]; then
  echo "✗ Node $NODE_APP_VERSION is not installed under $NVM_DIR (run: nvm install $NODE_APP_VERSION)"
  exit 1
fi

PM2_PATH="$(bin_of "$NODE_PM2_VERSION")/pm2"
[ -x "$PM2_PATH" ] || PM2_PATH="$(command -v pm2 || true)"
if [ -z "$PM2_PATH" ]; then
  echo "✗ pm2 not found (looked in Node $NODE_PM2_VERSION and on PATH)"
  exit 1
fi
# pm2's own script starts with "#!/usr/bin/env node", so put the node that sits next to it first on PATH.
pm2() { PATH="$(dirname "$PM2_PATH"):$PATH" "$PM2_PATH" "$@"; }

# Prints "<status> <restart-count>" for the bot, or "missing 0".
bot_state() {
  pm2 jlist 2>/dev/null | "$APP_BIN/node" -e '
    let s = "";
    process.stdin.on("data", d => (s += d)).on("end", () => {
      try {
        const list = JSON.parse(s.slice(s.indexOf("[")));
        const p = list.find(x => x.name === process.argv[1]);
        console.log(p ? `${p.pm2_env.status} ${p.pm2_env.restart_time}` : "missing 0");
      } catch { console.log("missing 0"); }
    });' "$PM2_NAME"
}

restart_bot() {
  if pm2 describe "$PM2_NAME" >/dev/null 2>&1; then
    pm2 restart "$PM2_NAME" --update-env >/dev/null
  else
    pm2 start dist/index.js --name "$PM2_NAME" --interpreter "$APP_BIN/node" >/dev/null
  fi
  pm2 save >/dev/null
}

# Healthy = "online" and NOT crash-looping (the restart counter must not move while we watch).
check_healthy() {
  local s1 r1 s2 r2
  sleep "${HEALTH_WAIT_1:-4}"
  read -r s1 r1 <<<"$(bot_state)"
  sleep "${HEALTH_WAIT_2:-12}"
  read -r s2 r2 <<<"$(bot_state)"
  echo "→ status after start: $s1 (restarts $r1); a few seconds later: $s2 (restarts $r2)"
  [ "$s2" = "online" ] && [ "$r1" = "$r2" ]
}

cd "$APP_DIR"
export PATH="$APP_BIN:$PATH"

case "$ACTION" in
  deploy)
    echo "→ $(node -v) in $APP_DIR — installing dependencies (compiles better-sqlite3 if needed)"
    npm ci --no-audit --no-fund
    if [ ! -f dist/index.js ]; then
      echo "✗ dist/index.js is missing — the build was not copied to the server"
      exit 1
    fi
    echo "→ restarting $PM2_NAME"
    restart_bot
    if check_healthy; then
      echo "✓ deployed — $PM2_NAME is online"
    else
      echo "✗ $PM2_NAME is not healthy after the restart. Last log lines:"
      pm2 logs "$PM2_NAME" --lines 40 --nostream || true
      exit 1
    fi
    ;;

  rollback)
    if [ ! -d dist.prev ]; then
      echo "✗ no previous build (dist.prev) to restore"
      exit 1
    fi
    rm -rf dist.failed
    [ -d dist ] && mv dist dist.failed
    mv dist.prev dist
    echo "→ restored the previous build — restarting $PM2_NAME"
    restart_bot
    if check_healthy; then
      echo "✓ rolled back — $PM2_NAME is online on the previous build (the failed one is in dist.failed/)"
    else
      echo "✗ still not healthy after rolling back — check: pm2 logs $PM2_NAME"
      exit 1
    fi
    ;;

  *)
    echo "usage: bash scripts/deploy-remote.sh [deploy|rollback]"
    exit 2
    ;;
esac
