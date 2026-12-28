import { Router } from 'express';
import * as investments from '../controllers/investmentController.js';
import { requireAuth } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { quoteLimiter } from '../middleware/rateLimit.js';

const router = Router();

router.use(requireAuth);
router.get('/', investments.list);
// Before `/:id` so "holdings", "sip-valuation" and "plans" are not read as an id.
router.get('/holdings', quoteLimiter, investments.holdings);
router.get('/sip-valuation', quoteLimiter, investments.sipValuation);
router.get('/plans', investments.listPlans);
router.post('/plans', validateBody(investments.createPlanSchema), investments.createPlan);
router.patch('/plans/:id', validateBody(investments.updatePlanSchema), investments.updatePlan);
router.delete('/plans/:id', investments.removePlan);
router.post(
  '/plans/:id/instalments',
  validateBody(investments.recordInstalmentSchema),
  investments.recordPlanInstalment
);
router.post('/', validateBody(investments.createSchema), investments.create);
router.patch('/:id', validateBody(investments.updateSchema), investments.update);
router.delete('/:id', investments.remove);

export default router;
