/**
 * Recurring investment plans (SIPs and periodic investments) kept separate from
 * individual executed or pending instalment transactions (`Investment`).
 *
 * All schedule calculations (day clamping on short months, annual step-up
 * compounding, horizon end dates, projected totals and upcoming deductions)
 * are pure deterministic functions so they are easy to test and never drift.
 */
import { InvestmentPlan } from '../models/InvestmentPlan.js';
import { Investment } from '../models/Investment.js';
import { ApiError } from '../utils/ApiError.js';
import {
  CYCLE_MONTHS,
  INITIAL_SIP_GAP_DAYS,
  INVESTMENT_PLAN_STATUSES
} from '../config/constants.js';
import { addDays, addMonths, startOfDay, toDateKey } from '../utils/dates.js';
import { keywordFilter } from '../utils/search.js';
import {
  assertValidPaymentDateStatus,
  isFuturePaymentDate,
  isRealisedInvestment
} from './investmentService.js';

const DAY_MS = 86_400_000;
const LOOKBACK_DUE_DAYS = 7;
const UPCOMING_WINDOW_DAYS = 30;
const MAX_PROJECTION_CYCLES = 2600;
const round = (n) => Math.round((n ?? 0) * 100) / 100;

/** Calendar date for `(year, monthIndex)` with `day` clamped to the month's last day. */
export function clampedMonthDate(year, monthIndex, day) {
  const safeDay = Math.max(1, Math.min(31, Math.trunc(day || 1)));
  const lastDay = new Date(year, monthIndex + 1, 0).getDate();
  return new Date(year, monthIndex, Math.min(safeDay, lastDay), 12, 0, 0, 0);
}

/**
 * Full anniversary years elapsed between `startedOn` and `targetDate`.
 * Year 0 is the first 12 months; Year 1 begins on the first anniversary.
 */
export function fullYearsElapsed(startedOn, targetDate) {
  const start = startOfDay(startedOn);
  const target = startOfDay(targetDate);
  if (target <= start) return 0;
  let years = target.getFullYear() - start.getFullYear();
  const anniversary = clampedMonthDate(start.getFullYear() + years, start.getMonth(), start.getDate());
  if (startOfDay(anniversary) > target) years -= 1;
  return Math.max(0, years);
}

/** Step-up-adjusted instalment amount for an occurrence landing on `targetDate`. */
export function amountForCycle(plan, targetDate) {
  const base = Number(plan.amount) || 0;
  const pct = Number(plan.stepUpPercent) || 0;
  if (pct <= 0) return round(base);
  const years = fullYearsElapsed(plan.startedOn, targetDate);
  if (years <= 0) return round(base);
  return round(base * (1 + pct / 100) ** years);
}

/** Normalised monthly equivalent for commitment totals. */
export function monthlyEquivalent(plan, now = new Date()) {
  const current = amountForCycle(plan, now);
  return round(current / (CYCLE_MONTHS[plan.frequency] ?? 1));
}

/** End date for a fixed-horizon plan (exclusive upper bound), or null if open-ended. */
export function planEndsOn(plan) {
  if (!plan.horizonMonths) return null;
  const anchor = startOfDay(plan.firstDeductionOn || plan.startedOn);
  return addMonths(anchor, plan.horizonMonths);
}

/**
 * First scheduled auto-debit date for a plan.
 * Honours an explicit `firstDeductionOn` (such as Groww's 30-day initial gap);
 * otherwise picks the first matching `deductionDay` on or after `startedOn`.
 */
export function firstCycleDate(plan) {
  if (plan.firstDeductionOn) {
    const first = startOfDay(plan.firstDeductionOn);
    return new Date(first.getFullYear(), first.getMonth(), first.getDate(), 12, 0, 0, 0);
  }
  const start = startOfDay(plan.startedOn);
  if (plan.frequency === 'weekly') {
    return new Date(start.getFullYear(), start.getMonth(), start.getDate(), 12, 0, 0, 0);
  }
  const day = plan.deductionDay ?? start.getDate();
  const first = clampedMonthDate(start.getFullYear(), start.getMonth(), day);
  if (startOfDay(first) >= start) return first;
  return advanceCycleDate(first, plan.frequency, day);
}

/** Advances one scheduled cycle while keeping `deductionDay` pinned (no 28-Feb drift). */
export function advanceCycleDate(currentDate, frequency, deductionDay) {
  if (frequency === 'weekly') {
    const next = addDays(currentDate, 7);
    return new Date(next.getFullYear(), next.getMonth(), next.getDate(), 12, 0, 0, 0);
  }
  const stepMonths = CYCLE_MONTHS[frequency] ?? 1;
  const totalMonths = currentDate.getFullYear() * 12 + currentDate.getMonth() + stepMonths;
  const year = Math.floor(totalMonths / 12);
  const month = totalMonths % 12;
  return clampedMonthDate(year, month, deductionDay ?? currentDate.getDate());
}

/**
 * Total planned contributions across the entire `horizonMonths` (with annual
 * step-ups), excluding any cycles explicitly listed in `plan.skippedCycles`.
 */
export function projectedHorizonTotal(plan) {
  if (!plan.horizonMonths) return null;
  const end = planEndsOn(plan);
  const day = plan.deductionDay ?? startOfDay(plan.firstDeductionOn || plan.startedOn).getDate();
  const skipped = new Set(plan.skippedCycles ?? []);
  let cursor = firstCycleDate(plan);
  let total = 0;
  let count = 0;
  while (startOfDay(cursor) < end && count < MAX_PROJECTION_CYCLES) {
    if (!skipped.has(toDateKey(cursor))) {
      total += amountForCycle(plan, cursor);
    }
    count += 1;
    cursor = advanceCycleDate(cursor, plan.frequency, day);
  }
  return round(total);
}

/**
 * Finds the next unrecorded scheduled deduction for an active plan.
 *
 * - Skips cycles already recorded (`recordedCycleKeys`) or explicitly skipped
 *   (`plan.skippedCycles`).
 * - Enforces Groww / NACH's 30-day minimum initial gap (`INITIAL_SIP_GAP_DAYS`)
 *   between the 1st (initial) instalment and the 2nd (first recurring auto-
 *   debit) on monthly plans when `firstDeductionOn` was not explicitly set.
 *   Subsequent regular monthly cycles (e.g. Feb 4 -> Mar 4, 28 days) are never
 *   skipped.
 * - Looks up to `LOOKBACK_DUE_DAYS` before `now` so a recently due instalment
 *   still surfaces as due until recorded.
 */
export function nextDeductionFor(plan, recordedCycleKeys, now = new Date(), settledDates = []) {
  if (plan.status !== 'active' || plan.endedOn) return null;
  const today = startOfDay(now);
  const floor = addDays(today, -LOOKBACK_DUE_DAYS);
  const end = planEndsOn(plan);
  const day = plan.deductionDay ?? startOfDay(plan.firstDeductionOn || plan.startedOn).getDate();
  const skipped = new Set(plan.skippedCycles ?? []);

  // The 30-day broker gap applies specifically between the 1st (initial)
  // instalment and the 2nd instalment (not between subsequent 28-day Feb->Mar cycles).
  const initialPaymentDate =
    plan.frequency === 'monthly' && !plan.firstDeductionOn && settledDates.length === 1
      ? settledDates[0]
      : null;

  let cursor = firstCycleDate(plan);
  let guard = 0;
  while (guard < MAX_PROJECTION_CYCLES) {
    guard += 1;
    const cursorDay = startOfDay(cursor);
    if (end && cursorDay >= end) return null;
    const key = toDateKey(cursor);
    const insideInitialBrokerGap =
      initialPaymentDate !== null &&
      (() => {
        const diffDays = Math.round((cursorDay.getTime() - initialPaymentDate.getTime()) / DAY_MS);
        return diffDays >= 0 && diffDays < INITIAL_SIP_GAP_DAYS;
      })();

    if (
      cursorDay >= floor &&
      !recordedCycleKeys.has(key) &&
      !skipped.has(key) &&
      !insideInitialBrokerGap
    ) {
      const inDays = Math.round((cursorDay.getTime() - today.getTime()) / DAY_MS);
      return {
        date: cursor,
        scheduledFor: key,
        amount: amountForCycle(plan, cursor),
        inDays
      };
    }
    if (cursorDay > addDays(today, 400)) return null;
    cursor = advanceCycleDate(cursor, plan.frequency, day);
  }
  return null;
}

/** Remaining calendar months until `endsOn`, or null for open-ended plans. */
function remainingMonthsOf(endsOn, now) {
  if (!endsOn) return null;
  const today = startOfDay(now);
  if (endsOn <= today) return 0;
  const months =
    (endsOn.getFullYear() - today.getFullYear()) * 12 +
    (endsOn.getMonth() - today.getMonth()) +
    (endsOn.getDate() >= today.getDate() ? 0 : -1);
  return Math.max(0, months);
}

/** Everything derived about one recurring plan alongside its linked instalment counts. */
export function describePlan(plan, linkedRows = [], now = new Date()) {
  const plain = typeof plan.toObject === 'function' ? plan.toObject() : { ...plan };
  const recordedCycleKeys = new Set();
  const settledDates = [];
  const counts = {
    successful: 0,
    scheduled: 0,
    pending: 0,
    failed: 0,
    refunded: 0
  };
  let realisedTotal = 0;

  for (const row of linkedRows) {
    const rawStatus = row.status || 'successful';
    const effectiveStatus =
      rawStatus === 'successful' && isFuturePaymentDate(row.date, now) ? 'scheduled' : rawStatus;
    if (Object.hasOwn(counts, effectiveStatus)) counts[effectiveStatus] += 1;
    if (isRealisedInvestment(row, now)) realisedTotal += Number(row.amount) || 0;
    const cycleKey = row.scheduledFor || toDateKey(row.date);
    // Any recorded non-scheduled row (or already-scheduled row) claims that cycle key.
    if (cycleKey) recordedCycleKeys.add(cycleKey);
    // Track actual payment/scheduled dates for the initial 30-day broker gap check.
    if (['successful', 'pending', 'scheduled'].includes(effectiveStatus) && row.date) {
      settledDates.push(startOfDay(row.date));
    }
  }

  const endsOn = planEndsOn(plain);
  const currentAmount = amountForCycle(plain, now);
  const next = nextDeductionFor(plain, recordedCycleKeys, now, settledDates);
  const monthly = plain.status === 'active' ? monthlyEquivalent(plain, now) : 0;

  return {
    ...plain,
    currentAmount,
    monthlyEquivalent: monthly,
    yearlyEquivalent: round(monthly * 12),
    endsOn,
    projectedTotal: projectedHorizonTotal(plain),
    nextDeductionOn: next?.date ?? null,
    nextScheduledFor: next?.scheduledFor ?? null,
    nextAmount: next?.amount ?? null,
    nextDeductionInDays: next?.inDays ?? null,
    progress: {
      completedCount: counts.successful,
      scheduledCount: counts.scheduled,
      pendingCount: counts.pending,
      failedCount: counts.failed,
      refundedCount: counts.refunded,
      skippedCount: (plain.skippedCycles ?? []).length,
      realisedTotal: round(realisedTotal),
      remainingMonths: remainingMonthsOf(endsOn, now)
    }
  };
}

export async function createPlan(userId, input, { source = 'manual', agentRun = null } = {}) {
  const name = String(input.name || input.instrument || '').trim();
  if (!name) throw ApiError.badRequest('Give the investment plan a name.');

  const startedOn = input.startedOn ? new Date(input.startedOn) : new Date();
  const firstDeductionOn = input.firstDeductionOn ? new Date(input.firstDeductionOn) : null;
  const deductionDay = input.deductionDay ?? (firstDeductionOn ?? startedOn).getDate();

  const plan = await InvestmentPlan.create({
    user: userId,
    name,
    type: input.type ?? 'sip',
    instrument: (input.instrument ?? name).trim(),
    symbol: (input.symbol ?? '').trim().toUpperCase(),
    amount: input.amount,
    frequency: input.frequency ?? 'monthly',
    deductionDay,
    stepUpPercent: input.stepUpPercent ?? 0,
    horizonMonths: input.horizonMonths ?? null,
    startedOn,
    firstDeductionOn,
    skippedCycles: normaliseSkippedCycles(input.skippedCycles),
    status: input.status ?? 'active',
    endedOn:
      input.status === 'completed' || input.status === 'cancelled'
        ? (input.endedOn ?? new Date())
        : (input.endedOn ?? null),
    note: input.note ?? '',
    source,
    agentRun
  });

  return describePlan(plan, [], new Date());
}

/**
 * Used by the chat agent: creates a new recurring plan or updates an active
 * plan with the same name so repeating a SIP description updates it cleanly.
 */
export async function upsertPlanFromChat(userId, input, { agentRun = null } = {}) {
  const name = String(input.name || input.instrument || '').trim();
  if (!name) return null;

  const existingPlans = await InvestmentPlan.find({ user: userId });
  const folded = name.toLowerCase();
  const match = existingPlans.find(
    (p) =>
      p.status === 'active' &&
      (p.name.toLowerCase() === folded || p.instrument.toLowerCase() === folded) &&
      (input.deductionDay == null || p.deductionDay === input.deductionDay)
  );

  if (match) {
    match.amount = input.amount;
    if (input.type) match.type = input.type;
    if (input.instrument) match.instrument = input.instrument.trim();
    if (input.frequency) match.frequency = input.frequency;
    if (input.deductionDay != null) match.deductionDay = input.deductionDay;
    if (input.stepUpPercent != null) match.stepUpPercent = input.stepUpPercent;
    if (input.horizonMonths !== undefined) match.horizonMonths = input.horizonMonths;
    if (input.startedOn) match.startedOn = new Date(input.startedOn);
    if (input.firstDeductionOn !== undefined) {
      match.firstDeductionOn = input.firstDeductionOn ? new Date(input.firstDeductionOn) : null;
    }
    if (input.note) match.note = input.note;
    await match.save();
    return describePlan(match, [], new Date());
  }

  return createPlan(userId, input, { source: 'chat', agentRun });
}

export async function listPlans(
  userId,
  { status = 'all', keywords = [], now = new Date() } = {}
) {
  const filter = {
    user: userId,
    ...keywordFilter(['name', 'instrument', 'note', 'type'], keywords)
  };
  if (status && status !== 'all' && INVESTMENT_PLAN_STATUSES.includes(status)) {
    filter.status = status;
  }

  const [plans, allUserPlans, linkedInvestments] = await Promise.all([
    InvestmentPlan.find(filter).sort({ createdAt: -1, _id: -1 }).lean(),
    InvestmentPlan.find({ user: userId }).lean(),
    Investment.find({ user: userId, plan: { $ne: null } }).lean()
  ]);

  const byPlan = new Map();
  for (const row of linkedInvestments) {
    const key = String(row.plan);
    const arr = byPlan.get(key) ?? [];
    arr.push(row);
    byPlan.set(key, arr);
  }

  const orderRank = { active: 0, paused: 1, completed: 2, cancelled: 3 };
  const items = plans
    .map((p) => describePlan(p, byPlan.get(String(p._id)) ?? [], now))
    .sort(
      (a, b) =>
        (orderRank[a.status] ?? 9) - (orderRank[b.status] ?? 9) ||
        b.monthlyEquivalent - a.monthlyEquivalent
    );

  const allDescribed = allUserPlans.map((p) => describePlan(p, byPlan.get(String(p._id)) ?? [], now));
  const summary = summarisePlans(allDescribed, linkedInvestments, now);

  return { items, summary };
}

export function summarisePlans(describedPlans, linkedInvestments = [], now = new Date()) {
  const active = describedPlans.filter((p) => p.status === 'active');
  const paused = describedPlans.filter((p) => p.status === 'paused');
  const completed = describedPlans.filter((p) => p.status === 'completed');
  const cancelled = describedPlans.filter((p) => p.status === 'cancelled');

  const monthlyCommitment = round(active.reduce((acc, p) => acc + (p.monthlyEquivalent || 0), 0));

  const upcoming = [];
  for (const p of active) {
    if (p.nextDeductionOn && p.nextDeductionInDays !== null && p.nextDeductionInDays <= UPCOMING_WINDOW_DAYS) {
      upcoming.push({
        planId: String(p._id),
        name: p.name,
        instrument: p.instrument || p.name,
        type: p.type,
        amount: p.nextAmount,
        scheduledFor: p.nextScheduledFor,
        on: p.nextDeductionOn,
        inDays: p.nextDeductionInDays,
        status: 'unrecorded'
      });
    }
  }

  // Also include explicitly scheduled/pending instalments linked to plans so
  // users see everything awaiting settlement in one place.
  const planNameById = new Map(describedPlans.map((p) => [String(p._id), p.name]));
  const today = startOfDay(now);
  for (const row of linkedInvestments) {
    const rawStatus = row.status || 'successful';
    const effStatus =
      rawStatus === 'successful' && isFuturePaymentDate(row.date, now) ? 'scheduled' : rawStatus;
    if (effStatus !== 'scheduled' && effStatus !== 'pending') continue;
    const on = new Date(row.date);
    const inDays = Math.round((startOfDay(on).getTime() - today.getTime()) / DAY_MS);
    if (inDays > UPCOMING_WINDOW_DAYS) continue;
    upcoming.push({
      planId: String(row.plan),
      investmentId: String(row._id),
      name: planNameById.get(String(row.plan)) || row.instrument || 'Investment plan',
      instrument: row.instrument || planNameById.get(String(row.plan)) || '',
      type: row.type,
      amount: row.amount,
      scheduledFor: row.scheduledFor || toDateKey(on),
      on,
      inDays,
      status: effStatus
    });
  }

  upcoming.sort((a, b) => a.inDays - b.inDays || b.amount - a.amount);

  const dueInNext30Days = round(upcoming.reduce((acc, item) => acc + (item.amount || 0), 0));

  return {
    activeCount: active.length,
    pausedCount: paused.length,
    completedCount: completed.length,
    cancelledCount: cancelled.length,
    monthlyCommitment,
    yearlyCommitment: round(monthlyCommitment * 12),
    dueInNext30Days,
    upcomingCount: upcoming.length,
    upcoming
  };
}

function normaliseSkippedCycles(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((v) => String(v ?? '').trim()).filter((v) => /^\d{4}-\d{2}-\d{2}$/.test(v)))].slice(
    0,
    120
  );
}

export async function updatePlan(userId, id, input) {
  const plan = await InvestmentPlan.findOne({ _id: id, user: userId });
  if (!plan) throw ApiError.notFound('Investment plan not found');

  for (const key of [
    'name',
    'type',
    'instrument',
    'symbol',
    'amount',
    'frequency',
    'deductionDay',
    'stepUpPercent',
    'horizonMonths',
    'startedOn',
    'firstDeductionOn',
    'status',
    'endedOn',
    'note'
  ]) {
    if (input[key] !== undefined) plan[key] = input[key];
  }

  if (input.skippedCycles !== undefined) {
    plan.skippedCycles = normaliseSkippedCycles(input.skippedCycles);
  }
  if (input.skipCycle && /^\d{4}-\d{2}-\d{2}$/.test(input.skipCycle)) {
    plan.skippedCycles = normaliseSkippedCycles([...(plan.skippedCycles ?? []), input.skipCycle]);
  }

  if (input.status === 'active' || input.status === 'paused') {
    plan.endedOn = null;
  } else if ((input.status === 'completed' || input.status === 'cancelled') && !plan.endedOn) {
    plan.endedOn = new Date();
  }

  await plan.save();
  const linked = await Investment.find({ user: userId, plan: plan._id }).lean();
  return describePlan(plan, linked, new Date());
}

/**
 * Deletes the recurring plan definition while preserving every recorded
 * historical transaction (simply unlinking its `plan` reference).
 */
export async function deletePlan(userId, id) {
  const plan = await InvestmentPlan.findOne({ _id: id, user: userId });
  if (!plan) throw ApiError.notFound('Investment plan not found');

  const linked = await Investment.find({ user: userId, plan: plan._id });
  await Promise.all(
    linked.map((row) => {
      row.plan = null;
      return row.save();
    })
  );

  await plan.deleteOne();
  return plan;
}

/**
 * Records (or transitions) one instalment for a recurring plan.
 *
 * Uses the plan's step-up-adjusted amount when `amount` is omitted. If an
 * instalment already exists for `(plan, scheduledFor)` in `scheduled` or
 * `pending` state, updates it in place rather than creating a duplicate row.
 */
export async function recordPlanInstalment(userId, planId, input = {}, { source = 'manual', agentRun = null } = {}) {
  const plan = await InvestmentPlan.findOne({ _id: planId, user: userId }).lean();
  if (!plan) throw ApiError.notFound('Investment plan not found');

  const now = new Date();
  const linked = await Investment.find({ user: userId, plan: plan._id });
  const described = describePlan(plan, linked, now);

  const cycleDate = input.scheduledFor
    ? new Date(`${input.scheduledFor}T12:00:00`)
    : input.date
      ? new Date(input.date)
      : described.nextDeductionOn
        ? new Date(described.nextDeductionOn)
        : now;
  const scheduledFor = input.scheduledFor || toDateKey(cycleDate);
  const status = input.status ?? 'successful';
  const paymentDate = input.date ? new Date(input.date) : cycleDate;
  assertValidPaymentDateStatus(paymentDate, status, now);
  const computedAmount = input.amount ?? amountForCycle(plan, cycleDate);

  const existing = linked.find(
    (row) => row.scheduledFor === scheduledFor || (!row.scheduledFor && toDateKey(row.date) === scheduledFor)
  );

  if (existing) {
    if ((existing.status || 'successful') === 'successful' && status === 'successful') {
      throw ApiError.conflict(`An instalment for ${scheduledFor} is already marked successful.`);
    }
    existing.status = status;
    existing.amount = computedAmount;
    if (input.date) existing.date = new Date(input.date);
    if (input.note !== undefined) existing.note = input.note;
    if (!existing.scheduledFor) existing.scheduledFor = scheduledFor;
    await existing.save();
    return { investment: existing, updated: true };
  }

  const investment = await Investment.create({
    user: userId,
    plan: plan._id,
    scheduledFor,
    amount: computedAmount,
    type: plan.type,
    instrument: plan.instrument || plan.name,
    symbol: plan.symbol || '',
    quantity: input.quantity ?? null,
    status,
    note: input.note ?? '',
    date: input.date ? new Date(input.date) : cycleDate,
    source,
    agentRun
  });

  return { investment, updated: false };
}

/** Find an existing plan matching a fund/plan name (for linking chat-logged instalments). */
export async function findMatchingPlan(userId, name) {
  const clean = String(name ?? '').trim().toLowerCase();
  if (!clean) return null;
  const plans = await InvestmentPlan.find({ user: userId }).lean();
  const exact = plans.find(
    (p) => p.name.toLowerCase() === clean || p.instrument.toLowerCase() === clean
  );
  if (exact) return exact;
  return (
    plans.find(
      (p) =>
        p.status === 'active' &&
        (p.name.toLowerCase().includes(clean) ||
          clean.includes(p.name.toLowerCase()) ||
          (p.instrument &&
            (p.instrument.toLowerCase().includes(clean) || clean.includes(p.instrument.toLowerCase()))))
    ) ?? null
  );
}
