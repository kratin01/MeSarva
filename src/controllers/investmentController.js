/** Manual CRUD for investments, recurring plans (SIPs) and portfolio summary. */
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  investmentInputSchema,
  investmentUpdateSchema,
  investmentPlanInputSchema,
  investmentPlanUpdateSchema,
  planInstalmentInputSchema
} from '../ai/schemas.js';
import { readPaging, pageInfo } from '../utils/paging.js';
import { readRange } from '../utils/range.js';
import { parseSearchKeywords } from '../utils/search.js';
import { INVESTMENT_PLAN_STATUSES, INVESTMENT_STATUSES } from '../config/constants.js';
import * as investmentService from '../services/investmentService.js';
import * as investmentPlanService from '../services/investmentPlanService.js';

export const createSchema = investmentInputSchema;
export const updateSchema = investmentUpdateSchema;
export const createPlanSchema = investmentPlanInputSchema;
export const updatePlanSchema = investmentPlanUpdateSchema;
export const recordInstalmentSchema = planInstalmentInputSchema;

export const list = asyncHandler(async (req, res) => {
  const { type, plan } = req.query;
  const status =
    typeof req.query.status === 'string' && INVESTMENT_STATUSES.includes(req.query.status)
      ? req.query.status
      : 'all';
  const planId =
    typeof plan === 'string' && /^[a-f0-9]{24}$/i.test(plan) ? plan : undefined;
  const range = readRange(req.query.range, 'year');
  const { limit, offset } = readPaging(req.query);
  const keywords = parseSearchKeywords(req.query.search);

  const [result, summary] = await Promise.all([
    investmentService.listInvestments(req.user._id, {
      range,
      type,
      status,
      plan: planId,
      keywords,
      limit,
      offset
    }),
    investmentService.summariseInvestments(req.user._id, range)
  ]);

  res.json({
    items: result.items,
    summary,
    page: pageInfo({ limit, offset, total: result.total, count: result.items.length })
  });
});

export const create = asyncHandler(async (req, res) => {
  const investment = await investmentService.createInvestment(req.user._id, req.body);
  res.status(201).json({ investment });
});

export const remove = asyncHandler(async (req, res) => {
  await investmentService.deleteInvestment(req.user._id, req.params.id);
  res.status(204).end();
});

export const update = asyncHandler(async (req, res) => {
  const investment = await investmentService.updateInvestment(req.user._id, req.params.id, req.body);
  res.json({ investment });
});

/** Live prices and profit/loss for holdings that have a unit count. */
export const holdings = asyncHandler(async (req, res) => {
  const { range = 'all' } = req.query;
  const result = await investmentService.valueHoldings(req.user._id, {
    range,
    currency: req.user.currency
  });
  res.json(result);
});

/** Live AMFI NAV valuation, estimated units and XIRR for SIPs and mutual funds. */
export const sipValuation = asyncHandler(async (req, res) => {
  const range = readRange(req.query.range, 'all');
  const result = await investmentService.valueMutualFunds(req.user._id, { range });
  res.json(result);
});

export const listPlans = asyncHandler(async (req, res) => {
  const status =
    typeof req.query.status === 'string' && INVESTMENT_PLAN_STATUSES.includes(req.query.status)
      ? req.query.status
      : 'all';
  const keywords = parseSearchKeywords(req.query.search);
  const { items, summary } = await investmentPlanService.listPlans(req.user._id, {
    status,
    keywords
  });
  res.json({ items, summary });
});

export const createPlan = asyncHandler(async (req, res) => {
  const plan = await investmentPlanService.createPlan(req.user._id, req.body);
  res.status(201).json({ plan });
});

export const updatePlan = asyncHandler(async (req, res) => {
  const plan = await investmentPlanService.updatePlan(req.user._id, req.params.id, req.body);
  res.json({ plan });
});

export const removePlan = asyncHandler(async (req, res) => {
  await investmentPlanService.deletePlan(req.user._id, req.params.id);
  res.status(204).end();
});

export const recordPlanInstalment = asyncHandler(async (req, res) => {
  const { investment, updated } = await investmentPlanService.recordPlanInstalment(
    req.user._id,
    req.params.id,
    req.body
  );
  res.status(updated ? 200 : 201).json({ investment, updated });
});
