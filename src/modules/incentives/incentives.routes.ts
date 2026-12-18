import { Router, type NextFunction, type Response } from 'express';
import { z, ZodError } from 'zod';
import { authenticate, type AuthRequest } from '../../middleware/auth.middleware';
import { requireLeadsndeals } from '../../middleware/company.middleware';
import { everyRound } from '../../jobs/background-clock';
import { IncentiveError, IncentivesService, OWNER_ID, VIEWER_IDS } from './incentives.service';

/** /api/incentives — daily-report incentives: LeadsNDeals, only the owner and Akash; only the owner approves */
export const incentivesRouter = Router();
incentivesRouter.use(authenticate as any, requireLeadsndeals as any);

type Handler = (req: AuthRequest, res: Response) => Promise<unknown>;
const handle = (fn: Handler, ownerOnly = false) => (async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    if (!VIEWER_IDS.includes(req.user!.id)) return res.status(403).json({ error: 'Incentives are only visible to the owner' });
    if (ownerOnly && req.user!.id !== OWNER_ID) return res.status(403).json({ error: 'Only Justin can approve or pay incentives' });
    await fn(req, res);
  } catch (err) {
    if (err instanceof ZodError) return res.status(400).json({ error: err.issues[0]?.message ?? 'Invalid data' });
    if (err instanceof IncentiveError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
}) as any;

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Pick a month');
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const userId = z.string().uuid();

incentivesRouter.get('/', handle(async (req, res) => {
  const m = month.parse(req.query.month);
  res.json({ success: true, data: await IncentivesService.month(req.user!.tenantId, m), canApprove: req.user!.id === OWNER_ID });
}));

incentivesRouter.post('/rescore', handle(async (req, res) => {
  const b = z.object({ userId, day }).parse(req.body ?? {});
  res.json({ success: true, data: await IncentivesService.scoreDay(req.user!.tenantId, b.userId, b.day) });
}));

incentivesRouter.post('/approve', handle(async (req, res) => {
  const b = z.object({ userId, month, amount: z.number().int().min(0).max(100000), note: z.string().max(500).default('') }).parse(req.body ?? {});
  await IncentivesService.approve(req.user!.tenantId, req.user!.id, b.userId, b.month, b.amount, b.note);
  res.json({ success: true });
}, true));

incentivesRouter.post('/paid', handle(async (req, res) => {
  const b = z.object({ userId, month }).parse(req.body ?? {});
  await IncentivesService.markPaid(req.user!.tenantId, b.userId, b.month);
  res.json({ success: true });
}, true));

incentivesRouter.post('/reopen', handle(async (req, res) => {
  const b = z.object({ userId, month }).parse(req.body ?? {});
  await IncentivesService.reopen(req.user!.tenantId, b.userId, b.month);
  res.json({ success: true });
}, true));

/** Starts the background scoring (with the other background checks) */
export function startIncentives() {
  everyRound('incentive scoring', () => IncentivesService.scorePending());
}
