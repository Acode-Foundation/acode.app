// Account flows also omit the site's own promotional banners and upgrade button.
function isAccountRoute(pathname) {
  return /^\/(?:login|register|logout|change-password|api-keys|transfer-plugin|link-pro|(?:profile|user)\/edit|add-payment-method(?:\/[^/]*)?|oauth(?:\/.*)?)\/?$/i.test(
    pathname,
  );
}

// The admin panel has its own title bar instead of the site navigation.
function isAdminRoute(pathname) {
  return /^\/admin(?:\/|$)/i.test(pathname);
}

// The admin panel has no promotional banner, so that admins at work don't count as impressions.
function isPromotionFreeRoute(pathname) {
  return isAdminRoute(pathname) || isAccountRoute(pathname);
}

function isAdFreeRoute(pathname) {
  // The router reloads on the way to these pages if the ad SDK is loaded, because it can't be unloaded.
  return (
    /^\/(?:index\.html?\/?)?$/i.test(pathname) ||
    /^\/(?:policy|terms|refund|delete-account|about|contact)\/?$/i.test(pathname) ||
    /^\/faqs(?:\/|$)/i.test(pathname) ||
    // Sponsors don't share their pages with Google ads, only with our own promotions. Google's full-screen ads would
    // also interrupt who is about to pay.
    /^\/(?:sponsors|become-sponsor)\/?$/i.test(pathname) ||
    isPromotionFreeRoute(pathname)
  );
}

module.exports = { isAccountRoute, isAdminRoute, isAdFreeRoute, isPromotionFreeRoute };
