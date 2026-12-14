import { z } from 'zod';

/**
 * A proposal in the Leadsndeals template. The letter, commercials, investment summary, payment, terms, bank details
 * and signature are fixed parts; between the letter and the commercials the Agent places "blocks" (scope, flow,
 * plan comparison, timeline, checklist…) in the order that fits the proposal. Work OS renders it with the logo
 * header / address footer and works out sub-total, GST and total itself. Text may use **bold**.
 */

const s = (max: number) => z.string().trim().max(max);
const amount = z.number().min(-1_000_000_000).max(1_000_000_000);
const label = { label: s(120).optional().describe('Bold lead-in shown as "Label – text"') };

export const blockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('paragraph'), title: s(120).optional(), text: s(3000) }),
  z.object({ type: z.literal('bullets'), title: s(120), badge: s(30).optional(), numbered: z.boolean().optional(),
    items: z.array(z.object({ ...label, text: s(400) })).min(1).max(15) }),
  z.object({ type: z.literal('cards'), title: s(120), badge: s(30).optional(),
    cards: z.array(z.object({ title: s(80), icon: s(4).optional().describe('one emoji'), items: z.array(s(250)).max(10), example: s(400).optional().describe('Sample exchange, e.g. Customer: "…" / Bot: …') })).min(1).max(8) }),
  z.object({ type: z.literal('specs'), title: s(120), items: z.array(z.object({ label: s(60), value: s(120), note: s(120).optional() })).min(1).max(12), note: s(300).optional() }),
  z.object({ type: z.literal('table'), title: s(120), columns: z.array(s(60)).min(2).max(6), rows: z.array(z.array(s(400)).min(1).max(6)).min(1).max(25),
    highlightRow: z.number().int().min(0).optional().describe('0-based row to highlight, e.g. the recommended plan'), note: s(400).optional() }),
  z.object({ type: z.literal('steps'), title: s(120), steps: z.array(s(300)).min(2).max(10), caption: s(300).optional()
    .describe('Flow / process / next steps, shown as numbered steps with arrows') }),
  z.object({ type: z.literal('checklist'), title: s(120), items: z.array(s(300)).min(1).max(20), note: s(300).optional() }),
  z.object({ type: z.literal('quote'), title: s(120), text: s(1500), caption: s(200).optional().describe('Sample bot reply / draft WhatsApp template') }),
  z.object({ type: z.literal('chips'), title: s(120), items: z.array(s(40)).min(1).max(20), note: s(300).optional() }),
  z.object({ type: z.literal('callout'), text: s(800), tone: z.enum(['info', 'offer', 'warning']).optional() }),
]);
export type ProposalBlock = z.infer<typeof blockSchema>;

export const proposalSchema = z.object({
  date: s(20).describe('DD/MM/YYYY'),
  toName: s(200).describe('Addressee as printed after "To,", e.g. "The Management" or "Mr. Thomas"'),
  toLines: z.array(s(200)).max(4).default([]).describe('Lines under the name: company (bold is fine), cities, place'),
  salutation: s(40).default('Dear Sir,'),
  subject: s(300).describe('Without the word "Subject:"'),
  intro: z.array(s(1500)).min(1).max(4).describe('Opening paragraphs; the first one names the client, what they do, what we build and the headline price in **bold**'),
  objective: s(400).optional().describe('One line shown as "Objective: …"'),
  blocks: z.array(blockSchema).max(20).default([]).describe('Body sections in order, between the letter and the commercials'),
  // Older proposals (before blocks); still rendered
  benefitsTitle: s(120).optional(),
  benefits: z.array(s(300)).max(12).optional(),
  specsTitle: s(120).optional(),
  specs: z.array(z.object({ label: s(60), value: s(120), note: s(120).optional() })).max(12).optional(),
  specsNote: s(300).optional(),
  included: z.array(z.object({ title: s(80), items: z.array(s(200)).max(10) })).max(4).optional(),
  support: z.object({ title: s(80), badge: s(30).optional(), items: z.array(s(300)).max(10) }).optional(),
  highlight: s(600).optional(),
  // Fixed closing parts
  commercials: z.array(z.object({
    title: s(120),
    items: z.array(z.object({
      label: s(200), sub: s(200).optional(), amount,
      unit: s(30).optional().describe('e.g. "/ month", "/ message"'),
      type: s(30).optional().describe('Billing: One-time, Monthly, Yearly, Prepaid, As used…'),
      was: z.number().min(0).optional().describe('Old price shown struck through (for a discount)'),
      amountText: s(60).optional().describe('Shown instead of the amount for usage lines, e.g. "As per usage" or "₹0.898 / message"'),
    })).min(1).max(15),
    totalLabel: s(200).optional(),
    total: amount.optional(),
  })).max(6).default([]).describe('Numbered price tables; a discount is a line with a negative amount'),
  summary: z.array(z.object({ label: s(200), amount })).min(1).max(15)
    .describe('Lines of the investment summary before GST (discounts negative); Work OS adds Sub-total, GST and Total'),
  summaryTitle: s(80).default('Total Investment Summary'),
  summaryNote: s(400).optional().describe('Footnote under the total, e.g. what is additional (messages, AI API)'),
  gstPercent: z.number().min(0).max(40).default(18),
  totalLabel: s(80).default('Total Payable'),
  milestones: z.array(z.object({ label: s(200), sub: s(200).optional().describe('e.g. "₹15,000 + GST ₹2,700"'), amount })).max(8).default([]),
  terms: z.array(s(500)).max(20).default([]),
  validity: s(200).optional().describe('e.g. "This proposal is valid for 30 days from the date above."'),
  closing: s(800).default('We look forward to working with you.'),
  acceptedBy: s(200).optional().describe('Client name for the "Accepted by" box; defaults to toName'),
});
export type ProposalData = z.infer<typeof proposalSchema>;

/** Sub-total, GST and total from the summary lines */
export function totals(p: ProposalData) {
  const subtotal = Math.round(p.summary.reduce((t, l) => t + l.amount, 0) * 100) / 100;
  const gst = Math.round(subtotal * p.gstPercent) / 100;
  return { subtotal, gst, total: Math.round((subtotal + gst) * 100) / 100 };
}
