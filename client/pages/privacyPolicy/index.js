import PolicyPage from 'components/policyPage';

export default function PrivacyPolicy() {
  return (
    <PolicyPage id='privacy-policy'>
      <h1>Privacy Policy</h1>
      <p className='policy-meta'>
        <strong>Last Updated:</strong> December 29, 2026
      </p>
      <h2>Introduction</h2>
      <p>
        Your privacy is important to us. This Privacy Policy outlines how we collect, use, and protect your personal information when you use our
        website and app.
      </p>
      <h2>Information Collection</h2>
      <p>
        We collect your name, email address, optional Github user ID, optional website, and password when you create a developer account. We also
        collect your bank account details or PayPal email address if you add them to receive payments for your plugin sales and download count.
      </p>
      <p>
        You can use the app without an account. When you install a plugin, the app sends us a device ID, and we store it with your IP address for
        about three months to count downloads. Services run by others, such as Google Play, the App Store, and AdMob, may collect personal data
        themselves.
      </p>
      <p>
        The app counts how often its Acode Pro page is opened, how often the buy button is tapped, and how many purchases follow. We store only daily
        totals for each platform and for the part of the app that led to the page. These totals contain no user, device, or IP address information.
      </p>
      <h2>Purchases from the App Store and Google Play</h2>
      <p>
        When you are signed in to your Acode account in the app, the app sends us your purchases of Acode Pro and, on Android, of plugins. This
        happens automatically, so that what you bought also works on your other devices. We check each purchase with the store. A purchase can belong
        to one Acode account only, and the first one keeps it.
      </p>
      <p>
        With your account, we store what you bought, the store, the order or transaction number, the date, and the status. For plugins, we also store
        the amount and the code that Google Play uses for the purchase. The stores do not give us your card details. If a store refunds a purchase, we
        remove it from your account.
      </p>
      <p>
        If you ask us <a href='/link-pro'>on our website</a> to link Acode Pro, you also send us your receipt. You can cover your address and card
        details on it. Only our admins can see it. We delete it about 30 days after we decide on your request, or at once if you withdraw the request
        or delete your account.
      </p>
      <p>
        If you do not want your purchases linked, use the app without signing in. They keep working through your Google or Apple account. Signing out
        does not remove purchases that are already linked. We record plugin purchases without an account too, because their developers are paid for
        them.
      </p>
      <p>
        We keep linked purchases while you have your account. Refunded or cancelled plugin purchases are deleted after about 30 days. If you delete
        your account, we delete the linked Acode Pro purchases. Records of plugin purchases stay, but are no longer connected to you. To have Acode
        Pro removed from your account, write to <a href='mailto:contact@acode.app'>contact@acode.app</a>. We then keep a note of the order, so that
        the app does not link it again.
      </p>
      <h2>Use of Information</h2>
      <p>
        We use your personal information to provide you with our services, manage your account, and process payments for your plugin sales. We do not
        sell your personal information.
      </p>
      <p>
        Your public profile shows your name, picture, the links you add, and whether you have Acode Pro. Developers see the order number, date, and
        amount of their plugins' sales, but not who bought them. Apart from that, we share personal information only to check purchases with the
        stores, to process payments, to send you emails, with the services described in this policy, and as required by law.
      </p>
      <h2>Plugin Guidelines</h2>
      <h3>Monetization Interference</h3>
      <p>
        Plugins that interfere with or disrupt the app's monetization methods, including but not limited to plugins that disable, block, or alter
        advertisements, are strictly prohibited. Any developer found to be distributing or promoting such plugins will face potential account
        suspension or other appropriate actions.
      </p>
      <h2>Cookies and privacy choices</h2>
      <p>
        Essential cookies support sign-in, account sessions, and security checks during Google or Apple sign-in. They remain enabled when you reject
        optional cookies.
      </p>
      <p>
        With your permission, we use Google Analytics to understand website usage and Google AdSense to display advertising. These services may use
        cookies and process information about your visits. Advertising may require an additional regional consent choice from Google. Your choice on
        this website does not override that choice.
      </p>
      <p>
        You can accept, reject, or choose Analytics and Advertising separately. Optional services stay off until you enable them. Open{' '}
        <strong>Cookie settings</strong> in the footer to change your preferences at any time. Withdrawing permission reloads the page to stop
        services already running. Other open tabs apply the updated choice; if advertising is already running, they ask you to save unfinished work
        and reload. We store your preferences in your browser for 180 days, separately on each site origin. Clearing browser storage resets your
        choice. Sign-in continues to work when you reject optional cookies.
      </p>
      <h2>Data Security</h2>
      <p>
        We take reasonable measures to protect your personal information from unauthorized access, use, or disclosure. However, no system can
        guarantee complete security.
      </p>
      <p>
        At our website/application, we value your privacy and understand the importance of providing you with control over your personal information.
        If you have any concerns regarding the data that we collect from you, including device ID, we offer you the right to request for the deletion
        of such data. You can do this by emailing us at <a href='mailto:contact@acode.app'>contact@acode.app</a>. Upon receiving your request, we will
        make sure to delete the relevant data within a reasonable time frame, in accordance with applicable laws and regulations. Please note that
        certain data may be exempt from such requests, such as data necessary for legal compliance, fraud prevention, or to ensure the security of our
        website/application. We will notify you if any of these exemptions apply to your request.
      </p>
      <h2>Deleting your account</h2>
      <p>
        You can delete your account yourself. <a href='/delete-account'>Delete your account</a> explains how, what is deleted, and what we keep and
        for how long.
      </p>
      <h2>Changes to this Policy</h2>
      <p>
        We may update this Privacy Policy from time to time. If we make changes, we will notify you by revising the date at the top of this policy.
        Your continued use of our services after any changes indicates your acceptance of the new policy.
      </p>
      <h2>Contact Us</h2>
      <p>If you have any questions about this Privacy Policy, please contact us.</p>
    </PolicyPage>
  );
}
