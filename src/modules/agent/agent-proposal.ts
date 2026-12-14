import { z } from 'zod';

/**
 * A proposal in the Leadsndeals template's structure. The Agent fills it; Work OS renders it (logo header, footer,
 * bank details and signature come from the Agent's memory) and works out sub-total, GST and total itself.
 * Text may use **bold**.
 */

const s = (max: number) => z.string().trim().max(max);
const amount = z.number().min(0).max(1_000_000_000);

export const proposalSchema = z.object({
  date: s(20).describe('DD/MM/YYYY'),
  toName: s(200).describe('Addressee as printed after "To," e.g. "Mr. Thomas" or the company name'),
  toLines: z.array(s(200)).max(4).default([]).describe('Optional lines under the name: designation, company, place'),
  salutation: s(40).default('Dear Sir,'),
  subject: s(300).describe('Without the word "Subject:"'),
  intro: z.array(s(1500)).min(1).max(5).describe('Opening paragraphs'),
  benefitsTitle: s(120).default('This plan will enable you to'),
  benefits: z.array(s(300)).max(12).default([]),
  specsTitle: s(120).default('Specifications'),
  specs: z.array(z.object({ label: s(60), value: s(120), note: s(120).optional() })).max(12).default([])
    .describe('Key facts shown as boxes (3 per row)'),
  specsNote: s(300).optional(),
  included: z.array(z.object({ title: s(80), items: z.array(s(200)).max(10) })).max(4).default([])
    .describe('"What\'s Included" cards (2 per row)'),
  support: z.object({ title: s(80), badge: s(30).optional(), items: z.array(s(300)).max(10) }).optional(),
  highlight: s(600).optional().describe('Boxed note, e.g. the best-price line'),
  terms: z.array(s(400)).max(15).default([]),
  commercials: z.array(z.object({
    title: s(120),
    items: z.array(z.object({ label: s(200), sub: s(200).optional(), amount, unit: s(30).optional().describe('e.g. "/ month"') })).min(1).max(15),
    totalLabel: s(200).optional(),
    total: amount.optional(),
  })).max(6).default([]).describe('Numbered price tables'),
  summary: z.array(z.object({ label: s(200), amount })).min(1).max(15)
    .describe('Lines of the Total Investment Summary (before GST); Work OS adds Sub-total, GST and Total'),
  gstPercent: z.number().min(0).max(40).default(18),
  totalLabel: s(80).default('Total Payable'),
  milestones: z.array(z.object({ label: s(200), sub: s(200).optional(), amount })).max(8).default([])
    .describe('Payment Terms rows'),
  closing: s(800).default('We look forward to working with you.'),
  acceptedBy: s(200).optional().describe('Client name for the "Accepted by" box; defaults to toName'),
});
export type ProposalData = z.infer<typeof proposalSchema>;

export const money = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Sub-total, GST and total from the summary lines */
export function totals(p: ProposalData) {
  const subtotal = Math.round(p.summary.reduce((t, l) => t + l.amount, 0) * 100) / 100;
  const gst = Math.round(subtotal * p.gstPercent) / 100;
  return { subtotal, gst, total: Math.round((subtotal + gst) * 100) / 100 };
}
