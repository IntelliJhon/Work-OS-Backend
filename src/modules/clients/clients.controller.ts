import { Response, NextFunction } from 'express';
import { AuthRequest } from '../../middleware/auth.middleware';
import { db } from '../../db';
import { tenants } from '../../db/schema/tenants';
import { clientNotes } from '../../db/schema/client_notes';
import { clientOnboarding } from '../../db/schema/client_onboarding';
import { clientDocuments } from '../../db/schema/client_documents';
import { eq, and, desc, gte, lt, sql } from 'drizzle-orm';
import { users } from '../../db/schema/users';
import { withTenant } from '../../middleware/tenant.middleware';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { v2 as cloudinary } from 'cloudinary';
import { uploadStream } from '../uploads/cloudinary';
import { activeChannelsByUser, fetchAgencyWallets } from './partner-channels';
import { lowBalanceWatch, walletTopups } from '../../db/schema/low_balance_alerts';
import { roleAccess } from '../sections/role-access';
import { TopUpError, topUpConversationWallet, topUpMainWallet } from './wallet-topups';
import { addTasks, refreshTaskBalance, setTaskWatch, taskBalances } from './task-balance';
import { categoryFields } from './client-category';
import { decryptSecret, encryptSecret } from '../../lib/crypto';
import { ACTIVE_EXPIRY_CLIENTS } from '../cron/active-clients';
import { WhatsAppService } from '../../services/whatsapp.service';

/** WhatsApp template sent when a client's verification and onboarding is done (no variables) */
const ONBOARDING_TEMPLATE = { name: 'verification_onboarding_completed', lang: 'en_US' };
/** Clients created before the Onboarding Completed button existed count as already onboarded (no message) */
const ONBOARDING_BUTTON_FROM = Date.parse('2026-12-18T00:00:00+05:30');
/** 10-digit Indian numbers get 91 in front; anything else must already carry its country code */
const toWhatsAppNumber = (raw: unknown) => {
  const d = String(raw ?? '').replace(/\D/g, '').replace(/^0+/, '');
  if (d.length === 10) return '91' + d;
  return d.length >= 11 && d.length <= 15 ? d : '';
};

/**
 * Where a stored document lives. The app asks with ?as=link and opens the URL itself: it sends the
 * login token as a header, which a redirect followed in a new browser tab would not carry.
 */
const sendDocumentLocation = (req: AuthRequest, res: Response, url: string) =>
  req.query.as === 'link' ? res.json({ success: true, url }) : res.redirect(url);

export class ClientsController {
  static async getClients(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return res.status(400).json({ error: 'Missing tenant context in session' });
      }

      // Query database for current user's tenant
      const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);

      if (!tenant) {
        return res.status(404).json({ error: 'Tenant not found' });
      }

      // Only the LeadsNDeals workspace reaches this point (requireLeadsndeals on the router)

      // Fetch all client users across paginated pages from external API
      const apiBase = env.AUTOMATIONS_BUILDER_API_BASE || 'https://partner-api.automationsbuilder.com';
      const apiToken = env.AUTOMATIONS_BUILDER_API_TOKEN;

      const limit = 20;
      let page = 1;
      let hasMore = true;
      const allUsers: any[] = [];

      logger.info({ msg: 'Fetching paginated external users for leadsndeals', tenantId, apiBase });

      while (hasMore && page <= 25) {
        const externalUrl = `${apiBase}/api/v1/users?page=${page}&limit=${limit}`;

        const apiRes = await fetch(externalUrl, {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${apiToken}`,
            'Accept': 'application/json',
            'User-Agent': 'WorkOS-Server/1.0',
          },
        });

        if (!apiRes.ok) {
          logger.error({ msg: 'External API HTTP error during pagination', status: apiRes.status, page });
          if (page === 1) {
            return res.status(apiRes.status).json({
              error: `External Partner API responded with status ${apiRes.status}`,
            });
          }
          break;
        }

        const json: any = await apiRes.json();
        const batch = Array.isArray(json.data) ? json.data : (Array.isArray(json) ? json : []);

        if (batch.length === 0) {
          hasMore = false;
        } else {
          allUsers.push(...batch);
          if (batch.length < limit) {
            hasMore = false;
          } else {
            page++;
          }
        }
      }

      // Retrieve all internal comments / updates for this tenant from PostgreSQL
      const existingNotes = await db.select().from(clientNotes).where(eq(clientNotes.tenantId, tenant.id));
      const notesMap = new Map<string, { comment: string; facebook: string; whatsapp: string | null; onboardedAt: Date | null; onboardedBy: string | null; authorName?: string | null; updatedAt?: Date }>();
      existingNotes.forEach(n => {
        let facebook = '';
        if (n.facebookDetails) { try { facebook = decryptSecret(n.facebookDetails); } catch { facebook = ''; } }
        notesMap.set(n.clientId, {
          comment: n.comment,
          facebook,
          whatsapp: n.whatsappNumber,
          onboardedAt: n.onboardedAt,
          onboardedBy: n.onboardedBy,
          authorName: n.authorName,
          updatedAt: n.updatedAt,
        });
      });

      // Retrieve all client documents for this tenant from PostgreSQL
      const existingDocs = await db.select().from(clientDocuments).where(eq(clientDocuments.tenantId, tenant.id)).orderBy(desc(clientDocuments.createdAt));
      const docsMap = new Map<string, any[]>();
      existingDocs.forEach(d => {
        const arr = docsMap.get(d.clientId) || [];
        arr.push(d);
        docsMap.set(d.clientId, arr);
      });

      // Each client's active WhatsApp channels and their conversation wallets, and who gets low-balance alerts
      const channelsByUser = await activeChannelsByUser();
      const watched = new Set((await db.select({ userId: lowBalanceWatch.userId }).from(lowBalanceWatch)).map(w => w.userId));

      // Enrich users with comments, documents and conversation wallets
      const enrichedUsers = allUsers.map(u => {
        const note = notesMap.get(u.id);
        const docs = docsMap.get(u.id) || [];
        const channels = channelsByUser.get(u.id) || [];
        return {
          ...u,
          conversationChannels: channels.map(c => ({ id: c.id, name: c.name, number: c.number, balance: c.balance, currency: c.currency })),
          conversationBalance: channels.length ? channels.reduce((sum, c) => sum + c.balance, 0) : null,
          lowBalanceAlert: watched.has(u.id),
          comment: note?.comment || '',
          facebookDetails: note?.facebook || '',
          // Saved number, else phone 1 from the active-clients sheet
          whatsappNumber: note?.whatsapp || (ACTIVE_EXPIRY_CLIENTS[u.id]?.phone ?? ''),
          onboardedAt: note?.onboardedAt ? note.onboardedAt.toISOString() : null,
          onboardedBy: note?.onboardedBy || null,
          // Existing client from before the button: shown as onboarded, no button
          onboardingExisting: !note?.onboardedAt && !(Date.parse(String((u as any).created_at ?? '')) >= ONBOARDING_BUTTON_FROM),
          commentAuthor: note?.authorName || null,
          commentUpdatedAt: note?.updatedAt ? note.updatedAt.toISOString() : null,
          documents: docs,
          documentsCount: docs.length,
        };
      });

      logger.info({ msg: 'Successfully fetched all external clients and attached comments and documents', totalFetched: enrichedUsers.length });

      // Adding balance is for Admins only
      const canTopUp = (await roleAccess(tenantId, req.user!.roleId)).admin;
      // The agency's own wallets (shown on top of the page); the list still loads without them
      const agencyWallets = await fetchAgencyWallets().catch((err) => {
        logger.warn({ msg: 'Could not load the agency wallets', error: err?.message });
        return null;
      });

      // WAAU automation tasks: last daily reading per client (no live calls here)
      const tasks = await taskBalances().catch((err) => {
        logger.warn({ msg: 'Could not load the task balances', error: err?.message });
        return {};
      });

      return res.json({
        success: true,
        canTopUp,
        taskBalances: tasks,
        taskLimit: env.TASK_LOW_LIMIT,
        taskAddon: { tasks: env.TASK_ADDON_TASKS, validity: env.TASK_ADDON_VALIDITY },
        agencyWallets: agencyWallets
          ? { ...agencyWallets, mainLimit: env.AGENCY_LOW_MAIN_LIMIT, conversationLimit: env.AGENCY_LOW_COIN_LIMIT }
          : null,
        company: tenant.name,
        slug: tenant.slug,
        isOurCompany: true,
        totalCount: enrichedUsers.length,
        users: enrichedUsers,
      });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.getClients error', error: err.message });
      return res.status(500).json({ error: 'Failed to retrieve clients list' });
    }
  }

  /** Adds balance to a client's main wallet, or to one WhatsApp channel's conversation wallet (Admins only) */
  /** Recharge history: every top-up made from Work OS (the Add balance buttons and Ask AI), newest first */
  static async getWalletTopups(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user!.tenantId;
      const conds = [eq(walletTopups.tenantId, tenantId)];
      const day = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
      const from = day(req.query.from);
      const to = day(req.query.to);
      // Dates are Indian days
      if (from) conds.push(gte(walletTopups.createdAt, new Date(`${from}T00:00:00+05:30`)));
      if (to) conds.push(lt(walletTopups.createdAt, new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 86_400_000)));
      // users has row-level security: the join only sees this workspace's people inside withTenant
      const rows = await withTenant<any[]>(tenantId, (tx) => tx
        .select({
          id: walletTopups.id, createdAt: walletTopups.createdAt, clientId: walletTopups.clientId, clientName: walletTopups.clientName,
          wallet: walletTopups.wallet, channelNumber: walletTopups.channelNumber, amount: walletTopups.amount, note: walletTopups.note,
          status: walletTopups.status, error: walletTopups.error, source: walletTopups.source,
          addedBy: sql<string | null>`nullif(trim(concat_ws(' ', ${users.firstName}, ${users.lastName})), '')`,
        })
        .from(walletTopups)
        .leftJoin(users, eq(users.id, walletTopups.addedBy))
        .where(and(...conds))
        .orderBy(desc(walletTopups.createdAt))
        .limit(500));
      return res.json({ success: true, topups: rows.map((r: any) => ({ ...r, amount: Number(r.amount) })) });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.getWalletTopups error', error: err.message });
      return res.status(500).json({ error: 'Failed to load the recharge history' });
    }
  }

  static async topUpWallet(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user!.tenantId;
      if (!(await roleAccess(tenantId, req.user!.roleId)).admin) return res.status(403).json({ error: 'Only Admins can add balance' });
      const clientId = String(req.params.id);
      if (!/^[a-f0-9]{24}$/i.test(clientId)) return res.status(400).json({ error: 'Invalid client id' });
      const wallet = req.body?.wallet;
      const channelId = typeof req.body?.channelId === 'string' ? req.body.channelId : '';
      const input = {
        tenantId, userId: req.user!.id, clientId,
        clientName: typeof req.body?.clientName === 'string' ? req.body.clientName.slice(0, 255) : null,
        amount: Number(req.body?.amount),
        note: typeof req.body?.note === 'string' && req.body.note.trim() ? req.body.note.trim().slice(0, 500) : null,
      };
      let result;
      if (wallet === 'main') result = await topUpMainWallet(input);
      else if (wallet === 'conversation' && /^[a-f0-9]{24}$/i.test(channelId)) result = await topUpConversationWallet({ ...input, channelId });
      else return res.status(400).json({ error: 'Choose the wallet to add balance to' });
      return res.json({ success: true, ...result });
    } catch (err: any) {
      if (err instanceof TopUpError) return res.status(err.status).json({ error: err.message });
      logger.error({ msg: 'ClientsController.topUpWallet error', error: err.message });
      return res.status(500).json({ error: 'Failed to add the balance' });
    }
  }

  /** Switches the low conversation-balance WhatsApp alert on or off for one client */
  /** Reads one client's automation task balance now (Admins) */
  static async refreshTasks(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      if (!(await roleAccess(req.user!.tenantId, req.user!.roleId)).admin) return res.status(403).json({ error: 'Only Admins can check tasks' });
      const clientId = String(req.params.id);
      if (!/^[a-f0-9]{24}$/i.test(clientId)) return res.status(400).json({ error: 'Invalid client id' });
      const name = typeof req.body?.name === 'string' ? req.body.name.slice(0, 255) : null;
      const r = await refreshTaskBalance(clientId, name);
      if (!r.ok) return res.status(502).json({ error: `Could not read the tasks: ${r.error}` });
      return res.json({ success: true, total: r.total, consumed: r.consumed, remaining: r.remaining });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.refreshTasks error', error: err.message });
      return res.status(500).json({ error: 'Failed to read the tasks' });
    }
  }

  /** Adds tasks: subscribes the client to the TASK add-on (Admins) */
  static async addTasks(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user!.tenantId;
      if (!(await roleAccess(tenantId, req.user!.roleId)).admin) return res.status(403).json({ error: 'Only Admins can add tasks' });
      const clientId = String(req.params.id);
      if (!/^[a-f0-9]{24}$/i.test(clientId)) return res.status(400).json({ error: 'Invalid client id' });
      const r = await addTasks({
        tenantId, userId: req.user!.id, clientId,
        clientName: typeof req.body?.clientName === 'string' ? req.body.clientName.slice(0, 255) : null,
        note: typeof req.body?.note === 'string' && req.body.note.trim() ? req.body.note.trim().slice(0, 500) : null,
      });
      return res.json({ success: true, ...r });
    } catch (err: any) {
      if (err instanceof TopUpError) return res.status(err.status).json({ error: err.message });
      logger.error({ msg: 'ClientsController.addTasks error', error: err.message });
      return res.status(500).json({ error: 'Failed to add the tasks' });
    }
  }

  /** Daily task balance check and low-task alert on/off for a client */
  static async setTaskAlert(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const clientId = String(req.params.id);
      if (!/^[a-f0-9]{24}$/i.test(clientId)) return res.status(400).json({ error: 'Invalid client id' });
      const name = typeof req.body?.name === 'string' ? req.body.name : clientId;
      return res.json({ success: true, ...(await setTaskWatch(clientId, name, req.body?.on === true, req.user!.id)) });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.setTaskAlert error', error: err.message });
      return res.status(500).json({ error: 'Failed to change the task alert' });
    }
  }

  static async setLowBalanceAlert(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const clientId = String(req.params.id);
      const on = req.body?.on === true;
      const name = typeof req.body?.name === 'string' ? req.body.name.slice(0, 255) : clientId;
      if (!/^[a-f0-9]{24}$/i.test(clientId)) return res.status(400).json({ error: 'Invalid client id' });
      if (on) {
        await db.insert(lowBalanceWatch).values({ userId: clientId, name, addedBy: req.user?.id ?? null }).onConflictDoNothing();
      } else {
        await db.delete(lowBalanceWatch).where(eq(lowBalanceWatch.userId, clientId));
      }
      return res.json({ success: true, on });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.setLowBalanceAlert error', error: err.message });
      return res.status(500).json({ error: 'Failed to change the alert' });
    }
  }

  /** Facebook account details of an onboarded client (stored encrypted) */
  static async saveFacebookDetails(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      const clientId = String(req.params.id);
      const details = typeof req.body?.facebookDetails === 'string' ? req.body.facebookDetails.trim().slice(0, 4000) : '';
      if (!tenantId || !clientId) {
        return res.status(400).json({ error: 'Missing tenant or client id' });
      }
      const stored = details ? encryptSecret(details) : null;
      const [existing] = await db.select({ id: clientNotes.id }).from(clientNotes)
        .where(and(eq(clientNotes.tenantId, tenantId), eq(clientNotes.clientId, clientId))).limit(1);
      if (existing) {
        await db.update(clientNotes).set({ facebookDetails: stored, updatedAt: new Date() }).where(eq(clientNotes.id, existing.id));
      } else {
        await db.insert(clientNotes).values({ tenantId, clientId, comment: '', facebookDetails: stored });
      }
      return res.json({ success: true, facebookDetails: details });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.saveFacebookDetails error', error: err.message });
      return res.status(500).json({ error: 'Failed to save the Facebook account details' });
    }
  }

  /**
   * Sends the "onboarding completed" WhatsApp template to the client, saves the number used and marks the
   * client onboarded. Refuses a second send unless `again` is set, so it can't go twice by accident.
   */
  static async sendOnboardingCompleted(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      const clientId = String(req.params.id || '');
      if (!tenantId || !clientId) return res.status(400).json({ error: 'Missing tenant or client id' });
      const phone = toWhatsAppNumber(req.body?.phone);
      if (!phone) return res.status(400).json({ error: 'Enter a valid WhatsApp number (10 digits, or with country code)' });
      const [existing] = await db.select({ id: clientNotes.id, onboardedAt: clientNotes.onboardedAt }).from(clientNotes)
        .where(and(eq(clientNotes.tenantId, tenantId), eq(clientNotes.clientId, clientId))).limit(1);
      if (existing?.onboardedAt && req.body?.again !== true) {
        return res.status(409).json({ error: 'The onboarding message was already sent to this client' });
      }
      const sent = await WhatsAppService.sendPlainTemplate(phone, ONBOARDING_TEMPLATE.name, ONBOARDING_TEMPLATE.lang);
      if (!sent.success) {
        logger.warn({ msg: 'Onboarding message failed', clientId, error: sent.error });
        return res.status(502).json({ error: 'WhatsApp did not accept the message. Check the number and try again.' });
      }
      const [me] = await db.select({ firstName: users.firstName, lastName: users.lastName }).from(users).where(eq(users.id, req.user!.id)).limit(1);
      const by = me ? `${me.firstName} ${me.lastName ?? ''}`.trim() : null;
      const values = { whatsappNumber: phone, onboardedAt: new Date(), onboardedBy: by, updatedAt: new Date() };
      if (existing) await db.update(clientNotes).set(values).where(eq(clientNotes.id, existing.id));
      else await db.insert(clientNotes).values({ tenantId, clientId, comment: '', ...values });
      return res.json({ success: true, whatsappNumber: phone, onboardedAt: values.onboardedAt.toISOString(), onboardedBy: by });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.sendOnboardingCompleted error', error: err.message });
      return res.status(500).json({ error: 'Failed to send the onboarding message' });
    }
  }

  static async saveClientComment(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      const clientId = String(req.params.id);
      const { comment } = req.body;

      if (!tenantId || !clientId) {
        return res.status(400).json({ error: 'Missing tenant or client id' });
      }

      const authorName = (req.user as any)?.email || (req.user as any)?.firstName || 'Team Member';

      // Check if note exists
      const existing = await db
        .select()
        .from(clientNotes)
        .where(and(eq(clientNotes.tenantId, tenantId), eq(clientNotes.clientId, clientId)))
        .limit(1);

      if (existing.length > 0) {
        const [updated] = await db
          .update(clientNotes)
          .set({
            comment: comment || '',
            authorName,
            updatedAt: new Date(),
          })
          .where(eq(clientNotes.id, existing[0].id))
          .returning();
        return res.json({ success: true, note: updated });
      } else {
        const [created] = await db
          .insert(clientNotes)
          .values({
            tenantId,
            clientId,
            comment: comment || '',
            authorName,
          })
          .returning();
        return res.json({ success: true, note: created });
      }
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.saveClientComment error', error: err.message });
      return res.status(500).json({ error: 'Failed to save comment' });
    }
  }

  // --- Document Management Endpoints ---

  static async getClientDocuments(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      const clientId = String(req.params.id);

      if (!tenantId || !clientId) {
        return res.status(400).json({ error: 'Missing tenant or client id' });
      }

      const docs = await db
        .select()
        .from(clientDocuments)
        .where(and(eq(clientDocuments.tenantId, tenantId), eq(clientDocuments.clientId, clientId)))
        .orderBy(desc(clientDocuments.createdAt));

      return res.json({
        success: true,
        data: docs,
      });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.getClientDocuments error', error: err.message });
      return res.status(500).json({ error: 'Failed to retrieve client documents' });
    }
  }

  static async addClientDocuments(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      const clientId = String(req.params.id);

      if (!tenantId || !clientId) {
        return res.status(400).json({ error: 'Missing tenant or client id' });
      }

      const uploaderName = (req.user as any)?.email || (req.user as any)?.firstName || 'Team Member';
      const createdDocs: any[] = [];

      // 1. Check if multipart files were uploaded via multer
      const files = req.files as Express.Multer.File[] | undefined;
      if (files && Array.isArray(files) && files.length > 0) {
        for (const file of files) {
          let fileUrl = '';
          try {
            if (env.CLOUDINARY_URL) {
              const uploadRes = await uploadStream(file.buffer, `clients/${clientId}`, file.originalname);
              fileUrl = uploadRes.secure_url || uploadRes.url;
            }
          } catch (cloudErr: any) {
            logger.warn({ msg: 'Cloudinary upload fallback to inline data', error: cloudErr.message });
          }

          if (!fileUrl) {
            fileUrl = `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
          }

          const docName = (req.body?.name && files.length === 1) ? req.body.name : file.originalname;

          const [doc] = await db
            .insert(clientDocuments)
            .values({
              tenantId,
              clientId,
              name: docName,
              fileName: file.originalname,
              fileUrl,
              fileType: file.mimetype,
              fileSize: file.size,
              uploaderName,
            })
            .returning();

          createdDocs.push(doc);
        }
      } else if (req.body) {
        // 2. Direct JSON payload (e.g. array of documents or single document object/URL)
        const incomingDocs = Array.isArray(req.body.documents)
          ? req.body.documents
          : [req.body];

        for (const docData of incomingDocs) {
          if (!docData.name && !docData.fileName) continue;

          const [doc] = await db
            .insert(clientDocuments)
            .values({
              tenantId,
              clientId,
              name: docData.name || docData.fileName || 'Untitled Document',
              fileName: docData.fileName || docData.name || 'document',
              fileUrl: docData.fileUrl || '',
              fileType: docData.fileType || 'application/pdf',
              fileSize: Number(docData.fileSize) || 0,
              uploaderName,
            })
            .returning();

          createdDocs.push(doc);
        }
      }

      return res.status(201).json({
        success: true,
        message: 'Documents attached successfully',
        data: createdDocs,
      });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.addClientDocuments error', error: err.message });
      return res.status(500).json({ error: 'Failed to upload client documents' });
    }
  }

  static async viewClientDocument(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user!.tenantId;
      const clientId = String(req.params.id);
      const docId = String(req.params.docId);

      const [doc] = await db
        .select()
        .from(clientDocuments)
        .where(and(eq(clientDocuments.id, docId), eq(clientDocuments.clientId, clientId), eq(clientDocuments.tenantId, tenantId)))
        .limit(1);

      if (!doc) {
        return res.status(404).send('Document not found');
      }

      if (doc.fileUrl.startsWith('data:')) {
        const matches = doc.fileUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (matches) {
          const mime = matches[1];
          const buffer = Buffer.from(matches[2], 'base64');
          res.setHeader('Content-Type', mime);
          res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(doc.fileName)}"`);
          return res.send(buffer);
        }
      }

      if (doc.fileUrl.includes('cloudinary.com')) {
        const match = doc.fileUrl.match(/(?:upload\/(?:v\d+\/)?)(.+?)(?:\.[^.]+)?$/);
        if (match && env.CLOUDINARY_URL) {
          const publicId = match[1].replace(/\.[^.]+$/, '');
          const isRaw = !doc.fileType?.startsWith('image/') && doc.fileType !== 'application/pdf';
          const resourceType = isRaw ? 'raw' : 'image';
          const ext = doc.fileName.split('.').pop()?.toLowerCase() || 'pdf';

          const signedUrl = cloudinary.utils.private_download_url(publicId, ext, {
            resource_type: resourceType,
            type: 'upload',
            attachment: false,
          });

          return sendDocumentLocation(req, res, signedUrl);
        }
      }

      return sendDocumentLocation(req, res, doc.fileUrl);
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.viewClientDocument error', error: err.message });
      return res.status(500).send('Failed to load document');
    }
  }

  static async downloadClientDocument(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user!.tenantId;
      const clientId = String(req.params.id);
      const docId = String(req.params.docId);

      const [doc] = await db
        .select()
        .from(clientDocuments)
        .where(and(eq(clientDocuments.id, docId), eq(clientDocuments.clientId, clientId), eq(clientDocuments.tenantId, tenantId)))
        .limit(1);

      if (!doc) {
        return res.status(404).send('Document not found');
      }

      if (doc.fileUrl.startsWith('data:')) {
        const matches = doc.fileUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (matches) {
          const mime = matches[1];
          const buffer = Buffer.from(matches[2], 'base64');
          res.setHeader('Content-Type', mime);
          res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(doc.fileName)}"`);
          return res.send(buffer);
        }
      }

      if (doc.fileUrl.includes('cloudinary.com')) {
        const match = doc.fileUrl.match(/(?:upload\/(?:v\d+\/)?)(.+?)(?:\.[^.]+)?$/);
        if (match && env.CLOUDINARY_URL) {
          const publicId = match[1].replace(/\.[^.]+$/, '');
          const isRaw = !doc.fileType?.startsWith('image/') && doc.fileType !== 'application/pdf';
          const resourceType = isRaw ? 'raw' : 'image';
          const ext = doc.fileName.split('.').pop()?.toLowerCase() || 'pdf';

          const signedUrl = cloudinary.utils.private_download_url(publicId, ext, {
            resource_type: resourceType,
            type: 'upload',
            attachment: true,
          });

          return sendDocumentLocation(req, res, signedUrl);
        }
      }

      return sendDocumentLocation(req, res, doc.fileUrl);
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.downloadClientDocument error', error: err.message });
      return res.status(500).send('Failed to download document');
    }
  }

  static async deleteClientDocument(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      const docId = String(req.params.docId);

      if (!tenantId || !docId) {
        return res.status(400).json({ error: 'Missing tenant or document id' });
      }

      await db
        .delete(clientDocuments)
        .where(and(eq(clientDocuments.id, docId), eq(clientDocuments.tenantId, tenantId)));

      return res.json({
        success: true,
        message: 'Document deleted successfully',
      });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.deleteClientDocument error', error: err.message });
      return res.status(500).json({ error: 'Failed to delete client document' });
    }
  }

  // --- Onboarding Pipeline Endpoints ---

  static async getOnboardingClients(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return res.status(400).json({ error: 'Missing tenant context' });
      }

      const list = await db
        .select()
        .from(clientOnboarding)
        .where(eq(clientOnboarding.tenantId, tenantId))
        .orderBy(desc(clientOnboarding.createdAt));

      // Also attach documents to onboarding clients
      const existingDocs = await db.select().from(clientDocuments).where(eq(clientDocuments.tenantId, tenantId)).orderBy(desc(clientDocuments.createdAt));
      const docsMap = new Map<string, any[]>();
      existingDocs.forEach(d => {
        const arr = docsMap.get(d.clientId) || [];
        arr.push(d);
        docsMap.set(d.clientId, arr);
      });

      const enrichedList = list.map(c => {
        const docs = docsMap.get(c.id) || [];
        return {
          ...c,
          documents: docs,
          documentsCount: docs.length,
        };
      });

      return res.json({
        success: true,
        data: enrichedList,
      });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.getOnboardingClients error', error: err.message });
      return res.status(500).json({ error: 'Failed to retrieve onboarding clients' });
    }
  }

  static async createOnboardingClient(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      if (!tenantId) {
        return res.status(400).json({ error: 'Missing tenant context' });
      }

      const {
        clientName,
        contactPerson,
        email,
        phone,
        country,
        stage,
        status,
        assignedTo,
        targetDate,
        notes,
      } = req.body;

      if (!clientName || !clientName.trim()) {
        return res.status(400).json({ error: 'Client name is required' });
      }

      const createdBy = (req.user as any)?.email || (req.user as any)?.firstName || 'Team Member';

      const [newClient] = await db
        .insert(clientOnboarding)
        .values({
          tenantId,
          clientName: clientName.trim(),
          contactPerson: contactPerson?.trim() || null,
          email: email?.trim() || null,
          phone: phone?.trim() || null,
          country: country?.trim() || 'IN',
          stage: stage || 'initiation',
          status: status || 'in_progress',
          assignedTo: assignedTo?.trim() || null,
          targetDate: targetDate?.trim() || null,
          notes: notes?.trim() || null,
          ...categoryFields(req.body ?? {}),
          createdBy,
        })
        .returning();

      return res.status(201).json({
        success: true,
        data: newClient,
      });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.createOnboardingClient error', error: err.message });
      return res.status(500).json({ error: 'Failed to create onboarding client' });
    }
  }

  static async updateOnboardingClient(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      const id = String(req.params.id);

      if (!tenantId || !id) {
        return res.status(400).json({ error: 'Missing tenant or client id' });
      }

      const {
        clientName,
        contactPerson,
        email,
        phone,
        country,
        stage,
        status,
        assignedTo,
        targetDate,
        notes,
      } = req.body;

      const [updated] = await db
        .update(clientOnboarding)
        .set({
          ...(clientName !== undefined && { clientName: clientName.trim() }),
          ...(contactPerson !== undefined && { contactPerson: contactPerson ? contactPerson.trim() : null }),
          ...(email !== undefined && { email: email ? email.trim() : null }),
          ...(phone !== undefined && { phone: phone.trim() }),
          ...(country !== undefined && { country: country.trim() }),
          ...(stage !== undefined && { stage }),
          ...(status !== undefined && { status }),
          ...(assignedTo !== undefined && { assignedTo: assignedTo.trim() }),
          ...(targetDate !== undefined && { targetDate: targetDate.trim() }),
          ...(notes !== undefined && { notes: notes.trim() }),
          ...categoryFields(req.body ?? {}),
          updatedAt: new Date(),
        })
        .where(and(eq(clientOnboarding.id, id), eq(clientOnboarding.tenantId, tenantId)))
        .returning();

      if (!updated) {
        return res.status(404).json({ error: 'Onboarding client not found' });
      }

      return res.json({
        success: true,
        data: updated,
      });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.updateOnboardingClient error', error: err.message });
      return res.status(500).json({ error: 'Failed to update onboarding client' });
    }
  }

  static async deleteOnboardingClient(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const tenantId = req.user?.tenantId;
      const id = String(req.params.id);

      if (!tenantId || !id) {
        return res.status(400).json({ error: 'Missing tenant or client id' });
      }

      await db
        .delete(clientOnboarding)
        .where(and(eq(clientOnboarding.id, id), eq(clientOnboarding.tenantId, tenantId)));

      return res.json({
        success: true,
        message: 'Onboarding client deleted successfully',
      });
    } catch (err: any) {
      logger.error({ msg: 'ClientsController.deleteOnboardingClient error', error: err.message });
      return res.status(500).json({ error: 'Failed to delete onboarding client' });
    }
  }
}
