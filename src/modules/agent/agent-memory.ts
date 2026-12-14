import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db';
import { agentMemory } from '../../db/schema/agent';

/**
 * The Agent's memory: the company profile used on every proposal (from the Leadsndeals proposal template), editable
 * on the Agent's Memory tab. Logo and signature are stored as image data URLs (only Admins can read them).
 */

export const profileSchema = z.object({
  companyName: z.string().trim().min(1).max(160),
  address: z.string().trim().max(300).default(''),
  phone: z.string().trim().max(60).default(''),
  email: z.string().trim().max(120).default(''),
  website: z.string().trim().max(120).default(''),
  brands: z.string().trim().max(200).default(''),
  bank: z.object({
    holder: z.string().trim().max(160).default(''),
    bankName: z.string().trim().max(120).default(''),
    accountNo: z.string().trim().max(40).default(''),
    ifsc: z.string().trim().max(20).default(''),
    branch: z.string().trim().max(120).default(''),
  }),
  signatory: z.object({
    name: z.string().trim().max(120).default(''),
    designation: z.string().trim().max(120).default(''),
  }),
  gstPercent: z.number().min(0).max(40).default(18),
  paymentNote: z.string().trim().max(300).default(''),
  defaultTerms: z.array(z.string().trim().max(400)).max(20).default([]),
  notes: z.string().trim().max(12000).default(''), // anything else the Agent should remember about proposals
  logo: z.string().max(1_500_000).nullable().default(null), // data:image/...;base64,...
  signature: z.string().max(1_500_000).nullable().default(null),
});
export type CompanyProfile = z.infer<typeof profileSchema>;

export const DEFAULT_PROFILE: CompanyProfile = {
  companyName: 'Leadsndeals Intelligent Automations',
  address: 'Kerala Technology Innovation Zone, Kinfra Hi-Tech Park, Kalamassery, Kochi, Kerala – 683503',
  phone: '+91 99617 74455',
  email: 'mail@leadsndeals.com',
  website: 'www.leadsndeals.com',
  brands: 'WAAU • DirectSMS • CallCall.in',
  bank: { holder: 'Leadsndeals Intelligent Automations', bankName: 'FEDERAL BANK', accountNo: '10120200039083', ifsc: 'FDRL0001012', branch: '' },
  signatory: { name: 'Justin Johny', designation: 'Proprietor' },
  gstPercent: 18,
  paymentNote: 'Please share the payment reference / UTR number with us after transfer for confirmation.',
  defaultTerms: [
    'All prices are in Indian Rupees and exclusive of GST @ 18% unless stated otherwise.',
  ],
  notes: '',
  logo: null,
  signature: null,
};

export async function getProfile(tenantId: string): Promise<CompanyProfile> {
  const [row] = await db.select().from(agentMemory).where(and(eq(agentMemory.tenantId, tenantId), eq(agentMemory.key, 'company'))).limit(1);
  if (!row) return DEFAULT_PROFILE;
  const parsed = profileSchema.safeParse({ ...DEFAULT_PROFILE, ...(row.value as object) });
  return parsed.success ? parsed.data : DEFAULT_PROFILE;
}

export async function saveProfile(tenantId: string, userId: string, input: unknown): Promise<CompanyProfile> {
  const value = profileSchema.parse(input);
  await db.insert(agentMemory).values({ tenantId, key: 'company', value, updatedBy: userId })
    .onConflictDoUpdate({ target: [agentMemory.tenantId, agentMemory.key], set: { value, updatedBy: userId, updatedAt: new Date() } });
  return value;
}

/** The profile as text for the Agent (no images) */
export function profileForAgent(p: CompanyProfile) {
  const { logo, signature, ...rest } = p;
  return { ...rest, hasLogo: !!logo, hasSignature: !!signature };
}
