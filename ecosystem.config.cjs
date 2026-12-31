/**
 * How pm2 runs the site. Once on a server: `pm2 start ecosystem.config.cjs && pm2 save`. After that `scripts/deploy.sh`
 * reloads it, which replaces the workers one by one. Secrets are not in here: the server reads `.env` in this folder.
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
    },
  ],
};
