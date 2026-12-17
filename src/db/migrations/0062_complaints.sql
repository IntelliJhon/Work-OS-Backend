-- Migration: 0062_complaints
-- Customer complaints, registered on form.leadsndeals.com (or added on the Complaints page).
-- Replaces the Google Sheet the Complaints page used to read.
CREATE TABLE IF NOT EXISTS "complaints" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "ticket_id" varchar(32) NOT NULL UNIQUE,
  "channel" varchar(20) NOT NULL DEFAULT 'waau',
  "client_id" varchar(64),
  "client_name" varchar(255),
  "complainant_name" varchar(120) NOT NULL,
  "complainant_phone" varchar(30) NOT NULL,
  "complainant_email" varchar(255),
  "category" varchar(40) NOT NULL DEFAULT 'Technical',
  "priority" varchar(20) NOT NULL DEFAULT 'high',
  "status" varchar(20) NOT NULL DEFAULT 'open',
  "details" text NOT NULL,
  "image_url" text,
  "source" varchar(40) NOT NULL DEFAULT 'form',
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_complaints_created" ON "complaints" ("created_at");
