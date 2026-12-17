import { Response, NextFunction } from 'express';
import { z } from 'zod';
import { AuthRequest } from '../../middleware/auth.middleware';
import { WhatsAppService } from '../../services/whatsapp.service';
import {
  ComplaintsService,
  COMPLAINT_CATEGORIES,
  COMPLAINT_CHANNELS,
  COMPLAINT_PRIORITIES,
  COMPLAINT_STATUSES,
  deleteComplaint,
} from './complaints.service';

/**
 * Complaints of the LeadsNDeals workspace. They are stored in the Work OS database
 * (table complaints): registered on form.leadsndeals.com through /api/integrations/complaints,
 * or added on the Complaints page. The old Google Sheet source was removed on 2026-12-17.
 */
const createSchema = z.object({
  channel: z.enum(COMPLAINT_CHANNELS).default('waau'),
  complainantName: z.string().trim().min(1).max(120),
  complainantPhone: z.string().trim().min(3).max(30),
  complainantEmail: z.string().trim().email().max(255).optional().or(z.literal('')),
  company: z.string().trim().max(255).optional(),
  description: z.string().trim().min(1).max(4000),
  category: z.enum(COMPLAINT_CATEGORIES).default('Technical'),
  priority: z.enum(COMPLAINT_PRIORITIES).default('high'),
  imageUrl: z.string().trim().url().max(1000).optional().or(z.literal('')),
});

export class ComplaintsController {
  static async list(_req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const complaints = await ComplaintsService.list();
      return res.json({ success: true, complaints, count: complaints.length });
    } catch (error) {
      next(error);
    }
  }

  /** A complaint added by the team on the Complaints page */
  static async create(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const parsed = createSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'Please fill in the name, phone and complaint.' });
      const b = parsed.data;
      const complaint = await ComplaintsService.create({
        channel: b.channel,
        clientName: b.company || null,
        complainantName: b.complainantName,
        complainantPhone: b.complainantPhone,
        complainantEmail: b.complainantEmail || null,
        category: b.category,
        priority: b.priority,
        details: b.description,
        imageUrl: b.imageUrl || null,
        source: 'work-os',
      });
      return res.status(201).json({ success: true, complaint });
    } catch (error) {
      next(error);
    }
  }

  static async remove(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const id = String(req.params.id);
      if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).json({ error: 'Complaint not found' });
      const deleted = await deleteComplaint(id);
      if (!deleted) return res.status(404).json({ error: 'Complaint not found' });
      return res.json({ success: true, ticketId: deleted.ticketId });
    } catch (error) {
      next(error);
    }
  }

  static async setStatus(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const status = z.enum(COMPLAINT_STATUSES).safeParse(req.body?.status);
      if (!status.success) return res.status(400).json({ error: 'Unknown status' });
      const id = String(req.params.id);
      if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).json({ error: 'Complaint not found' });
      const complaint = await ComplaintsService.setStatus(id, status.data);
      if (!complaint) return res.status(404).json({ error: 'Complaint not found' });
      return res.json({ success: true, complaint });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Endpoint to trigger a WhatsApp alert manually for any complaint or test
   */
  static async sendWhatsAppAlert(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const { ticketId, channel, complainantName, complainantPhone, company, details, category, imageUrl, recipientPhone } = req.body;

      const success = await WhatsAppService.sendComplaintAlert(
        {
          ticketId: ticketId || 'WAAU-MANUAL-001',
          channel: channel || 'waau',
          complainantName: complainantName || 'Client',
          complainantPhone: complainantPhone || 'N/A',
          company: company || '',
          details: details || 'New complaint submitted via Work OS dashboard.',
          category: category || 'Technical',
          imageUrl: imageUrl || undefined,
          createdAt: new Date().toISOString(),
        },
        recipientPhone
      );

      return res.json({
        success,
        message: success ? 'WhatsApp alert dispatched successfully.' : 'Failed to send WhatsApp alert. Check backend environment variables.'
      });
    } catch (error) {
      next(error);
    }
  }
}
