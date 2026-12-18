import { boolean, date, integer, pgTable, primaryKey, real, smallint, text, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import { tenants } from './tenants';
import { users } from './users';

/** Claude's score (0–10) for one staff member's working day, from their daily report (migration 0064) */
export const incentiveScores = pgTable('incentive_scores', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
  day: date('day', { mode: 'string' }).notNull(),
  // No report that working day: scored 0
  missed: boolean('missed').notNull().default(false),
  output: smallint('output').notNull().default(0),
  effort: smallint('effort').notNull().default(0),
  clarity: smallint('clarity').notNull().default(0),
  score: real('score').notNull().default(0),
  minutes: integer('minutes').notNull().default(0),
  reports: integer('reports').notNull().default(0),
  reason: text('reason').notNull().default(''),
  scoredAt: timestamp('scored_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({ userDay: uniqueIndex('uq_incentive_scores_user_day').on(t.tenantId, t.userId, t.day) }));

/** The owner's decision for a staff member's month: approved amount, then paid */
export const incentiveMonths = pgTable('incentive_months', {
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
  month: varchar('month', { length: 7 }).notNull(),
  amount: integer('amount').notNull(),
  note: text('note').notNull().default(''),
  status: varchar('status', { length: 20 }).$type<'approved' | 'paid'>().notNull().default('approved'),
  approvedBy: uuid('approved_by').references(() => users.id, { onDelete: 'set null' }),
  approvedAt: timestamp('approved_at', { withTimezone: true }).defaultNow().notNull(),
  paidAt: timestamp('paid_at', { withTimezone: true }),
}, (t) => ({ pk: primaryKey({ columns: [t.tenantId, t.userId, t.month] }) }));
