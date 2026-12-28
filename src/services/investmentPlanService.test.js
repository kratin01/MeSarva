import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';

process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/saarthios-test';
process.env.JWT_SECRET = 'test-secret-not-used-in-production';

const { Investment } = await import('../models/Investment.js');
const { InvestmentPlan } = await import('../models/InvestmentPlan.js');
const {
  advanceCycleDate,
  amountForCycle,
  deletePlan,
  describePlan,
  firstCycleDate,
  fullYearsElapsed,
  projectedHorizonTotal,
  recordPlanInstalment,
  summarisePlans
} = await import('./investmentPlanService.js');
const { createInvestment, summariseInvestments, updateInvestment } = await import('./investmentService.js');
const { summariseMonth } = await import('./reviewService.js');
const { planSchema } = await import('../ai/schemas.js');
const { buildPlannerPrompt } = await import('../ai/prompts.js');
const { investmentAgent } = await import('../ai/agents/investmentAgent.js');

const userId = '000000000000000000000001';
const planId = '00000000000000000000000a';

afterEach(() => {
  mock.restoreAll();
});

test('step-up compounding, day-31 clamping and horizon projection are exact', () => {
  const plan = {
    _id: planId,
    name: 'Parag Parikh Flexi Cap SIP',
    instrument: 'Parag Parikh Flexi Cap',
    type: 'sip',
    amount: 10000,
    frequency: 'monthly',
    deductionDay: 31,
    stepUpPercent: 10,
    horizonMonths: 24,
    startedOn: new Date(2026, 0, 31, 12, 0, 0),
    status: 'active',
    endedOn: null
  };

  const c0 = firstCycleDate(plan);
  const c1 = advanceCycleDate(c0, 'monthly', 31);
  const c2 = advanceCycleDate(c1, 'monthly', 31);
  const c3 = advanceCycleDate(c2, 'monthly', 31);
  assert.equal(c0.getDate(), 31); // Jan 31
  assert.equal(c1.getMonth(), 1);
  assert.equal(c1.getDate(), 28); // Feb 28 (clamped)
  assert.equal(c2.getMonth(), 2);
  assert.equal(c2.getDate(), 31); // Mar 31 (restored, no drift)
  assert.equal(c3.getMonth(), 3);
  assert.equal(c3.getDate(), 30); // Apr 30

  assert.equal(fullYearsElapsed(plan.startedOn, new Date(2026, 11, 31)), 0);
  assert.equal(fullYearsElapsed(plan.startedOn, new Date(2027, 0, 31)), 1);
  assert.equal(amountForCycle(plan, new Date(2026, 5, 30)), 10000);
  assert.equal(amountForCycle(plan, new Date(2027, 0, 31)), 11000);
  assert.equal(amountForCycle(plan, new Date(2028, 0, 31)), 12100);

  // 12 months * 10,000 + 12 months * 11,000 = 252,000
  assert.equal(projectedHorizonTotal(plan), 252000);
});

test('realised investment summaries and Month in review exclude scheduled, pending, failed and refunded rows', async () => {
  const sampleRows = [
    // Legacy row without `status` field must count as realised (`successful`)
    { amount: 5000, type: 'sip', instrument: 'Nifty 50', date: new Date(2026, 11, 5, 12) },
    { amount: 10000, type: 'sip', instrument: 'Parag Parikh', status: 'successful', date: new Date(2026, 11, 10, 12) },
    { amount: 10000, type: 'sip', instrument: 'Parag Parikh', status: 'scheduled', date: new Date(2026, 11, 28, 12) },
    { amount: 4000, type: 'mutual_fund', instrument: 'Midcap', status: 'pending', date: new Date(2026, 11, 27, 12) },
    { amount: 5000, type: 'sip', instrument: 'Nifty 50', status: 'failed', date: new Date(2026, 11, 15, 12) },
    { amount: 5000, type: 'sip', instrument: 'Nifty 50', status: 'refunded', date: new Date(2026, 11, 16, 12) }
  ];

  mock.method(Investment, 'find', () => ({ lean: async () => sampleRows }));

  const summary = await summariseInvestments(userId, 'all');
  assert.equal(summary.total, 15000);
  assert.equal(summary.count, 2);
  const statusByKey = Object.fromEntries(summary.byStatus.map((s) => [s.status, s]));
  assert.equal(statusByKey.successful.count, 2);
  assert.equal(statusByKey.successful.amount, 15000);
  assert.equal(statusByKey.scheduled.count, 1);
  assert.equal(statusByKey.pending.count, 1);
  assert.equal(statusByKey.failed.count, 1);
  assert.equal(statusByKey.refunded.count, 1);

  const month = summariseMonth({
    days: ['2026-12-05', '2026-12-10'],
    expenses: [],
    meals: [],
    investments: sampleRows,
    user: {}
  });
  assert.equal(month.investing.total, 15000);
  assert.equal(month.investing.count, 2);
});

test('describePlan, summarisePlans and recordPlanInstalment manage lifecycle without duplicating cycles', async () => {
  const now = new Date(2026, 11, 28, 12, 0, 0);
  const plan = {
    _id: planId,
    name: 'Nifty 50 SIP',
    instrument: 'UTI Nifty 50 Index',
    type: 'sip',
    amount: 5000,
    frequency: 'monthly',
    deductionDay: 5,
    stepUpPercent: 10,
    horizonMonths: 60,
    startedOn: new Date(2026, 0, 5, 12, 0, 0),
    status: 'active',
    endedOn: null
  };

  const described = describePlan(
    plan,
    [
      { _id: '1', plan: planId, amount: 5000, status: 'successful', scheduledFor: '2026-12-05', date: new Date(2026, 11, 5, 12) },
      { _id: '2', plan: planId, amount: 5000, status: 'failed', scheduledFor: '2026-11-05', date: new Date(2026, 10, 5, 12) }
    ],
    now
  );
  // Next cycle is 2027-01-05 (Year 1 anniversary -> 10% step-up -> 5500!)
  assert.equal(described.nextScheduledFor, '2027-01-05');
  assert.equal(described.nextAmount, 5500);
  assert.equal(described.nextDeductionInDays, 8);
  assert.equal(described.progress.completedCount, 1);
  assert.equal(described.progress.failedCount, 1);
  assert.equal(described.progress.realisedTotal, 5000);

  const summary = summarisePlans([described], [], now);
  assert.equal(summary.activeCount, 1);
  assert.equal(summary.monthlyCommitment, 5000);
  assert.equal(summary.upcomingCount, 1);
  assert.equal(summary.upcoming[0].amount, 5500);

  // Transition an existing due/past pending instalment (2026-12-05) to successful in place
  let savedRow = false;
  const pendingRow = {
    _id: 'inv-9',
    plan: planId,
    amount: 5000,
    status: 'pending',
    scheduledFor: '2026-12-05',
    date: new Date(2026, 11, 5, 12),
    note: '',
    save: async () => { savedRow = true; }
  };
  mock.method(InvestmentPlan, 'findOne', () => ({ lean: async () => plan }));
  mock.method(Investment, 'find', async () => [pendingRow]);

  const res = await recordPlanInstalment(userId, planId, {
    scheduledFor: '2026-12-05',
    status: 'successful'
  });
  assert.equal(res.updated, true);
  assert.equal(savedRow, true);
  assert.equal(pendingRow.status, 'successful');

  // Re-recording the same cycle as successful rejects with 409 Conflict
  await assert.rejects(
    () => recordPlanInstalment(userId, planId, { scheduledFor: '2026-12-05', status: 'successful' }),
    /already marked successful/
  );

  // Marking a future cycle (2027-01-05) as successful rejects with 400 Bad Request
  await assert.rejects(
    () => recordPlanInstalment(userId, planId, { scheduledFor: '2027-01-05', status: 'successful' }),
    /future-dated investment cannot be marked "successful"/
  );
});

test('deletePlan unlinks historical instalments without deleting past investments', async () => {
  let deleted = false;
  const planDoc = {
    _id: planId,
    deleteOne: async () => { deleted = true; }
  };
  const historical = {
    _id: 'inv-1',
    plan: planId,
    save: async () => {}
  };

  mock.method(InvestmentPlan, 'findOne', async () => planDoc);
  mock.method(Investment, 'find', async () => [historical]);

  await deletePlan(userId, planId);
  assert.equal(deleted, true);
  assert.equal(historical.plan, null);
});

test('AI planner prompt, planSchema and investmentAgent handle recurring SIP plans and failed/pending statuses', async () => {
  const prompt = buildPlannerPrompt({ today: '2026-12-28', currency: 'INR' });
  assert.ok(prompt.includes('"investmentPlans"'));
  assert.ok(prompt.includes('NEVER treat a concrete SIP setup request as general "chat"'));
  assert.ok(prompt.includes('scheduled | pending | failed | refunded') || prompt.includes('successful | scheduled | pending | failed | refunded'));

  const parsed = planSchema.parse({
    intent: 'record',
    investmentPlans: [
      {
        name: 'Parag Parikh Flexi Cap SIP',
        instrument: 'Parag Parikh Flexi Cap',
        type: 'sip',
        amount: 10000,
        frequency: 'monthly',
        deductionDay: 5,
        stepUpPercent: 10,
        horizonMonths: 120,
        startedOn: '2026-12-28',
        note: 'Long-term wealth'
      }
    ],
    investments: [
      {
        amount: 10000,
        type: 'sip',
        instrument: 'Parag Parikh Flexi Cap',
        status: 'failed',
        planName: 'Parag Parikh Flexi Cap SIP',
        note: 'Insufficient balance',
        date: '2026-12-28'
      }
    ]
  });

  assert.equal(parsed.investmentPlans.length, 1);
  assert.equal(parsed.investmentPlans[0].horizonMonths, 120);
  assert.equal(parsed.investmentPlans[0].stepUpPercent, 10);
  assert.equal(parsed.investments[0].status, 'failed');

  const storedPlan = {
    _id: planId,
    name: 'Parag Parikh Flexi Cap SIP',
    instrument: 'Parag Parikh Flexi Cap',
    type: 'sip',
    amount: 10000,
    frequency: 'monthly',
    deductionDay: 5,
    stepUpPercent: 10,
    horizonMonths: 120,
    status: 'active',
    startedOn: new Date(2026, 11, 28, 12),
    toObject() { return this; }
  };

  mock.method(InvestmentPlan, 'find', () => {
    const arr = [storedPlan];
    arr.lean = async () => arr;
    return arr;
  });
  mock.method(InvestmentPlan, 'create', async () => storedPlan);
  mock.method(InvestmentPlan, 'findOne', () => ({ lean: async () => storedPlan }));
  let createdInput;
  mock.method(Investment, 'create', async (input) => {
    createdInput = input;
    return { _id: 'inv-fail-1', ...input };
  });

  // Update path matches existing active plan and links the failed instalment
  storedPlan.save = async () => storedPlan;
  const result = await investmentAgent.run({
    userId,
    drafts: parsed.investments,
    planDrafts: parsed.investmentPlans,
    agentRunId: null
  });

  assert.equal(result.plansCreated.length, 1);
  assert.equal(result.created.length, 1);
  // Realised total is 0 because the only instalment was `failed`!
  assert.equal(result.total, 0);
  assert.equal(createdInput.status, 'failed');
  assert.equal(createdInput.plan, planId);
});

test('handles Groww 30-day initial gap via firstDeductionOn, automatic 30-day gap guard and skippedCycles', () => {
  const now = new Date(2026, 11, 28, 12, 0, 0); // 28 Dec 2026

  // Plan A: existing ₹8,000 SIP due on 30 Dec 2026
  const decPlan = {
    _id: '000000000000000000000011',
    name: 'Existing Nifty SIP',
    instrument: 'UTI Nifty 50',
    type: 'sip',
    amount: 8000,
    frequency: 'monthly',
    deductionDay: 30,
    stepUpPercent: 0,
    horizonMonths: 60,
    startedOn: new Date(2026, 5, 30, 12, 0, 0),
    status: 'active',
    endedOn: null
  };

  // Plan B (Case 1 — automatic gap guard): ₹10,000 Groww SIP started 28 Dec 2026 with deductionDay=4
  // and first ₹10,000 instalment already paid on 28 Dec 2026 -> 4 Jan (7 days later) must be skipped!
  const growwAutoPlan = {
    _id: '000000000000000000000012',
    name: 'Groww Flexi Cap SIP',
    instrument: 'Parag Parikh Flexi Cap',
    type: 'sip',
    amount: 10000,
    frequency: 'monthly',
    deductionDay: 4,
    stepUpPercent: 0,
    horizonMonths: 120,
    startedOn: new Date(2026, 11, 28, 12, 0, 0),
    status: 'active',
    endedOn: null
  };

  const describedDec = describePlan(decPlan, [], now);
  const describedAuto = describePlan(
    growwAutoPlan,
    [{ _id: 'i1', plan: growwAutoPlan._id, amount: 10000, status: 'successful', date: new Date(2026, 11, 28, 12, 0, 0) }],
    now
  );
  assert.equal(describedAuto.nextScheduledFor, '2027-02-04');
  const summaryAuto = summarisePlans([describedDec, describedAuto], [], now);
  // Only December's ₹8,000 falls in the next 30 days (not ₹18,000!)
  assert.equal(summaryAuto.dueInNext30Days, 8000);
  assert.equal(summaryAuto.upcomingCount, 1);

  // Plan B (Case 2 — explicit firstDeductionOn = 2027-02-04 even with zero logged instalments yet)
  const growwExplicit = describePlan(
    { ...growwAutoPlan, firstDeductionOn: new Date(2027, 1, 4, 12, 0, 0) },
    [],
    now
  );
  assert.equal(growwExplicit.nextScheduledFor, '2027-02-04');
  assert.equal(summarisePlans([describedDec, growwExplicit], [], now).dueInNext30Days, 8000);

  // Plan B (Case 3 — skipping 2027-01-04 via skippedCycles)
  const growwSkipped = describePlan(
    { ...growwAutoPlan, skippedCycles: ['2027-01-04'] },
    [],
    now
  );
  assert.equal(growwSkipped.nextScheduledFor, '2027-02-04');
  assert.equal(summarisePlans([describedDec, growwSkipped], [], now).dueInNext30Days, 8000);

  // Groww 30-day initial gap exact boundary:
  // Paid 1st instalment on 10 Dec 2026 -> 4 Jan 2027 is 25 days (< 30) -> must skip to 4 Feb 2027!
  const dec10Start = describePlan(
    { ...growwAutoPlan, startedOn: new Date(2026, 11, 10, 12, 0, 0) },
    [{ _id: 'i2', plan: growwAutoPlan._id, amount: 10000, status: 'successful', date: new Date(2026, 11, 10, 12, 0, 0) }],
    now
  );
  assert.equal(dec10Start.nextScheduledFor, '2027-02-04');

  // Regular subsequent monthly cycles (Feb 4 -> Mar 4 is 28 days) must NOT be skipped!
  const febNow = new Date(2027, 1, 10, 12, 0, 0); // 10 Feb 2027
  const afterSecond = describePlan(
    growwAutoPlan,
    [
      { _id: 'i1', plan: growwAutoPlan._id, amount: 10000, status: 'successful', date: new Date(2026, 11, 28, 12, 0, 0) },
      { _id: 'i2', plan: growwAutoPlan._id, amount: 10000, status: 'successful', scheduledFor: '2027-02-04', date: new Date(2027, 1, 4, 12, 0, 0) }
    ],
    febNow
  );
  assert.equal(afterSecond.nextScheduledFor, '2027-03-04');
});

test('blocks future-dated successful payments on write and excludes any existing future rows from realised totals', async () => {
  const futureDate = new Date(Date.now() + 7 * 86_400_000);

  await assert.rejects(
    () =>
      createInvestment(userId, {
        amount: 2000,
        type: 'sip',
        instrument: 'Parag Parikh',
        status: 'successful',
        date: futureDate
      }),
    /future-dated investment cannot be marked "successful"/
  );

  // Updating an existing scheduled future row to successful also rejects
  mock.method(Investment, 'findOne', () => ({
    lean: async () => ({
      _id: 'inv-fut',
      user: userId,
      amount: 2000,
      status: 'scheduled',
      date: futureDate
    })
  }));
  await assert.rejects(
    () => updateInvestment(userId, 'inv-fut', { status: 'successful' }),
    /future-dated investment cannot be marked "successful"/
  );

  // Even if a pre-existing future row in MongoDB has status='successful', realised totals exclude it!
  const todayNow = new Date(2026, 11, 28, 12, 0, 0);
  mock.method(Investment, 'find', () => ({
    lean: async () => [
      { amount: 2000, type: 'sip', instrument: 'Parag Parikh', status: 'successful', date: new Date(2026, 11, 28, 12) },
      { amount: 2000, type: 'sip', instrument: 'Parag Parikh', status: 'successful', date: new Date(2027, 0, 4, 12) }
    ]
  }));
  const summary = await summariseInvestments(userId, 'all', { now: todayNow });
  assert.equal(summary.total, 2000);
  assert.equal(summary.count, 1);
  const byStatus = Object.fromEntries(summary.byStatus.map((s) => [s.status, s]));
  assert.equal(byStatus.successful.amount, 2000);
  assert.equal(byStatus.scheduled.amount, 2000);
});

test('projectedHorizonTotal excludes skippedCycles accurately', () => {
  const threeMonthSip = {
    _id: planId,
    name: 'Short SIP',
    instrument: 'Parag Parikh',
    type: 'sip',
    amount: 2000,
    frequency: 'monthly',
    deductionDay: 5,
    stepUpPercent: 0,
    horizonMonths: 3,
    startedOn: new Date(2026, 11, 5, 12, 0, 0),
    skippedCycles: [],
    status: 'active',
    endedOn: null
  };
  assert.equal(projectedHorizonTotal(threeMonthSip), 6000);
  assert.equal(
    projectedHorizonTotal({ ...threeMonthSip, skippedCycles: ['2027-01-05'] }),
    4000
  );
});
