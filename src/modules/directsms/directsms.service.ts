import { and, asc, eq, isNull, lt, or } from 'drizzle-orm';
import { db } from '../../db';
import { directsmsClients, type DirectSmsNotify } from '../../db/schema/directsms';
import { decryptSecret, encryptSecret, maskSecret } from '../../lib/crypto';
import { everyRound } from '../../jobs/background-clock';
import { logger } from '../../config/logger';
import { LEADSNDEALS_TENANT_ID } from '../../middleware/company.middleware';

/**
 * DirectSMS clients: accounts on crm.directsms.in. Balances are read from the DirectSMS HTTP API every hour
 * (in the background clock's rounds) or on "Refresh". API keys are stored encrypted and never sent to the browser.
 */

const API = 'http://crm.directsms.in';
const CHECK_EVERY_MS = 55 * 60_000;
/** accusage values for Get Balance */
const BALANCES = { transBal: 1, promoBal: 2, otpBal: 6, dltBal: 11 } as const;

export class DirectSmsError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

type Row = typeof directsmsClients.$inferSelect;
export interface ClientInput {
  name: string;
  company?: string | null;
  mobile?: string | null;
  otpMobile?: string | null;
  email?: string | null;
  accountStatus?: string | null;
  activationDate?: string | null;
  expiryDate?: string | null;
  lastRecharge?: string | null;
  apiUser?: string | null;
  apiKey?: string | null; // only sent when set or changed
  ccode?: string | null;
  notifyVia?: DirectSmsNotify;
  notes?: string | null;
}

const num = (v: string | null) => (v == null ? null : Number(v));

/** What the browser sees: everything except the key itself */
const view = (r: Row) => {
  let keyHint: string | null = null;
  if (r.apiKeyEnc) { try { keyHint = maskSecret(decryptSecret(r.apiKeyEnc)); } catch { keyHint = '(unreadable)'; } }
  const { apiKeyEnc: _k, ...rest } = r;
  return { ...rest, hasKey: !!r.apiKeyEnc, keyHint, transBal: num(r.transBal), otpBal: num(r.otpBal), promoBal: num(r.promoBal), dltBal: num(r.dltBal) };
};

const blank = (v: string | null | undefined) => (v == null || !String(v).trim() ? null : String(v).trim());
const fields = (i: Partial<ClientInput>) => ({
  ...(i.name !== undefined && { name: i.name.trim() }),
  ...(i.company !== undefined && { company: blank(i.company) }),
  ...(i.mobile !== undefined && { mobile: blank(i.mobile) }),
  ...(i.otpMobile !== undefined && { otpMobile: blank(i.otpMobile) }),
  ...(i.email !== undefined && { email: blank(i.email) }),
  ...(i.accountStatus !== undefined && { accountStatus: blank(i.accountStatus) }),
  ...(i.activationDate !== undefined && { activationDate: blank(i.activationDate) }),
  ...(i.expiryDate !== undefined && { expiryDate: blank(i.expiryDate) }),
  ...(i.lastRecharge !== undefined && { lastRecharge: blank(i.lastRecharge) }),
  ...(i.apiUser !== undefined && { apiUser: blank(i.apiUser) }),
  ...(i.apiKey ? { apiKeyEnc: encryptSecret(i.apiKey.trim()) } : {}),
  ...(i.ccode !== undefined && { ccode: blank(i.ccode) }),
  ...(i.notifyVia !== undefined && { notifyVia: i.notifyVia }),
  ...(i.notes !== undefined && { notes: blank(i.notes) }),
});

async function call(path: string, params: Record<string, string>): Promise<string> {
  const url = `${API}/${path}?${new URLSearchParams(params).toString()}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  const text = (await res.text()).trim();
  if (!res.ok) throw new DirectSmsError(502, 'directsms', `DirectSMS answered ${res.status}`);
  return text;
}

export class DirectSmsService {
  static async list(tenantId: string) {
    const rows = await db.select().from(directsmsClients).where(eq(directsmsClients.tenantId, tenantId)).orderBy(asc(directsmsClients.name));
    return rows.map(view);
  }

  private static async row(tenantId: string, id: string) {
    const [r] = await db.select().from(directsmsClients).where(and(eq(directsmsClients.id, id), eq(directsmsClients.tenantId, tenantId))).limit(1);
    if (!r) throw new DirectSmsError(404, 'not_found', 'Client not found');
    return r;
  }

  static async get(tenantId: string, id: string) {
    return view(await this.row(tenantId, id));
  }

  static async create(tenantId: string, input: ClientInput) {
    const [r] = await db.insert(directsmsClients).values({ tenantId, ...fields(input), name: input.name.trim() }).returning();
    if (r.apiUser && r.apiKeyEnc) await this.refresh(tenantId, r.id).catch(() => undefined);
    return this.get(tenantId, r.id);
  }

  static async update(tenantId: string, id: string, input: Partial<ClientInput>) {
    await this.row(tenantId, id);
    await db.update(directsmsClients).set({ ...fields(input), updatedAt: new Date() }).where(eq(directsmsClients.id, id));
    if (input.apiKey || input.apiUser !== undefined) await this.refresh(tenantId, id).catch(() => undefined);
    return this.get(tenantId, id);
  }

  static async remove(tenantId: string, id: string) {
    await this.row(tenantId, id);
    await db.delete(directsmsClients).where(eq(directsmsClients.id, id));
    return { deleted: true };
  }

  /** Adds new clients and updates existing ones (matched on API user, then name) from a sheet */
  static async importMany(tenantId: string, items: ClientInput[]) {
    const existing = await db.select({ id: directsmsClients.id, apiUser: directsmsClients.apiUser, name: directsmsClients.name })
      .from(directsmsClients).where(eq(directsmsClients.tenantId, tenantId));
    const lc = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
    let added = 0; let updated = 0;
    for (const item of items) {
      if (!item.name?.trim()) continue;
      const match = existing.find((e) => (item.apiUser && lc(e.apiUser) === lc(item.apiUser)) || lc(e.name) === lc(item.name));
      if (match) {
        await db.update(directsmsClients).set({ ...fields(item), updatedAt: new Date() }).where(eq(directsmsClients.id, match.id));
        updated++;
      } else {
        const [r] = await db.insert(directsmsClients).values({ tenantId, ...fields(item), name: item.name.trim() }).returning({ id: directsmsClients.id, apiUser: directsmsClients.apiUser, name: directsmsClients.name });
        existing.push(r);
        added++;
      }
    }
    void this.refreshAll(tenantId, true).catch(() => undefined);
    return { added, updated };
  }

  /** Reads all four balances of one client from DirectSMS */
  static async refresh(tenantId: string, id: string) {
    const r = await this.row(tenantId, id);
    if (!r.apiUser || !r.apiKeyEnc) throw new DirectSmsError(400, 'no_key', 'Add the API user and key first');
    const key = decryptSecret(r.apiKeyEnc);
    const out: Partial<Record<keyof typeof BALANCES, string>> = {};
    let error: string | null = null;
    await Promise.all(Object.entries(BALANCES).map(async ([field, accusage]) => {
      try {
        const text = await call('getbalance.jsp', { user: r.apiUser!, key, accusage: String(accusage) });
        if (/^-?\d+(\.\d+)?$/.test(text)) out[field as keyof typeof BALANCES] = text;
        else error = text.slice(0, 300) || 'Empty answer from DirectSMS';
      } catch (e: any) {
        error = (e?.message ?? 'DirectSMS did not answer').slice(0, 300);
      }
    }));
    await db.update(directsmsClients).set({ ...out, balanceError: Object.keys(out).length ? null : error, balanceAt: new Date() })
      .where(eq(directsmsClients.id, id));
    return this.get(tenantId, id);
  }

  /** Refreshes every client whose balance is older than ~1 hour (or all, when forced) */
  static async refreshAll(tenantId: string, force = false) {
    const stale = new Date(Date.now() - CHECK_EVERY_MS);
    const rows = await db.select({ id: directsmsClients.id }).from(directsmsClients).where(and(
      eq(directsmsClients.tenantId, tenantId),
      force ? undefined : or(isNull(directsmsClients.balanceAt), lt(directsmsClients.balanceAt, stale)),
    ));
    let ok = 0; let failed = 0;
    for (const { id } of rows) {
      try { await this.refresh(tenantId, id); ok++; } catch { failed++; }
    }
    return { checked: rows.length, ok, failed };
  }

  /** Summary report for a day: sent, delivered, failed, pending… (DirectSMS mobiReport) */
  static async report(tenantId: string, id: string, day: string) {
    const r = await this.row(tenantId, id);
    if (!r.apiUser || !r.apiKeyEnc || !r.ccode) throw new DirectSmsError(400, 'no_key', 'Add the API user, key and client code first');
    const [y, m, d] = day.split('-');
    const text = await call('mobiReport.jsp', { user: r.apiUser, password: decryptSecret(r.apiKeyEnc), ccode: r.ccode, fromDate: `${d}-${m}-${y}` });
    let data: Record<string, string> = {};
    try { data = JSON.parse(text); } catch { throw new DirectSmsError(502, 'directsms', text.slice(0, 200) || 'DirectSMS sent no report'); }
    const n = (k: string) => Number(data[k] ?? 0) || 0;
    const sent = n('sent');
    return {
      day,
      sent, delivered: n('delivered'), failed: n('failed'), pending: n('pending') + n('inQue'),
      undelivered: n('undelivered'), ndncDenied: n('NDNCDenied'), blocked: n('block'), drNotAvailable: n('drNotAvailable'),
      deliveryPct: sent ? Math.round((n('delivered') / sent) * 1000) / 10 : null,
    };
  }
}

/** Hourly balance check for the LeadsNDeals workspace (runs in the background clock's rounds) */
export function startDirectSms() {
  everyRound('directsms balances', async () => {
    const r = await DirectSmsService.refreshAll(LEADSNDEALS_TENANT_ID);
    if (r.checked) logger.info(r, '[DirectSMS] Balances checked');
  });
}
