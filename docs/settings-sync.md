# Settings sync

Keeps a copy of a Pro user's Acode settings and key bindings on their account. The app is the source of the data; the server stores it, orders the writes and keeps earlier versions.

## Storage

`settings.json` and the key bindings take about 26 KB, and are nearly the same for everyone. The defaults are therefore stored once, in `server/settingsDictionaries/<n>.json`, and every document is compressed (zstd) with them as the dictionary. What is left is about what the user changed: 100 to 500 bytes. This needs no shared rows, reference counts or cleanup, and any document is restored exactly.

Each row names its dictionary. **Never change or remove a dictionary file**, or the settings stored with it can't be read. When the defaults have moved on, add the next number and raise `CURRENT_DICTIONARY` in `server/lib/settingsCodec.js`; rows move over when they are next written. An outdated dictionary only costs some bytes.

- `user_settings`: the current document, one row per user. After a deletion only its revision stays, so that revisions never repeat
- `user_settings_history`: up to 20 earlier versions. A version is kept if it was current for at least 10 minutes. Of those replaced sooner, one in 10 minutes is kept, so the steps of one change don't push out older versions

Deleting an account deletes both. Losing Pro deletes nothing, it only stops the sync.

## New settings are never lost

- The server doesn't know the settings. A key from a newer app version or a plugin is stored like any other.
- Devices send only the keys that changed. A version that doesn't know a setting never mentions it, so it stays. Only `remove` deletes a key.
- A write names the revision it is based on. If another device was faster, nothing is saved and the answer has the current document, so that the user can choose.

## API

All requests need the session of the app (`x-auth-token`) and, except for `DELETE`, Pro on the account. They also name the account whose settings the device has, as `?user=<id>`. If another one is signed in, the answer is `412` and nothing is read or changed, so that settings never get into another account.

| Request | Answer |
| --- | --- |
| `GET /api/settings-sync?user=<id>&revision=<known>` | `{ revision, data }`, or `{ revision, unchanged: true }` if the known revision is current. `data` is `null` if nothing is stored, with revision `0` if nothing ever was |
| `PATCH /api/settings-sync` | `{ revision }`, or `409` with `{ error, revision, data }` |
| `DELETE /api/settings-sync` | `204`. Also deletes the earlier versions. Counts as a new revision, so that a device with the old settings gets a `409` |
| `GET /api/settings-sync/history` | `{ versions: [{ revision, savedAt }] }`, newest first |
| `GET /api/settings-sync/history/<revision>` | `{ revision, data }` |

`data` is `{ settings: {...}, keyBindings: {...} }`. The body of `PATCH`, where both sections and both operations are optional:

```json
{
  "baseRevision": 1798298852472,
  "changes": {
    "settings": { "set": { "tabSize": 4 }, "remove": ["com.example.plugin"] },
    "keyBindings": { "set": { "findFile": { "key": "Ctrl-O" } } }
  }
}
```

## What the app does

An account has one app session, so signing in on another device signs the first one out. Two devices therefore rarely change settings at the same time, and the rules are simple: the newer settings win, and if both sides changed, the user decides.

1. Keep the last synced revision and document (the base) for the signed-in account, and forget them on sign-out.
2. At start, `GET` with the known revision. If the server has a newer one and nothing changed locally, apply its settings.
3. When settings change, collect the changes for a few seconds and `PATCH` the keys that differ from the base.
4. If both sides changed (new data at start while local changes were not sent, or `409`), or a device without a base finds other settings on the server, ask the user whether to keep the settings of this device:
   - **Keep**: `PATCH` the keys that differ from the received `data`, with the received revision. Leave keys that only the server has; this version of the app may not know them.
   - **Don't keep**: apply the received settings.
5. On `412`, stop syncing: another account signed in.
6. `data: null` for a known base means that the copy was deleted on another device: stop syncing instead of uploading it again.
7. On `413`, show the setting named by `key` and sync the others without it. It is the largest one that was sent, or a new one if there are too many. Without a `key`, the request was too large to be read (over 272 KB): leave out the largest setting that was sent. If a key binding is the largest or is named, show that the sync failed. Everything saved before stays.
8. To go back to an earlier version, load it, apply it locally and let step 3 send the difference. After "Keep" in step 4, the replaced settings are usually there too, unless another version was kept in the 10 minutes before them. After "Don't keep", the settings of this device are not, because they were never sent.

## Statistics for admins

The Settings sync tab of the admin panel (`server/lib/adminSync.js`) shows how many Pro accounts sync, the space it takes, failed requests and server downtime. It reads only the size of the settings, never their content.

Requests and failures come from the traffic history, so they have no accounts and go back a month. `routeLabel` in `server/lib/traffic.js` names every request to `/api/settings-sync`, also those that are refused or fail. Downtime is every minute that no worker has saved.

## Limits

They are in `server/lib/settingsDocument.js`: 256 KB per document, 1000 keys per section, names of 128 characters and 12 levels of nesting. A document may also take only 32 KB once compressed. That is over 50 times what real settings need, but files, images and archives hardly compress, so settings are of no use for storing them. The body is read only after the account was checked, and an account can send 120 requests in 15 minutes to each worker.
