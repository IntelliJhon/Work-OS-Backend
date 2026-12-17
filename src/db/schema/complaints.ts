import { pgTable, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';

/** Customer complaints from form.leadsndeals.com and the Complaints page (migration 0062) */
export const complaints = pgTable('complaints', {
  id: uuid('id').primaryKey().defaultRandom(),
  ticketId: varchar('ticket_id', { length: 32 }).notNull().unique(),
  channel: varchar('channel', { length: 20 }).notNull().default('waau'),
  clientId: varchar('client_id', { length: 64 }),
  clientName: varchar('client_name', { length: 255 }),
  complainantName: varchar('complainant_name', { length: 120 }).notNull(),
  complainantPhone: varchar('complainant_phone', { length: 30 }).notNull(),
  complainantEmail: varchar('complainant_email', { length: 255 }),
  category: varchar('category', { length: 40 }).notNull().default('Technical'),
  priority: varchar('priority', { length: 20 }).notNull().default('high'),
  status: varchar('status', { length: 20 }).notNull().default('open'),
  details: text('details').notNull(),
  imageUrl: text('image_url'),
  source: varchar('source', { length: 40 }).notNull().default('form'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});
