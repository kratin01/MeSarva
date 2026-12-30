/**
 * Month in review: a recap of one calendar month built entirely from the user's
 * own records. Every number here is worked out in code; the insight agent only
 * adds words on top of it (`getReviewStory`).
 */
import {
  AgentRun,
  CustomAgent,
  DailyBrief,
  Expense,
  Investment,
  Meal,
  Subscription
} from '../models/index.js';
import * as subscriptionService from './subscriptionService.js';
import * as customAgentService from './customAgentService.js';
import {
  REALISED_INVESTMENT_FILTER,
  isRealisedInvestment
} from './investmentService.js';
import { resolveForUser } from './aiSettingsService.js';
import { writeReviewStory } from '../ai/agents/insightAgent.js';
import { ApiError } from '../utils/ApiError.js';
import { toObjectId } from '../utils/ids.js';
import { logger } from '../utils/logger.js';
import {
  addDays,
  addMonths,
  dayBuckets,
  endOfDay,
  monthKeyLabel,
  parseMonthKey,
  resolveRange,
  toDateKey,
  toMonthKey
} from '../utils/dates.js';

/** A month key such as `2026-10`; defaults to this month and never looks into the future. */
export function resolveReviewMonth(value, now = new Date()) {
  const month = value ? String(value) : toMonthKey(now);
  if (!parseMonthKey(month)) throw ApiError.badRequest('Pick a month such as 2026-10.');
  if (month > toMonthKey(now)) throw ApiError.badRequest('That month has not happened yet.');
  return month;
}

export async function getMonthReview(user, monthKey, now = new Date()) {
  const month = resolveReviewMonth(monthKey, now);
  const isCurrent = month === toMonthKey(now);
  const { from, to } = resolveRange(month, now);
  const until = isCurrent ? endOfDay(now) : to;
  const days = dayBuckets(from, until);
  const daysInMonth = dayBuckets(from, to).length;

  // A month still running is compared with the same number of days of the one before.
  const previousKey = toMonthKey(addMonths(from, -1));
  const previous = resolveRange(previousKey, now);
  const previousTo = isCurrent
    ? new Date(Math.min(previous.to, endOfDay(addDays(previous.from, days.length - 1))))
    : previous.to;

  const userId = user._id;
  const window = { $gte: from, $lte: until };
  const [expenses, previousSpending, meals, investments, subscriptions, agents, messages] =
    await Promise.all([
      Expense.find({ user: userId, date: window })
        .select('amount category merchant note date source')
        .lean(),
      previousBreakdown(userId, previous.from, previousTo),
      Meal.find({ user: userId, date: window }).select('date mealType items totals').lean(),
      Investment.find({ user: userId, date: window, ...REALISED_INVESTMENT_FILTER })
        .select('amount type status')
        .lean(),
      monthSubscriptions(userId, from, until),
      agentSummaries(userId, month),
      AgentRun.countDocuments({ user: userId, createdAt: window })
    ]);

  const summary = summariseMonth({ days, expenses, meals, investments, user });
  const previousTotal = previousSpending.total;
  const categories = summary.money.categories.map((row) => {
    const previousAmount = round(previousSpending.byCategory.get(row.category) ?? 0);
    const changePct = previousAmount > 0
      ? Math.round(((row.amount - previousAmount) / previousAmount) * 100)
      : null;
    return { ...row, previousAmount, changePct };
  });
  const projectedTotal =
    isCurrent && days.length >= 2 && summary.money.total > 0
      ? Math.round((summary.money.total / days.length) * daysInMonth)
      : null;
  const totalOutflow = summary.money.total + summary.investing.total;
  const savingsRate =
    summary.investing.total > 0 && totalOutflow > 0
      ? Math.round((summary.investing.total / totalOutflow) * 100)
      : null;

  return {
    month,
    label: monthKeyLabel(month),
    isCurrent,
    currency: user.currency,
    daysCovered: days.length,
    daysInMonth,
    money: {
      ...summary.money,
      projectedTotal,
      categories,
      previous: {
        total: previousTotal,
        label: monthKeyLabel(previousKey).split(' ')[0],
        partial: isCurrent
      },
      changePct: previousTotal
        ? Math.round(((summary.money.total - previousTotal) / previousTotal) * 100)
        : null
    },
    food: summary.food,
    investing: { ...summary.investing, savingsRate },
    subscriptions,
    agents,
    assistant: { messages }
  };
}

/**
 * Total and per-category spend for the comparison window in a single aggregation.
 * Also handles test stubs that return a single `{ amount }` row without `_id`.
 */
async function previousBreakdown(userId, from, to) {
  const rows = await Expense.aggregate([
    { $match: { user: toObjectId(userId), date: { $gte: from, $lte: to } } },
    { $group: { _id: '$category', amount: { $sum: '$amount' } } }
  ]);
  const byCategory = new Map();
  let total = 0;
  for (const row of rows ?? []) {
    const amount = Number(row.amount) || 0;
    total += amount;
    if (typeof row._id === 'string' && row._id) {
      byCategory.set(row._id, (byCategory.get(row._id) ?? 0) + amount);
    }
  }
  return { total: round(total), byCategory };
}

/** Subscriptions that were actually running during this calendar month. */
async function monthSubscriptions(userId, from, until) {
  const rows = await Subscription.find({ user: userId }).lean();
  const running = rows
    .filter((row) => {
      const started = row.startedOn ? new Date(row.startedOn) : new Date(0);
      const ended = row.endedOn ? new Date(row.endedOn) : null;
      return started <= until && (!ended || ended >= from);
    })
    .map((row) => ({
      name: row.name,
      monthly: Math.round(subscriptionService.monthlyCost(row)),
      cycle: row.cycle
    }))
    .sort((a, b) => b.monthly - a.monthly);

  return {
    monthly: Math.round(sum(running, (row) => row.monthly)),
    active: running.length,
    items: running.slice(0, 5)
  };
}

async function agentSummaries(userId, month) {
  const agents = await CustomAgent.find({ user: userId, active: true }).sort({ createdAt: 1 }).lean();
  const rows = await Promise.all(
    agents.map(async (agent) => {
      const summary = await customAgentService.summariseEntries(userId, agent, month);
      const [first] = summary.totals;
      return {
        name: agent.name,
        icon: agent.icon,
        entries: summary.count,
        stat: first ? { label: first.label, unit: first.unit, total: first.total } : null
      };
    })
  );
  return rows.filter((row) => row.entries > 0);
}

/**
 * The recap itself, from plain rows. Pure, so every rule is easy to test.
 * `days` are the local `YYYY-MM-DD` keys of the month that have already happened.
 */
export function summariseMonth({ days, expenses, meals, investments, user }) {
  return {
    money: summariseMoney(days, expenses, user),
    food: summariseFood(days, meals, user),
    investing: summariseInvesting(investments)
  };
}

function summariseMoney(days, expenses, user) {
  const total = sum(expenses, (row) => row.amount);
  const byDayAmount = new Map(days.map((day) => [day, 0]));
  const byDayCount = new Map(days.map((day) => [day, 0]));
  for (const row of expenses) {
    const day = toDateKey(row.date);
    if (byDayAmount.has(day)) {
      byDayAmount.set(day, byDayAmount.get(day) + row.amount);
      byDayCount.set(day, byDayCount.get(day) + 1);
    }
  }

  let noSpendDays = 0;
  let streak = null;
  let longestNoSpend = null;
  for (const day of days) {
    if (byDayAmount.get(day) > 0) {
      streak = null;
      continue;
    }
    noSpendDays += 1;
    streak = streak ? { ...streak, to: day, days: streak.days + 1 } : { from: day, to: day, days: 1 };
    if (!longestNoSpend || streak.days > longestNoSpend.days) longestNoSpend = streak;
  }

  const byDay = days.map((date) => ({
    date,
    amount: round(byDayAmount.get(date)),
    transactions: byDayCount.get(date)
  }));

  const byWeek = [];
  for (let start = 0; start < byDay.length; start += 7) {
    const slice = byDay.slice(start, start + 7);
    const week = Math.floor(start / 7) + 1;
    byWeek.push({
      week,
      label: `Week ${week}`,
      from: slice[0].date,
      to: slice[slice.length - 1].date,
      amount: round(sum(slice, (d) => d.amount)),
      transactions: sum(slice, (d) => d.transactions)
    });
  }

  const busiest = [...byDayAmount.entries()].reduce(
    (best, [date, amount]) => (amount > (best?.amount ?? 0) ? { date, amount: round(amount) } : best),
    null
  );

  const rankedExpenses = [...expenses].sort(
    (a, b) => b.amount - a.amount || new Date(b.date) - new Date(a.date)
  );
  const biggestRow = rankedExpenses[0] ?? null;
  const formatExpense = (row) => ({
    amount: row.amount,
    label: row.note || row.merchant || labelise(row.category),
    merchant: row.merchant || '',
    category: row.category,
    date: toDateKey(row.date)
  });
  const topExpenses = rankedExpenses.slice(0, 5).map(formatExpense);

  const categories = [...groupBy(expenses, (row) => row.category).entries()]
    .map(([category, rows]) => ({ category, amount: round(sum(rows, (row) => row.amount)) }))
    .sort((a, b) => b.amount - a.amount)
    .map((row) => ({ ...row, share: percent(row.amount, total) }));

  const merchants = [...groupBy(
    expenses.filter((row) => row.merchant?.trim()),
    (row) => row.merchant.trim().toLowerCase()
  ).values()].map((rows) => ({
    merchant: rows[0].merchant.trim(),
    count: rows.length,
    amount: round(sum(rows, (row) => row.amount))
  }));

  // A "regular" needs at least two visits; one purchase is not a habit.
  const regular = merchants
    .filter((row) => row.count >= 2)
    .sort((a, b) => b.count - a.count || b.amount - a.amount)[0] ?? null;

  const topMerchants = [...merchants]
    .sort((a, b) => b.amount - a.amount || b.count - a.count)
    .slice(0, 5)
    .map((row) => ({ ...row, share: percent(row.amount, total) }));

  const isWeekend = (row) => [0, 6].includes(new Date(row.date).getDay());
  const weekendAmount = round(sum(expenses.filter(isWeekend), (row) => row.amount));
  const weekdayAmount = round(Math.max(0, total - weekendAmount));
  const viaChat = expenses.filter((row) => row.source === 'chat').length;
  const budget = user.monthlyBudget > 0 ? user.monthlyBudget : null;

  return {
    total: round(total),
    transactions: expenses.length,
    dailyAverage: days.length ? Math.round(total / days.length) : 0,
    averageTransaction: expenses.length ? Math.round(total / expenses.length) : 0,
    budget,
    budgetUsedPct: budget ? percent(total, budget) : null,
    noSpendDays,
    longestNoSpend: longestNoSpend && longestNoSpend.days >= 2 ? longestNoSpend : null,
    busiestDay: busiest,
    biggest: biggestRow ? formatExpense(biggestRow) : null,
    topExpenses,
    categories: categories.slice(0, 6),
    regular,
    topMerchants,
    byDay,
    byWeek,
    weekendAmount,
    weekdayAmount,
    weekendShare: total ? percent(weekendAmount, total) : null,
    viaChatShare: expenses.length ? percent(viaChat, expenses.length) : null
  };
}

const MEAL_ORDER = ['breakfast', 'lunch', 'dinner', 'snack'];

function summariseFood(days, meals, user) {
  const byDay = new Map();
  const foods = new Map();
  const mealTypes = new Map();

  for (const meal of meals) {
    const day = toDateKey(meal.date);
    const totals = byDay.get(day) ?? { calories: 0, protein: 0, carbs: 0, fat: 0 };
    totals.calories += meal.totals?.calories ?? 0;
    totals.protein += meal.totals?.protein ?? 0;
    totals.carbs += meal.totals?.carbs ?? 0;
    totals.fat += meal.totals?.fat ?? 0;
    byDay.set(day, totals);

    const type = meal.mealType || 'snack';
    const bucket = mealTypes.get(type) ?? { mealType: type, count: 0, calories: 0 };
    bucket.count += 1;
    bucket.calories += meal.totals?.calories ?? 0;
    mealTypes.set(type, bucket);

    for (const item of meal.items ?? []) {
      const key = item.name.trim().toLowerCase();
      if (!key) continue;
      const seen = foods.get(key) ?? { name: item.name.trim(), count: 0 };
      seen.count += 1;
      foods.set(key, seen);
    }
  }

  const logged = [...byDay.values()].filter((day) => day.calories > 0);
  const calorieGoal = user.dailyCalorieGoal ?? 0;
  const proteinGoal = user.dailyProteinGoal ?? 0;
  const topFoods = [...foods.values()].sort((a, b) => b.count - a.count).slice(0, 5);
  const favourite = topFoods[0];
  const byMealType = [...mealTypes.values()]
    .map((bucket) => ({
      mealType: bucket.mealType,
      count: bucket.count,
      avgCalories: bucket.count ? Math.round(bucket.calories / bucket.count) : 0
    }))
    .sort((a, b) => {
      const ai = MEAL_ORDER.indexOf(a.mealType);
      const bi = MEAL_ORDER.indexOf(b.mealType);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });

  return {
    meals: meals.length,
    daysLogged: logged.length,
    avgCalories: logged.length ? Math.round(sum(logged, (day) => day.calories) / logged.length) : 0,
    calorieGoal,
    // Within ten per cent either side of the goal counts as on target.
    onTargetDays: calorieGoal
      ? logged.filter((day) => Math.abs(day.calories - calorieGoal) <= calorieGoal * 0.1).length
      : 0,
    avgProtein: logged.length ? Math.round(sum(logged, (day) => day.protein) / logged.length) : 0,
    avgCarbs: logged.length ? Math.round(sum(logged, (day) => day.carbs) / logged.length) : 0,
    avgFat: logged.length ? Math.round(sum(logged, (day) => day.fat) / logged.length) : 0,
    proteinGoal,
    proteinGoalDays: proteinGoal ? logged.filter((day) => day.protein >= proteinGoal).length : 0,
    favourite: favourite && favourite.count >= 2 ? favourite : null,
    topFoods,
    byMealType,
    byDay: meals.length
      ? days.map((date) => ({
        date,
        calories: Math.round(byDay.get(date)?.calories ?? 0),
        protein: Math.round(byDay.get(date)?.protein ?? 0)
      }))
      : []
  };
}

function summariseInvesting(investments) {
  const realised = investments.filter((row) => isRealisedInvestment(row));
  const total = sum(realised, (row) => row.amount);
  const byType = [...groupBy(realised, (row) => row.type).entries()]
    .map(([type, rows]) => {
      const amount = round(sum(rows, (row) => row.amount));
      return { type, amount, count: rows.length, share: percent(amount, total) };
    })
    .sort((a, b) => b.amount - a.amount);
  return {
    total: round(total),
    count: realised.length,
    topType: byType[0]?.type ?? null,
    byType
  };
}

/** Stories being written now, so a second request waits for the same AI call. */
const writing = new Map();

/**
 * The insight agent's write-up of a month. A finished month does not change, so
 * its story is kept until the user asks for a new one; the current month is
 * rewritten at most once a day. Without a working AI the story is written from
 * the numbers instead (never cached, so the AI is tried again next visit).
 */
export async function getReviewStory(user, monthKey, { fresh = false } = {}) {
  const now = new Date();
  const month = resolveReviewMonth(monthKey, now);
  const slot = `review:${month}`;
  const today = toDateKey(now);
  const isCurrent = month === toMonthKey(now);

  if (!fresh) {
    const cached = await DailyBrief.findOne({ user: user._id, slot }).lean();
    if (cached?.content && (!isCurrent || cached.day === today)) return cached.content;
  }

  const key = `${user._id}:${month}:${fresh}`;
  if (!writing.has(key)) {
    writing.set(key, writeStory(user, month, now, fresh).finally(() => writing.delete(key)));
  }
  return writing.get(key);
}

async function writeStory(user, month, now, fresh) {
  const review = await getMonthReview(user, month, now);
  if (
    !review.money.transactions &&
    !review.food.meals &&
    !review.investing.count &&
    !review.agents.length
  ) {
    throw ApiError.badRequest(`There is nothing logged in ${review.label} to write about yet.`);
  }

  const fromNumbers = (notice) => ({
    ...storyFromNumbers(review),
    source: 'rules',
    notice,
    generatedAt: now
  });

  const config = await resolveForUser(user._id);
  if (!config.ok) {
    if (fresh) throw ApiError.unavailable('Add an AI provider in Settings to have your month written up.');
    return fromNumbers('Add an AI provider in Settings and the insight agent will write this up for you.');
  }

  let story;
  try {
    story = await writeReviewStory({ user, review, config });
  } catch (error) {
    logger.warn('Month review story fell back to numbers');
    // A forced rewrite keeps whatever is on screen rather than swapping in the plain version.
    if (fresh) throw ApiError.unavailable('The insight agent could not write it again just now. Try again in a minute.');
    return fromNumbers('The insight agent could not write this up just now, so it comes straight from your numbers.');
  }

  const content = { ...story, source: 'ai', notice: '', generatedAt: now };
  await DailyBrief.updateOne(
    { user: user._id, slot: `review:${month}` },
    { $set: { day: toDateKey(now), content } },
    { upsert: true }
  );
  return content;
}

/** The same story shape written in code from the numbers, for when no AI can answer. */
export function storyFromNumbers(review) {
  const { money, food, investing } = review;
  const cash = (n) => `${review.currency} ${Math.round(n).toLocaleString('en-IN')}`;
  const times = (n, word) => `${n.toLocaleString('en-IN')} ${n === 1 ? word : `${word}s`}`;
  const shortDate = (key) =>
    new Date(`${key}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  const titleCase = (value) => value.replace(/\b\w/g, (char) => char.toUpperCase());
  const soFar = review.isCurrent ? ' so far' : '';

  const regular = money.regular;
  const persona =
    [
      [money.transactions >= 5 && money.longestNoSpend?.days >= 3, 'The Steady Saver'],
      [food.proteinGoal > 0 && food.proteinGoalDays >= 10, 'The Protein Chaser'],
      [money.weekendShare >= 45 && money.transactions >= 5, 'The Weekend Explorer'],
      [regular?.count >= 5 && regular.merchant.length <= 24, `The ${titleCase(regular?.merchant ?? '')} Regular`],
      [food.daysLogged >= 20, 'The Faithful Logger'],
      [investing.count > 0, 'The Steady Investor']
    ].find(([fits]) => fits)?.[1] ?? 'Quietly Consistent';

  const change =
    money.changePct === null
      ? ''
      : money.changePct === 0
        ? `, level with ${money.previous.label}`
        : `, ${Math.abs(money.changePct)}% ${money.changePct > 0 ? 'more' : 'less'} than ` +
          `${money.previous.label}${money.previous.partial ? ' at this point' : ''}`;
  const headline = money.transactions
    ? `You spent ${cash(money.total)} across ${times(money.transactions, 'transaction')}${soFar}${change}.`
    : food.meals
      ? `You logged ${times(food.meals, 'meal')} across ${times(food.daysLogged, 'day')}${soFar}.`
      : investing.count
        ? `You invested ${cash(investing.total)}${soFar}.`
        : `You logged activity across ${times(review.agents?.length ?? 1, 'tracker')}${soFar}.`;

  const top = money.categories[0];
  const topShift =
    top && typeof top.changePct === 'number' && top.previousAmount > 0
      ? `, ${Math.abs(top.changePct)}% ${top.changePct >= 0 ? 'up' : 'down'} on ${money.previous.label}`
      : '';
  const highlights = [
    money.biggest && {
      title: 'Biggest purchase',
      text: `${money.biggest.label}, ${cash(money.biggest.amount)} on ${shortDate(money.biggest.date)}.`
    },
    top && {
      title: `${labelise(top.category)} led the way`,
      text: `${top.share}% of your spending went here, ${cash(top.amount)} in all${topShift}.`
    },
    money.longestNoSpend && {
      title: 'No-spend streak',
      text: `${times(money.longestNoSpend.days, 'day')} in a row without spending anything.`
    },
    regular && {
      title: 'Your regular',
      text: `${regular.merchant}, ${times(regular.count, 'time')} for ${cash(regular.amount)}.`
    },
    food.favourite && {
      title: 'Favourite food',
      text: `${titleCase(food.favourite.name)}, logged ${times(food.favourite.count, 'time')}.`
    },
    food.proteinGoalDays > 0 && {
      title: 'Protein goal',
      text: `Reached on ${times(food.proteinGoalDays, 'day')} out of ${food.daysLogged} logged.`
    },
    investing.total > 0 && {
      title: 'Money put away',
      text: `${cash(investing.total)} invested across ${times(investing.count, 'contribution')}.`
    }
  ]
    .filter(Boolean)
    .slice(0, 3);

  const nudge =
    money.budgetUsedPct > 100
      ? `${review.isCurrent ? 'You have used' : 'You used'} ${money.budgetUsedPct}% of your ` +
        `${cash(money.budget)} budget. Try two no-spend days a week next month.`
      : money.projectedTotal && money.budget && money.projectedTotal > money.budget
        ? `At ${cash(money.dailyAverage)} a day you are on pace for ${cash(money.projectedTotal)} against your ${cash(money.budget)} budget. Ease back on ${top ? labelise(top.category).toLowerCase() : 'extras'} for the rest of the month.`
        : money.transactions && money.noSpendDays === 0
          ? 'Try one no-spend day a week next month and watch the streak card fill up.'
          : food.proteinGoal > 0 && food.proteinGoalDays < food.daysLogged / 2
            ? `Aim to reach your ${food.proteinGoal} g protein goal on more days next month.`
            : !food.meals
              ? 'Tell the assistant what you eat next month, and your food will show up here too.'
              : 'Keep logging every day so next month\'s review is just as clear.';

  const roast =
    money.budgetUsedPct > 100
      ? `Your ${cash(money.budget)} budget was treated more like a polite suggestion at ${money.budgetUsedPct}%.`
      : regular?.count >= 4
        ? `${times(regular.count, 'visit')} to ${regular.merchant} for ${cash(regular.amount)}: at this point they should put your name on a chair.`
        : money.weekendShare >= 45 && money.transactions >= 5
          ? `${money.weekendShare}% of your spending happened on weekends. Your wallet clearly hates Saturdays.`
          : money.transactions >= 5 && money.noSpendDays === 0
            ? 'Not a single no-spend day all month. Your wallet deserves paid overtime.'
            : food.favourite?.count >= 5
              ? `${titleCase(food.favourite.name)} ${times(food.favourite.count, 'time')}: you found one food that worked and refused to negotiate.`
              : money.longestNoSpend?.days >= 4
                ? `${times(money.longestNoSpend.days, 'day')} straight without opening your wallet. Suspiciously responsible behaviour.`
                : investing.total > 0 && money.total === 0
                  ? 'All investing and zero logged spending. Either you achieved monk mode or forgot a few receipts.'
                  : 'Steady, tidy and slightly too well behaved to roast properly.';

  return { persona, headline, roast, highlights, nudge };
}

const sum = (rows, valueOf) => rows.reduce((total, row) => total + (valueOf(row) || 0), 0);
const round = (n) => Math.round(n * 100) / 100;
const percent = (part, whole) => (whole ? Math.round((part / whole) * 100) : 0);

function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return groups;
}

const labelise = (value) =>
  String(value ?? '').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
