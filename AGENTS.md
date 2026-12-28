# Acode App - Project Overview

## Tech Stack
- **Frontend**: Custom JSX framework (html-tag-js v2.4.16), SCSS/CSS Modules, Webpack 5, JSX transpiled via custom Babel plugins
- **Backend**: Node.js >=20.16.1, Express 5, Handlebars (server-side templating)
- **Database**: SQLite via better-sqlite3 (file: data/db.sqlite3)
- **Payments**: Razorpay (orders, webhooks, refunds)
- **Auth**: Cookie/token-based sessions, GitHub OAuth, Google OAuth, SHA-256 password hashing
- **Email**: Nodemailer via ZeptoMail SMTP
- **Scheduling**: cron v4.3.3
- **Reactivity**: html-tag-js/reactive and html-tag-js/ref (similar to signals)
- **Routing**: Custom SPA router (history API, no hash) at client/lib/Router.js
- **Linting**: Biome (single quotes, semicolons, no forEach)

## File Structure
```
/                           # Project root
├── AGENTS.md               # This file (agent/contributor guide)
├── package.json            # Scripts & dependencies
├── webpack.config.js       # Webpack 5 config (entries: main.js, polyfills.js, consent.js, assets.js)
├── biome.json              # Linter/formatter config
├── .env                    # Environment variables
├── constants.mjs           # Shared constants
├── client/                 # Frontend source
│   ├── main.js             # Entry: Router setup, view render, scroll listener
│   ├── polyfills.js        # Entry: core-js for old browsers only
│   ├── main.view.js        # Main layout (header, nav, footer)
│   ├── main.scss           # Global styles
│   ├── common.scss         # Shared styles
│   ├── mixins.scss         # SCSS mixins
│   ├── assets.js           # Static asset imports
│   ├── components/         # Reusable UI components (15 entries)
│   ├── pages/              # Page modules (19 entries, each has index.js + style.scss)
│   ├── lib/                # Client utilities (Router, helpers, theme, efficiency)
│   └── res/                # Static resources (images, fonts, icons, favicons)
├── server/                 # Backend source
│   ├── main.js             # Express server entry, middleware, route mounting
│   ├── index.hbs           # Handlebars SPA shell template (OG meta tags)
│   ├── password.js         # SHA-256 password hashing
│   ├── updateSchema.js     # DB schema migrations
│   ├── defaultOg.json      # Default Open Graph tags
│   ├── apis/               # API route handlers (12 files: user, plugin, login, etc.)
│   ├── entities/           # Data access layer (Entity base class + table-specific classes)
│   ├── lib/                # Server utilities (db, helpers, razorpay, oauth, email, currencyMap, exchangeRates, etc.)
│   ├── crons/              # Cron jobs (daily, monthly, every 15 minutes); add new ones with `schedule` in crons/index.js
│   └── schemas/            # JSON schemas (plugin.v0.1.0.json)
├── data/                   # Persistent data (SQLite DB at data/db.sqlite3, plugin ZIPs, icons)
├── public/                 # Webpack build output
├── dev/                    # Development and build scripts
├── errors/                 # Error HTML pages
└── .github/workflows/      # CI/CD deploy on push to main
```

## Client-Side Routing (client/main.js)
All routes defined in client/main.js using custom Router from client/lib/Router.js:
- `/` → home
- `/plugins` → plugins listing
- `/plugin/:id/:section?` → plugin detail
- `/plugin/:id/:section?` → plugin detail
- `/pro` → Acode Pro
- `/login` → login
- `/logout` → logout handler
- `/register` → account (register)
- `/profile/edit` → account (edit profile)
- `/profile/:userId?` → user profile
- `/user/:userId?` → redirects to /profile/:userId?
- `/change-password` → change password
- `/transfer-plugin` → request a plugin ownership transfer (agreement, typed code, two confirmations); linked from the plugin toolbar on your own `/profile`. The new owner accepts or declines from the "Plugin transfers" card on their `/profile` (the email links to `/profile?transfer=<requestId>`); the sender can cancel there.
- `/link-pro` → ask to add Pro that was bought in the App Store or on Google Play to the signed-in account, with the order ID and the receipt (see `pro_link_request` below); linked from `/pro`
- `/publish` → publish plugin
- `/earnings` → earnings
- `/payments` → payment history
- `/admin` → admin dashboard. Tabs are grouped (`group` in `components/tabs`) and open with `?tab=<id>`; the old `?tab=pro` opens `subscriptions`. It has its own title bar (`AdminHeader` in `main.view.js`), so the router reloads the page when entering or leaving it, and no promotional banner (`isPromotionFreeRoute`)
  - Each tab has its own file in `client/pages/admin/`. It returns its root element with an optional `refreshButton` and `help` (longer explanations). The title and refresh button of the open tab are shown in the title bar (`#admin-heading`, `#admin-actions`). On touch screens pulling down takes the place of the button (`pullToRefresh.js`), so a tab needs a `refreshButton` for it to work. Badges with the number of items to review are kept by `attention.js`: a tab with such items calls its `onCount` whenever they are loaded
  - Build every tab from the shared components in `client/components/ui` (used by the whole site, see UI Components): `Panel` (any surface, with a title, text, controls and tone), `Button`, `IconButton`, `Badge`, `Facts` (names with values), `Notice`, `Disclosure`, `Toggle`, `Legend`, `Toolbar` and `createPagination`, along with `Card`, `Segments` and `emptyState`. Their look and the sizes (`--ui-radius`, `--ui-padding`, `--ui-gap`, `--ui-control`, and `--ui-good` to `--ui-bad` for tones) are in its `style.scss` and on `:root` in `main.scss`. Don't add another card, button or badge style to a tab: its own stylesheet is only for content that no other tab has. `tests/unit/admin-ui.test.js` checks this
  - Numbers, charts and lists go into a board (`createBoard` in `components/ui/board.js`), a masonry layout that keeps its charts when it is updated. `masonry.js` measures the items and `packing.js` (pure, unit tested) decides their places: cards share full rows, `wide` charts go side by side, and columns of lists are stretched to end at the same height. Don't set `grid-column` or heights on items yourself. It is only for a mix of numbers, charts and lists: cards of one kind, such as the plugins on a profile, use a plain CSS grid, because the masonry layout stretches what is left over. A `Card` with `tab` opens that tab and one with `onclick` filters the list below it. Statistics come from `GET /api/admin/insights/:section`; `listInsights` loads those of a tab with a list and shows an error on its `boards`. A board shows a skeleton (`skeleton: { cards, charts, panels }`, in the shape of what follows) until its first `update` or `showError`, so call one of them after a failed request too
  - Charts have no period selector: they are zoomed (`components/ui/chartZoom.js`, pure parts in `zoom.js`) with Shift + scroll, a pinch, + − 0 and the arrow keys, and moved by dragging. A config given to `drawChart` opts in with `zoom: { size, initial?, days?, source? }`; pass a `source` if the same canvas gets other data later, such as another time range, or the zoomed part stays. Send the whole history and set `initial` to what is shown first. User growth is sent as daily `{ start, before, counts }` and grouped into days, weeks, months or years on the client (`groupDays`). Only Traffic keeps its range selector, because it changes the whole tab
  - Changing the page of a list moves nothing. Put `pagination.root` of `createPagination` right after the `.table-container`, call `pagination.start(page, query)` before the request and replace the rows inside `pagination.show(() => …)`, or call `pagination.fail(message)`. If the reload after a change (such as a deletion) fails, replace the rows with the error instead, because they show the state before it. The old rows stay, dimmed, and both arrows are disabled and show loaders meanwhile; skeleton rows are only for a list without rows. If a page is shorter or longer, the page scrolls by the difference, so that the pager stays under the pointer. Tables with pages have fixed columns (`table-layout: fixed`, widths in `client/pages/admin/style.scss`), so change these along with the columns
  - The site styles every `section`, `header` and `button`, so use `div` for panels and set all sizes of a button. JSX attributes need a value: `disabled={true}`, not `disabled`
  - It is mostly used on phones. Its menu is `SideTabs`: below 960px it becomes a sheet with a bottom bar of shortcuts (`SHORTCUTS`), and below 700px tables turn into cards (`card-table`, cells are placed by column order) or stacked rows (`stacked-table`); see `client/pages/admin/mobile.scss`. Change it along with the columns of a table
  - A number or chart must be clear without its tab: the title names what is counted ("Plugin downloads", not "Downloads"), and the `note` of a `Card` or the `text` of a chart, `barList` or `feed` says of whom and since when ("All time", "Last 30 days vs 30 before"). Every item of the dashboard has one (tested). Boards whose panels have a `text` set `text: true` in `BOARDS`
  - Keep texts to one line. A tab's `help` is collapsed behind its one-line description, but warnings and errors stay visible. Tabs without data keep their cards, charts and tables, with `emptyState` and `markEmptyChart` from `components/ui/empty.js`
- `/sponsors` → sponsors. What the tiers promise (`SPONSOR_TIERS`, the benefits on `/become-sponsor`) must stay true here and on the home page: higher tiers first, Titanium with the largest logo, and logos whole, never cropped. Only tiers with an active sponsor get a section, and past sponsors are one group. The card at the end offers all tiers, as links to `/become-sponsor?tier=<tier>`, which selects that tier; it has no other button
- `/become-sponsor` → buy a sponsorship (`?tier=<tier>` selects one), without an account; signing in is only an offer. The page opens at its top with a tier selected and the form in place: never scroll to the form. The form asks only for what the tier shows on the sponsors page (`TIER_FIELDS`, keep it equal to the `WITH_…` lists of `client/pages/sponsors`). Its texts are about supporting open source, but the button that opens the payment says just that: "Pay" with the amount. What was typed is kept in the tab (`client/lib/sponsorDraft.js`, the logo in the Cache API) until Razorpay took the payment, so a sign-in, another currency or a closed payment window loses nothing.
- `/admin/sponsors` → sponsor management
- `/add-payment-method/:mode?` → add payment method
- `/faqs/:qHash?` → FAQs
- `/policy` → privacy policy
- `/terms` → terms of service
- `/refund` → refund policy
- `/contact` → contact us
- `/update-plugin-editor/:id` → update plugin editor
- `/oauth/*` → server handles OAuth
- `*` → 404

## Server API Routes (server/apis/)
All under /api prefix:
- /api/user — user CRUD, profile, earnings, payment methods
- /api/login — auth (login/logout/session)
- /api/plugin(s) — plugin CRUD, download, search, count, ownership transfer (`POST /api/plugin/:id/transfer` sends a request; `GET /api/plugin/transfer-requests`; `POST /api/plugin/transfer-requests/:requestId/accept|decline|cancel`). `POST` and `PUT /api/plugin` answer with `review: true` when the upload is not live: with `reasons` if the security scan held the update, without if the plugin itself isn't approved. The website and the `publish-plugin` Action read it. An answer or email that calls something live or published must ask `hiddenReason(pluginId, status)` first. An upload with the same version changes only the details, never the zip, and gets a `warning`. What plugin.json leaves out stays as it is on an update, also `price` and `minVersionCode`: only `"price": 0` makes a paid plugin free, and the publish page shows the price that stays
- /api/password — password reset/change
- /api/otp — OTP verification
- /api/comments — plugin comments
- /api/faqs — FAQs
- /api/admin — admin dashboard, reports; `GET /attention` (counts for the tab badges), `GET /promotions/requests`, `GET /insights/:section` (statistics per tab, `server/lib/adminInsights.js`; days are UTC, revenue is before store fees except for plugin orders on Google Play, whose `amount` the monthly earnings run replaces with Google's payout, so keep them apart, and in-app sponsorships have no stored amount, so the price of their tier is used). `GET /insights/sync` is the Settings sync tab (`server/lib/adminSync.js`): accounts and storage from the database, and requests, failures and downtime from the traffic history
- /api/admin/live — live admin numbers (traffic, promotions, subscriptions, dashboard) over a WebSocket (`server/lib/adminLive.js`), with topics in `server/lib/adminTopics.js`. The client (`client/pages/admin/live.js`) shares one socket and falls back to `GET /api/admin/live?topic=&param=` while it can't connect, with the same intervals for traffic (`shared/trafficIntervals.js`). The server sends `{ alive: true }` every 30 seconds, and the client replaces a connection that was silent for 75. Only a signed-in web admin on our own origin may connect, and the session is checked again every minute. Nginx must pass `Upgrade` and `Connection` headers and the `Host` for this path
- /api/promotions — active promotions; `POST /api/promotions/impressions` (`{ id }`) counts one shown on screen
- /api/pro-link — the request of the signed-in account to link Pro from a store (`GET`, multipart `POST` with `store`, `orderId` and `receipt`, `DELETE` withdraws it). Admins list them with `GET /api/admin/pro-links?status=`, open a receipt with `GET /api/admin/pro-links/:id/receipt` and decide with `PUT /api/admin/pro-links/:id` (`{ status: 'approved' | 'rejected', reason }`)
- /api/sponsor(s) — sponsor management
- /api/razorpay — payment processing. `create-sponsor-order` and `verify-sponsor` work without an account (see Sponsorships of guests)
- /api/settings-sync — settings and key bindings of Pro users, only for app sessions (`docs/settings-sync.md`)

Other routes: /oauth/* (OAuth callbacks), /schema/:type/v:version.json (JSON schemas), /plugin/:id (server-rendered plugin page), /plugin-icon/:id (plugin icon PNG)

`/.well-known/assetlinks.json` always associates `acode.app` with `com.foxdebug.acodefree`. The paid package (`com.foxdebug.acode`) is included only when `ACODE_PAID_APP_LINKS_ENABLED=true`. Keep this unset while rolling out the Android HTTP(S) routing fix: older paid releases claim every site path and reject web URLs as files, and Digital Asset Links cannot select by app version. Enabling the flag is an explicit rollout decision with remaining old-client impact; deploying this server change alone must not activate the paid association. Keep each package's Play App Signing SHA-256 fingerprint from Play Console; the two apps have different certificates.

## Database Tables (SQLite)
user, plugin, plugin_scan, plugin_transfer, plugin_transfer_request, plugin_transfer_refusal, comment, login, otp, payment, payment_method, purchase_order, download, sponsor, user_earnings, app_config, promotion, promotion_click_day, promotion_view_day, work_lock, promotion_request_day, user_settings, user_settings_history, pro_link_request

Synced settings are compressed with the defaults in `server/settingsDictionaries/<n>.json` as the dictionary. Never change or remove such a file, because stored rows need it: add the next number instead (`server/lib/settingsCodec.js`). The server must not depend on which settings exist, and errors must not contain names or values of settings, since reasons are kept in the failure log. `main.js` mounts this route itself, before the body parsers, because it checks the account before it reads a body.

`pro_link_request` holds requests to link Pro from a store (`server/entities/proLinkRequest.js`, admin tab Pro requests). `findProOrder` (`server/lib/proStoreOrder.js`) asks the App Store or Google Play about the order before a request is saved and again when it is approved: it must be Pro, paid and not refunded. If the store can't be asked, nothing is accepted. It needs the `APPLE_STORE_…` keys, and a service account in Play Console that may see orders. An account has one waiting request at most, and a purchase (`purchase_id`) belongs to one account at most, which unique indexes enforce. The stores don't say which Acode account a purchase is from, so an admin compares the receipt. Approving sets only `acode_pro`, never `pro_purchase_token` or `pro_purchased_at`, because these are for payments through Razorpay and would offer a refund there. Rejecting an approved request, such as after a refund in the store, takes Pro away again. Receipts are private: only admins can open one, they are stored in the row (images again as WebP, without metadata), and `cleanDb` deletes them 30 days after the decision. Deleting an account deletes its requests, so the order can be linked again.

Promotion analytics are daily totals per origin, device and OS, with no user data. `promotion_click_day` counts `/p/:id` redirects. `promotion_request_day` counts `GET /api/promotions` requests once for all promotions, because every request returns the whole list; the `requests` column of `promotion_view_day` is no longer written. `promotion_view_day` counts `impressions` (reported by the website banner and by the app when a promotion scrolls into view in Settings). App versions before impression reporting still add requests and clicks. The iOS app's proxy sends Android's origin, so the app adds `?source=app_acode`; older versions are recognized by user agent (`promotionSource`).

Sponsorships of guests belong to one account, `guest@acode.invalid` (`User.getGuestId()`, created when first needed), because an order always needs a user. It has the role `deleted`, so it gets no mailings, and nobody knows its password; don't email it. Guests share it, so never continue, show or block an order because of an earlier one of this account. Emails about a paid sponsorship go to the address in its form. Every attempt to sponsor, also of an account, is a new order, because an earlier one can still be paid (a second tab, a late UPI approval); never overwrite one. `activateSponsor` (`server/lib/activateSponsor.js`) is the only place that activates a paid one: the page, both webhooks and the order check call it in any order, and it looks up the payment id if it is missing, because refunds are found by it. The daily `cleanDb` cron deletes unpaid sponsorships from the website after 7 days, with their logo (`server/lib/abandonedSponsorships.js`), and a person can start 60 a day (`sponsorOrderLimiter`). An email about something unpaid goes only to the address of the account, and guests get none: the address and the texts in the form can be anyone's. Logos may have up to 5 MB and are stored with at most 512 KB, larger ones resized to 1024 pixels a side (`server/lib/sponsorImage.js`). Before a payment only PNG, JPEG and WebP are decoded, because a small SVG can take minutes to draw.

Traffic (admin Traffic tab) is counted by `server/lib/traffic.js` and kept in its own file, `data/traffic.sqlite3` (`server/lib/trafficDb.js`), for about a month (endpoint and country totals older than 8 days are merged into one block per day). Production runs as a cluster, so each worker adds its counts there every 5 seconds, also to the minute that is still going, and reports add up all workers; anything else kept in memory, such as rate limits, is per worker. Store only totals per route pattern, and per country and region (`geoip-lite`, looked up locally): never IP addresses or users, and URLs only in the failure log below.
Failed requests (status 400 and up) are also logged with their reason in `traffic_failure` (`server/lib/failedRequests.js`), read by `GET /api/admin/failed-requests?range=&kind=all|server|refused`. Equal ones (status, route, reason) are counted together per 10 minutes, with the latest five as examples and at most 300 different server errors and 300 refused requests per block; blocks older than two days are merged per day (`pruneFailures`). The reason is the `error` or `message` of the answer. For server errors, the first three things the request logged with `console.error` are kept too, so log the real error before answering with a general text. Everything passes `redact` (no query strings, emails, phone numbers, tokens or IP addresses, but paths can contain ids); extend it when adding a field. `resume` must stay after the body parsers in `server/main.js`, or errors after a file upload lose their request.
Migrations run in every cluster worker at start. `migrationRunner` checks each version again inside its transaction, so only one worker applies it.

`plugin_transfer` is an append-only history of ownership transfers, written in the same transaction as the `plugin.user_id` change. Never update or delete its rows.
Transfers are two-step: `plugin_transfer_request` holds the owner's request (at most one `pending` per plugin, expires after 7 days; the daily `cleanDb` cron marks expired ones, but readers must still check `expires_at`). An owner may send 5 requests a day, and can't ask an account that declined again for 7 days. Every check that doesn't depend on the recipient (waiting update, earnings holds, daily cap, a pending request) runs before the recipient's email is looked up, and an unusable address always gets the same 400. Those refusals are stored in `plugin_transfer_refusal` and capped at 10 per owner in 24 hours (the daily `cleanDb` cron deletes older rows), so the form can't be used to find out which emails have accounts. Ownership moves only when the recipient accepts, inside the plugin lock (`withPluginLock`); the request is refused, and acceptance waits, while the plugin has an update pending, approving or publishing. Both also wait while the sender has earnings under review (`earningsReview` holds are per developer), and acceptance waits while the monthly earnings run is going (`updateEarnings.isRunning()`, checked inside the immediate transaction that moves the plugin). Both accounts are emailed at each step (request sent, accept link, complete, declined, cancelled).
Earnings follow the owner at the time of each sale or download: `server/lib/pluginOwnership.js` splits a month at transfers, and `calcEarnings` and `recalculateEarnings` use it instead of the current `plugin.user_id`. The monthly run (`Plugin.getUsersWithPlugin(monthStart)`) also covers developers who transferred a plugin away during the month and anyone with unpaid `user_earnings`, so a developer with no plugins left is still calculated and paid. A plugin's order history (`/api/plugin/orders/:pluginId/:year/:month`) is split the same way: each owner sees only the orders from when they owned it. A hard delete cancels the plugin's pending transfer request. A hard-deleted id can be published again, so ownership history only counts transfers made after the current `plugin.created_at` (`pluginOwnership.periods` and `ownerAt`). The Google purchase review (`checkGooglePurchaseAccounting`) holds the developer who owned the plugin on the order date (`ownerAt`), not the current owner. Owner-only writes re-check `plugin.user_id` at write time: plugin updates inside `withPluginLock`, the supported-editor change and the owner's soft delete in their `UPDATE`.

Cron jobs (tables `cron_run`, `cron_alert` and `active_run`): production runs as a pm2 cluster, and every worker loads `server/crons` and schedules every job. `schedule(name, cronTime, task)` (`server/crons/schedule.js`) makes each run happen in one worker only: the first one to insert the row for the job and its planned time in `cron_run` runs it. It needs no pm2 and no special worker. A job that must leave a trace even if its process stops at once passes `onClaim`, which writes in the same transaction as the claim; the monthly earnings run marks itself in `active_run` that way. Never start a `CronJob` directly. A run that fails or whose process stops is not repeated (`finished_at` stays empty if it stopped); a finished month can be run again with `node server/lib/updateEarnings <year> <month (0-11)>`.
Consecutive runs of a job may happen in different workers, so a job must not keep state in memory: `cronNotifier` counts failures in `cron_alert`. `active_run` marks runs that other processes must wait for, including command line runs; it is what `updateEarnings.isRunning()` reads, and a marker without a heartbeat for 5 minutes no longer counts. An earnings run left that way was interrupted, such as by a deploy: `server/lib/interruptedEarnings.js` (every 15 minutes, and before the next run) holds every developer whose month was not saved (`EARNINGS_RUN_FAILED`) and emails the admin, so nobody is paid without that month. A run that fails before it reaches the developers (Google sign-in, reports) holds them the same way. Only developers who owned a plugin in that month are held (`pluginOwnership`). A developer who could be neither saved nor held leaves the run marked as interrupted, so the next check holds them.
Still in memory, so per worker: all rate limits (`server/lib/rateLimits.js`), which allow up to their limit in each worker.

Plugin locks: `withPluginLock(pluginId, task)` (publish, submit, review of an update, transfer, re-scan, hard delete; an approval of the plugin takes the same lock, see below) and `withSkuLock(sku, task)` (new submissions) in `server/apis/plugin.js` work across all cluster workers, and without pm2. They come from `createProcessLock(scope)` (`server/lib/processLock.js`): an in-memory queue keeps the order within a worker, and a row in `work_lock` (`server/entities/workLock.js`) with an owner, a pid and a heartbeat keeps other workers out. Rules:
- Never hold a SQLite transaction during file or network work; the row is the lock. When both locks are needed, take the plugin lock first. Never take the same key again inside its task.
- A lock is free at once if its process on this machine is gone, and after 5 minutes without a heartbeat otherwise. So a stalled worker can lose it: tasks get `lock` and must call `lock.renew()` after slow work, right before they change files, rows or a price on Google Play (`registerSKU` takes the lock for that). It throws an error with the code `LOCK_LOST`; cleanup after that error must not touch the plugin's zip, backups or `plugin_scan` rows, because the new holder has settled them.
- A `publishing` or `approving` scan seen while holding the plugin lock was interrupted, so `withPluginLock` settles it first (`reconcilePlugin`). `reconcilePublishingScans` runs whenever a worker starts: it skips plugins another worker holds and looks at them again in the background.
- Approve plugins only with `approvePlugin(id, shown)`. `shown` is the `version`, `status_text` and `created_at` that the page of the admin got, and it refuses with 409 if one of them is different by now. So nobody can swap the code before an approval, and an outdated page can't undo a rejection or a deletion. It doesn't wait for the lock: during an upload or a scan it answers 409 at once, because the admin would have to look again anyway. All other changes of the status (reject, pending or deleted with `hidePlugin`, delete by the owner) need no lock and work at once, so the status can still change during a scan. `hidePlugin` only refuses to undo a deletion that the page didn't show. The reason of a rejection is stored in `status_change_message`, which the developer's profile shows; every other change of the status by an admin clears it. A new version of a rejected plugin makes it pending again, keeps that reason and emails the admins; an upload with the same version doesn't.
- What a developer may publish is the newest row of `developer_status` (`server/entities/developerStatus.js`), changed only by adding a row with a reason (`PUT /api/admin/user/:id/developer-status`, the Publishing column of the admin Users tab). `limited`: updates of public plugins are always held (`holdForDeveloper`), and changes of only the details or the supported editor are refused (`unreviewedChange`), because they can't be held. `suspended`: no uploads. Neither can transfer plugins to another account, checked again when the request is accepted. Everyone but admins may have 5 plugins waiting for approval (limited: 1), and a new version of a rejected plugin counts as one. The refusals have a `code`: `publishing_suspended`, `pending_limit`, `review_required` or `transfer_restricted`. Check again in the write that saves the change (`refuse` of `publishUpdate` and `applyPluginUpdate`), because the scan and Google Play take a while.
- `plugin.sku` has no unique index, because existing plugins may share a SKU (a 32-bit hash of the id). Insert plugins only inside `withSkuLock`, after `findSkuOwner`.
- Tests: `tests/unit/plugin-locks-cluster.test.js` runs real worker processes on a temporary copy of `server/` (`tests/unit/fixtures/serverCopy.cjs`), so nothing reaches the real `data/`.

All entities extend Entity base class (server/entities/entity.js) for generic SQL CRUD operations.

## Key Features
- Plugin marketplace (336+ plugins stored as ZIPs in data/plugins/)
- Plugin publish/update workflow with review system
- Plugin download tracking, voting (up/down)
- Paid plugins via Razorpay + Google Play licensing integration
- International pricing: currency detection via Accept-Language, real-time INR conversion (ExchangeRate-API), 146 Razorpay-supported currencies
- Acode Pro subscription
- Multi-auth (email/password, GitHub OAuth, Google OAuth)
- OTP email verification
- Admin dashboard with sales reports
- Payout system for plugin authors
- SEO: Server-rendered OG meta tags, sitemap, PWA manifest
- Store attribution: links to the stores use `playStoreLink(campaign)` / `appStoreLink(campaign)` from `shared/appLinks.js` (Play `referrer` UTM tags; App Store `pt`/`ct`, with `APP_STORE_PROVIDER_TOKEN` taken from App Store Connect's campaign link generator). Campaigns: `home`, each landing page slug, `store_redirect`; Play links written into landing page JSON must match `playStoreLink(<slug>)` (tested). Keep the plain `PLAY_STORE_URL` / `APP_STORE_URL` for structured data.

## Environment Variables (.env)
PORT, HOST, NODE_ENV, SALT, admin credentials, email SMTP, Razorpay keys (PG_KEY_ID, PG_KEY_SECRET), GitHub/Google OAuth credentials, earnings percentages, withdrawal minimums.

## Available Scripts
- `npm run dev` — Development (webpack watch + nodemon)
- `npm run build` — Production webpack build
- `npm start` — Start production server (node ./server/main)
- `npm run update-schema` — Run DB migrations
- `npm run sitemap` — Generate sitemap
- `npm run reports` — Download sales reports
- `npm run test:integration` — Skipped unless `GOOGLE_PLAY_WRITE_TESTS=true`, because it changes live Google Play products with `data/key.json`. It may only touch its own product (`tests/integration/playTestProduct.js`), never one of a real plugin, and restores it afterwards

## Coding Conventions
- SCSS with BEM-like naming, CSS Modules (.module.scss) for component-scoped styles
- Custom JSX: html-tag-js with <>...</> fragments, functional components returning JSX
- Reactive values: html-tag-js/reactive
- DOM references: html-tag-js/ref
- Biome linting: no unused vars, no forEach, single quotes, semicolons always
- Each page in its own folder (client/pages/<name>/ with index.js + style.scss)

## Navigation, surfaces and loading
- **Scrolling**: the page itself scrolls (`window`), not `#app` or another element, because phone browsers only hide their bars then. Don't give `body`, `#app` or `main` an `overflow`; it would also break the sticky bars. While something modal is open, a rule on `html` in `main.scss` stops the page; add new overlays there and don't set `overflow` in scripts.
- **Edges**: the title bar and the banner end `--gutter` from the sides (`main.scss`). Pages and the footer may be thinner, but never wider: give them `width: calc(100% - 2 * var(--gutter))` and a maximum, as `page` does, never an own percentage.
- **Site navigation**: the bar at the top (`SiteHeader` in `main.view.js`, links in `main.js`), with a menu button on phones. Admins also get a link to `/admin` (`updateAdminLink`).
- **Tabs of a page → `SideTabs`** (`client/components/sideTabs`), the one menu of the admin panel, the profile and plugins: a column of its own at the left from 960px, a bar at the bottom below that. Change it there, never per page, so that the three stay the same. What belongs to the page and not to a tab goes in `header`, above the content and beside the menu. Give each tab an `icon` and a `group`. If the content of a tab can't be loaded, `Tabs` shows a message with "Try again", so let it throw. `onChange` comes when the content is there and only while the page is open. More than five tabs need `shortcuts` for the bar, which then gets a button that opens the menu as a sheet. The sheet slides even with reduced motion, on purpose, but not with `data-motion="off"` (see Efficiency mode). `hero={{ image, title }}` (`hero.js`, used by plugins) keeps the icon and title of the `header` in view: when the title is scrolled away, copies of both fly to a place below the menu or above the bar, and back when it returns. The card around them starts at the originals, flies along and turns from clear to solid. The originals are only made transparent meanwhile. It flies even with reduced motion, on purpose, but not with `data-motion="off"`. Their place depends only on the time since the start (`travel`), never on the number of frames, so that it is equally fast on screens with 60 and 120 Hz, and it can turn around half way. They are placed again in every frame, because the page scrolls at the same time. Links with `data-open-tab` open a tab. Only for the tabs of that page, never for links of the site. `Tabs` is for small tabs within a page (FAQs). In both, a tab with a falsy `visible` is hidden. Anything fixed to the bottom must add `var(--nav-bottom, 0px)`.
- **Cards**: `Panel`, `Card`, `createBoard` and the rest of `client/components/ui` work inside `#admin` or any element with the class `ui`. Elsewhere use `@include card` (surfaces) and `@include floating` (menus, bars, dialogs), never an own background, border or shadow.
- **Themes** (`client/lib/theme.js`): `<html data-theme="light|dark">` follows the device until someone picks one with `ThemeSwitch` (footer) or `ThemeRow` (user menu). The same small script in the head of `server/index.hbs` and `server/landing.hbs` sets it before the page is drawn; keep them equal (tested). All colors are custom properties at the start of `main.scss`, dark first and then `:root[data-theme='light']`, with one block per glass level.
  - Never write a fixed white, black or gray for what must follow the theme. Lines and tints are `rgb(var(--ink) / 0.1)`, texts `--page-text`, `--page-muted` or `--page-faint`, opaque surfaces `--solid`, main buttons `--button-color` with `--button-text-color`, states `--ui-*`, Pro and sponsors `--amber`, what dims the page `--backdrop`. Shadows are multiplied: `rgb(0 0 0 / calc(0.3 * var(--shade)))`. Fields add `--field-background`, and their border is `--field-edge`. In the light theme, controls are white with a line; what holds a few options is `--track-background` with `--segment-background` for the chosen one.
  - A tone has a color for texts (`--ui-good`, `--tone`) and one to tint surfaces with (`--ui-good-tint`, `--tint`). Don't tint with the text color: it is so dark in the light theme that the tint turns grey. `--amber` is for texts and icons; rings and fills use `#f59e0b`.
  - What lies on a picture or video uses `@include always-dark`. Code blocks of Markdown are dark in both themes, because of the colors of the code. Its texts use `--md-text`, softer than headings and bold text.
  - A canvas can't use custom properties: charts take colors as functions, `() => themeColor('--page-muted')`, and are redrawn by `onThemeChange` in `components/ui/charts.js`.
  - Check a new page in both themes.
- **Color and shape**: the site is neutral, graphite or light gray (`--page-background`). Color means something: `--page-accent` marks what is chosen or focused, `--page-link` links, the `--ui-*` tones a state, and charts their data. The background is plain: no glows or light patches, no colored gradients, blue or purple tints as decoration; main buttons are white on dark and black on light (`--button-color`). Radius by role: cards `--ui-radius`, buttons `--ui-radius-button` and fields 10px, dialogs `--ui-radius`, the bottom bar and its sheet 22px. Glass changes the look of things, never their shape: no capsules for tabs, bars or buttons. Movement uses `--glide`; nothing bounces.
- **Efficiency mode** (`client/lib/efficiency.js`): `<html data-efficiency>`, the simple version of the site for slow devices and low batteries. No glass, blur, shadows or animations, no code highlighting, and the small demo video. It is on:
  - with less than 4 GB of RAM or 4 cores, or up to 4 GB with a small disk (`navigator.storage`, only a hint)
  - when the CPU is slow (`timeWork`, measured while the page is idle, one run at a time so that no tap waits for it, and not on devices known to be slow; a slow result is kept in `localStorage` for the next visit and measured again; not in hidden tabs or while the battery is low, because both slow it down)
  - below 20% of battery while not charging, and off again when it is charged. Only Chromium tells RAM and battery
  - when scrolling is slow even with the `light` glass, for the rest of the visit
  - `<html data-motion="off">` turns all animations off. It comes with the efficiency mode, and also alone when animations are choppy: transitions and animations of CSS are measured by themselves, and what a script moves calls `measureAnimation(duration)`. Then even what moves on purpose with reduced motion (menu sheet, `hero`) is at its place at once; only loading indicators go on (list in `main.scss`)
  - In scripts use `reducedMotion()` and `scrollBehavior()` instead of asking for `prefers-reduced-motion`, `isMotionOff()` for what moves even then, `isEfficient()` to leave out what is expensive, and `onEfficiencyChange()`, because both can change while a page is open. Check new pages in this mode too
- **What every page costs**: slow phones spend more time on reading scripts than on drawing, and the efficiency mode can't help with that. So keep `main.min.js` small (about 120 KB, 30 KB compressed):
  - Never import `core-js` in `client/main.js`. `client/polyfills.js` is a file of its own, which the script `#polyfills` in the head of `server/index.hbs` loads only in browsers that miss something. When you use a newer feature, add it to both (tested)
  - Pages that everyone opens don't use Moment: `lib/relativeTime.js` has `since`, `fromNow`, `formatDate` and `parseDate` with the same texts (tested against Moment). Libraries for one feature are loaded with `import()`; code is highlighted with the common languages, and all of them are only loaded for a readme that names another one
  - Icons of plugins in lists use `{...pluginIcon(id, size)}` (`lib/pluginIcon.js`), because uploaded ones have up to thousands of pixels. `GET /plugin-icon/:id?size=96|192|288` sends a small WebP (`server/lib/pluginIcons.js`, kept in memory per worker, two made at a time), and the original without a size or while too many wait. An address may ask for 3000 a minute (`pluginIconLimiter`)
  - Long work is done in parts while the page is idle, such as the answers of closed questions on `/faqs`, which are rendered at once when they are opened
  - Lazy scripts and styles have a hash of their content in the name (production builds only) and are cached for good; `main`, `polyfills` and `consent` keep their names and are checked at every visit. A deploy builds into the folder that is being served, so `dev/buildOutput.cjs` keeps them and the hashed media of earlier builds for a week after they were replaced (`public/.hashed.json` names the current ones), for tabs that are still open. An older tab reloads itself when it opens another page and the server says that its file is gone (`reloadForNewVersion` in `client/main.js`, at most once a minute), but not when the connection failed. A missing one is a 404 that no cache keeps, never the HTML of the site
  - Measure before adding `content-visibility`: on `/plugins` and the home page it made scrolling slower and loading not faster
- **Glass** (`client/lib/glass.js`): sets `data-glass` on `<html>`. Empty: flat, in the efficiency mode and for people who ask for more contrast. `light`: clear cards and controls, and what floats is opaque, with data saver or where scrolling was slow. `frost`: what floats blurs so much that only colors come through, for people who ask for less transparency. `blur`: clear glass on `floating` surfaces. High-end devices (8 cores, 8 GB) also get `data-glass-cards`: cards blur the page behind their edges and are clear in the middle (`::before` of `glass-card`, with `--card-filter` and a mask). Controls never blur. It measures frames: when scrolling is slow, or a third of the frames are skipped (`skippedShare`; a screen that always draws 30 a second is not slow), cards lose their blur first, then everything falls back to `light`, and then to the efficiency mode.
  - A card is a layer of its own (`isolation`): put floating buttons outside of cards (`actions` of `PluginStatus`), and lists that hang out of a card need a `z-index` on the card. A card that scrolls, or that is in a card, sets `--card-edge: none`. Don't use `::before` of a card.
  - `refract(element)` is the lens of what floats (bars, menus, dialogs): slightly blurred in the middle, clear and bent at the edge, with thin fringes of color. Call it for every new `floating` element. It works on fast Chromium only.
  - The links of the site on phones (the menu button of the header) are a solid panel, not glass.
  - Glass has no color or sheen of its own, only a thin light edge, brightest at the top left (`--card-shadow`, `--control-shadow`, `--chosen-shadow`). Mixins: `card` (or `glass-card` with an own border and radius), `glass-control` for fields, secondary buttons, chips, selects and switches, `floating` for what lies above the page (its edge is a shadow, so it has no border). Hovering a control sets `background: var(--control-hover)`. Solid buttons get `box-shadow: var(--tint-shadow)`. Never write a translucent white background for these again.
  - Focus rings and other shadows go in one list with the shadow of the glass: `box-shadow: 0 0 0 1px …, var(--control-shadow)`. All looks are custom properties in `main.scss`.
- **Loading** → `components/ui/skeleton.js` (`skeletonItems`, `skeletonRows`, `skeletonPanels`, `skeletonPlugins`) in the shape of the content, and `pageSkeleton.js` for whole pages. A placeholder has the place and at least the size of the real thing, so that nothing jumps:
  - `pageSkeleton.js` shows the real title at once (`TITLES`, tested against the pages) and has the measured sizes of every page as `[wide, phone]`. Measure again after changing the layout of a page, and add a layout for a new page.
  - The boards are in `BOARDS` (`skeleton.js`), used by the page skeleton and by `createBoard({ skeleton: BOARDS.<tab> })`. They have the same elements as real cards and charts, so change them along with `Card` and `Panel`.
  - The tabs of pages with `SideTabs` are in `components/sideTabs/menus.js`, so that the skeleton has the real menu at once; add a tab there, and its content in the page. No "Loading…" texts.
  - The line below the title bar (`body.loading`) repeats until the page is in place: `loadModule` in `client/main.js` calls `hideLoading` after it shows the page, not when its code has arrived.
- **Menus of a card or row → `ActionMenu`** (`client/components/actionMenu`): a button with three dots and a list of actions (`{ icon, text, danger?, onclick }`). It works inside of a link, such as the plugin cards, whose head has the editors, when it was updated and this menu.
- **Text of a card**: few styles, such as on the plugin cards: the name, and one size, weight and color for everything else. Only the status, which admins and the owner see, has its tone. Admins on the website get pending plugins first in every order (`GET /api/plugin`), but not in a search.
- **Icons, not emojis**: use the icon font (`icon thumb_up`), with a tone where it says good or bad. `Badge` takes an `icon`, and rows of `feed` an `icon: { name, label, tone }`.
- **Clicks and impressions of a promotion** never share a chart, because there are far more impressions. Clicks are shown first, and the tiles choose between them (`promotionAnalytics.js`).
- **Security scans** (`client/components/pluginSecurity`): the Security tab of a plugin and the admin Updates tab share its `Reasons`, `ScanDetails` and `ReviewActions`. Findings are grouped by rule and long lists are folded, because a scan can have dozens. A scan can pass and still have findings, so never call it free of problems. "Review with Claude Code" (`claudeReview.js`) downloads the zip and opens a `claude-cli://` link with a prompt. The author controls everything in a scan, so pass only names cleaned with `plain` to the prompt, never quoted code.
- Use `pageSignal()` (`client/lib/pageSignal.js`) to stop observers and charts when another page opens.

- **Sponsors on the home page** (`.sponsors-grid`, `client/pages/home/sponsorGrid.js`): a dense CSS grid of two rows. Tiers without a logo are thin (46px) and never stretched; one with a logo is as high as two of them, and Titanium and Platinum also take two columns. `selectSponsorCards` (pure, unit tested) hides what needs a third row, highest tier first, and gives a wide card one column before it would be left out. Phones have a single column with six cards. Names and taglines beside a logo have two lines at most, or the row would grow.

## UI Components (use these instead of raw elements)
- **Form fields → `Input`** (`client/components/input`): Acode's custom input with a floating label. Use it for text, email, password, tel, url, textarea, select, file, checkbox and radio fields instead of a bare `<input>`.
  - Props: `label`, `name`, `type`, `value`, `placeholder`, `required`, `maxlength`, `autocomplete`, `inputmode`, `oninput`, `onchange`, `onkeydown`.
  - `ref` points at the wrapper (`.custom-input`); `inputRef` points at the inner `<input>`/`<textarea>`. Set anything not covered by props (e.g. `readOnly`, `onpaste`, `onclick`) on `inputRef.el`, using `inputRef.onref` if it must run on render.
  - The label moves into a gap of the border (`.outline`, whose middle part is as wide as the label). Never paint a background behind the label. `--field-line` sets the color of the border, such as for an invalid value, and `--field-start` makes room for an icon in the field.
  - On touch screens every field has text of 16px (`main.scss`), or Safari on iPhone zooms in when it gets the focus.
  - Dropdown: `type='select'` with `options={[{ value, label }]}`; `placeholder` adds an empty first option so nothing is preselected (see `client/pages/transferPlugin`). There is no autocomplete/hints component.
  - Checkbox and radio render as pills; the `checked` class on the label tracks state.
  - `min`, `max`, `step` are supported for number fields.
  - Page styles must target `.custom-input` (e.g. width, margin), not the inner `input`/`select`/`label`, or they draw a second box inside the field.
  - Raw controls are still fine for: compact toolbar search boxes and pickers outside forms (the plugin list of a profile, API key plugins, month/year pickers), option checklists and card-style or segmented radios (API key scopes, payment type, plugin status, FAQ platform), the hidden menu toggles in `main.view.js`, file drop zones, hidden inputs, read-only copy fields, the FAQ Markdown editor, `dialogs/prompt`, and HTML strings (`consent.js`, rendered Markdown). Admin table filters (users, plugins, payments) do use `Input`.
- **Reloads** (`#needsReload` in `client/lib/Router.js`): pages open without a reload, except when entering or leaving account and admin pages, and when going to an ad-free page while the Google ad script is on the current one. The router sends `routechange`, and `consent.js` then loads ads if the new route may have them.
- **Promotional banner** (`components/announcementBanner`, rules in `shared/adPolicy.js`): on every page except the admin panel and account forms. `/sponsors` and `/become-sponsor` have it, but no Google ads.
- **Page titles → `.page-head`** (global, `client/main.scss`): `<div className='page-head'><h1>Title</h1><p>One-line description</p></div>` as the first thing in the `section`, with `.page-head-actions` for a button. Frame the page with `@include page` (800px, for texts and forms) or `@include page(1120px)` (lists and tables), so that all titles have the same size, height and start. No icons, colored words or own `h1` styles; sentence case. Exceptions: home, Acode Pro (centred over its icons, `@include page-title`), and pages with a `SideTabs` header (profile, plugin). Small forms in a card use `.card-head`.
- **Card headers → `.card-head`** (global, `client/main.scss`): `<div className='card-head'><h1|h2>Title</h1><p>One-line description</p></div>`, left-aligned. Add `card-head--danger` for irreversible actions. Use a `div`, not `header` (the global `header` rule styles the site bar). Links under a form card go in `.form-footer`.
- **Dialogs** (`client/components/dialogs`): `alert`, `confirm` (returns a Promise<boolean>), `prompt`, `select` (returns the chosen option or null). Don't use `window.alert/confirm`.
- **Forms posting to the API → `AjaxForm`** (`client/components/ajaxForm`).
- API handlers: one Express Router per resource file in server/apis/
- Database: one Entity class per table in server/entities/

**NOTE**: Update AGENTS.md with your changes to keep it up to date.