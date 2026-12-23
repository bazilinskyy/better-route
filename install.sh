#!/bin/bash
# Installs better-route as a per-user launchd service on this Mac, so it runs in the background and restarts
# after a crash or a login. better-route is a small Node.js server on 127.0.0.1 (port in "config", default
# in default.config); its pages and API are under /routes/.
#
# What the script does, in order:
#   1. Works out the repo folder from its own location.
#   2. Finds node: $HOME/micromamba/envs/contrail/bin/node if it exists, else node on the PATH. Stops if there is
#      none or if it is older than version 18.
#   3. Runs "npm install --omit=dev" in the repo when node_modules/express is missing (with the npm next to that node).
#   4. Creates "config" (untracked, for your own settings) as a copy of default.config, only if it does not exist yet.
#   5. Writes ~/Library/LaunchAgents/nl.tue.better-route.plist from nl.tue.better-route.plist in the repo, with the
#      repo folder, the node path and the home folder filled in. The log goes to ~/Library/Logs/better-route.log.
#   6. Loads the agent: "launchctl bootout" first (ignored if it was not loaded), then "launchctl bootstrap" for the
#      user's GUI session. The agent starts now and at every login, and launchd restarts it if it exits.
#   7. Waits up to 20 seconds for http://127.0.0.1:<port>/routes/api/health to answer, then prints the address,
#      or the last 20 lines of the log and exits with status 1.
#   8. Prints how to make it reachable from elsewhere, with a password. It does not do it.
#
# Usage:
#   ./install.sh               install or update (safe to run again)
#   ./install.sh --uninstall   stop the agent and remove its plist from ~/Library/LaunchAgents
#
# How to undo: run ./install.sh --uninstall. That leaves the repo, "config" and the data folder alone; delete
# ~/Library/Logs/better-route.log yourself if you no longer want the log. To remove the repo's own files, delete
# the folder by hand.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
LABEL=nl.tue.better-route
AGENTS="$HOME/Library/LaunchAgents"
PLIST="$AGENTS/$LABEL.plist"
LOG="$HOME/Library/Logs/better-route.log"
TARGET="gui/$(id -u)/$LABEL"

if [ "${1:-}" = "--uninstall" ]; then
  launchctl bootout "$TARGET" 2>/dev/null || true
  rm -f "$PLIST"
  echo "better-route agent stopped and removed: $PLIST"
  echo "The repo, config and data were left alone."
  exit 0
fi
if [ $# -gt 0 ]; then
  echo "Unknown option: $1 (use no option, or --uninstall)" >&2
  exit 1
fi

# 2. node
NODE="$HOME/micromamba/envs/contrail/bin/node"
if [ ! -x "$NODE" ]; then
  NODE="$(command -v node || true)"
fi
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  echo "No node found: neither $HOME/micromamba/envs/contrail/bin/node nor node on the PATH." >&2
  echo "Install Node.js 18 or newer, then run this again." >&2
  exit 1
fi
NODE_VER="$("$NODE" -p 'process.versions.node')"
if [ "${NODE_VER%%.*}" -lt 18 ]; then
  echo "node $NODE_VER at $NODE is too old: better-route needs version 18 or newer." >&2
  exit 1
fi
echo "Using node $NODE_VER at $NODE"

# 3. dependencies
if [ ! -d "$ROOT/node_modules/express" ]; then
  echo "Installing dependencies (npm install --omit=dev) in $ROOT ..."
  (cd "$ROOT" && PATH="$(dirname "$NODE"):$PATH" "$(dirname "$NODE")/npm" install --omit=dev)
fi

# 4. untracked config
if [ ! -f "$ROOT/config" ]; then
  cp "$ROOT/default.config" "$ROOT/config"
  echo "Created $ROOT/config from default.config"
fi

# The port: "port" from config, else from default.config.
PORT="$("$NODE" -e '
  const fs = require("fs");
  const read = f => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return {}; } };
  const cfg = { ...read(process.argv[1]), ...read(process.argv[2]) };
  process.stdout.write(String(cfg.port || ""));
' "$ROOT/default.config" "$ROOT/config")"
if [ -z "$PORT" ]; then
  echo "No \"port\" found in $ROOT/config or default.config." >&2
  exit 1
fi

# 5. the plist, from the template in the repo
mkdir -p "$AGENTS" "$HOME/Library/Logs"
sed -e "s#__REPO__#$ROOT#g" -e "s#__NODE__#$NODE#g" -e "s#__HOME__#$HOME#g" \
  "$ROOT/nl.tue.better-route.plist" > "$PLIST"
plutil -lint "$PLIST" >/dev/null

# 6. load it: bootout (if already loaded), then bootstrap into the user's GUI session
launchctl bootout "$TARGET" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

# 7. wait for the health check
URL="http://127.0.0.1:$PORT/routes/api/health"
ok=""
for _ in $(seq 1 20); do
  if curl -fsS "$URL" >/dev/null 2>&1; then
    ok=1
    break
  fi
  sleep 1
done
if [ -z "$ok" ]; then
  echo "better-route did not answer at $URL within 20 seconds." >&2
  echo "Last 20 lines of $LOG:" >&2
  { tail -n 20 "$LOG" 2>/dev/null || echo "(no log yet)"; } >&2
  exit 1
fi

echo "better-route is running on http://127.0.0.1:$PORT/routes/"

# 8. what to do by hand to reach it from elsewhere
cat <<EOF

It answers only on this Mac. To open it from elsewhere, do these steps yourself (README, "From anywhere"):
  1. Put  {"password": "..."}  in the file $ROOT/secret and run: chmod 600 $ROOT/secret
  2. In $ROOT/config set "host" to "0.0.0.0" and add your tunnel's host name to "hosts".
  3. Restart it: launchctl kickstart -k $TARGET
  4. Point an HTTPS tunnel or reverse proxy at http://<this Mac's network address>:$PORT, not at 127.0.0.1.
  5. Open it from another machine and check that it asks for the password.
EOF
