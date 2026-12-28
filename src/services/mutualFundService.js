/**
 * Free Indian Mutual Fund & SIP valuation using official AMFI NAV data via
 * `https://api.mfapi.in/` (no API key required).
 *
 * Every external call is time-bounded, cached and allowed to fail cleanly: a
 * fund whose NAV cannot be fetched is listed as unpriced and omitted from
 * totals rather than ever guessing a number.
 */
import { logger } from '../utils/logger.js';
import { recordFailure, recordSuccess } from '../utils/serviceHealth.js';

const MFAPI_BASE = 'https://api.mfapi.in/mf';
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; MeSarva/1.0)' };
const TIMEOUT_MS = 8000;
const SEARCH_TTL_MS = 24 * 60 * 60 * 1000;
const NAV_TTL_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

/** Strict numeric AMFI scheme code (5 to 7 digits). */
const SCHEME_CODE_PATTERN = /^\d{5,7}$/;
export const isValidSchemeCode = (value) => SCHEME_CODE_PATTERN.test(String(value ?? '').trim());

const searchCache = new Map();
const navCache = new Map();

export function clearMutualFundCaches() {
  searchCache.clear();
  navCache.clear();
}

function cached(store, key, ttl) {
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  store.delete(key);
  return undefined;
}

async function getJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: HEADERS, signal: controller.signal });
    if (!res.ok) throw new Error(`mutual fund provider returned ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Converts mfapi's `DD-MM-YYYY` into `YYYY-MM-DD`, or null if malformed. */
export function parseDmyDate(dmy) {
  const m = String(dmy ?? '').trim().match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (!m) return null;
  const [, dd, mm, yyyy] = m;
  return `${yyyy}-${mm}-${dd}`;
}

const NOISE_WORDS = new Set(['sip', 'monthly', 'weekly', 'quarterly', 'yearly', 'my', 'mutual', 'mf']);

function cleanSearchQuery(raw) {
  const words = String(raw ?? '')
    .replace(/[^a-z0-9\s&.-]/gi, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const meaningful = words.filter((w) => !NOISE_WORDS.has(w.toLowerCase()));
  return (meaningful.length ? meaningful : words).join(' ').slice(0, 100);
}

/**
 * Picks the best AMFI scheme match for a user-typed fund name.
 * Prefers Direct Plan + Growth by default unless the user explicitly asked for
 * Regular or IDCW/Dividend.
 */
export function pickBestScheme(query, candidates = []) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  const qLower = String(query ?? '').toLowerCase();
  const wantsRegular = /\bregular\b/.test(qLower);
  const wantsIdcw = /\b(idcw|dividend|payout|reinvest)\b/.test(qLower);
  const tokens = cleanSearchQuery(query)
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  let best = null;
  let bestScore = -Infinity;

  for (const item of candidates) {
    const code = String(item?.schemeCode ?? '').trim();
    const name = String(item?.schemeName ?? '').trim();
    if (!isValidSchemeCode(code) || !name) continue;
    const lower = name.toLowerCase();

    let score = 0;
    for (const token of tokens) {
      if (lower.includes(token)) score += 12;
    }

    const isDirect = /\bdirect\b/.test(lower);
    const isRegular = /\bregular\b/.test(lower);
    const isGrowth = /\bgrowth\b/.test(lower);
    const isIdcw = /\b(idcw|dividend|bonus|payout|reinvest)\b/.test(lower);
    const isSegregated = /\bsegregated\b/.test(lower);

    if (wantsRegular) {
      if (isRegular) score += 25;
      if (isDirect) score -= 10;
    } else {
      if (isDirect) score += 25;
      if (isRegular) score -= 10;
    }

    if (wantsIdcw) {
      if (isIdcw) score += 20;
    } else {
      if (isGrowth) score += 30;
      if (isIdcw) score -= 25;
    }

    if (isSegregated) score -= 40;
    // Slight preference for cleaner, shorter canonical scheme names on ties.
    score -= name.length * 0.02;

    if (score > bestScore) {
      bestScore = score;
      best = { schemeCode: code, schemeName: name };
    }
  }

  return best;
}

/** Resolves a fund name like "Parag Parikh Flexi Cap SIP" to its AMFI scheme code. */
export async function resolveSchemeCode(name) {
  const raw = String(name ?? '').trim();
  if (isValidSchemeCode(raw)) return raw;
  const cleaned = cleanSearchQuery(raw);
  if (cleaned.length < 2) return null;

  const cacheKey = raw.toLowerCase();
  const hit = cached(searchCache, cacheKey, SEARCH_TTL_MS);
  if (hit !== undefined) return hit;

  let resolved = null;
  try {
    let results = await getJson(`${MFAPI_BASE}/search?q=${encodeURIComponent(cleaned)}`);
    // If a verbose name returned nothing, retry with its first 3 keywords.
    if (!Array.isArray(results) || results.length === 0) {
      const shorter = cleaned.split(/\s+/).slice(0, 3).join(' ');
      if (shorter && shorter !== cleaned) {
        results = await getJson(`${MFAPI_BASE}/search?q=${encodeURIComponent(shorter)}`);
      }
    }
    const picked = pickBestScheme(raw, results);
    if (picked) resolved = picked.schemeCode;
  } catch (error) {
    logger.warn('Mutual fund scheme lookup failed');
    return null; // Never cache network blips.
  }

  searchCache.set(cacheKey, { at: Date.now(), value: resolved });
  return resolved;
}

/** Fetches and caches official AMFI daily NAV history for one scheme code. */
export async function getSchemeHistory(schemeCode) {
  const code = String(schemeCode ?? '').trim();
  if (!isValidSchemeCode(code)) return null;

  const hit = cached(navCache, code, NAV_TTL_MS);
  if (hit !== undefined) return hit;

  try {
    const payload = await getJson(`${MFAPI_BASE}/${encodeURIComponent(code)}`);
    const rawData = Array.isArray(payload?.data) ? payload.data : [];
    const entries = [];
    for (const row of rawData) {
      const dateKey = parseDmyDate(row?.date);
      const nav = Number(row?.nav);
      if (dateKey && Number.isFinite(nav) && nav > 0) {
        entries.push({ dateKey, nav });
      }
    }
    if (!entries.length) return null;

    // Guarantee newest-first order regardless of upstream ordering.
    entries.sort((a, b) => b.dateKey.localeCompare(a.dateKey));

    const history = {
      schemeCode: code,
      schemeName: String(payload?.meta?.scheme_name ?? '').trim(),
      fundHouse: String(payload?.meta?.fund_house ?? '').trim(),
      category: String(payload?.meta?.scheme_category ?? '').trim(),
      latest: entries[0],
      entries,
      byDate: new Map(entries.map((e) => [e.dateKey, e]))
    };

    navCache.set(code, { at: Date.now(), value: history });
    recordSuccess('prices');
    return history;
  } catch (error) {
    logger.warn('Mutual fund NAV fetch failed');
    recordFailure('prices', error.message);
    return null;
  }
}

export async function getSchemeHistories(codes) {
  const unique = [...new Set(codes.filter(isValidSchemeCode).map((c) => String(c).trim()))];
  const results = await Promise.all(unique.map((code) => getSchemeHistory(code)));
  const map = new Map();
  unique.forEach((code, i) => {
    if (results[i]) map.set(code, results[i]);
  });
  return map;
}

/**
 * Finds the applicable AMFI allotment NAV for an investment date `YYYY-MM-DD`.
 *
 * Uses exact trading-day NAV when present; if the date falls on a weekend or
 * market holiday, picks the next business day's NAV within 7 calendar days
 * (matching Indian mutual fund allotment rules). Dates newer than the latest
 * published NAV fall back to the latest NAV.
 */
export function navForDate(history, dateKey) {
  if (!history?.entries?.length || !dateKey) return null;
  const exact = history.byDate?.get(dateKey);
  if (exact) return exact;

  const entries = history.entries; // newest first
  if (dateKey >= entries[0].dateKey) return entries[0];

  // Find the earliest entry with entry.dateKey >= dateKey (next business day).
  let nextBusiness = null;
  let prevBusiness = null;
  for (const entry of entries) {
    if (entry.dateKey >= dateKey) {
      nextBusiness = entry;
    } else {
      prevBusiness = entry;
      break;
    }
  }

  if (nextBusiness) {
    const gapDays =
      (Date.parse(`${nextBusiness.dateKey}T00:00:00Z`) - Date.parse(`${dateKey}T00:00:00Z`)) / DAY_MS;
    if (gapDays <= 7) return nextBusiness;
  }
  return prevBusiness ?? nextBusiness ?? entries[0];
}

/**
 * Annualised XIRR (%) for irregular SIP / lump-sum cashflows.
 *
 * Outflows (investments) are negative; current portfolio value on the valuation
 * date is positive. Returns null when holding span is under 15 days (where
 * annualised numbers become meaningless noise) or if the series cannot converge.
 */
export function computeXirr(cashflows) {
  if (!Array.isArray(cashflows) || cashflows.length < 2) return null;

  const flows = cashflows
    .map((cf) => ({
      time: cf.date instanceof Date ? cf.date.getTime() : Date.parse(cf.date),
      amount: Number(cf.amount)
    }))
    .filter((cf) => Number.isFinite(cf.time) && Number.isFinite(cf.amount) && cf.amount !== 0)
    .sort((a, b) => a.time - b.time);

  const hasNeg = flows.some((f) => f.amount < 0);
  const hasPos = flows.some((f) => f.amount > 0);
  if (!hasNeg || !hasPos) return null;

  const t0 = flows[0].time;
  const spanDays = (flows[flows.length - 1].time - t0) / DAY_MS;
  if (spanDays < 15) return null;

  const years = flows.map((f) => (f.time - t0) / (365 * DAY_MS));
  const npv = (rate) => {
    const base = 1 + rate;
    if (base <= 0) return Number.NaN;
    let total = 0;
    for (let i = 0; i < flows.length; i += 1) {
      total += flows[i].amount / base ** years[i];
    }
    return total;
  };
  const dNpv = (rate) => {
    const base = 1 + rate;
    if (base <= 0) return Number.NaN;
    let total = 0;
    for (let i = 0; i < flows.length; i += 1) {
      if (years[i] === 0) continue;
      total -= (years[i] * flows[i].amount) / base ** (years[i] + 1);
    }
    return total;
  };

  // 1. Try Newton-Raphson from a realistic 12% initial guess.
  let rate = 0.12;
  for (let i = 0; i < 50; i += 1) {
    const val = npv(rate);
    if (!Number.isFinite(val)) break;
    if (Math.abs(val) < 1e-6) {
      const pct = Math.round(rate * 10000) / 100;
      return pct >= -99 && pct <= 1000 ? pct : null;
    }
    const slope = dNpv(rate);
    if (!Number.isFinite(slope) || Math.abs(slope) < 1e-12) break;
    const next = rate - val / slope;
    if (!Number.isFinite(next) || next <= -0.99 || next > 10) break;
    rate = next;
  }

  // 2. Safeguarded bisection fallback over [-0.99, 10].
  let lo = -0.99;
  let hi = 10;
  let fLo = npv(lo);
  let fHi = npv(hi);
  if (!Number.isFinite(fLo) || !Number.isFinite(fHi) || fLo * fHi > 0) return null;

  for (let i = 0; i < 70; i += 1) {
    const mid = (lo + hi) / 2;
    const fMid = npv(mid);
    if (!Number.isFinite(fMid)) return null;
    if (Math.abs(fMid) < 1e-6 || hi - lo < 1e-7) {
      const pct = Math.round(mid * 10000) / 100;
      return pct >= -99 && pct <= 1000 ? pct : null;
    }
    if (fLo * fMid <= 0) {
      hi = mid;
      fHi = fMid;
    } else {
      lo = mid;
      fLo = fMid;
    }
  }
  return null;
}
