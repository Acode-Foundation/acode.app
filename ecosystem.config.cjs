/**
 * How pm2 runs the site. `scripts/deploy.sh` starts it with this file, or reloads it, which replaces the workers one by
 * one and applies the timeouts below. Run `pm2 save` once after a change, so that a restart of the server keeps it.
 * Secrets are not in here: the server reads `.env` in this folder.
 */
module.exports = {
  apps: [
    {
      name: 'acode.app',
      script: 'server/main.js',
      cwd: __dirname,
      exec_mode: 'cluster',
      instances: 4,
      // A worker counts as started when it says so (`process.send('ready')` in server/main.js), not after pm2's 3 seconds,
      // which is about as long as a start takes.
      wait_ready: true,
      listen_timeout: 60_000,
      // More than `WAIT_MS` in server/lib/shutdown.js, so that a worker can answer its open requests before it is ended.
      kill_timeout: 30_000,
      // pm2 would signal the programs that a worker started as well, at the same moment: the scan of a plugin that is
      // being uploaded, or the restore of the backup check. The worker waits for them, so they must go on.
      treekill: false,
    },
  ],
};
