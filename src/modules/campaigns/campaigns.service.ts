import { and, asc, desc, eq, gte, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { db } from '../../db';
import {
  CAMPAIGN_PARAMS, campaignBatches, campaignEnrolments, campaignMessages, campaignOptouts, campaignSequences, campaignSteps,
  type CampaignParam, type EnrolmentKind, type StepHeaderType, type StopReason,
} from '../../db/schema/campaigns';
import { leadActivity, leads } from '../../db/schema/leads';
import { clientEnquiries } from '../../db/schema/client_enquiries';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { normalizePhone } from '../../lib/phone';
import { WhatsAppService } from '../../services/whatsapp.service';
import { uploadStream } from '../uploads/cloudinary';
import { everyRound } from '../../jobs/background-clock';

/**
 * Category campaigns. Each category can have a sequence of approved WhatsApp templates (Day 1, 3, 7, 15, 30, then
 * every N days), sent through WAAU's Bulk Campaign API. Leads and Enquiry List contacts with that category join it automatically when they are added (or get
 * the category), or in bulk from the Campaigns page. Messages go out with the background clock in working hours.
 *
 * A contact's sequence stops when they reply, tap a button (Interested / Book a demo → the sales team is alerted and the
 * lead moves on; Not interested → never messaged again), send STOP, or the lead is accepted, rejected or archived.
 * Replies arrive from the WAAU bot's n8n flow through POST /api/integrations/campaign-reply.
 */

export class CampaignError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

const DAY = 24 * 3600 * 1000;
// Messages only go out between these local hours (WORK_TIMEZONE)
const SEND_FROM_HOUR = 9;
const SEND_UNTIL_HOUR = 19;
// At most this many contacts per background round (every 15 min); each message goes out as one WAAU bulk campaign
const MAX_PER_ROUND = 500;
// Answers still count this long after a contact's last message, also when their sequence has finished
const REPLY_WINDOW_DAYS = 30;

const localHour = (d: Date) => Number(d.toLocaleString('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: env.WORK_TIMEZONE }));
const lc = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

type Contact = { kind: EnrolmentKind; refId: string; phone: string | null; name: string | null; company?: string | null; category: string | null; subcategory?: string | null };

// ─── Sequences ────────────────────────────────────────────────────────────────

export interface StepInput { day: number; templateName: string; language?: string; params?: string[]; headerType?: StepHeaderType | null; headerUrl?: string | null }

/** What a campaign needs to know about a WAAU template. `header`: the media type at its top, in small letters (video, image, document…) */
export interface TemplateInfo { name: string; language: string; status: string; variables: number; header: string | null; buttons: string[] }

export class CampaignsService {
  static async listSequences(tenantId: string) {
    const seqs = await db.select().from(campaignSequences).where(eq(campaignSequences.tenantId, tenantId)).orderBy(asc(campaignSequences.category));
    const ids = seqs.map((s) => s.id);
    const steps = ids.length ? await db.select().from(campaignSteps).where(inArray(campaignSteps.sequenceId, ids)).orderBy(asc(campaignSteps.day)) : [];
    const counts = ids.length ? await db.select({
      sequenceId: campaignEnrolments.sequenceId, status: campaignEnrolments.status, reason: campaignEnrolments.stopReason, n: sql<number>`count(*)::int`,
    }).from(campaignEnrolments).where(inArray(campaignEnrolments.sequenceId, ids))
      .groupBy(campaignEnrolments.sequenceId, campaignEnrolments.status, campaignEnrolments.stopReason) : [];
    const reports = ids.length ? await db.select({
      sequenceId: campaignBatches.sequenceId, recipients: sql<number>`sum(${campaignBatches.recipients})::int`, delivered: sql<number>`sum(${campaignBatches.delivered})::int`,
      read: sql<number>`sum(${campaignBatches.read})::int`, replied: sql<number>`sum(${campaignBatches.replied})::int`, failed: sql<number>`sum(${campaignBatches.failed})::int`,
    }).from(campaignBatches).where(inArray(campaignBatches.sequenceId, ids)).groupBy(campaignBatches.sequenceId) : [];
    return seqs.map((s) => {
      const mine = counts.filter((c) => c.sequenceId === s.id);
      const rep = reports.find((r) => r.sequenceId === s.id);
      const stopped: Record<string, number> = {};
      for (const c of mine) if (c.status === 'stopped' && c.reason) stopped[c.reason] = (stopped[c.reason] ?? 0) + c.n;
      return {
        ...s,
        steps: steps.filter((st) => st.sequenceId === s.id),
        stats: {
          active: mine.filter((c) => c.status === 'active').reduce((a, c) => a + c.n, 0),
          paused: mine.filter((c) => c.status === 'paused').reduce((a, c) => a + c.n, 0),
          stopped,
          // WAAU report totals (all messages sent so far)
          messages: { sent: rep?.recipients ?? 0, delivered: rep?.delivered ?? 0, read: rep?.read ?? 0, replied: rep?.replied ?? 0, failed: rep?.failed ?? 0 },
        },
      };
    });
  }

  /** Creates or updates a category's sequence and replaces its steps */
  static async saveSequence(tenantId: string, userId: string, input: { id?: string; category: string; active: boolean; repeatEveryDays: number | null; startAt?: string | null; oneTime?: boolean; steps: StepInput[] }) {
    const category = input.category.trim().replace(/\s+/g, ' ').slice(0, 80);
    if (!category) throw new CampaignError(400, 'category', 'Choose the category');
    const steps = input.steps
      .map((s) => ({ day: Math.round(s.day), templateName: s.templateName.trim(), language: (s.language || 'en').trim(), params: (s.params ?? []).filter((p): p is CampaignParam => (CAMPAIGN_PARAMS as readonly string[]).includes(p)), headerType: s.headerUrl?.trim() ? s.headerType ?? null : null, headerUrl: s.headerType ? s.headerUrl?.trim() || null : null }))
      .filter((s) => s.templateName);
    if (!steps.length) throw new CampaignError(400, 'steps', 'Add at least one message');
    if (steps.some((s) => s.day < 1 || s.day > 365)) throw new CampaignError(400, 'day', 'Days go from 1 to 365');
    if (new Set(steps.map((s) => s.day)).size !== steps.length) throw new CampaignError(400, 'day', 'Two messages are on the same day');
    if (steps.some((s) => !/^[a-z0-9_]{1,120}$/.test(s.templateName))) throw new CampaignError(400, 'template', 'Template names use small letters, numbers and _ (as in WAAU)');
    // On now, or on by itself later (startAt)
    const startAt = !input.active && input.startAt ? new Date(input.startAt) : null;
    if (startAt) {
      if (startAt.getTime() <= Date.now()) throw new CampaignError(400, 'start', 'Choose a start time that is still to come');
      if (startAt.getTime() > Date.now() + 366 * DAY) throw new CampaignError(400, 'start', 'Campaigns can be scheduled up to a year ahead');
      const h = localHour(startAt);
      if (h < SEND_FROM_HOUR || h >= SEND_UNTIL_HOUR) throw new CampaignError(400, 'start', 'Messages go out between 9 AM and 7 PM. Choose a time in those hours');
    }
    await this.matchTemplates(steps, input.active || !!startAt, !!startAt);
    const repeat = input.repeatEveryDays && input.repeatEveryDays > 0 ? Math.min(Math.round(input.repeatEveryDays), 365) : null;

    const sameCategory = await db.select({ id: campaignSequences.id }).from(campaignSequences)
      .where(and(eq(campaignSequences.tenantId, tenantId), sql`lower(${campaignSequences.category}) = ${lc(category)}`)).limit(1);
    if (sameCategory[0] && sameCategory[0].id !== input.id) throw new CampaignError(409, 'duplicate', `${category} already has a sequence`);

    let id = input.id;
    const [before] = id ? await db.select().from(campaignSequences).where(and(eq(campaignSequences.id, id), eq(campaignSequences.tenantId, tenantId))).limit(1) : [];
    // Chosen with the schedule; stays while the started campaign is on
    const oneTime = !repeat && (startAt ? !!input.oneTime : !!(input.active && before?.active && before.oneTime));
    if (id) {
      const [s] = await db.update(campaignSequences).set({ category, active: input.active, repeatEveryDays: repeat, startAt, oneTime, updatedAt: new Date() })
        .where(and(eq(campaignSequences.id, id), eq(campaignSequences.tenantId, tenantId))).returning();
      if (!s) throw new CampaignError(404, 'not_found', 'Sequence not found');
      await db.delete(campaignSteps).where(eq(campaignSteps.sequenceId, id));
    } else {
      const [s] = await db.insert(campaignSequences).values({ tenantId, category, active: input.active, repeatEveryDays: repeat, startAt, oneTime, createdBy: userId }).returning();
      id = s.id;
    }
    await db.insert(campaignSteps).values(steps.map((s) => ({ sequenceId: id!, ...s })));
    return (await this.listSequences(tenantId)).find((s) => s.id === id)!;
  }

  /**
   * Fits each step to its WAAU template: no more variables than the template has, and the right media type. A campaign
   * that is on must be sendable, so a missing video/image or variable is refused. A scheduled one starts unattended, so its
   * templates must also be approved already. Nothing is checked when WAAU can't be reached.
   */
  private static async matchTemplates(steps: { templateName: string; language: string; params: CampaignParam[]; headerType: StepHeaderType | null; headerUrl: string | null }[], active: boolean, scheduled = false) {
    const all = await this.templates().catch((err) => { logger.warn({ err: err?.message }, '[Campaigns] Templates not checked'); return [] as TemplateInfo[]; });
    for (const s of steps) {
      const t = all.find((x) => x.name === s.templateName && x.language === s.language) ?? all.find((x) => x.name === s.templateName);
      if (!t) {
        if (scheduled && all.length) throw new CampaignError(400, 'template', `${s.templateName} was not found in WAAU. Check the name`);
        continue;
      }
      if (scheduled && t.status !== 'APPROVED') throw new CampaignError(400, 'template', `${t.name} is not approved by WhatsApp yet. Schedule the campaign once it is`);
      s.language = t.language;
      s.params = s.params.slice(0, t.variables);
      if (active && s.params.length < t.variables) throw new CampaignError(400, 'params', `${t.name} needs ${t.variables} variable${t.variables > 1 ? 's' : ''}. Choose them under Variables`);
      if (t.header !== 'video' && t.header !== 'image') {
        if (t.header && active) throw new CampaignError(400, 'header', `${t.name} starts with a ${t.header}. Campaigns can send templates with a video or an image`);
        s.headerType = null; s.headerUrl = null;
        continue;
      }
      if (s.headerType !== t.header) s.headerUrl = null;
      s.headerType = s.headerUrl ? t.header : null;
      if (active && !s.headerUrl) throw new CampaignError(400, 'media', `${t.name} starts with ${t.header === 'video' ? 'a video' : 'an image'}. Add the ${t.header} to that message first`);
    }
  }

  /** The video or image at the top of a template: stored publicly, as WhatsApp downloads it from the link */
  static async uploadMedia(file: { buffer: Buffer; mimetype: string; size: number; originalname: string }) {
    const type: StepHeaderType | null = file.mimetype === 'video/mp4' ? 'video' : ['image/jpeg', 'image/png'].includes(file.mimetype) ? 'image' : null;
    if (!type) throw new CampaignError(400, 'file', 'Use an MP4 video, or a JPG or PNG image');
    const max = type === 'video' ? 16 : 5;
    if (file.size > max * 1024 * 1024) throw new CampaignError(400, 'file', `WhatsApp allows ${type === 'video' ? 'videos' : 'images'} up to ${max} MB`);
    const r = await uploadStream(file.buffer, 'campaigns', file.originalname);
    return { type, url: r.secure_url as string };
  }

  /**
   * Template sets from WAAU: approved/pending templates named <set>_day<N> and <set>_monthly, grouped by <set>
   * (e.g. society_ml_day1 … society_ml_monthly → "society_ml"). The monthly one goes 30 days after the last day and then
   * repeats. Variables are filled in order: contact name, company, category, subcategory.
   */
  private static async fetchTemplates(): Promise<any[]> {
    if (!env.CRM_WABA_ID) return [];
    const all: any[] = [];
    let url: string | null = `${(env.CRM_API_URL || 'https://crmapi.waau.in/api/meta').replace(/\/$/, '')}/v19.0/${env.CRM_WABA_ID}/message_templates?limit=200`;
    for (let page = 0; url && page < 10; page++) {
      const res: Response = await fetch(url, { headers: { Authorization: `Bearer ${env.CRM_API_ACCESS_TOKEN ?? ''}` }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new CampaignError(502, 'waau', `WAAU templates could not be loaded (${res.status})`);
      const j: any = await res.json();
      all.push(...(j.data ?? []));
      url = j.paging?.next ?? null;
    }
    return all;
  }

  /** Every WAAU template that isn't rejected (approved first when a name has more than one language) */
  static async templates(): Promise<TemplateInfo[]> {
    return (await this.fetchTemplates()).map((t) => {
      const part = (type: string) => (t.components ?? []).find((c: any) => c.type === type);
      const format = String(part('HEADER')?.format ?? 'TEXT').toLowerCase();
      return {
        name: String(t.name ?? ''), language: t.language || 'en', status: String(t.status || '').toUpperCase(),
        variables: new Set(String(part('BODY')?.text ?? '').match(/\{\{\w+\}\}/g) ?? []).size,
        header: format === 'text' ? null : format,
        buttons: (part('BUTTONS')?.buttons ?? []).map((b: any) => String(b.text ?? '')),
      };
    }).filter((t) => t.name && t.status !== 'REJECTED').sort((a, b) => a.name.localeCompare(b.name) || Number(b.status === 'APPROVED') - Number(a.status === 'APPROVED'));
  }

  static async templateSets() {
    const all = await this.fetchTemplates();
    const sets = new Map<string, { name: string; steps: { day: number; templateName: string; language: string; status: string; params: CampaignParam[]; buttons: string[]; monthly: boolean }[] }>();
    for (const t of all) {
      const m = /^(.+)_(?:day(\d{1,3})|monthly)$/.exec(String(t.name ?? ''));
      if (!m || String(t.status).toUpperCase() === 'REJECTED') continue;
      const body = (t.components ?? []).find((c: any) => c.type === 'BODY')?.text ?? '';
      const vars = new Set(String(body).match(/\{\{\d+\}\}/g) ?? []).size;
      const buttons = ((t.components ?? []).find((c: any) => c.type === 'BUTTONS')?.buttons ?? []).map((b: any) => String(b.text ?? ''));
      if (!sets.has(m[1])) sets.set(m[1], { name: m[1], steps: [] });
      sets.get(m[1])!.steps.push({
        day: m[2] ? Number(m[2]) : 0, templateName: t.name, language: t.language || 'en', status: String(t.status || '').toUpperCase(),
        params: CAMPAIGN_PARAMS.slice(0, Math.min(vars, CAMPAIGN_PARAMS.length)) as unknown as CampaignParam[], buttons, monthly: !m[2],
      });
    }
    return [...sets.values()].map((s) => {
      const days = s.steps.filter((x) => !x.monthly).sort((a, b) => a.day - b.day);
      const monthly = s.steps.find((x) => x.monthly);
      if (monthly) monthly.day = Math.min((days[days.length - 1]?.day ?? 0) + 30, 365);
      const steps = monthly ? [...days, monthly] : days;
      return {
        name: s.name,
        language: steps[0]?.language ?? 'en',
        approved: steps.filter((x) => x.status === 'APPROVED').length,
        total: steps.length,
        hasMonthly: !!monthly,
        steps,
      };
    }).filter((s) => s.steps.length).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Who a campaign for this category would reach: Enquiry List contacts and open leads, and who is skipped */
  static async preview(tenantId: string, category: string) {
    const cat = lc(category);
    if (!cat) return { total: 0, willJoin: 0, contacts: [] };
    const [leadRows, enquiryRows, optouts, busy] = await Promise.all([
      db.select({ id: leads.id, name: leads.name, company: leads.company, phone: leads.phone, subcategory: leads.subcategory }).from(leads).where(and(
        eq(leads.tenantId, tenantId), isNull(leads.archivedAt), sql`lower(${leads.category}) = ${cat}`, sql`${leads.stage} not in ('accepted','rejected')`,
      )),
      db.select({ id: clientEnquiries.id, name: clientEnquiries.clientName, phone: clientEnquiries.number, subcategory: clientEnquiries.subcategory })
        .from(clientEnquiries).where(and(eq(clientEnquiries.tenantId, tenantId), sql`lower(${clientEnquiries.category}) = ${cat}`)),
      db.select({ phone: campaignOptouts.phone }).from(campaignOptouts).where(eq(campaignOptouts.tenantId, tenantId)),
      db.select({ phone: campaignEnrolments.phone, category: campaignEnrolments.category, status: campaignEnrolments.status }).from(campaignEnrolments)
        .where(and(eq(campaignEnrolments.tenantId, tenantId))),
    ]);
    const opted = new Set(optouts.map((o) => o.phone));
    const active = new Map(busy.filter((b) => b.status !== 'stopped').map((b) => [b.phone, b.category]));
    const doneHere = new Set(busy.filter((b) => b.status === 'stopped' && lc(b.category) === cat).map((b) => b.phone));
    const contacts = [
      ...enquiryRows.map((e) => ({ kind: 'enquiry' as const, id: e.id, name: e.name, company: null as string | null, phone: e.phone, subcategory: e.subcategory })),
      ...leadRows.map((l) => ({ kind: 'lead' as const, id: l.id, name: l.name, company: l.company, phone: l.phone, subcategory: l.subcategory })),
    ].map((c) => {
      const phone = normalizePhone(c.phone);
      const skip = !phone ? 'No valid WhatsApp number' : opted.has(phone) ? 'Opted out'
        : active.has(phone) ? (lc(active.get(phone)) === cat ? 'Already in this campaign' : `In the ${active.get(phone)} campaign`)
          : doneHere.has(phone) ? 'Already went through this campaign' : null;
      return { ...c, phone: phone ?? c.phone, skip };
    });
    return { total: contacts.length, willJoin: contacts.filter((c) => !c.skip).length, contacts: contacts.slice(0, 500) };
  }

  static async deleteSequence(tenantId: string, id: string) {
    await db.delete(campaignSequences).where(and(eq(campaignSequences.id, id), eq(campaignSequences.tenantId, tenantId)));
    return { deleted: true };
  }

  // ─── Enrolment ──────────────────────────────────────────────────────────────

  /**
   * Puts a lead or enquiry contact into its category's active sequence (if any). Skipped when the number opted out,
   * already has an active sequence, or already went through this one. New contacts don't join a one-time campaign.
   */
  static async enrol(tenantId: string, c: Contact, atStart = false): Promise<'enrolled' | 'skipped'> {
    const phone = normalizePhone(c.phone);
    if (!phone || !c.category?.trim()) return 'skipped';
    const [seq] = await db.select().from(campaignSequences).where(and(
      eq(campaignSequences.tenantId, tenantId), eq(campaignSequences.active, true), sql`lower(${campaignSequences.category}) = ${lc(c.category)}`,
    )).limit(1);
    if (!seq || (seq.oneTime && !atStart)) return 'skipped';
    const [opt] = await db.select().from(campaignOptouts).where(and(eq(campaignOptouts.tenantId, tenantId), eq(campaignOptouts.phone, phone))).limit(1);
    if (opt) return 'skipped';
    const [existing] = await db.select({ id: campaignEnrolments.id }).from(campaignEnrolments).where(and(
      eq(campaignEnrolments.tenantId, tenantId), eq(campaignEnrolments.phone, phone),
      sql`(${campaignEnrolments.status} <> 'stopped' or ${campaignEnrolments.sequenceId} = ${seq.id})`,
    )).limit(1);
    if (existing) return 'skipped';
    await db.insert(campaignEnrolments).values({
      tenantId, sequenceId: seq.id, kind: c.kind, refId: c.refId, phone,
      name: c.name?.slice(0, 160) ?? null, company: c.company?.slice(0, 160) ?? null,
      // The campaign's own spelling of the category (contacts may have typed it differently)
      category: seq.category, subcategory: c.subcategory?.slice(0, 80) ?? null,
      nextSendAt: new Date(),
    });
    return 'enrolled';
  }

  /** Never throws: called after a lead or enquiry is saved */
  static enrolQuietly(tenantId: string, c: Contact) {
    void this.enrol(tenantId, c).catch((err) => logger.warn({ err: err?.message, refId: c.refId }, '[Campaigns] Enrol failed'));
  }

  /** Puts every open lead and enquiry contact of the sequence's category in it (Campaigns page) */
  static async enrolExisting(tenantId: string, sequenceId: string) {
    const [seq] = await db.select().from(campaignSequences).where(and(eq(campaignSequences.id, sequenceId), eq(campaignSequences.tenantId, tenantId))).limit(1);
    if (!seq) throw new CampaignError(404, 'not_found', 'Sequence not found');
    if (!seq.active) throw new CampaignError(409, 'inactive', 'Switch the sequence on first');
    const cat = lc(seq.category);
    const leadRows = await db.select().from(leads).where(and(
      eq(leads.tenantId, tenantId), isNull(leads.archivedAt), sql`lower(${leads.category}) = ${cat}`, sql`${leads.stage} not in ('accepted','rejected')`,
    ));
    const enquiryRows = await db.select().from(clientEnquiries).where(and(eq(clientEnquiries.tenantId, tenantId), sql`lower(${clientEnquiries.category}) = ${cat}`));
    let enrolled = 0;
    for (const l of leadRows) if (await this.enrol(tenantId, { kind: 'lead', refId: l.id, phone: l.phone, name: l.name, company: l.company, category: l.category, subcategory: l.subcategory }, true) === 'enrolled') enrolled++;
    for (const e of enquiryRows) if (await this.enrol(tenantId, { kind: 'enquiry', refId: e.id, phone: e.number, name: e.clientName, category: e.category, subcategory: e.subcategory }, true) === 'enrolled') enrolled++;
    return { enrolled, checked: leadRows.length + enquiryRows.length };
  }

  static async listEnrolments(tenantId: string, filter: { status?: string; sequenceId?: string; refId?: string }) {
    const rows = await db.select().from(campaignEnrolments).where(and(
      eq(campaignEnrolments.tenantId, tenantId),
      filter.status ? eq(campaignEnrolments.status, filter.status as any) : undefined,
      filter.sequenceId ? eq(campaignEnrolments.sequenceId, filter.sequenceId) : undefined,
      filter.refId ? eq(campaignEnrolments.refId, filter.refId) : undefined,
    )).orderBy(desc(campaignEnrolments.enrolledAt)).limit(500);
    return rows;
  }

  static async setEnrolmentStatus(tenantId: string, id: string, action: 'pause' | 'resume' | 'stop') {
    const [e] = await db.select().from(campaignEnrolments).where(and(eq(campaignEnrolments.id, id), eq(campaignEnrolments.tenantId, tenantId))).limit(1);
    if (!e) throw new CampaignError(404, 'not_found', 'Not found');
    if (e.status === 'stopped') throw new CampaignError(409, 'stopped', 'This sequence has already stopped');
    const set = action === 'pause' ? { status: 'paused' as const }
      : action === 'resume' ? { status: 'active' as const, nextSendAt: e.nextSendAt && e.nextSendAt > new Date() ? e.nextSendAt : new Date() }
        : { status: 'stopped' as const, stopReason: 'manual' as const, stoppedAt: new Date(), nextSendAt: null };
    const [u] = await db.update(campaignEnrolments).set(set).where(eq(campaignEnrolments.id, id)).returning();
    return u;
  }

  // ─── Sending ────────────────────────────────────────────────────────────────

  private static async stopEnrolment(id: string, reason: StopReason) {
    await db.update(campaignEnrolments).set({ status: 'stopped', stopReason: reason, stoppedAt: new Date(), nextSendAt: null })
      .where(and(eq(campaignEnrolments.id, id), sql`${campaignEnrolments.status} <> 'stopped'`));
  }

  /** Still worth messaging? (lead not converted/lost/archived, enquiry not deleted, number not opted out) */
  private static async stillOpen(e: typeof campaignEnrolments.$inferSelect): Promise<StopReason | null> {
    const [opt] = await db.select().from(campaignOptouts).where(and(eq(campaignOptouts.tenantId, e.tenantId), eq(campaignOptouts.phone, e.phone))).limit(1);
    if (opt) return 'opted_out';
    if (e.kind === 'lead') {
      const [l] = await db.select({ stage: leads.stage, archivedAt: leads.archivedAt }).from(leads).where(eq(leads.id, e.refId)).limit(1);
      if (!l || l.archivedAt) return 'removed';
      if (l.stage === 'accepted') return 'converted';
      if (l.stage === 'rejected') return 'lost';
    } else {
      const [q] = await db.select({ id: clientEnquiries.id }).from(clientEnquiries).where(eq(clientEnquiries.id, e.refId)).limit(1);
      if (!q) return 'removed';
    }
    return null;
  }

  /** WAAU Bulk Campaign API: one campaign to many numbers, each with its own variables */
  private static async waau(method: string, path: string, body?: unknown): Promise<any> {
    const base = (env.CRM_API_URL || 'https://crmapi.waau.in/api/meta').replace(/\/api\/meta\/?$/, '').replace(/\/$/, '');
    const res = await fetch(`${base}${path}`, {
      method, signal: AbortSignal.timeout(30_000),
      headers: { 'API-KEY': env.CRM_API_ACCESS_TOKEN ?? '', Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok || data?.success === false) throw new Error(String(data?.message || data?.error || data?.data || `WAAU answered ${res.status}`).slice(0, 300));
    return data;
  }

  static async sendDue() {
    const now = new Date();
    const hour = localHour(now);
    if (hour >= SEND_FROM_HOUR && hour < SEND_UNTIL_HOUR) {
      await this.startScheduled(now).catch((err) => logger.error({ err: err?.message }, '[Campaigns] Scheduled start failed'));
      // A new moment: contacts a scheduled start just added are due from now
      await this.sendRound(new Date());
      await this.finishOneTime().catch((err) => logger.warn({ err: err?.message }, '[Campaigns] One-time switch-off failed'));
    }
    await this.refreshReports().catch((err) => logger.warn({ err: err?.message }, '[Campaigns] Report refresh failed'));
  }

  /** Scheduled campaigns whose moment has come: switched on, and the category's contacts added. Their messages go out in the same round. */
  private static async startScheduled(now: Date) {
    const ready = await db.select().from(campaignSequences).where(lte(campaignSequences.startAt, now));
    for (const s of ready) {
      try {
        // Only if it was not cancelled or moved meanwhile
        const same = and(eq(campaignSequences.id, s.id), eq(campaignSequences.startAt, s.startAt!));
        const [on] = await db.update(campaignSequences).set({ active: true, updatedAt: now }).where(same).returning({ id: campaignSequences.id });
        if (!on) continue;
        const r = await this.enrolExisting(s.tenantId, s.id);
        // Cleared last: an interrupted start is picked up again next round (contacts never join twice)
        await db.update(campaignSequences).set({ startAt: null }).where(same);
        logger.info({ sequence: s.category, ...r }, '[Campaigns] Scheduled campaign started');
      } catch (err: any) {
        logger.error({ sequence: s.category, err: err?.message }, '[Campaigns] Scheduled campaign could not start, trying again next round');
      }
    }
  }

  /** One-time campaigns with nobody left to message switch themselves off */
  private static async finishOneTime() {
    const done = await db.update(campaignSequences).set({ active: false, oneTime: false, updatedAt: new Date() }).where(and(
      eq(campaignSequences.active, true), eq(campaignSequences.oneTime, true), isNull(campaignSequences.startAt),
      sql`not exists (select 1 from campaign_enrolments e where e.sequence_id = "campaign_sequences"."id" and e.status <> 'stopped')`,
    )).returning({ category: campaignSequences.category });
    for (const s of done) logger.info({ sequence: s.category }, '[Campaigns] One-time campaign finished and switched off');
  }

  /**
   * Everyone due now, grouped by message (sequence + step): each group goes out as one WAAU bulk campaign.
   * The group is marked sent once WAAU accepts the campaign; a refused one is retried a few hours later.
   */
  private static async sendRound(now: Date) {
    const due = await db.select().from(campaignEnrolments).where(and(
      eq(campaignEnrolments.status, 'active'), lte(campaignEnrolments.nextSendAt, now),
    )).orderBy(asc(campaignEnrolments.nextSendAt)).limit(MAX_PER_ROUND);
    if (!due.length) return;
    const seqIds = [...new Set(due.map((d) => d.sequenceId))];
    const seqs = new Map((await db.select().from(campaignSequences).where(inArray(campaignSequences.id, seqIds))).map((s) => [s.id, s]));
    const steps = await db.select().from(campaignSteps).where(inArray(campaignSteps.sequenceId, seqIds)).orderBy(asc(campaignSteps.day));

    const groups = new Map<string, { seq: typeof campaignSequences.$inferSelect; step: typeof campaignSteps.$inferSelect; list: typeof due }>();
    for (const e of due) {
      const seq = seqs.get(e.sequenceId);
      if (!seq?.active) continue; // switched off: wait
      const closed = await this.stillOpen(e);
      if (closed) { await this.stopEnrolment(e.id, closed); continue; }
      const mine = steps.filter((s) => s.sequenceId === e.sequenceId);
      if (!mine.length) continue;
      if (e.stepsSent >= mine.length && !seq.repeatEveryDays) { await this.stopEnrolment(e.id, 'finished'); continue; }
      // After the last step: repeat it every N days
      const step = mine[Math.min(e.stepsSent, mine.length - 1)];
      const key = `${seq.id}:${step.id}`;
      if (!groups.has(key)) groups.set(key, { seq, step, list: [] });
      groups.get(key)!.list.push(e);
    }

    let sent = 0;
    for (const { seq, step, list } of groups.values()) {
      const mine = steps.filter((s) => s.sequenceId === seq.id);
      const params = step.params as CampaignParam[];
      const receivers = list.map((e) => ({
        to: e.phone,
        variables: { name: e.name || 'there', company: e.company || e.name || '-', category: e.category || '-', subcategory: e.subcategory || e.category || '-' },
      }));
      const day = new Date(now).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: env.WORK_TIMEZONE });
      let waauId: string | null = null;
      let error: string | null = null;
      try {
        const r = await this.waau('POST', '/crm/campaign', {
          receivers,
          title: `Work OS · ${seq.category} · Day ${step.day} · ${day}`.slice(0, 120),
          channel: env.WAAU_CAMPAIGN_CHANNEL_ID,
          action: 'trigger',
          mode: 'immediate',
          schedule: 0,
          messages: [{
            type: 'template',
            template: {
              language: { policy: 'deterministic', code: step.language || 'en' },
              name: step.templateName,
              components: [
                ...(step.headerType && step.headerUrl ? [{ type: 'header', parameters: [{ type: step.headerType, [step.headerType]: { link: step.headerUrl } }] }] : []),
                ...(params.length ? [{ type: 'body', parameters: params.map((p) => ({ type: 'text', text: `{{${p}}}` })) }] : []),
              ],
            },
          }],
        });
        waauId = String(r?.id ?? r?.data?._id ?? r?.data?.id ?? '') || null;
      } catch (err) {
        error = err instanceof Error ? err.message : 'Not sent';
      }

      if (error) {
        for (const e of list) {
          await db.insert(campaignMessages).values({ enrolmentId: e.id, day: step.day, templateName: step.templateName, kind: 'failed', error });
          // Try again in a few hours
          await db.update(campaignEnrolments).set({ lastError: error, nextSendAt: new Date(Date.now() + 6 * 3600 * 1000) }).where(eq(campaignEnrolments.id, e.id));
        }
        logger.warn({ sequence: seq.category, template: step.templateName, count: list.length, error }, '[Campaigns] Bulk campaign refused');
        continue;
      }

      const [batch] = await db.insert(campaignBatches).values({
        tenantId: seq.tenantId, sequenceId: seq.id, day: step.day, templateName: step.templateName, waauCampaignId: waauId, recipients: list.length,
      }).returning();
      for (const e of list) {
        sent++;
        const stepsSent = e.stepsSent + 1;
        const next = mine[stepsSent];
        const nextSendAt = next
          ? new Date(e.enrolledAt.getTime() + (next.day - 1) * DAY)
          : seq.repeatEveryDays ? new Date(now.getTime() + seq.repeatEveryDays * DAY) : null;
        await db.insert(campaignMessages).values({ batchId: batch.id, enrolmentId: e.id, day: step.day, templateName: step.templateName, kind: 'sent' });
        await db.update(campaignEnrolments).set({ stepsSent, lastSentAt: now, lastError: null, nextSendAt, ...(nextSendAt ? {} : { status: 'stopped' as const, stopReason: 'finished' as const, stoppedAt: now }) })
          .where(eq(campaignEnrolments.id, e.id));
        if (e.kind === 'lead') {
          await db.insert(leadActivity).values({ tenantId: e.tenantId, leadId: e.refId, actorId: null, kind: 'whatsapp', body: `${e.category} campaign: sent the Day ${step.day} message (${step.templateName})`, meta: { via: 'campaign', waauCampaignId: waauId } });
        }
      }
      logger.info({ sequence: seq.category, day: step.day, recipients: list.length, waauId }, '[Campaigns] Bulk campaign sent');
    }
    if (sent) logger.info({ due: due.length, sent }, '[Campaigns] Messages sent');
  }

  /** WAAU report counts for campaigns sent in the last 3 days (at most once an hour each) */
  private static async refreshReports() {
    const since = new Date(Date.now() - 3 * DAY);
    const stale = new Date(Date.now() - 3600 * 1000);
    const batches = await db.select().from(campaignBatches).where(and(
      sql`${campaignBatches.waauCampaignId} is not null`, sql`${campaignBatches.createdAt} >= ${since}`,
      sql`(${campaignBatches.reportAt} is null or ${campaignBatches.reportAt} < ${stale})`,
    )).limit(10);
    for (const b of batches) await this.refreshBatch(b);
  }

  /** Latest WAAU counts of one sent campaign. The counts we have stay when WAAU does not answer. */
  private static async refreshBatch(b: typeof campaignBatches.$inferSelect) {
    const r = await this.waau('GET', `/crm/campaign/${encodeURIComponent(b.waauCampaignId!)}/report`).catch(() => null);
    const rows: any[] = Array.isArray(r?.report) ? r.report : [];
    const sum = (k: string) => rows.reduce((a, x) => a + (Number(x?.report?.[k]) || 0), 0);
    const counts = rows.length ? { sent: sum('sent'), delivered: sum('delivered'), read: sum('read'), replied: sum('replied'), failed: sum('failed') } : {};
    await db.update(campaignBatches).set({ ...counts, reportAt: new Date() }).where(eq(campaignBatches.id, b.id));
  }

  /**
   * Everything for a campaign's Excel report: totals and one row per contact with their answer and delivery.
   * WAAU only counts deliveries per send, so a contact is 'delivered' or 'failed' only where that is certain
   * (they answered, or the whole send had the same result); otherwise 'unknown'.
   */
  static async report(tenantId: string, sequenceId: string) {
    const [seq] = await db.select().from(campaignSequences).where(and(eq(campaignSequences.id, sequenceId), eq(campaignSequences.tenantId, tenantId))).limit(1);
    if (!seq) throw new CampaignError(404, 'not_found', 'Campaign not found');
    const ofSequence = () => db.select().from(campaignBatches).where(eq(campaignBatches.sequenceId, seq.id)).orderBy(asc(campaignBatches.createdAt));

    // Fresh counts first, for at most 20 seconds (recent sends, and older ones that never got complete counts)
    const now = Date.now();
    const queue = (await ofSequence()).reverse().filter((b) => {
      if (!b.waauCampaignId) return false;
      const checked = b.reportAt?.getTime() ?? 0;
      if (now - b.createdAt.getTime() < 7 * DAY) return now - checked > 2 * 60 * 1000;
      return b.delivered + b.failed < b.recipients && now - checked > DAY;
    });
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let b = queue.shift(); b && Date.now() - now < 20_000; b = queue.shift()) await this.refreshBatch(b);
    }));

    const batches = await ofSequence();
    const contacts = await db.select().from(campaignEnrolments).where(eq(campaignEnrolments.sequenceId, seq.id)).orderBy(asc(campaignEnrolments.name));
    const messages = await db.select({
      batchId: campaignMessages.batchId, enrolmentId: campaignMessages.enrolmentId, templateName: campaignMessages.templateName,
      kind: campaignMessages.kind, text: campaignMessages.text, error: campaignMessages.error, createdAt: campaignMessages.createdAt,
    }).from(campaignMessages).innerJoin(campaignEnrolments, eq(campaignMessages.enrolmentId, campaignEnrolments.id))
      .where(eq(campaignEnrolments.sequenceId, seq.id)).orderBy(asc(campaignMessages.createdAt));
    const byContact = new Map<string, typeof messages>();
    const byBatch = new Map<string, Set<string>>();
    for (const m of messages) {
      byContact.set(m.enrolmentId, [...(byContact.get(m.enrolmentId) ?? []), m]);
      if (m.kind === 'sent' && m.batchId) byBatch.set(m.batchId, (byBatch.get(m.batchId) ?? new Set()).add(m.enrolmentId));
    }

    type Delivery = 'delivered' | 'failed' | 'unknown';
    const result = new Map<string, Delivery>(); // batch:contact
    for (const b of batches) {
      const members = [...(byBatch.get(b.id) ?? [])];
      // An answer proves that the last message before it arrived
      const answered = members.filter((id) => {
        const list = byContact.get(id)!;
        const at = list.findIndex((m) => m.kind === 'sent' && m.batchId === b.id);
        return list.slice(at + 1).find((m) => m.kind !== 'failed')?.kind === 'reply';
      });
      const others = members.filter((id) => !answered.includes(id));
      const rest: Delivery = b.delivered >= b.recipients ? 'delivered' : b.failed > 0 && b.failed >= others.length ? 'failed' : 'unknown';
      for (const id of members) result.set(`${b.id}:${id}`, answered.includes(id) ? 'delivered' : rest);
    }

    const rows = contacts.map((e) => {
      const mine = byContact.get(e.id) ?? [];
      const sent = mine.filter((m) => m.kind === 'sent');
      const reply = mine.filter((m) => m.kind === 'reply').pop();
      const results = sent.map((m) => (m.batchId ? result.get(`${m.batchId}:${e.id}`) : undefined) ?? 'unknown');
      const delivery: Delivery | 'not_sent' = results.includes('delivered') ? 'delivered'
        : sent.length ? results[results.length - 1] : e.lastError ? 'failed' : e.stepsSent ? 'unknown' : 'not_sent';
      return {
        name: e.name, company: e.company, phone: e.phone, category: e.category, subcategory: e.subcategory, kind: e.kind,
        status: e.status, stopReason: e.stopReason, messagesSent: Math.max(sent.length, e.stepsSent), lastTemplate: sent[sent.length - 1]?.templateName ?? null,
        lastSentAt: e.lastSentAt, nextSendAt: e.nextSendAt, delivery, error: sent.length ? null : e.lastError,
        answer: reply?.text ?? null, answeredAt: reply?.createdAt ?? null,
      };
    });
    const total = (k: 'recipients' | 'delivered' | 'read' | 'failed') => batches.reduce((a, b) => a + b[k], 0);
    return {
      category: seq.category, active: seq.active, createdAt: new Date(),
      messages: { sent: total('recipients'), delivered: total('delivered'), read: total('read'), failed: total('failed') },
      contacts: rows,
    };
  }

  // ─── Replies ────────────────────────────────────────────────────────────────

  /**
   * A reply or button tap from a contact (from the WAAU bot's n8n flow). Stops their sequence; buttons:
   * Interested / Book a demo → alert the sales team and move the lead on (an enquiry becomes a lead);
   * Not interested or STOP → opted out for good.
   */
  static async handleReply(tenantId: string, input: { phone: string; text?: string | null; button?: string | null }) {
    const phone = normalizePhone(input.phone);
    if (!phone) throw new CampaignError(400, 'phone', 'Invalid number');
    const said = (input.button || input.text || '').trim();
    const t = lc(said);
    const kind: StopReason = /not\s*interested|^no thanks?$/.test(t) ? 'not_interested'
      : /^(stop|unsubscribe|opt ?out)$/.test(t) ? 'opted_out'
        : /book.*demo|^demo$/.test(t) ? 'demo'
          : /^interested$|^yes,? (i'?m )?interested/.test(t) ? 'interested'
            : 'replied';
    // Running sequences, and recent ones that ended after their last message (a one-time campaign ends as soon as it
    // is sent). Someone who only wrote something can still tap a button afterwards.
    const ended: StopReason[] = kind === 'replied' ? ['finished'] : ['finished', 'replied'];
    const active = await db.select().from(campaignEnrolments).where(and(
      eq(campaignEnrolments.tenantId, tenantId), eq(campaignEnrolments.phone, phone),
      or(ne(campaignEnrolments.status, 'stopped'), and(
        inArray(campaignEnrolments.stopReason, ended), gte(campaignEnrolments.lastSentAt, new Date(Date.now() - REPLY_WINDOW_DAYS * DAY)),
      )),
    )).orderBy(sql`${campaignEnrolments.lastSentAt} desc nulls last`);
    if (!active.length) return { handled: false as const };

    for (const e of active) {
      await db.update(campaignEnrolments).set({ status: 'stopped', stopReason: kind, stoppedAt: new Date(), nextSendAt: null }).where(eq(campaignEnrolments.id, e.id));
      await db.insert(campaignMessages).values({ enrolmentId: e.id, day: 0, templateName: '-', kind: 'reply', text: said.slice(0, 1000) || null });
    }
    if (kind === 'not_interested' || kind === 'opted_out') {
      await db.insert(campaignOptouts).values({ tenantId, phone, reason: kind }).onConflictDoNothing();
    }
    const e = active[0];
    const label = kind === 'demo' ? 'Book a demo' : kind === 'interested' ? 'Interested' : kind === 'not_interested' ? 'Not interested' : kind === 'opted_out' ? 'STOP' : 'a reply';

    // The lead this is about (an enquiry that shows interest becomes a lead)
    let leadId = active.find((a) => a.kind === 'lead')?.refId ?? null;
    if (!leadId && (kind === 'interested' || kind === 'demo')) {
      const { LeadsService } = await import('../leads/leads.service');
      const { lead } = await LeadsService.intake(tenantId, {
        phone, name: e.name, company: e.company, category: e.category, subcategory: e.subcategory,
        source: 'whatsapp', sourceLabel: `${e.category} campaign: ${label}`,
      });
      leadId = lead.id;
    }
    if (leadId) {
      const note = kind === 'replied' ? `Replied to the ${e.category} campaign: "${said.slice(0, 300)}"` : `Tapped "${label}" on the ${e.category} campaign`;
      await db.insert(leadActivity).values({ tenantId, leadId, actorId: null, kind: 'whatsapp', body: `${note}. Campaign messages stopped.`, meta: { via: 'campaign', reply: kind } });
      if (kind === 'interested' || kind === 'demo' || kind === 'replied') {
        const [l] = await db.select({ stage: leads.stage }).from(leads).where(eq(leads.id, leadId)).limit(1);
        if (l?.stage === 'new') {
          await db.update(leads).set({ stage: 'contacted', stageChangedAt: new Date(), updatedAt: new Date() }).where(eq(leads.id, leadId));
          await db.insert(leadActivity).values({ tenantId, leadId, actorId: null, kind: 'stage', body: 'Moved to Contacted (answered a campaign message)', meta: { via: 'campaign', from: 'new', to: 'contacted' } });
        }
      }
    }

    // Sales team: interest and demo requests
    if (kind === 'interested' || kind === 'demo') {
      const numbers = env.LOW_BALANCE_ALERT_NUMBERS.split(',').map((n) => n.trim()).filter(Boolean);
      for (const to of numbers) {
        const r = await WhatsAppService.sendBodyTemplate(to, env.WHATSAPP_CAMPAIGN_SALES_TEMPLATE, env.WHATSAPP_WORK_TEMPLATE_LANG,
          [e.name || e.company || 'A contact', `+${phone}`, label, e.category || '-']);
        if (!r.success) logger.warn({ to, error: r.error }, '[Campaigns] Sales alert failed');
      }
    }
    logger.info({ phone: `…${phone.slice(-4)}`, kind, enrolments: active.length }, '[Campaigns] Reply handled');
    return { handled: true as const, action: kind, leadId };
  }
}

/** Sends due campaign messages with the other background checks (every 15 min, working hours only) */
export function startCampaigns() {
  everyRound('category campaigns', () => CampaignsService.sendDue());
}
