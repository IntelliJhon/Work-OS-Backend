-- Migration: 0063_client_onboarding_message
-- Onboarded Clients: each client's WhatsApp number (the partner API has none) and when the
-- "onboarding completed" WhatsApp message was sent, and by whom
ALTER TABLE "client_notes" ADD COLUMN IF NOT EXISTS "whatsapp_number" varchar(20);
--> statement-breakpoint
ALTER TABLE "client_notes" ADD COLUMN IF NOT EXISTS "onboarded_at" timestamp;
--> statement-breakpoint
ALTER TABLE "client_notes" ADD COLUMN IF NOT EXISTS "onboarded_by" varchar(255);
