# Notifications of the stores

The App Store and Google Play tell the server about purchases, refunds and more. Each event is written to the server log (Logs
tab of the admin panel, area `store`) with its type, product, app or environment, and time, but never the order or the buyer:
`App Store event` and `Google Play event`. Google doesn't name the product of a refund. An event that has no
name of its own here is logged by the name of its field, such as `pendingRefundReviewNotification`, which is a refund that
Google wants an answer about within 24 hours.

Purchases on Google Play are also acknowledged, because Google refunds a purchase that nobody acknowledges within three days.
This needs the service account in `data/key.json` to have the permission **Manage orders and subscriptions** in Play Console.
Each one that the server acknowledged is logged as `Purchase acknowledged on Google Play`, with its product and app, or as
`Purchase was already acknowledged on Google Play` if the app was faster. If it doesn't work, the answer is `503`, so Google
announces the purchase again for a week. The daily job also looks for sales in Google's sales report that were missed, and sends an
email if one can't be acknowledged.

A refund takes the purchase from the Acode account that it is linked to (`server/lib/refundPurchase.js`). Pro stays if the
account has another purchase of it, and the person gets an email if it doesn't. A plugin from Google Play is only taken away if Google
says that the purchase is cancelled, because a refund in Play Console can let the person keep it. Partial refunds change nothing. The daily
job also looks at all refunds of the last 30 days on Google Play, and at the linked orders of the paid app, whose refunds Google doesn't seem to report. If a refund can't be handled, the answer is `503`.

Versions of the app up to 1.13.12 acknowledge a purchase too, and show the buyer an error if the server was faster. So the
webhook answers `425` during the first minute of a purchase, and Google announces it again a little later. These answers are
expected, about three for each sale, and are listed in the failed requests of the Traffic tab. The event is logged when it is
done.

| Store | Webhook | Trusted because |
| --- | --- | --- |
| App Store | `POST /api/store-notifications/app-store` | Apple signs it |
| Google Play | `POST /api/store-notifications/google-play` | Google signs a token for our service account and audience |

Both answer `204` when they are done, `401` if the sender can't be trusted and `503` if that can't be checked, or a purchase
can't be acknowledged or a refund handled, right now. `425` is explained above.
The stores send a notification again after anything but 2xx: Apple five times, over about six and a half days (in its sandbox
never), and Pub/Sub for as long as the subscription keeps messages.

If events are missing, look at the failed requests in the Traffic tab of the admin dashboard. `Signed by Google, but not for
this webhook (aud)` means that `GOOGLE_PLAY_PUSH_AUDIENCE` differs from the subscription, and `(email)` is the same for
`GOOGLE_PLAY_PUSH_EMAIL`. A `503` also has its cause in the server log.

## App Store

1. In App Store Connect, open the app and **App Information**, and set the **App Store Server Notifications** URL for
   production to `https://acode.app/api/store-notifications/app-store`. The sandbox URL is `https://dev.acode.app/api/store-notifications/app-store`,
   for tests. If it asks for a version, choose **Version 2**. Save. Apple needs a few minutes until it uses a new URL.
2. Ask Apple for a test, on the server. Only this needs the `APPLE_STORE_…` keys, as for sponsorships:

   ```bash
   node -e "require('dotenv').config(); const { APPLE_STORE_PRIVATE_KEY: key, APPLE_STORE_KEY_ID: id, APPLE_STORE_ISSUER_ID: issuer } = process.env; new (require('@apple/app-store-server-library').AppStoreServerAPIClient)(key, id, issuer, 'app.acode', 'Production').requestTestNotification().then(console.log, console.error)"
   ```

   The server log has `App Store event  event=TEST environment=Production …` once it arrived.

## Google Play

1. In a Google Cloud project, turn on the Pub/Sub API and create a topic. Give `google-play-developer-notifications@system.gserviceaccount.com` the
   role **Pub/Sub Publisher** on it.
2. Create a service account for the push requests. It needs no access to anything. If no push arrives, check that
   `service-<project number>@gcp-sa-pubsub.iam.gserviceaccount.com` has the role **Pub/Sub Service Agent** in the project (it is
   given with the Pub/Sub API), or give it **Service Account Token Creator** on the service account.
3. Create a **push** subscription of the topic, with `https://acode.app/api/store-notifications/google-play` as the endpoint.
   Turn on authentication with that service account, and set the audience to the same URL. Leave payload unwrapping off. Keep
   messages for 7 days, so that a longer outage loses nothing, let the subscription never expire, and retry with a backoff of
   10 to 600 seconds.
4. Set `GOOGLE_PLAY_PUSH_AUDIENCE` to the audience and `GOOGLE_PLAY_PUSH_EMAIL` to the address of the service account, and
   restart the server.
5. In Play Console, for **each** of the apps `com.foxdebug.acodefree` and `com.foxdebug.acode`: open **Monetize with Play >
   Monetization setup > Real-time developer notifications** and turn them on. Enter the full name of the topic
   (`projects/<project>/topics/<topic>`), and choose **Subscriptions, voided purchases, and all one-time products** (the
   smaller choice only reports refunds). Send a test notification, check that the server log has
   `Google Play event  event=test …`, and then **save the changes**: without that, no real event arrives.

Purchases of license testers look like paid ones in the log, because Google only marks them if they get a topic of their own.

What is set up, in the project `acode-editor-496418`: the topic `play-notifications`, the service account `play-push`, and the
subscriptions `play-notifications-prod` (`acode.app`) and `play-notifications-dev` (`dev.acode.app`). Both get every
notification of both apps, so a dev server acknowledges real purchases too, which does no harm.
