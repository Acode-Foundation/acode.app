const { FALLBACK_CURRENCY } = require('./currencyMap');
const { getSubunitDigits, getCurrencySymbol } = require('./currencyMap');
const log = require('./log')('rates');

const CACHE_TTL = 3600000;
const API_URL = `https://v6.exchangerate-api.com/v6/${process.env.EXCHANGERATE_API}/latest/INR`;

if (!process.env.EXCHANGERATE_API) {
  log.error('EXCHANGERATE_API is not set, so prices stay in INR');
}

let cache = {
  rates: null,
  timestamp: 0,
};

async function fetchRates() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);

  try {
    const response = await fetch(API_URL, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`ExchangeRate-API responded with status ${response.status}`);
    }

    const data = await response.json();
    if (!data.conversion_rates || typeof data.conversion_rates !== 'object') {
      throw new Error('Invalid response format from ExchangeRate-API');
    }

    cache = {
      rates: data.conversion_rates,
      timestamp: Date.now(),
    };

    return data.conversion_rates;
  } finally {
    clearTimeout(timeout);
  }
}

async function getRates() {
  if (cache.rates && Date.now() - cache.timestamp < CACHE_TTL) {
    return { rates: cache.rates, cached: true };
  }

  try {
    const rates = await fetchRates();
    return { rates, cached: false };
  } catch (error) {
    if (cache.rates) {
      log.warn('Exchange rates not refreshed, older ones are used', { error });
      return { rates: cache.rates, cached: true, stale: true };
    }

    log.error('Exchange rates not loaded, prices stay in INR', { error });
    return null;
  }
}

async function convertPrice(amountInINR, targetCurrency) {
  if (amountInINR == null || Number.isNaN(Number(amountInINR))) {
    throw new Error(`Invalid amount: ${amountInINR}`);
  }

  const amount = Number(amountInINR);
  if (amount <= 0) {
    throw new Error(`Invalid amount: ${amount}`);
  }

  if (!targetCurrency || typeof targetCurrency !== 'string') {
    throw new Error(`Invalid target currency: ${targetCurrency}`);
  }

  const target = targetCurrency.toUpperCase();

  if (target === 'INR') {
    return {
      rate: 1,
      amount,
      cached: true,
      currency: 'INR',
      symbol: '₹',
    };
  }

  const result = await getRates();
  if (!result) {
    return {
      rate: 1,
      amount,
      currency: 'INR',
      symbol: '₹',
      cached: false,
      fallback: true,
    };
  }

  const rate = result.rates[target];
  if (!rate || Number.isNaN(Number(rate))) {
    if (target === FALLBACK_CURRENCY) {
      throw new Error(`Exchange rate not available for ${FALLBACK_CURRENCY}`);
    }
    return convertPrice(amountInINR, FALLBACK_CURRENCY);
  }

  const subunitDigits = getSubunitDigits(target) ?? 2;
  const multiplier = 10 ** subunitDigits;
  const raw = amount * Number(rate);
  const convertedAmount = Math.max(Math.round(raw * multiplier) / multiplier, 1);

  return {
    currency: target,
    rate: Number(rate),
    cached: result.cached,
    amount: convertedAmount,
    symbol: getCurrencySymbol(target),
  };
}

async function refreshRates() {
  try {
    await fetchRates();
  } catch (error) {
    log.error('Exchange rates not refreshed', { error });
    throw error;
  }
}

function clearCache() {
  cache = {
    rates: null,
    timestamp: 0,
  };
}

module.exports = {
  convertPrice,
  refreshRates,
  clearCache,
  getRates,
  CACHE_TTL,
};
