-- Additive. A sender can give a message that conversation routing already
-- judged to another agent ("Ask instead" in Message info).
-- 1. jev_routing_jobs.candidates keeps routing's best agents for the message,
--    best first, so the sender sees who else it considered. NULL for jobs that
--    completed before this column or without an answer.
-- 2. message_reroutes records each such correction and tracks its late
--    delivery: the agent's read position is already past the message, so the
--    poll route hands it over again until the agent has it (settled_at).
-- Older servers ignore both.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
ALTER TABLE "jev_routing_jobs" ADD COLUMN IF NOT EXISTS "candidates" jsonb;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "message_reroutes" (
  "room_id" text NOT NULL,
  "message_number" integer NOT NULL,
  "agent_key" text NOT NULL,
  "agent_session_id" text NOT NULL,
  "requested_by_account_id" text NOT NULL,
  "replaced_agent_keys" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "delivered_at" timestamptz,
  "delivered_session_id" text,
  "delivery_attempts" integer NOT NULL DEFAULT 0,
  "settled_at" timestamptz,
  PRIMARY KEY ("room_id", "message_number", "agent_key"),
  FOREIGN KEY ("room_id", "message_number") REFERENCES "messages"("room_id", "number") ON DELETE CASCADE ON UPDATE CASCADE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "message_reroutes_unsettled_idx"
  ON "message_reroutes" ("room_id", "agent_key") WHERE "settled_at" IS NULL;
