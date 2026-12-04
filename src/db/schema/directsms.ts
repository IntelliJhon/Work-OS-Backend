import { date, numeric, pgTable, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { tenants } from './tenants';

// DirectSMS clients (migration 0059): accounts on crm.directsms.in, managed from Work OS (LeadsNDeals workspace)

export const DIRECTSMS_NOTIFY = ['whatsapp', 'email', 'both'] as const;
export type DirectSmsNotify = typeof DIRECTSMS_NOTIFY[number];

export const directsmsClients = pgTable('directsms_clients', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 160 }).notNull(),
  company: varchar('company', { length: 200 }),
  mobile: varchar('mobile', { length: 30 }),
  otpMobile: varchar('otp_mobile', { length: 30 }),
  email: varchar('email', { length: 200 }),
  accountStatus: varchar('account_status', { length: 40 }),
  activationDate: date('activation_date'),
  expiryDate: date('expiry_date'),
  lastRecharge: date('last_recharge'),
  apiUser: varchar('api_user', { length: 120 }),
  apiKeyEnc: text('api_key_enc'),
  ccode: varchar('ccode', { length: 40 }),
  notifyVia: varchar('notify_via', { length: 10 }).$type<DirectSmsNotify>().default('both').notNull(),
  notes: text('notes'),
  transBal: numeric('trans_bal', { precision: 14, scale: 2 }),
  otpBal: numeric('otp_bal', { precision: 14, scale: 2 }),
  promoBal: numeric('promo_bal', { precision: 14, scale: 2 }),
  dltBal: numeric('dlt_bal', { precision: 14, scale: 2 }),
  balanceAt: timestamp('balance_at', { withTimezone: true }),
  balanceError: varchar('balance_error', { length: 300 }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});
