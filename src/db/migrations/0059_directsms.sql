-- Migration: 0059_directsms
-- DirectSMS clients (LeadsNDeals workspace): each client's DirectSMS account, API login (key encrypted) and the
-- balances read from crm.directsms.in every hour.
CREATE TABLE IF NOT EXISTS "directsms_clients" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "name" varchar(160) NOT NULL,
  "company" varchar(200),
  "mobile" varchar(30),
  "otp_mobile" varchar(30),
  "email" varchar(200),
  "account_status" varchar(40),
  "activation_date" date,
  "expiry_date" date,
  "last_recharge" date,
  "api_user" varchar(120),
  "api_key_enc" text,
  "ccode" varchar(40),
  -- How updates reach the client: whatsapp | email | both
  "notify_via" varchar(10) DEFAULT 'both' NOT NULL,
  "notes" text,
  -- Balances (credits) from the DirectSMS API
  "trans_bal" numeric(14, 2),
  "otp_bal" numeric(14, 2),
  "promo_bal" numeric(14, 2),
  "dlt_bal" numeric(14, 2),
  "balance_at" timestamp with time zone,
  "balance_error" varchar(300),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_directsms_clients_tenant" ON "directsms_clients" ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_directsms_clients_user" ON "directsms_clients" ("tenant_id", "api_user");
