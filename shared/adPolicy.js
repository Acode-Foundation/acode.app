// Account flows also omit the site's own promotional banners and upgrade button.
function isAccountRoute(pathname) {
  return /^\/(?:login|register|logout|change-password|api-keys|transfer-plugin|(?:profile|user)\/edit|add-payment-method(?:\/[^/]*)?|oauth(?:\/.*)?)\/?$/i.test(
    pathname,
  );
}

// The admin panel has its own title bar instead of the site navigation.
function isAdminRoute(pathname) {
  return /^\/admin(?:\/|$)/i.test(pathname);
}

// The sponsors page shows sponsors only: no Google ads and no promotional banner. The admin panel has no banner
// either, so that admins at work don't count as impressions.
function isPromotionFreeRoute(pathname) {
  return /^\/sponsors\/?$/i.test(pathname) || isAdminRoute(pathname) || isAccountRoute(pathname);
}

function isAdFreeRoute(pathname) {
  // Router reloads across this boundary so an already-loaded ad SDK cannot run on ad-free pages.
  return (
    /^\/(?:index\.html?\/?)?$/i.test(pathname) ||
    /^\/(?:policy|terms|refund|about|contact)\/?$/i.test(pathname) ||
    /^\/faqs(?:\/|$)/i.test(pathname) ||
    isPromotionFreeRoute(pathname)
  );
}

module.exports = { isAccountRoute, isAdminRoute, isAdFreeRoute, isPromotionFreeRoute };
