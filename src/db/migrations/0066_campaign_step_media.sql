-- Migration: 0066_campaign_step_media
-- Campaign templates with a video or image at the top: the header type and the public link of the file to send
ALTER TABLE "campaign_steps" ADD COLUMN IF NOT EXISTS "header_type" varchar(10);
--> statement-breakpoint
ALTER TABLE "campaign_steps" ADD COLUMN IF NOT EXISTS "header_url" text;
