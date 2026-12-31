/**
 * What is taken from a sale, as a share of its price. Google's reports have the exact fee once a month is over, everything else
 * is an estimate with these.
 */
module.exports = {
  /** 15%, and about 1.8% of tax that Google keeps from the account (September to November 2026). */
  GOOGLE_FEE: 0.168,
  /** App Store Small Business Program. It is 30% without it. Apple doesn't tell the fee of a purchase. */
  APPLE_FEE: 0.15,
  /** Razorpay with 18% GST on its fee: 2% for payments in INR, and 3% for the others. */
  RAZORPAY_FEE: 0.0236,
  RAZORPAY_FOREIGN_FEE: 0.0354,
  /** The shares of a developer, as in calcEarnings.js: of the price on the website, and of what is left after Google's fee. */
  DEVELOPER_WEBSITE: 0.7,
  DEVELOPER_GOOGLE: 0.85,
  /** INR for a download in the free app. */
  DEVELOPER_DOWNLOAD: 0.012,
};
