-- Migration: 0067_campaign_schedule
-- Campaigns that start by themselves: start_at = when (empty once started), one_time = only the contacts of that
-- moment get it, and the campaign switches itself off when they are done
ALTER TABLE "campaign_sequences" ADD COLUMN IF NOT EXISTS "start_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "campaign_sequences" ADD COLUMN IF NOT EXISTS "one_time" boolean DEFAULT false NOT NULL;
