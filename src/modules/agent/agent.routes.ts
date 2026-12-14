import { Router, type Response, type NextFunction } from 'express';
import multer from 'multer';
import { uploadLimiter } from '../../middleware/rateLimiter';
import { z, ZodError } from 'zod';
import { authenticate, type AuthRequest } from '../../middleware/auth.middleware';
import { requireLeadsndeals } from '../../middleware/company.middleware';
import { roleAccess } from '../sections/role-access';
import { getProfile, saveProfile } from './agent-memory';
import { AgentError, AgentService } from './agent.service';

/** /api/agent — the Agent: LeadsNDeals workspace, Admins only */
export const agentRouter = Router();
agentRouter.use(authenticate as any, requireLeadsndeals as any);

type Handler = (req: AuthRequest, res: Response) => Promise<unknown>;
const handle = (fn: Handler) => (async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    if (!(await roleAccess(req.user!.tenantId, req.user!.roleId)).admin) return res.status(403).json({ error: 'Only Admins can use the Agent' });
    await fn(req, res);
  } catch (err) {
    if (err instanceof ZodError) return res.status(400).json({ error: err.issues[0]?.message ?? 'Invalid data', code: 'validation' });
    if (err instanceof AgentError) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
}) as any;
const id = z.string().uuid();
const asker = (req: AuthRequest) => ({ tenantId: req.user!.tenantId, userId: req.user!.id });

agentRouter.get('/conversations', handle(async (req, res) => {
  res.json({ success: true, data: await AgentService.conversations(asker(req)), available: AgentService.available() });
}));
agentRouter.get('/conversations/:id', handle(async (req, res) => {
  res.json({ success: true, data: await AgentService.view(asker(req), id.parse(req.params.id)) });
}));
agentRouter.delete('/conversations/:id', handle(async (req, res) => {
  res.json({ success: true, data: await AgentService.remove(asker(req), id.parse(req.params.id)) });
}));
// Up to 5 files × 20 MB (PDF / images); spreadsheets come as CSV text in "sheets" (JSON), read in the browser
const fileUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 5, fieldSize: 2 * 1024 * 1024 } });
const readFiles = (req: AuthRequest, res: Response, next: NextFunction) =>
  uploadLimiter(req as any, res as any, () =>
    fileUpload.array('files', 5)(req as any, res as any, (err: any) => {
      if (!err) return next();
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'Each file can be at most 20 MB'
        : err.code === 'LIMIT_FILE_COUNT' ? 'Share at most 5 files at a time' : 'The files could not be read';
      return res.status(400).json({ error: message, code: 'files' });
    }));
const sheetsSchema = z.array(z.object({ name: z.string().max(200), text: z.string().max(400_000) })).max(10);

agentRouter.post('/chat', readFiles as any, handle(async (req, res) => {
  const body = z.object({ conversationId: id.optional(), runId: id.optional(), text: z.string().max(8000).default(''), sheets: z.string().max(2_000_000).optional() }).parse(req.body ?? {});
  const sheets = body.sheets ? sheetsSchema.parse(JSON.parse(body.sheets)) : [];
  const files = ((req as any).files as Express.Multer.File[] | undefined) ?? [];
  res.json({ success: true, data: await AgentService.send(asker(req), { conversationId: body.conversationId, runId: body.runId, text: body.text, files, sheets }) });
}));

agentRouter.post('/chat/stop', handle(async (req, res) => {
  res.json({ success: true, data: AgentService.stop(asker(req), id.parse(req.body?.runId)) });
}));

agentRouter.get('/memory', handle(async (req, res) => {
  res.json({ success: true, data: await getProfile(req.user!.tenantId) });
}));
agentRouter.put('/memory', handle(async (req, res) => {
  res.json({ success: true, data: await saveProfile(req.user!.tenantId, req.user!.id, req.body) });
}));

agentRouter.get('/proposals', handle(async (req, res) => {
  res.json({ success: true, data: await AgentService.proposals(req.user!.tenantId) });
}));
agentRouter.get('/proposals/:id', handle(async (req, res) => {
  res.json({ success: true, data: await AgentService.proposal(req.user!.tenantId, id.parse(req.params.id)) });
}));
agentRouter.delete('/proposals/:id', handle(async (req, res) => {
  res.json({ success: true, data: await AgentService.removeProposal(req.user!.tenantId, id.parse(req.params.id)) });
}));
