import mongoose from '../storage/mongoose.js';
import {
  INVESTMENT_PLAN_FREQUENCIES,
  INVESTMENT_PLAN_STATUSES,
  INVESTMENT_TYPES,
  SOURCES
} from '../config/constants.js';

/**
 * A recurring investment plan (such as a monthly SIP), kept separate from
 * individual executed or pending instalment rows in `Investment`.
 *
 * Separating the schedule from transactions lets a user define deduction date,
 * annual step-up percentage and investment horizon without polluting realised
 * investment totals with scheduled, failed or refunded debits.
 */
const investmentPlanSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 140 },
    type: { type: String, enum: INVESTMENT_TYPES, default: 'sip' },
    instrument: { type: String, trim: true, maxlength: 140, default: '' },
    symbol: { type: String, trim: true, uppercase: true, maxlength: 20, default: '' },
    /** Base instalment amount before annual step-ups. */
    amount: { type: Number, required: true, min: 0.01 },
    frequency: { type: String, enum: INVESTMENT_PLAN_FREQUENCIES, default: 'monthly' },
    /** Preferred calendar day of month (1-31); short months clamp to their last day. */
    deductionDay: { type: Number, min: 1, max: 31, default: 1 },
    /** Annual step-up percentage applied on each anniversary of `startedOn` (0-100). */
    stepUpPercent: { type: Number, min: 0, max: 100, default: 0 },
    /** Planned horizon in months (1-600), or null for open-ended plans. */
    horizonMonths: { type: Number, min: 1, max: 600, default: null },
    startedOn: { type: Date, required: true, default: Date.now },
    /**
     * Explicit first recurring auto-debit date (e.g. after Groww/BSE's ~30-day
     * mandate registration gap). When omitted, computed from `startedOn` +
     * `deductionDay`.
     */
    firstDeductionOn: { type: Date, default: null },
    /** Individual scheduled cycle dates (`YYYY-MM-DD`) intentionally skipped. */
    skippedCycles: { type: [{ type: String, trim: true, maxlength: 10 }], default: [] },
    status: { type: String, enum: INVESTMENT_PLAN_STATUSES, default: 'active' },
    endedOn: { type: Date, default: null },
    note: { type: String, trim: true, maxlength: 300, default: '' },
    source: { type: String, enum: SOURCES, default: 'manual' },
    agentRun: { type: mongoose.Schema.Types.ObjectId, ref: 'AgentRun', default: null }
  },
  { timestamps: true }
);

investmentPlanSchema.index({ user: 1, createdAt: -1 });

export const InvestmentPlan = mongoose.model('InvestmentPlan', investmentPlanSchema);
