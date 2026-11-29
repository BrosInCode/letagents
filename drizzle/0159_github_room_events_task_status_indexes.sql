-- Additive for old servers: they never name these indexes.
-- `getTasksGitHubArtifactStatus` looks up a card's GitHub events by
-- `linked_task_id` and by `github_object_url` (from `tasks.pr_url` and
-- `tasks.workflow_artifacts`), newest first, leaving tracker sync events out.
-- Both partial indexes cover `(event_order_at DESC, id)` so each lookup is an
-- index-only scan capped at 500 entries and only the winning 500 events touch
-- the table heap.
-- Locks: Drizzle runs pending migrations in one transaction, so the builds are
-- not CONCURRENTLY. CREATE INDEX blocks writes to `github_room_events` while
-- building (reads stay unblocked). On a 128,800-row / 201 MB table (PostgreSQL
-- 16), both indexes built in ~208 ms total (~29 ms + ~179 ms). If the lock is
-- not free within lock_timeout (3 s), the migration rolls back and the deploy
-- stops with the old version still serving.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "github_room_events_room_linked_task_order_idx" ON "github_room_events" USING btree ("room_id", "linked_task_id", "event_order_at" DESC, "id") WHERE "linked_task_id" IS NOT NULL AND "event_type" <> 'tracker_ticket';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "github_room_events_room_object_url_order_idx" ON "github_room_events" USING btree ("room_id", "github_object_url", "event_order_at" DESC, "id") WHERE "github_object_url" IS NOT NULL AND "event_type" <> 'tracker_ticket';
