import PolicyPage from 'components/policyPage';

/**
 * How to delete an account, for people who aren't signed in: Google Play links to this page from the store listing.
 * What it says is deleted or kept must match `delete` in `server/entities/user.js`.
 */
export default function DeleteAccountPage() {
  return (
    <PolicyPage id='delete-account'>
      <h1>Delete your account</h1>
      <p>
        You can delete your Acode account at any time. This page covers the Acode apps on Google Play and in the App Store, and this website. All of
        them are made by <strong>Foxbiz Software Pvt. Ltd.</strong>
      </p>
      <h2>How to delete your account</h2>
      <ol>
        <li>
          Open <a href='/profile/edit'>your profile settings</a> and sign in. You can also get there from the app: open the sidebar, tap the account
          icon at the bottom, then <strong>Settings</strong>.
        </li>
        <li>
          At the bottom of the page, under <strong>Delete account</strong>, choose <strong>Send deletion code</strong>. We email you a six-digit code.
        </li>
        <li>
          Enter the code within 10 minutes, choose <strong>Permanently delete account</strong>, and confirm.
        </li>
      </ol>
      <p>
        Your account is deleted right away. <strong>This cannot be undone.</strong>
      </p>
      <p>
        If you can't sign in, <a href='/change-password?mode=reset'>reset your password</a> with the email address of your account. This also works if
        you signed up with GitHub, Google, or Apple.
      </p>
      <p>
        If that doesn't work or you can't get the code, write to <a href='mailto:contact@acode.app'>contact@acode.app</a> and ask us to delete your
        account. Use the email address of your account if you can. Otherwise, we have to ask you to show that the account is yours. We typically
        respond within 3-5 business days.
      </p>
      <h2>Before you delete it</h2>
      <ul>
        <li>
          <strong>Purchases on this website:</strong> you lose Acode Pro and plugins that you paid for on acode.app, also if the app sent you here to
          pay. A new account can't get them back. If you want a refund, <a href='/refund'>ask for it</a> first.
        </li>
        <li>
          <strong>Purchases in the App Store or on Google Play:</strong> these belong to your store account and keep working in the app. You can ask
          us to <a href='/link-pro'>add Acode Pro</a> to another Acode account.
        </li>
        <li>
          <strong>Sponsorships:</strong> those that you bought on this website while signed in are no longer shown.
        </li>
        <li>
          <strong>Your plugins:</strong> they stay public, but we can't pay you for them any more, because your payment details are deleted. Wait
          until your last payout is marked as paid on your <a href='/earnings'>earnings page</a>. You lose a balance that is below the minimum for a
          payout. Delete or transfer plugins that you don't want to stay public.
        </li>
      </ul>
      <h2>What we delete</h2>
      <ul>
        <li>Your name, email address, password, profile picture, and the links on your profile</li>
        <li>The GitHub, Google, and Apple sign-ins linked to your account</li>
        <li>Your sign-ins on all devices, and your API keys</li>
        <li>Your saved payment details, such as a bank account or PayPal address</li>
        <li>The settings that settings sync saved, with their earlier versions</li>
        <li>Your requests to link Acode Pro, with the receipts</li>
        <li>The name, email address, website, and tagline of sponsorships that you bought on this website while signed in</li>
      </ul>
      <p>Acode can still be listed in your settings at GitHub, Google, or Apple. You can remove it there.</p>
      <h2>What we keep</h2>
      <ul>
        <li>
          <strong>Plugins, reviews, and replies</strong> that you published stay public. Your account name on them changes to "Deleted User". Plugin
          pages and files stay as you uploaded them, with any name, email address, or link that you wrote in them, such as in the list of
          contributors. Plugins that are not public, for example because you deleted them, stay hidden, but we keep their details and files. Write to
          us to have them removed.
        </li>
        <li>
          <strong>Records of purchases, payments, and earnings</strong> stay without your name and email address. They contain, for example, the
          product, date, amount, order number, and the number of your deleted account. We need them for accounting, refunds, and payouts to plugin
          developers, so they have no fixed end date.
        </li>
        <li>
          <strong>Records about plugins and their developers</strong> stay with the number of your deleted account and have no fixed end date:
          security checks, transfers, and decisions about developer accounts.
        </li>
        <li>
          <strong>Plugin downloads</strong> are stored with a device ID and an IP address, but not with your account. We delete them after about three
          months.
        </li>
        <li>
          <strong>Server logs</strong> can contain the number of your deleted account for some time.
        </li>
        <li>
          <strong>The logo of a sponsorship</strong> that you bought on this website while signed in is no longer shown on our pages, but the file can
          still be opened at its old address. To have it removed, write to us before you delete your account.
        </li>
        <li>
          <strong>Sponsorships that you bought in the app or without signing in</strong> are not linked to your account, so they stay. Write to us to
          have their name, email address, website, and logo removed.
        </li>
      </ul>
      <p>
        Apple, Google, PayPal, and Razorpay keep their own records of payments. Files, settings, and plugins on your device stay there, and the app
        signs you out.
      </p>
      <h2>Delete other data</h2>
      <p>
        You don't need an account to ask us to delete data. Write to <a href='mailto:contact@acode.app'>contact@acode.app</a> and tell us which data
        you mean. We may have to keep some of it, such as records of payments. Our <a href='/policy'>Privacy Policy</a> has more about how we use your
        data.
      </p>
    </PolicyPage>
  );
}
