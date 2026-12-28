/** Investment Agent — owns recurring plans (SIPs) and individual instalment records. */
import { investmentDraftSchema, investmentPlanDraftSchema } from '../schemas.js';
import * as investmentService from '../../services/investmentService.js';
import * as investmentPlanService from '../../services/investmentPlanService.js';
import { parseDraftDate } from './shared.js';

export const investmentAgent = {
  name: 'investment',
  label: 'Investment Agent',

  async run({ userId, drafts = [], planDrafts = [], agentRunId }) {
    const validPlans = [];
    const rejectedPlans = [];

    for (const draft of planDrafts) {
      const result = investmentPlanDraftSchema.safeParse(draft);
      const label = (result.data?.name || result.data?.instrument || '').trim();
      if (result.success && result.data.amount > 0 && label) {
        validPlans.push({
          ...result.data,
          name: label,
          instrument: (result.data.instrument || label).trim(),
          startedOn: parseDraftDate(result.data.startedOn),
          firstDeductionOn: result.data.firstDeductionOn
            ? parseDraftDate(result.data.firstDeductionOn)
            : null
        });
      } else {
        rejectedPlans.push(draft);
      }
    }

    const plansCreated = [];
    for (const planInput of validPlans) {
      const saved = await investmentPlanService.upsertPlanFromChat(userId, planInput, {
        agentRun: agentRunId
      });
      if (saved) plansCreated.push(saved);
    }

    const valid = [];
    const rejected = [];

    for (const draft of drafts) {
      const result = investmentDraftSchema.safeParse(draft);
      if (result.success && result.data.amount > 0) {
        const { planName, ...rest } = result.data;
        const lookupName = planName || (rest.type === 'sip' ? rest.instrument : '');
        const matched = lookupName
          ? await investmentPlanService.findMatchingPlan(userId, lookupName)
          : null;
        const parsedDate = parseDraftDate(rest.date);
        // Never allow an AI-extracted future payment date to land as `successful`.
        const safeStatus =
          investmentService.isFuturePaymentDate(parsedDate) &&
          (!rest.status || ['successful', 'failed', 'refunded'].includes(rest.status))
            ? 'scheduled'
            : rest.status;
        valid.push({
          ...rest,
          status: safeStatus,
          plan: matched ? String(matched._id) : null,
          date: parsedDate
        });
      } else {
        rejected.push(draft);
      }
    }

    if (valid.length === 0 && plansCreated.length === 0) {
      return {
        created: [],
        plansCreated: [],
        rejected: [...rejected, ...rejectedPlans],
        total: 0,
        summary: 'No valid investment or plan found in the message.'
      };
    }

    const created = valid.length
      ? await investmentService.createInvestments(userId, valid, {
          source: 'chat',
          agentRun: agentRunId
        })
      : [];

    const realisedTotal = valid
      .filter((item) => !item.status || item.status === 'successful')
      .reduce((sum, item) => sum + item.amount, 0);

    const parts = [];
    if (plansCreated.length) {
      parts.push(
        `Saved ${plansCreated.length} recurring ${plansCreated.length === 1 ? 'plan' : 'plans'}.`
      );
    }
    if (created.length) {
      const noun = created.length === 1 ? 'entry' : 'entries';
      parts.push(
        realisedTotal > 0
          ? `Recorded ${created.length} investment ${noun} (${realisedTotal} realised).`
          : `Recorded ${created.length} investment ${noun}.`
      );
    }

    return {
      created,
      plansCreated,
      rejected: [...rejected, ...rejectedPlans],
      total: realisedTotal,
      summary: parts.join(' ')
    };
  }
};
