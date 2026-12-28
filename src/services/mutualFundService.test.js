import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';

process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/saarthios-test';
process.env.JWT_SECRET = 'test-secret-not-used-in-production';

const { Investment } = await import('../models/Investment.js');
const { InvestmentPlan } = await import('../models/InvestmentPlan.js');
const {
  clearMutualFundCaches,
  computeXirr,
  isValidSchemeCode,
  navForDate,
  parseDmyDate,
  pickBestScheme
} = await import('./mutualFundService.js');
const { valueMutualFunds } = await import('./investmentService.js');

const userId = '000000000000000000000001';
const planId = '00000000000000000000000b';

afterEach(() => {
  clearMutualFundCaches();
  mock.restoreAll();
});

test('pickBestScheme prefers Direct Plan Growth by default and respects explicit Regular/IDCW hints', () => {
  const candidates = [
    { schemeCode: 153965, schemeName: 'Parag Parikh Flexi Cap Fund - Regular Plan - Monthly IDCW Payout' },
    { schemeCode: 153964, schemeName: 'Parag Parikh Flexi Cap Fund - Direct Plan - Monthly IDCW Payout' },
    { schemeCode: 122640, schemeName: 'Parag Parikh Flexi Cap Fund - Regular Plan - Growth' },
    { schemeCode: 122639, schemeName: 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth' }
  ];

  assert.equal(pickBestScheme('Parag Parikh Flexi Cap SIP', candidates)?.schemeCode, '122639');
  assert.equal(pickBestScheme('Parag Parikh Flexi Cap Regular', candidates)?.schemeCode, '122640');
  assert.equal(pickBestScheme('Parag Parikh Flexi Cap IDCW', candidates)?.schemeCode, '153964');
  assert.equal(isValidSchemeCode('122639'), true);
  assert.equal(isValidSchemeCode('../admin'), false);
  assert.equal(parseDmyDate('24-12-2026'), '2026-12-24');
});

test('navForDate applies exact date, next business day for weekends, and latest NAV for future dates', () => {
  const entries = [
    { dateKey: '2026-12-24', nav: 100 },
    { dateKey: '2026-12-07', nav: 92 }, // Monday after Sunday Dec 6
    { dateKey: '2026-12-04', nav: 90 }  // Friday
  ];
  const history = { entries, byDate: new Map(entries.map((e) => [e.dateKey, e])) };

  assert.equal(navForDate(history, '2026-12-04')?.nav, 90);
  // Saturday/Sunday SIP allots at Monday's NAV (92)
  assert.equal(navForDate(history, '2026-12-05')?.nav, 92);
  assert.equal(navForDate(history, '2026-12-06')?.nav, 92);
  // Today before night publish falls back to latest NAV (100)
  assert.equal(navForDate(history, '2026-12-28')?.nav, 100);
});

test('computeXirr solves exact annualised returns and returns null for holding spans under 15 days', () => {
  // Exact 1-year 10% lump sum: -10000 on 2025-01-01 -> +11000 on 2026-01-01 => 10.00%
  const oneYear = computeXirr([
    { date: '2025-01-01T12:00:00Z', amount: -10000 },
    { date: '2026-01-01T12:00:00Z', amount: 11000 }
  ]);
  assert.ok(oneYear !== null && Math.abs(oneYear - 10) < 0.05, `expected ~10, got ${oneYear}`);

  // Holding period < 15 days returns null to avoid noisy annualised figures
  const shortSpan = computeXirr([
    { date: '2026-12-20T12:00:00Z', amount: -10000 },
    { date: '2026-12-28T12:00:00Z', amount: 10200 }
  ]);
  assert.equal(shortSpan, null);
});

test('valueMutualFunds resolves AMFI scheme codes, estimates SIP units, computes XIRR and isolates unpriced funds', async () => {
  const rows = [
    {
      _id: 'inv-1',
      type: 'sip',
      instrument: 'Parag Parikh Flexi Cap',
      plan: planId,
      amount: 10000,
      status: 'successful',
      date: new Date('2026-01-05T12:00:00Z')
    },
    {
      _id: 'inv-2',
      type: 'sip',
      instrument: 'Parag Parikh Flexi Cap',
      plan: planId,
      amount: 10000,
      status: 'successful',
      date: new Date('2026-07-06T12:00:00Z')
    },
    {
      _id: 'inv-3',
      type: 'mutual_fund',
      instrument: 'Mystery Private Fund',
      plan: null,
      amount: 5000,
      status: 'successful',
      date: new Date('2026-06-01T12:00:00Z')
    }
  ];

  const plan = {
    _id: planId,
    name: 'Parag Parikh SIP',
    instrument: 'Parag Parikh Flexi Cap',
    symbol: ''
  };

  mock.method(Investment, 'find', () => ({
    sort: () => ({ lean: async () => rows })
  }));
  mock.method(InvestmentPlan, 'find', () => ({ lean: async () => [plan] }));
  let savedPlanCode = null;
  mock.method(InvestmentPlan, 'updateOne', async (_filter, update) => {
    savedPlanCode = update.$set.symbol;
    return { modifiedCount: 1 };
  });

  mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url);
    if (u.includes('/mf/search?q=Parag')) {
      return {
        ok: true,
        status: 200,
        json: async () => [
          { schemeCode: 122640, schemeName: 'Parag Parikh Flexi Cap Fund - Regular Plan - Growth' },
          { schemeCode: 122639, schemeName: 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth' }
        ]
      };
    }
    if (u.includes('/mf/search?q=Mystery')) {
      return { ok: true, status: 200, json: async () => [] };
    }
    if (u.endsWith('/mf/122639')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          meta: {
            fund_house: 'PPFAS Mutual Fund',
            scheme_category: 'Equity Scheme - Flexi Cap Fund',
            scheme_code: 122639,
            scheme_name: 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth'
          },
          data: [
            { date: '24-12-2026', nav: '110.0000' },
            { date: '06-07-2026', nav: '100.0000' },
            { date: '05-01-2026', nav: '80.0000' }
          ]
        })
      };
    }
    throw new Error('Unexpected fetch: ' + u);
  });

  const result = await valueMutualFunds(userId, { range: 'all' });
  assert.equal(savedPlanCode, '122639');
  assert.equal(result.totals.counted, 1);
  assert.equal(result.totals.unpriced, 1);
  // 10000/80 = 125 units + 10000/100 = 100 units -> 225 units * 110 = 24750
  assert.equal(result.totals.invested, 20000);
  assert.equal(result.totals.value, 24750);
  assert.equal(result.totals.change, 4750);
  assert.equal(result.totals.changePercent, 23.75);
  assert.ok(result.totals.xirr !== null && result.totals.xirr > 25);

  const ppfas = result.funds.find((f) => f.schemeCode === '122639');
  assert.equal(ppfas.units, 225);
  assert.equal(ppfas.unitsEstimated, true);
  assert.equal(ppfas.instalments, 2);
  const mystery = result.funds.find((f) => f.name === 'Mystery Private Fund');
  assert.equal(mystery.priced, false);
});
