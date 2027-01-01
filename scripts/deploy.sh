#!/usr/bin/env bash
# Deploys the commit that is checked out, without a moment in which the site is down or half built. The workflow
# .github/workflows/deploy.yml runs it after `git pull`, in the folder that pm2 serves. See "Deploys" in AGENTS.md.
# Every step that fails ends the deploy, and the workers of the version before go on.
set -euo pipefail

cd "$(dirname "$0")/.."
APP=acode.app

step() { printf '\n==> %s\n' "$1"; }

# A build that is never served, because a later step failed, is removed again.
build=""
discard() {
  case "$build" in */public-builds/*) ;; *) return 0 ;; esac
  # Never the one that is served, whatever failed after the switch.
  if [ public -ef "$build" ]; then return 0; fi
  rm -rf "$build"
}
trap discard EXIT

# One at a time, also when someone runs it by hand while the workflow does. The workflow takes this lock itself,
# before it changes the checkout, and passes it on as file 9 with --locked.
if [ "${1:-}" = --locked ] && [ -e /dev/fd/9 ]; then
  :
elif command -v flock >/dev/null; then
  exec 9<"$PWD"
  flock -n 9 || { echo "Another deploy is running" >&2; exit 1; }
fi
commit=$(git rev-parse HEAD)

step "Dependencies"
# Only when they changed, because an install changes files that the running workers may still load.
lock=$(git hash-object package-lock.json)
if [ "$(cat node_modules/.deployed-lock 2>/dev/null || true)" != "$lock" ]; then
  npm install --no-audit --no-fund
  echo "$lock" > node_modules/.deployed-lock
else
  echo "Unchanged"
fi

step "Build"
# Beside the folder that is served, which has every file until the new build is complete.
build=$(node dev/publicBuilds.cjs prepare "$(date -u +%Y%m%d-%H%M%S)-$(git rev-parse --short HEAD)")
npm run build -- --env outputDir="$build"

step "Check"
# Waits while the monthly earnings run is going or about to start, then runs the migrations and loads all that a worker
# loads. pm2 would replace the
# workers even if the new ones could not start.
node server/main --check

step "Switch"
# What was built and checked is not what would be served, if someone changed the checkout meanwhile.
if [ "$(git rev-parse HEAD)" != "$commit" ]; then
  echo "The checkout changed during the deploy, from $commit to $(git rev-parse HEAD). Nothing was switched." >&2
  exit 1
fi
# Before the reload, because a worker reads the names of the built files at its start.
node dev/publicBuilds.cjs serve "$build"
build=""

step "Reload"
# One worker after the other: a new one is ready before the one it replaces answers its last requests and ends.
pm2 startOrReload ecosystem.config.cjs --only "$APP"

step "Health"
port=$(sed -n 's/^PORT=//p' .env 2>/dev/null | tail -1 | tr -d "\"' \r" || true)
for _ in 1 2 3 4 5 6 7 8 9 10; do
  curl --fail --silent --show-error --max-time 5 --output /dev/null "http://127.0.0.1:${port:-3000}/api/status"
done
pm2 jlist | node -e '
let text = "";
process.stdin.on("data", (data) => (text += data)).on("end", () => {
  // pm2 may print a line of its own first.
  const workers = JSON.parse(text.slice(text.search(/^\[(\{|\])/m))).filter((app) => app.name === process.argv[1]);
  const down = workers.filter((app) => app.pm2_env.status !== "online");
  if (!workers.length || down.length) {
    console.error(`${down.length} of ${workers.length} workers are not online`);
    process.exit(1);
  }
  console.log(`${workers.length} workers online`);
});' "$APP"

echo "Deployed $(git rev-parse --short HEAD)"
