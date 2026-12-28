/** All investment reads and writes. */
import { Investment } from '../models/Investment.js';
import { InvestmentPlan } from '../models/InvestmentPlan.js';
import { ApiError } from '../utils/ApiError.js';
import { toObjectId } from '../utils/ids.js';
import { endOfDay, resolveRange, toDateKey, toMonthKey } from '../utils/dates.js';
import { keywordFilter } from '../utils/search.js';
import { INVESTMENT_STATUSES, MUTUAL_FUND_TYPES, QUANTITY_TYPES } from '../config/constants.js';
import { getQuotes, resolveSymbol, isValidSymbol } from './marketService.js';
import {
  computeXirr,
  getSchemeHistories,
  isValidSchemeCode,
  navForDate,
  resolveSchemeCode
} from './mutualFundService.js';

const SEARCH_FIELDS = ['instrument', 'note', 'type', 'status'];

/** Statuses that represent an already-attempted/settled payment (invalid for future dates). */
const SETTLED_STATUSES = new Set(['successful', 'failed', 'refunded']);

/** True when `value` falls on a calendar day strictly after `now` (in server timezone). */
export function isFuturePaymentDate(value, now = new Date()) {
  if (!value) return false;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return false;
  const ref = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  return toDateKey(parsed) > toDateKey(ref);
}

/** Rejects marking a future-dated investment as successful, failed or refunded. */
export function assertValidPaymentDateStatus(date, status = 'successful', now = new Date()) {
  const effectiveStatus = status || 'successful';
  if (SETTLED_STATUSES.has(effectiveStatus) && isFuturePaymentDate(date, now)) {
    throw ApiError.badRequest(
      `A future-dated investment cannot be marked "${effectiveStatus}" yet. Use "scheduled" until the payment date arrives.`
    );
  }
}

/**
 * Legacy investments stored before payment lifecycle tracking have no `status`
 * field and are treated as `successful` (realised). Scheduled, pending, failed,
 * refunded AND any future-dated entries are excluded from realised totals.
 */
export const REALISED_INVESTMENT_FILTER = {
  $or: [{ status: 'successful' }, { status: { $exists: false } }, { status: null }]
};

export const realisedDateBounds = (from, to, now = new Date()) => {
  const cap = endOfDay(now);
  return { $gte: from, $lte: to > cap ? cap : to };
};

export const isRealisedInvestment = (row, now = new Date()) =>
  (!row?.status || row.status === 'successful') && !isFuturePaymentDate(row?.date, now);

export async function createInvestment(userId, input, { source = 'manual', agentRun = null } = {}) {
  const status = input.status ?? 'successful';
  const date = input.date ?? new Date();
  assertValidPaymentDateStatus(date, status);

  let planId = null;
  if (input.plan) {
    const owned = await InvestmentPlan.findOne({ _id: input.plan, user: userId }).lean();
    if (!owned) throw ApiError.notFound('Investment plan not found');
    planId = owned._id;
  }

  return Investment.create({
    user: userId,
    amount: input.amount,
    type: input.type ?? 'other',
    instrument: input.instrument ?? '',
    quantity: input.quantity ?? null,
    symbol: input.symbol ?? '',
    status,
    plan: planId,
    scheduledFor: input.scheduledFor ?? '',
    note: input.note ?? '',
    date,
    source,
    agentRun
  });
}

export function createInvestments(userId, inputs, options) {
  return Promise.all(inputs.map((input) => createInvestment(userId, input, options)));
}

export async function listInvestments(
  userId,
  { range = 'year', type, status, plan, keywords, amount, sort = 'recent', limit = 50, offset = 0 } = {}
) {
  const { from, to } = resolveRange(range);
  const filter = {
    user: userId,
    date: { $gte: from, $lte: to },
    ...keywordFilter(SEARCH_FIELDS, keywords)
  };
  if (type) filter.type = type;
  if (plan) filter.plan = toObjectId(plan);
  if (amount) filter.amount = amount;
  if (status && status !== 'all' && INVESTMENT_STATUSES.includes(status)) {
    if (status === 'successful') {
      filter.date = realisedDateBounds(from, to);
      filter.$and = [...(filter.$and ?? []), REALISED_INVESTMENT_FILTER];
    } else if (status === 'scheduled') {
      const cap = endOfDay(new Date());
      filter.$and = [
        ...(filter.$and ?? []),
        {
          $or: [
            { status: 'scheduled' },
            { $and: [REALISED_INVESTMENT_FILTER, { date: { $gt: cap } }] }
          ]
        }
      ];
    } else {
      filter.status = status;
    }
  }
  const order = sort === 'largest'
    ? { amount: -1, date: -1, _id: -1 }
    : { date: -1, createdAt: -1, _id: -1 };

  const [rawItems, total] = await Promise.all([
    Investment.find(filter).sort(order).skip(offset).limit(limit).lean(),
    Investment.countDocuments(filter)
  ]);

  const now = new Date();
  const items = rawItems.map((row) => {
    const stored = row.status || 'successful';
    const effective =
      stored === 'successful' && isFuturePaymentDate(row.date, now) ? 'scheduled' : stored;
    return {
      ...row,
      status: effective,
      plan: row.plan ?? null,
      scheduledFor: row.scheduledFor ?? ''
    };
  });

  return { items, total };
}

export async function deleteInvestment(userId, id) {
  const deleted = await Investment.findOneAndDelete({ _id: id, user: userId });
  if (!deleted) throw ApiError.notFound('Investment not found');
  return deleted;
}

export async function updateInvestment(userId, id, input) {
  const existing = await Investment.findOne({ _id: id, user: userId }).lean();
  if (!existing) throw ApiError.notFound('Investment not found');

  const changes = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined)
  );
  const nextDate = changes.date !== undefined ? changes.date : existing.date;
  const nextStatus = changes.status !== undefined ? changes.status : (existing.status || 'successful');
  assertValidPaymentDateStatus(nextDate, nextStatus);

  if (changes.plan) {
    const owned = await InvestmentPlan.findOne({ _id: changes.plan, user: userId }).lean();
    if (!owned) throw ApiError.notFound('Investment plan not found');
    changes.plan = owned._id;
  }
  const updated = await Investment.findOneAndUpdate(
    { _id: id, user: userId },
    { $set: changes },
    { new: true, runValidators: true }
  );
  if (!updated) throw ApiError.notFound('Investment not found');
  return updated;
}

/**
 * What the holdings that have a unit count are worth right now.
 *
 * Only rows with a quantity can be valued — without one there is no way to know
 * how many units a rupee amount bought. Rows whose price cannot be fetched come
 * back with `quote: null` and are left out of the totals rather than guessed at.
 */
export async function valueHoldings(userId, { range = 'all', currency = 'INR' } = {}) {
  const { from, to, label } = resolveRange(range);

  const rows = await Investment.find({
    user: userId,
    type: { $in: QUANTITY_TYPES },
    quantity: { $gt: 0 },
    date: realisedDateBounds(from, to),
    ...REALISED_INVESTMENT_FILTER
  })
    .sort({ date: -1 })
    .lean();

  if (rows.length === 0) {
    return { range: label, holdings: [], totals: emptyTotals(currency), checkedAt: new Date().toISOString() };
  }

  // Anything missing a ticker gets one looked up from its name, then saved so
  // the lookup only ever happens once per holding.
  await Promise.all(
    rows.map(async (row) => {
      if (isValidSymbol(row.symbol)) return;
      const found = await resolveSymbol(row.instrument, { preferCurrency: currency });
      if (!found) return;
      row.symbol = found;
      await Investment.updateOne({ _id: row._id, user: userId }, { $set: { symbol: found } });
    })
  );

  const quotes = await getQuotes(rows.map((r) => r.symbol));

  const holdings = rows.map((row) => {
    const quote = quotes.get((row.symbol ?? '').toUpperCase()) ?? null;
    const buyPrice = row.amount / row.quantity;

    if (!quote) {
      return {
        _id: String(row._id),
        instrument: row.instrument,
        symbol: row.symbol ?? '',
        quantity: row.quantity,
        invested: round(row.amount),
        buyPrice: round(buyPrice),
        date: row.date,
        quote: null
      };
    }

    const value = quote.price * row.quantity;
    const change = value - row.amount;

    return {
      _id: String(row._id),
      instrument: row.instrument,
      symbol: quote.symbol,
      quantity: row.quantity,
      invested: round(row.amount),
      buyPrice: round(buyPrice),
      date: row.date,
      quote: {
        price: round(quote.price),
        currency: quote.currency,
        exchange: quote.exchange,
        value: round(value),
        change: round(change),
        changePercent: row.amount ? round((change / row.amount) * 100) : 0,
        at: quote.at
      }
    };
  });

  // Only same-currency holdings are summed. Adding a USD gain to an INR one
  // would produce a confident number that means nothing.
  const priced = holdings.filter((h) => h.quote);
  const summable = priced.filter((h) => !h.quote.currency || h.quote.currency === currency);

  const invested = summable.reduce((sum, h) => sum + h.invested, 0);
  const value = summable.reduce((sum, h) => sum + h.quote.value, 0);

  return {
    range: label,
    holdings,
    totals: {
      currency,
      counted: summable.length,
      unpriced: holdings.length - priced.length,
      otherCurrency: priced.length - summable.length,
      invested: round(invested),
      value: round(value),
      change: round(value - invested),
      changePercent: invested ? round(((value - invested) / invested) * 100) : 0
    },
    checkedAt: new Date().toISOString()
  };
}

const emptyTotals = (currency) => ({
  currency,
  counted: 0,
  unpriced: 0,
  otherCurrency: 0,
  invested: 0,
  value: 0,
  change: 0,
  changePercent: 0
});

const round = (n) => Math.round(n * 100) / 100;
const round4 = (n) => Math.round(n * 10000) / 10000;

/**
 * Live AMFI NAV valuation for Indian mutual funds and SIPs.
 *
 * Groups realised SIP / mutual_fund / liquid_fund rows by recurring plan (when
 * linked) or by fund name, estimates units per instalment from the allotment-
 * day AMFI NAV (or uses exact stored `quantity` if present), and calculates
 * current value, profit/loss and annualised XIRR.
 */
export async function valueMutualFunds(userId, { range = 'all' } = {}) {
  const { from, to, label } = resolveRange(range);

  const [rows, plans] = await Promise.all([
    Investment.find({
      user: userId,
      type: { $in: MUTUAL_FUND_TYPES },
      date: realisedDateBounds(from, to),
      ...REALISED_INVESTMENT_FILTER
    })
      .sort({ date: 1, _id: 1 })
      .lean(),
    InvestmentPlan.find({ user: userId }).lean()
  ]);

  if (rows.length === 0) {
    return {
      range: label,
      funds: [],
      totals: {
        currency: 'INR',
        counted: 0,
        unpriced: 0,
        invested: 0,
        value: 0,
        change: 0,
        changePercent: 0,
        xirr: null
      },
      checkedAt: new Date().toISOString()
    };
  }

  const planById = new Map(plans.map((p) => [String(p._id), p]));
  const groups = new Map();

  for (const row of rows) {
    const linkedPlan = row.plan ? planById.get(String(row.plan)) : null;
    const displayName =
      linkedPlan?.instrument?.trim() ||
      linkedPlan?.name?.trim() ||
      row.instrument?.trim() ||
      'Unnamed fund';
    const key = linkedPlan
      ? `plan:${String(linkedPlan._id)}`
      : `fund:${displayName.toLowerCase()}`;

    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        name: linkedPlan?.name?.trim() || displayName,
        instrument: displayName,
        planId: linkedPlan ? String(linkedPlan._id) : null,
        schemeCode: isValidSchemeCode(linkedPlan?.symbol)
          ? String(linkedPlan.symbol).trim()
          : isValidSchemeCode(row.symbol)
            ? String(row.symbol).trim()
            : '',
        rows: []
      };
      groups.set(key, group);
    } else if (!group.schemeCode && isValidSchemeCode(row.symbol)) {
      group.schemeCode = String(row.symbol).trim();
    }
    group.rows.push(row);
  }

  // Resolve missing AMFI scheme codes in parallel and remember them on the plan
  // or first row so future refreshes skip search.
  const groupList = [...groups.values()];
  await Promise.all(
    groupList.map(async (group) => {
      if (isValidSchemeCode(group.schemeCode)) return;
      if (!group.instrument || group.instrument === 'Unnamed fund') return;
      const code = await resolveSchemeCode(group.instrument);
      if (!code) return;
      group.schemeCode = code;
      if (group.planId) {
        await InvestmentPlan.updateOne(
          { _id: group.planId, user: userId },
          { $set: { symbol: code } }
        ).catch(() => {});
      } else if (group.rows[0]?._id) {
        await Investment.updateOne(
          { _id: group.rows[0]._id, user: userId },
          { $set: { symbol: code } }
        ).catch(() => {});
      }
    })
  );

  const histories = await getSchemeHistories(groupList.map((g) => g.schemeCode));

  const portfolioFlows = [];
  let latestPortfolioDate = null;
  let totalInvested = 0;
  let totalValue = 0;
  let counted = 0;
  let unpriced = 0;

  const funds = groupList.map((group) => {
    const invested = round(group.rows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0));
    const history = group.schemeCode ? histories.get(group.schemeCode) ?? null : null;

    if (!history) {
      unpriced += 1;
      return {
        key: group.key,
        name: group.name,
        planId: group.planId,
        schemeCode: group.schemeCode,
        schemeName: '',
        fundHouse: '',
        category: '',
        instalments: group.rows.length,
        invested,
        units: null,
        unitsEstimated: false,
        avgNav: null,
        latestNav: null,
        latestNavDate: null,
        value: null,
        change: null,
        changePercent: null,
        xirr: null,
        priced: false
      };
    }

    let units = 0;
    let unitsEstimated = false;
    const cashflows = [];

    for (const row of group.rows) {
      const amt = Number(row.amount) || 0;
      const dateKey = toDateKey(row.date);
      if (row.quantity && row.quantity > 0) {
        units += Number(row.quantity);
      } else {
        const navPoint = navForDate(history, dateKey);
        if (navPoint && navPoint.nav > 0) {
          units += amt / navPoint.nav;
          unitsEstimated = true;
        }
      }
      if (amt > 0) {
        cashflows.push({ date: `${dateKey}T12:00:00Z`, amount: -amt });
        portfolioFlows.push({ date: `${dateKey}T12:00:00Z`, amount: -amt });
      }
    }

    const latestNav = history.latest.nav;
    const latestNavDate = history.latest.dateKey;
    const value = round(units * latestNav);
    const change = round(value - invested);
    const changePercent = invested > 0 ? round((change / invested) * 100) : 0;
    const avgNav = units > 0 ? round4(invested / units) : null;

    cashflows.push({ date: `${latestNavDate}T12:00:00Z`, amount: value });
    const xirr = computeXirr(cashflows);

    if (!latestPortfolioDate || latestNavDate > latestPortfolioDate) {
      latestPortfolioDate = latestNavDate;
    }

    counted += 1;
    totalInvested = round(totalInvested + invested);
    totalValue = round(totalValue + value);

    return {
      key: group.key,
      name: group.name,
      planId: group.planId,
      schemeCode: history.schemeCode,
      schemeName: history.schemeName,
      fundHouse: history.fundHouse,
      category: history.category,
      instalments: group.rows.length,
      invested,
      units: round4(units),
      unitsEstimated,
      avgNav,
      latestNav: round4(latestNav),
      latestNavDate,
      value,
      change,
      changePercent,
      xirr,
      priced: true
    };
  });

  funds.sort((a, b) => Number(b.priced) - Number(a.priced) || b.invested - a.invested);

  const portfolioXirr =
    counted > 0 && latestPortfolioDate
      ? computeXirr([
          ...portfolioFlows,
          { date: `${latestPortfolioDate}T12:00:00Z`, amount: totalValue }
        ])
      : null;

  const totalChange = round(totalValue - totalInvested);

  return {
    range: label,
    funds,
    totals: {
      currency: 'INR',
      counted,
      unpriced,
      invested: totalInvested,
      value: totalValue,
      change: totalChange,
      changePercent: totalInvested > 0 ? round((totalChange / totalInvested) * 100) : 0,
      xirr: portfolioXirr
    },
    checkedAt: new Date().toISOString()
  };
}

/**
 * Realised contributed total, allocation by type, month-by-month series, plus
 * a separate `byStatus` breakdown so scheduled, pending, failed and refunded
 * payments never distort realised totals while staying visible.
 */
export async function summariseInvestments(userId, range = 'year', { keywords, amount, now = new Date() } = {}) {
  const { from, to, label } = resolveRange(range, now);

  const allRows = await Investment.find({
    user: toObjectId(userId),
    date: { $gte: from, $lte: to },
    ...keywordFilter(SEARCH_FIELDS, keywords),
    ...(amount ? { amount } : {})
  }).lean();

  const statusMap = new Map(INVESTMENT_STATUSES.map((s) => [s, { status: s, amount: 0, count: 0 }]));
  const typeMap = new Map();
  const monthMap = new Map();
  const instrumentMap = new Map();
  let total = 0;
  let count = 0;

  for (const row of allRows) {
    const rawStatus = row.status || 'successful';
    // Future-dated rows marked successful before this guard existed are treated
    // as scheduled in summaries so realised totals can never be inflated.
    const effectiveStatus =
      rawStatus === 'successful' && isFuturePaymentDate(row.date, now) ? 'scheduled' : rawStatus;
    const amt = Number(row.amount) || 0;
    const bucket = statusMap.get(effectiveStatus) ?? { status: effectiveStatus, amount: 0, count: 0 };
    bucket.amount = round(bucket.amount + amt);
    bucket.count += 1;
    statusMap.set(effectiveStatus, bucket);

    if (!isRealisedInvestment(row, now)) continue;

    total = round(total + amt);
    count += 1;

    const t = typeMap.get(row.type) ?? { type: row.type, amount: 0, count: 0 };
    t.amount = round(t.amount + amt);
    t.count += 1;
    typeMap.set(row.type, t);

    const mKey = toMonthKey(row.date);
    monthMap.set(mKey, round((monthMap.get(mKey) ?? 0) + amt));

    if (row.instrument) {
      instrumentMap.set(row.instrument, round((instrumentMap.get(row.instrument) ?? 0) + amt));
    }
  }

  return {
    range: label,
    from,
    to,
    total,
    count,
    byType: [...typeMap.values()].sort((a, b) => b.amount - a.amount),
    byMonth: [...monthMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, amt]) => ({ month, amount: amt })),
    topInstruments: [...instrumentMap.entries()]
      .sort(([, a], [, b]) => b - a)
      .slice(0, 5)
      .map(([instrument, amt]) => ({ instrument, amount: amt })),
    byStatus: [...statusMap.values()]
  };
}

export async function totalBetween(userId, from, to, now = new Date()) {
  const upper = to > endOfDay(now) ? endOfDay(now) : to;
  const [row] = await Investment.aggregate([
    {
      $match: {
        user: toObjectId(userId),
        date: { $gte: from, $lte: upper },
        ...REALISED_INVESTMENT_FILTER
      }
    },
    { $group: { _id: null, amount: { $sum: '$amount' } } }
  ]);
  return row?.amount ?? 0;
}
