-- Migration: 0061_agent
-- The Agent (LeadsNDeals Admins): chats that answer questions from the database, the Agent's memory (company profile,
-- bank details, signatory, logo, signature, proposal defaults) and the proposals it creates.
CREATE TABLE IF NOT EXISTS "agent_conversations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL,
  "title" varchar(120) NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_conversations_user" ON "agent_conversations" ("tenant_id", "user_id", "updated_at");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_messages" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "conversation_id" uuid NOT NULL REFERENCES "agent_conversations"("id") ON DELETE CASCADE,
  "seq" bigserial NOT NULL,
  "role" varchar(16) NOT NULL,
  "content" jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_messages_conversation" ON "agent_messages" ("conversation_id", "seq");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_memory" (
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "key" varchar(60) NOT NULL,
  "value" jsonb NOT NULL,
  "updated_by" uuid,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("tenant_id", "key")
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_proposals" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "conversation_id" uuid REFERENCES "agent_conversations"("id") ON DELETE SET NULL,
  "client_name" varchar(200) NOT NULL,
  "title" varchar(300) NOT NULL,
  "data" jsonb NOT NULL,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_proposals_tenant" ON "agent_proposals" ("tenant_id", "updated_at");
