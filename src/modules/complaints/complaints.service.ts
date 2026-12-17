import { desc, eq } from 'drizzle-orm';
import { randomInt } from 'crypto';
import { db } from '../../db';
import { complaints } from '../../db/schema/complaints';
import { WhatsAppService } from '../../services/whatsapp.service';
import { getIoInstance } from '../../socket/socketServer';
import { getTenantRoom } from '../../socket/tenantRooms';
import { LEADSNDEALS_TENANT_ID } from '../../middleware/company.middleware';
import { fetchPartnerUsers } from '../clients/partner-channels';
import { logger } from '../../config/logger';

export const COMPLAINT_CHANNELS = ['waau', 'direct-sms'] as const;
export const COMPLAINT_CATEGORIES = ['Billing', 'Technical', 'Service Quality', 'Account', 'Other'] as const;
export const COMPLAINT_STATUSES = ['open', 'in-progress', 'resolved', 'closed'] as const;
export const COMPLAINT_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;

export type ComplaintRow = typeof complaints.$inferSelect;

/** The shape the Complaints page reads */
export function toItem(c: ComplaintRow) {
  return {
    id: c.id,
    ticketId: c.ticketId,
    channel: c.channel as (typeof COMPLAINT_CHANNELS)[number],
    complainantName: c.complainantName,
    complainantPhone: c.complainantPhone,
    complainantEmail: c.complainantEmail ?? undefined,
    company: c.clientName ?? '',
    subject: c.details.length > 40 ? c.details.slice(0, 40) + '...' : c.details,
    description: c.details,
    category: c.category,
    priority: c.priority,
    status: c.status,
    imageUrl: c.imageUrl ?? undefined,
    source: c.source,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

export interface NewComplaint {
  channel: (typeof COMPLAINT_CHANNELS)[number];
  clientId?: string | null;
  clientName?: string | null;
  complainantName: string;
  complainantPhone: string;
  complainantEmail?: string | null;
  category: (typeof COMPLAINT_CATEGORIES)[number];
  priority?: (typeof COMPLAINT_PRIORITIES)[number];
  details: string;
  imageUrl?: string | null;
  source: string;
}

/** e.g. LND-261217-4821 */
function newTicketId() {
  const d = new Date(Date.now() + 5.5 * 3600_000); // IST date
  const ymd = d.toISOString().slice(2, 10).replace(/-/g, '');
  return `LND-${ymd}-${randomInt(1000, 10000)}`;
}

function broadcast(event: string, payload: unknown) {
  try {
    getIoInstance().to(getTenantRoom(LEADSNDEALS_TENANT_ID)).emit(event, payload);
  } catch {
    // Socket server not started (e.g. scripts)
  }
}

export const ComplaintsService = {
  async list() {
    const rows = await db.select().from(complaints).orderBy(desc(complaints.createdAt)).limit(1000);
    return rows.map(toItem);
  },

  /** Saves the complaint, alerts the team on WhatsApp and updates open Complaints pages */
  async create(input: NewComplaint) {
    let row: ComplaintRow | undefined;
    for (let i = 0; i < 5 && !row; i++) {
      try {
        [row] = await db
          .insert(complaints)
          .values({
            ticketId: newTicketId(),
            channel: input.channel,
            clientId: input.clientId || null,
            clientName: input.clientName || null,
            complainantName: input.complainantName,
            complainantPhone: input.complainantPhone,
            complainantEmail: input.complainantEmail || null,
            category: input.category,
            priority: input.priority ?? 'high',
            details: input.details,
            imageUrl: input.imageUrl || null,
            source: input.source,
          })
          .returning();
      } catch (err: any) {
        if (!String(err?.message ?? '').includes('complaints_ticket_id')) throw err; // retry only a ticket-number clash
      }
    }
    if (!row) throw new Error('Could not create a ticket number');

    const item = toItem(row);
    try {
      await WhatsAppService.sendComplaintAlert({
        ticketId: row.ticketId,
        channel: item.channel,
        complainantName: row.complainantName,
        complainantPhone: row.complainantPhone,
        company: row.clientName ?? '',
        details: row.details,
        category: row.category,
        imageUrl: row.imageUrl ?? undefined,
        createdAt: item.createdAt,
      });
    } catch (err: any) {
      logger.warn(`[Complaints] WhatsApp alert for ${row.ticketId} failed: ${err?.message}`);
    }
    broadcast('complaint_new', item);
    broadcast('complaints_updated', { count: 1 });
    return item;
  },

  async setStatus(id: string, status: (typeof COMPLAINT_STATUSES)[number]) {
    const [row] = await db.update(complaints).set({ status, updatedAt: new Date() }).where(eq(complaints.id, id)).returning();
    if (!row) return null;
    const item = toItem(row);
    broadcast('complaints_updated', { count: 0 });
    return item;
  },
};

export async function deleteComplaint(id: string) {
  const [row] = await db.delete(complaints).where(eq(complaints.id, id)).returning({ id: complaints.id, ticketId: complaints.ticketId });
  if (row) broadcast('complaints_updated', { deleted: row.id });
  return row ?? null;
}

/* ---------- Client names for the complaint form (Partner Panel accounts, cached) ---------- */

let clientCache: { at: number; names: { id: string; name: string }[] } | null = null;
const CLIENT_CACHE_MS = 15 * 60_000;

async function clientNames() {
  if (clientCache && Date.now() - clientCache.at < CLIENT_CACHE_MS) return clientCache.names;
  const users = await fetchPartnerUsers();
  const names = users
    .map((u) => ({ id: u.id, name: u.name.trim() }))
    .filter((u) => u.name && !u.name.includes('@')) // never expose email addresses
    .sort((a, b) => a.name.localeCompare(b.name));
  clientCache = { at: Date.now(), names };
  return names;
}

/** Names that contain the search text (at least 2 letters, at most 10 results, no emails or numbers) */
export async function searchClients(q: string) {
  const term = q.trim().toLowerCase();
  if (term.length < 2) return [];
  return (await clientNames()).filter((c) => c.name.toLowerCase().includes(term)).slice(0, 10);
}

/** The exact client by id, to store the right name with a complaint */
export async function clientById(id: string) {
  return (await clientNames()).find((c) => c.id === id) ?? null;
}
