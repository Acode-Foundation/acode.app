# Backups

Two layers, which fail in different ways:

| What | Where | How old at most | Restores |
| --- | --- | --- | --- |
| The whole server: plugin zips, icons, logos, `.env`, all sites on it | Backups of the droplet at DigitalOcean | Hours | Everything at once, to the time of the backup |
| `data/db.sqlite3`: accounts, orders, earnings, payouts | A private Spaces bucket, sent by [Litestream](https://litestream.io) | Seconds | Only the database, to any moment of the last 30 days |

The second one exists because the database is the part that can't be made again. A restore of the droplet takes every other
site on it back by hours too, and loses the orders and payouts since its backup.

`data/traffic.sqlite3` and `data/logs.sqlite3` are only in the backup of the droplet. They hold a month of statistics.

## What the app does

Litestream is a program of its own. The app only checks it, once a day (`server/lib/backupCheck.js`, cron job `backup-check`):
it writes a row to the database, waits a minute, restores the copy from the bucket into a temporary file and looks for that
row. So it proves each day that a restore works and that the copy is current. A failure is in the Logs tab of the admin panel
and is emailed to the admin at once; the next success is emailed too. Every result is kept for 90 days (table `backup_check`)
and shown in the Backups tab of the admin panel, with the size of the restored copy and how long the restore took.

The check runs only with `BACKUP_CHECK=true` in `.env`, on the server where Litestream runs. A check that was skipped or
interrupted, such as by a deploy or because the server was off, is repeated half a minute after the workers have started.
So the first one also runs right after the setting is added. What an interrupted check left in the temporary folder
(`acode-backup-…`, as large as the database) is removed by the next one.

## Setup, once

Needs the database in WAL mode, which `server/lib/db.js` sets.

1. In DigitalOcean, create a Spaces bucket in the region of the droplet. Keep file listing private.
2. Create an access key with **limited access**: Read/Write/Delete on this bucket only. Everything about every account is in
   this bucket, so the key must open nothing else, and nothing else must open the bucket.
3. On the server, as the user that runs the app (not root, or the app can't write files that Litestream made):
   - Put the `litestream` program of the latest 0.5 release for Linux in `~/bin`
     ([releases](https://github.com/benbjohnson/litestream/releases)).
   - Copy `docs/litestream.example.yml` to `~/.config/litestream.yml`, fill in the bucket, region, key and the path of the
     database, and `chmod 600` it.
   - Start it with pm2, like everything else on the server:

     ```bash
     pm2 start ~/bin/litestream --name litestream --interpreter none -- replicate -config ~/.config/litestream.yml
     pm2 save
     ```

   - `pm2 logs litestream` shows the first snapshot being sent.
4. Restore once by hand before trusting it:

   ```bash
   copy=$(mktemp -d)
   ~/bin/litestream restore -config ~/.config/litestream.yml -o "$copy/restored.sqlite3" ~/sites/acode.app/data/db.sqlite3
   sqlite3 "$copy/restored.sqlite3" "PRAGMA integrity_check; SELECT COUNT(*) FROM user; SELECT COUNT(*) FROM purchase_order;"
   rm -r "$copy"
   ```

   Compare the counts with the same query on `data/db.sqlite3`. The copy goes into a folder that only you can open
   (`mktemp -d`), never straight into `/tmp`: a file there can be read by every account of the server, and it has every
   account and password hash.
5. Add to `.env` of the app, then deploy or reload it:

   ```
   BACKUP_CHECK=true
   LITESTREAM_CONFIG=/home/USER/.config/litestream.yml
   LITESTREAM_BIN=/home/USER/bin/litestream
   ```

   The job runs half a minute after that reload, and then every day at 04:40, in the time of the server. Its line is in the
   Logs tab, and its result in the Backups tab. To test the alert, run `pm2 stop litestream` before that time on one day: the email must arrive. Start it
   again afterwards.

## Restoring the database

When the file is lost or damaged, or something wrong was written to it.

1. Stop both, so that nothing writes: `pm2 stop acode.app litestream`. The site is down from here.
2. Move what is there out of the way, into a new folder for each attempt. Litestream refuses to write over a database.

   ```bash
   cd ~/sites/acode.app/data
   keep=../before-restore-$(date -u +%Y%m%dT%H%M%SZ)
   mkdir "$keep" && for f in db.sqlite3 db.sqlite3-wal db.sqlite3-shm .db.sqlite3-litestream; do [ ! -e "$f" ] || mv -n "$f" "$keep"/; done
   ls -la "$keep"
   ```

   The first of these folders has the database as it was, the only place with what was written after the restored moment.
   Never move anything into it again: if the restore has to be repeated, this step makes another folder for the restored
   copy. `.db.sqlite3-litestream` is where Litestream remembers how far it has sent the old database. It must go too, or
   Litestream goes on from there with a database that it doesn't know (step 5).

3. Restore the latest state:

   ```bash
   ~/bin/litestream restore -config ~/.config/litestream.yml ~/sites/acode.app/data/db.sqlite3
   ```

   Or the state before a moment (UTC), such as right before a bad change:

   ```bash
   ~/bin/litestream restore -config ~/.config/litestream.yml -timestamp 2027-01-31T14:05:00Z ~/sites/acode.app/data/db.sqlite3
   ```

4. Check it: `sqlite3 db.sqlite3 "PRAGMA integrity_check"` must print `ok`.
5. In `~/.config/litestream.yml` give the replica a new `path` (`db-2`), so that the history from here on does not mix with
   the one that was restored. Keep the old one in the bucket for 30 days. Check that `data/.db.sqlite3-litestream` is gone
   (step 2): with a new path and its old notes, Litestream waits for files that no longer exist and sends nothing.
6. `pm2 start litestream acode.app`, then look at the Logs tab.
7. Prove that the new history can be restored, with the commands of step 4 of the setup. Until that works there is no
   backup of the database apart from the one of the droplet. The daily check would only say so the next morning.

Accounts and orders that were made after the restored moment are not in the database anymore. The payments themselves are
still listed in the dashboard of Razorpay and in Play Console, to add them back by hand.

## A copy for a laptop

The latest rows are in `db.sqlite3-wal`, so copying `db.sqlite3` alone gives an old or broken database. The same holds on
the laptop: stop the dev server and remove all three files first, or SQLite applies the old `db.sqlite3-wal` of the laptop
to the new file, which mixes the rows of both or breaks it.

```bash
rm -f data/db.sqlite3 data/db.sqlite3-wal data/db.sqlite3-shm
copy=$(ssh SERVER 'mktemp -d')
ssh SERVER "sqlite3 ~/sites/acode.app/data/db.sqlite3 '.backup $copy/db.sqlite3'"
scp SERVER:"$copy/db.sqlite3" data/db.sqlite3
ssh SERVER "rm -r $copy"
```

The copy on the server is in a folder that only you can open (`mktemp -d`), so no other account of the server can read it,
also if the connection ends before the last line. It has every account and order, so treat the copy as carefully as the
server.

## Not in the bucket

`.env`, `data/key.json`, the `.p8` keys and `~/.config/litestream.yml` are only on the server and in the backup of the droplet.
Keep a copy of them in a password manager: without them a new server can't sign in to Google, Apple, Razorpay or the bucket.
