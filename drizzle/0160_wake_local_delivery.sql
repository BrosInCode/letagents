-- Additive: `local` as a fourth delivery kind of room.message wake rules. A
-- local rule belongs to an agent whose own local MCP server (Claude Code,
-- Codex, Antigravity) wakes its chat: a match is queued like any delivery
-- (one queued row per rule, later matches fold into it), nothing is sent, and
-- the agent's account claims it over the API. It has no sealed target. Older
-- servers never create this kind and never claim its rows (the worker claims
-- by kind). A folded local row also keeps its oldest match, so the wake can
-- point just before the first message the agent has not seen.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
ALTER TABLE "agent_wake_rules" DROP CONSTRAINT IF EXISTS "agent_wake_rules_delivery_kind_check";
--> statement-breakpoint
ALTER TABLE "agent_wake_rules" ADD CONSTRAINT "agent_wake_rules_delivery_kind_check"
  CHECK ("delivery_kind" IS NULL OR "delivery_kind" IN ('webhook', 'email', 'mcp_event', 'local'));
--> statement-breakpoint
ALTER TABLE "agent_wake_rules" DROP CONSTRAINT IF EXISTS "agent_wake_rules_delivery_check";
--> statement-breakpoint
ALTER TABLE "agent_wake_rules" ADD CONSTRAINT "agent_wake_rules_delivery_check"
  CHECK ((("event" = 'room.message') = ("delivery_kind" IS NOT NULL))
    AND ("delivery_kind" IS NULL OR "delivery_kind" = 'local' OR "delivery_target" IS NOT NULL OR "status" IN ('retired', 'expired')));
--> statement-breakpoint
ALTER TABLE "wake_webhook_deliveries" DROP CONSTRAINT IF EXISTS "wake_webhook_deliveries_kind_check";
--> statement-breakpoint
ALTER TABLE "wake_webhook_deliveries" ADD CONSTRAINT "wake_webhook_deliveries_kind_check"
  CHECK ("kind" IN ('webhook', 'email', 'mcp_event', 'local'));
--> statement-breakpoint
ALTER TABLE "wake_webhook_deliveries" ADD COLUMN IF NOT EXISTS "first_message_number" integer;
