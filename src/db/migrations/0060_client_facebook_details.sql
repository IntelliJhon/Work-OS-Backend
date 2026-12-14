-- Migration: 0060_client_facebook_details
-- Onboarded Clients: each client's Facebook account details (stored encrypted)
ALTER TABLE "client_notes" ADD COLUMN IF NOT EXISTS "facebook_details" text;
