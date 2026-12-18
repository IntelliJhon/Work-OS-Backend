-- Migration: 0064_incentives
-- Daily-report incentives: Claude's score for each staff member's working day, and the month's decision
CREATE TABLE IF NOT EXISTS "incentive_scores" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "day" date NOT NULL,
  "missed" boolean NOT NULL DEFAULT false,
  "output" smallint NOT NULL DEFAULT 0,
  "effort" smallint NOT NULL DEFAULT 0,
  "clarity" smallint NOT NULL DEFAULT 0,
  "score" real NOT NULL DEFAULT 0,
  "minutes" integer NOT NULL DEFAULT 0,
  "reports" integer NOT NULL DEFAULT 0,
  "reason" text NOT NULL DEFAULT '',
  "scored_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_incentive_scores_user_day" ON "incentive_scores" ("tenant_id", "user_id", "day");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "incentive_months" (
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "month" varchar(7) NOT NULL,
  "amount" integer NOT NULL,
  "note" text NOT NULL DEFAULT '',
  "status" varchar(20) NOT NULL DEFAULT 'approved',
  "approved_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "approved_at" timestamp with time zone NOT NULL DEFAULT now(),
  "paid_at" timestamp with time zone,
  PRIMARY KEY ("tenant_id", "user_id", "month")
);
