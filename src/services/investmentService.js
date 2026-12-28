/** All investment reads and writes. */
import { Investment } from '../models/Investment.js';
import { InvestmentPlan } from '../models/InvestmentPlan.js';
import { ApiError } from '../utils/ApiError.js';
import { toObjectId } from '../utils/ids.js';
import { resolveRange, toMonthKey } from '../utils/dates.js';
import { keywordFilter } from '../utils/search.js';
import { INVESTMENT_STATUSES, QUANTITY_TYPES } from '../config/constants.js';
import { getQuotes, resolveSymbol, isValidSymbol } from './marketService.js';

const SEARCH_FIELDS = ['instrument', 'note', 'type', 'status'];

/**
 * Legacy investments stored before payment lifecycle tracking have no `status`
 * field and are treated as `successful` (realised). Scheduled, pending, failed
 * and refunded instalments are excluded from realised investment totals.
 */
export const REALISED_INVESTMENT_FILTER = {
  $or: [{ status: 'successful' }, { status: { $exists: false } }, { status: null }]
};

export const isRealisedInvestment = (row) => !row?.status || row.status === 'successful';

export async function createInvestment(userId, input, { source = 'manual', agentRun = null } = {}) {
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
    status: input.status ?? 'successful',
    plan: planId,
    scheduledFor: input.scheduledFor ?? '',
    note: input.note ?? '',
    date: input.date ?? new Date(),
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
      filter.$and = [...(filter.$and ?? []), REALISED_INVESTMENT_FILTER];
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

  const items = rawItems.map((row) => ({
    ...row,
    status: row.status || 'successful',
    plan: row.plan ?? null,
    scheduledFor: row.scheduledFor ?? ''
  }));

  return { items, total };
}

export async function deleteInvestment(userId, id) {
  const deleted = await Investment.findOneAndDelete({ _id: id, user: userId });
  if (!deleted) throw ApiError.notFound('Investment not found');
  return deleted;
}

export async function updateInvestment(userId, id, input) {
  const changes = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined)
  );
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
    date: { $gte: from, $lte: to },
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

/**
 * Realised contributed total, allocation by type, month-by-month series, plus
 * a separate `byStatus` breakdown so scheduled, pending, failed and refunded
 * payments never distort realised totals while staying visible.
 */
export async function summariseInvestments(userId, range = 'year', { keywords, amount } = {}) {
  const { from, to, label } = resolveRange(range);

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
    const status = row.status || 'successful';
    const amt = Number(row.amount) || 0;
    const bucket = statusMap.get(status) ?? { status, amount: 0, count: 0 };
    bucket.amount = round(bucket.amount + amt);
    bucket.count += 1;
    statusMap.set(status, bucket);

    if (!isRealisedInvestment(row)) continue;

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

export async function totalBetween(userId, from, to) {
  const [row] = await Investment.aggregate([
    {
      $match: {
        user: toObjectId(userId),
        date: { $gte: from, $lte: to },
        ...REALISED_INVESTMENT_FILTER
      }
    },
    { $group: { _id: null, amount: { $sum: '$amount' } } }
  ]);
  return row?.amount ?? 0;
}
