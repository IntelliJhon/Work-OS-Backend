import { pgTable, timestamp, uuid, varchar, text, index } from 'drizzle-orm/pg-core';
import { tenants } from './tenants';

export const clientNotes = pgTable('client_notes', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  clientId: varchar('client_id', { length: 255 }).notNull(),
  comment: text('comment').notNull().default(''),
  // Facebook account details (migration 0060), encrypted with SECRETS_ENCRYPTION_KEY
  facebookDetails: text('facebook_details'),
  // Client's WhatsApp number and the "onboarding completed" message (migration 0063)
  whatsappNumber: varchar('whatsapp_number', { length: 20 }),
  onboardedAt: timestamp('onboarded_at'),
  onboardedBy: varchar('onboarded_by', { length: 255 }),
  authorName: varchar('author_name', { length: 255 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => {
  return {
    tenantClientIdx: index('idx_client_notes_tenant_client').on(table.tenantId, table.clientId),
  };
});
