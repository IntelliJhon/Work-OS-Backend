-- Migration: 0065_personal_mcp_keys
-- Personal MCP keys: a key with a user acts as that person (e.g. submits their daily report from Claude)
ALTER TABLE "mcp_keys" ADD COLUMN IF NOT EXISTS "user_id" uuid REFERENCES "users"("id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_mcp_keys_user" ON "mcp_keys" ("user_id");
