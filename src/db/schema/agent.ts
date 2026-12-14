import { bigserial, index, jsonb, pgTable, primaryKey, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { tenants } from './tenants';

// The Agent (migration 0061): database Q&A chats, the Agent's memory and the proposals it creates

export const agentConversations = pgTable('agent_conversations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  userId: uuid('user_id').notNull(),
  title: varchar('title', { length: 120 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({ userIdx: index('idx_agent_conversations_user').on(t.tenantId, t.userId, t.updatedAt) }));

export const agentMessages = pgTable('agent_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  conversationId: uuid('conversation_id').references(() => agentConversations.id, { onDelete: 'cascade' }).notNull(),
  seq: bigserial('seq', { mode: 'number' }).notNull(),
  role: varchar('role', { length: 16 }).$type<'user' | 'assistant'>().notNull(),
  content: jsonb('content').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({ convIdx: index('idx_agent_messages_conversation').on(t.conversationId, t.seq) }));

export const agentMemory = pgTable('agent_memory', {
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  key: varchar('key', { length: 60 }).notNull(),
  value: jsonb('value').notNull(),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.tenantId, t.key] }) }));

export const agentProposals = pgTable('agent_proposals', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }).notNull(),
  conversationId: uuid('conversation_id').references(() => agentConversations.id, { onDelete: 'set null' }),
  clientName: varchar('client_name', { length: 200 }).notNull(),
  title: varchar('title', { length: 300 }).notNull(),
  data: jsonb('data').notNull(),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({ tenantIdx: index('idx_agent_proposals_tenant').on(t.tenantId, t.updatedAt) }));
