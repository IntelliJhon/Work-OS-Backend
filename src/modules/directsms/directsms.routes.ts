import { Router, type Response, type NextFunction } from 'express';
import { z, ZodError } from 'zod';
import { authenticate, type AuthRequest } from '../../middleware/auth.middleware';
import { requireLeadsndeals } from '../../middleware/company.middleware';
import { allows, roleAccess } from '../sections/role-access';
import { DIRECTSMS_NOTIFY } from '../../db/schema/directsms';
import { DirectSmsError, DirectSmsService } from './directsms.service';

/** /api/directsms — DirectSMS clients (LeadsNDeals workspace). Clients access can look; Admins / client managers change. */
export const directsmsRouter = Router();
directsmsRouter.use(authenticate as any, requireLeadsndeals as any);

type Handler = (req: AuthRequest, res: Response, canManage: boolean) => Promise<unknown>;
const handle = (fn: Handler, manageOnly = false) => (async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const role = await roleAccess(req.user!.tenantId, req.user!.roleId);
    const canManage = allows(role, 'client.manage');
    if (!canManage && !allows(role, 'client.read')) return res.status(403).json({ error: 'No access to Clients' });
    if (manageOnly && !canManage) return res.status(403).json({ error: 'Only Admins can change DirectSMS clients' });
    await fn(req, res, canManage);
  } catch (err) {
    if (err instanceof ZodError) return res.status(400).json({ error: err.issues[0]?.message ?? 'Invalid data', code: 'validation' });
    if (err instanceof DirectSmsError) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
}) as any;

const id = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date');
const opt = (max: number) => z.string().trim().max(max).nullish();
const dateOpt = z.union([day, z.literal('')]).nullish();
const clientSchema = z.object({
  name: z.string().trim().min(1, 'Enter the client name').max(160),
  company: opt(200), mobile: opt(30), otpMobile: opt(30), email: z.union([z.string().trim().email('Enter a valid email').max(200), z.literal('')]).nullish(),
  accountStatus: opt(40), activationDate: dateOpt, expiryDate: dateOpt, lastRecharge: dateOpt,
  apiUser: opt(120), apiKey: opt(200), ccode: opt(40), notifyVia: z.enum(DIRECTSMS_NOTIFY).optional(), notes: opt(2000),
});

directsmsRouter.get('/', handle(async (req, res, canManage) => {
  res.json({ success: true, data: await DirectSmsService.list(req.user!.tenantId), canManage });
}));
directsmsRouter.get('/:id', handle(async (req, res) => {
  res.json({ success: true, data: await DirectSmsService.get(req.user!.tenantId, id.parse(req.params.id)) });
}));
directsmsRouter.get('/:id/report', handle(async (req, res) => {
  res.json({ success: true, data: await DirectSmsService.report(req.user!.tenantId, id.parse(req.params.id), day.parse(req.query.date)) });
}));
directsmsRouter.post('/', handle(async (req, res) => {
  res.status(201).json({ success: true, data: await DirectSmsService.create(req.user!.tenantId, clientSchema.parse(req.body)) });
}, true));
directsmsRouter.post('/import', handle(async (req, res) => {
  const items = z.array(clientSchema).min(1, 'No clients in the sheet').max(1000).parse(req.body?.items);
  res.json({ success: true, data: await DirectSmsService.importMany(req.user!.tenantId, items) });
}, true));
directsmsRouter.post('/refresh-all', handle(async (req, res) => {
  res.json({ success: true, data: await DirectSmsService.refreshAll(req.user!.tenantId, true) });
}));
directsmsRouter.post('/:id/refresh', handle(async (req, res) => {
  res.json({ success: true, data: await DirectSmsService.refresh(req.user!.tenantId, id.parse(req.params.id)) });
}));
directsmsRouter.put('/:id', handle(async (req, res) => {
  res.json({ success: true, data: await DirectSmsService.update(req.user!.tenantId, id.parse(req.params.id), clientSchema.partial().parse(req.body)) });
}, true));
directsmsRouter.delete('/:id', handle(async (req, res) => {
  res.json({ success: true, data: await DirectSmsService.remove(req.user!.tenantId, id.parse(req.params.id)) });
}, true));
