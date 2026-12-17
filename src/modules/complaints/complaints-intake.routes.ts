import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireIntegrationSecret } from '../voice-notes/voice-integration.controller';
import { ComplaintsService, COMPLAINT_CATEGORIES, COMPLAINT_CHANNELS, clientById, searchClients } from './complaints.service';
import { PartnerApiError } from '../clients/partner-channels';
import { logger } from '../../config/logger';
import { maskPhone } from '../../lib/phone';

/**
 * Complaint intake for form.leadsndeals.com, called through n8n ("Leadsndeals - Complaint Form").
 * Auth: X-Integration-Secret, like the other /api/integrations routes.
 *   GET  /api/integrations/complaints/clients?q=ab  → { clients: [{ id, name }] } (Onboarded Clients, ≥2 letters, ≤10 results)
 *   POST /api/integrations/complaints               → { ticketId }
 */
export const complaintsIntakeRouter = Router();
complaintsIntakeRouter.use(requireIntegrationSecret);

complaintsIntakeRouter.get('/clients', async (req: Request, res: Response) => {
  try {
    const clients = await searchClients(String(req.query.q ?? '').slice(0, 60));
    return res.json({ clients });
  } catch (err: any) {
    logger.warn(`[ComplaintsIntake] client search failed: ${err instanceof PartnerApiError ? err.message : err?.message}`);
    return res.status(502).json({ clients: [], error: 'Client list is not available right now' });
  }
});

const opt = (max: number) => z.string().trim().max(max).nullish();
const intakeSchema = z.object({
  clientId: z.string().trim().min(1).max(64),
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(6).max(30),
  email: opt(255),
  channel: z.enum(COMPLAINT_CHANNELS).default('waau'),
  category: z.enum(COMPLAINT_CATEGORIES).default('Technical'),
  details: z.string().trim().min(5).max(4000),
  imageUrl: opt(1000),
});

complaintsIntakeRouter.post('/', async (req: Request, res: Response) => {
  const parsed = intakeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Please choose your company and fill in your name, number and complaint.' });
  const b = parsed.data;
  if (b.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email)) return res.status(400).json({ error: 'Please enter a valid email.' });
  try {
    const client = await clientById(b.clientId);
    if (!client) return res.status(400).json({ error: 'Please choose your company from the list.' });
    const complaint = await ComplaintsService.create({
      channel: b.channel,
      clientId: client.id,
      clientName: client.name,
      complainantName: b.name,
      complainantPhone: b.phone.replace(/[^\d+]/g, ''),
      complainantEmail: b.email || null,
      category: b.category,
      details: b.details,
      imageUrl: b.imageUrl && /^https:\/\//.test(b.imageUrl) ? b.imageUrl : null,
      source: 'form',
    });
    logger.info(`[ComplaintsIntake] ${complaint.ticketId} from ${maskPhone(b.phone)} (${client.name})`);
    return res.status(201).json({ ticketId: complaint.ticketId });
  } catch (err: any) {
    logger.error(`[ComplaintsIntake] could not save complaint: ${err?.message}`);
    return res.status(500).json({ error: 'We could not register your complaint. Please try again.' });
  }
});
