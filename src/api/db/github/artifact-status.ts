import { sql } from "drizzle-orm";

import { TRACKER_SYNC_EVENT_TYPE } from "../../../../shared/ticket-connectors.mjs";

import { PARTICIPANT_PULL_REQUEST_ACTION_LIST } from "../../github/room-events/pull-request.js";
import { db } from "../client.js";
import type { GitHubRoomEventMetadata } from "../schema.js";
import type { GitHubRoomEvent, TaskGitHubArtifactStatus } from "../types.js";

const SUCCESSFUL_CHECK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);
const FAILED_CHECK_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
]);
const DECISIVE_REVIEW_STATES = new Set(["approved", "changes_requested", "dismissed"]);
const MAX_TASK_ARTIFACT_EVENTS = 500;
const SEED_TASK_COUNT = 20;
// Literal predicate so PostgreSQL always matches the partial indexes
// `github_room_events_room_linked_task_order_idx`,
// `github_room_events_room_object_url_order_idx`, and
// `github_room_events_room_null_url_order_idx`.
if (TRACKER_SYNC_EVENT_TYPE !== "tracker_ticket") {
  throw new Error(`Unexpected TRACKER_SYNC_EVENT_TYPE: ${TRACKER_SYNC_EVENT_TYPE}`);
}
const TRACKER_EVENT_LITERAL = sql.raw(`'${TRACKER_SYNC_EVENT_TYPE}'`);

type ArtifactStatusEvent = Pick<
  GitHubRoomEvent,
  | "event_type"
  | "action"
  | "state"
  | "title"
  | "github_object_url"
  | "github_object_id"
  | "actor_login"
  | "metadata"
>;

type ArtifactStatusEventRow = ArtifactStatusEvent & {
  id: string;
  task_id: string;
};

/**
 * The newest 500 GitHub events of the room's cards, folded into each card's
 * PR, check and review status. `taskNumbers` narrows the read to those cards
 * (My work asks only for the cards on its page).
 */
export async function getTasksGitHubArtifactStatus(
  roomId: string,
  taskNumbers?: readonly number[],
): Promise<Map<string, TaskGitHubArtifactStatus>> {
  const uniqueTaskNumbers = taskNumbers ? [...new Set(taskNumbers)] : null;
  if (uniqueTaskNumbers && !uniqueTaskNumbers.length) return new Map();

  // Read listed cards (or all room cards when no list is given). Partition into
  // the 20 most recently updated seed cards and any remaining cards:
  // - If the 20 seed cards already produce 500 matching (event, task) pairs,
  //   their 500th timestamp becomes a lower-bound cutoff pushed into the index
  //   scans for all remaining cards so old cards stop after 0 rows.
  // - Each URL / null-URL group of K cards caps its inner index scan at
  //   ceil(500 / K) events, bounding fanout to at most 500 + K - 1 pairs.
  // - Only the winning <= 500 pairs fetch event columns from the table heap.
  const selectedTasksSql = uniqueTaskNumbers
    ? sql`
      SELECT
        t.number,
        t.pr_url,
        t.workflow_artifacts,
        row_number() OVER (ORDER BY t.updated_at DESC, t.number DESC) AS rn
      FROM tasks t
      WHERE t.room_id = ${roomId}
        AND t.number = ANY(${sql.param(uniqueTaskNumbers)}::int[])
    `
    : sql`
      SELECT
        t.number,
        t.pr_url,
        t.workflow_artifacts,
        row_number() OVER (ORDER BY t.updated_at DESC, t.number DESC) AS rn
      FROM tasks t
      WHERE t.room_id = ${roomId}
    `;

  const queryResult = await db.execute<ArtifactStatusEventRow>(sql`
    WITH selected_tasks AS MATERIALIZED (
      ${selectedTasksSql}
    ),
    seed_tasks AS MATERIALIZED (
      SELECT number, pr_url, workflow_artifacts
      FROM selected_tasks
      WHERE rn <= ${SEED_TASK_COUNT}
    ),
    rest_tasks AS MATERIALIZED (
      SELECT number, pr_url, workflow_artifacts
      FROM selected_tasks
      WHERE rn > ${SEED_TASK_COUNT}
    ),
    seed_by_linked AS (
      SELECT e.id AS event_id, t.number AS task_number, e.event_order_at
      FROM seed_tasks t
      CROSS JOIN LATERAL (
        SELECT e.id, e.event_order_at
        FROM github_room_events e
        WHERE e.room_id = ${roomId}
          AND e.linked_task_id = 'task_' || t.number
          AND e.event_type <> ${TRACKER_EVENT_LITERAL}
        ORDER BY e.event_order_at DESC, e.id ASC
        LIMIT ${MAX_TASK_ARTIFACT_EVENTS}
      ) e
    ),
    seed_url_groups AS MATERIALIZED (
      SELECT url, array_agg(task_number ORDER BY task_number) AS task_numbers
      FROM (
        SELECT DISTINCT task_number, url
        FROM (
          SELECT t.number AS task_number, t.pr_url AS url
          FROM seed_tasks t
          WHERE t.pr_url IS NOT NULL
          UNION ALL
          SELECT t.number AS task_number, elem ->> 'url' AS url
          FROM seed_tasks t
          CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(t.workflow_artifacts) = 'array' THEN t.workflow_artifacts ELSE '[]'::jsonb END
          ) AS elem
          WHERE jsonb_typeof(elem) = 'object'
            AND jsonb_typeof(elem -> 'url') = 'string'
        ) raw_urls
      ) dedup_urls
      GROUP BY url
    ),
    seed_by_url AS (
      SELECT e.id AS event_id, tn AS task_number, e.event_order_at
      FROM seed_url_groups ug
      CROSS JOIN LATERAL (
        SELECT e.id, e.event_order_at
        FROM github_room_events e
        WHERE e.room_id = ${roomId}
          AND e.github_object_url = ug.url
          AND e.event_type <> ${TRACKER_EVENT_LITERAL}
        ORDER BY e.event_order_at DESC, e.id ASC
        LIMIT ((${MAX_TASK_ARTIFACT_EVENTS} + cardinality(ug.task_numbers) - 1) / cardinality(ug.task_numbers))
      ) e
      CROSS JOIN LATERAL unnest(ug.task_numbers) AS tn
    ),
    seed_null_group AS MATERIALIZED (
      SELECT array_agg(t.number ORDER BY t.number) AS task_numbers
      FROM seed_tasks t
      WHERE t.workflow_artifacts @> '[{"url": null}]'::jsonb
      HAVING count(*) > 0
    ),
    seed_by_null_url AS (
      SELECT e.id AS event_id, tn AS task_number, e.event_order_at
      FROM seed_null_group ng
      CROSS JOIN LATERAL (
        SELECT e.id, e.event_order_at
        FROM github_room_events e
        WHERE e.room_id = ${roomId}
          AND e.github_object_url IS NULL
          AND e.event_type <> ${TRACKER_EVENT_LITERAL}
        ORDER BY e.event_order_at DESC, e.id ASC
        LIMIT ((${MAX_TASK_ARTIFACT_EVENTS} + cardinality(ng.task_numbers) - 1) / cardinality(ng.task_numbers))
      ) e
      CROSS JOIN LATERAL unnest(ng.task_numbers) AS tn
    ),
    seed_matches AS MATERIALIZED (
      SELECT event_id, task_number, event_order_at
      FROM (
        SELECT event_id, task_number, event_order_at FROM seed_by_linked
        UNION
        SELECT event_id, task_number, event_order_at FROM seed_by_url
        UNION
        SELECT event_id, task_number, event_order_at FROM seed_by_null_url
      ) seed_combined
      ORDER BY event_order_at DESC, event_id ASC, task_number ASC
      LIMIT ${MAX_TASK_ARTIFACT_EVENTS}
    ),
    seed_cutoff AS MATERIALIZED (
      SELECT COALESCE(
        (
          SELECT event_order_at
          FROM seed_matches
          ORDER BY event_order_at DESC, event_id ASC, task_number ASC
          OFFSET ${MAX_TASK_ARTIFACT_EVENTS - 1}
          LIMIT 1
        ),
        '-infinity'::timestamptz
      ) AS min_order_at
    ),
    rest_by_linked AS (
      SELECT e.id AS event_id, t.number AS task_number, e.event_order_at
      FROM rest_tasks t
      CROSS JOIN seed_cutoff c
      CROSS JOIN LATERAL (
        SELECT e.id, e.event_order_at
        FROM github_room_events e
        WHERE e.room_id = ${roomId}
          AND e.linked_task_id = 'task_' || t.number
          AND e.event_type <> ${TRACKER_EVENT_LITERAL}
          AND e.event_order_at >= c.min_order_at
        ORDER BY e.event_order_at DESC, e.id ASC
        LIMIT ${MAX_TASK_ARTIFACT_EVENTS}
      ) e
    ),
    rest_url_groups AS MATERIALIZED (
      SELECT url, array_agg(task_number ORDER BY task_number) AS task_numbers
      FROM (
        SELECT DISTINCT task_number, url
        FROM (
          SELECT t.number AS task_number, t.pr_url AS url
          FROM rest_tasks t
          WHERE t.pr_url IS NOT NULL
          UNION ALL
          SELECT t.number AS task_number, elem ->> 'url' AS url
          FROM rest_tasks t
          CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(t.workflow_artifacts) = 'array' THEN t.workflow_artifacts ELSE '[]'::jsonb END
          ) AS elem
          WHERE jsonb_typeof(elem) = 'object'
            AND jsonb_typeof(elem -> 'url') = 'string'
        ) raw_urls
      ) dedup_urls
      GROUP BY url
    ),
    rest_by_url AS (
      SELECT e.id AS event_id, tn AS task_number, e.event_order_at
      FROM rest_url_groups ug
      CROSS JOIN seed_cutoff c
      CROSS JOIN LATERAL (
        SELECT e.id, e.event_order_at
        FROM github_room_events e
        WHERE e.room_id = ${roomId}
          AND e.github_object_url = ug.url
          AND e.event_type <> ${TRACKER_EVENT_LITERAL}
          AND e.event_order_at >= c.min_order_at
        ORDER BY e.event_order_at DESC, e.id ASC
        LIMIT ((${MAX_TASK_ARTIFACT_EVENTS} + cardinality(ug.task_numbers) - 1) / cardinality(ug.task_numbers))
      ) e
      CROSS JOIN LATERAL unnest(ug.task_numbers) AS tn
    ),
    rest_null_group AS MATERIALIZED (
      SELECT array_agg(t.number ORDER BY t.number) AS task_numbers
      FROM rest_tasks t
      WHERE t.workflow_artifacts @> '[{"url": null}]'::jsonb
      HAVING count(*) > 0
    ),
    rest_by_null_url AS (
      SELECT e.id AS event_id, tn AS task_number, e.event_order_at
      FROM rest_null_group ng
      CROSS JOIN seed_cutoff c
      CROSS JOIN LATERAL (
        SELECT e.id, e.event_order_at
        FROM github_room_events e
        WHERE e.room_id = ${roomId}
          AND e.github_object_url IS NULL
          AND e.event_type <> ${TRACKER_EVENT_LITERAL}
          AND e.event_order_at >= c.min_order_at
        ORDER BY e.event_order_at DESC, e.id ASC
        LIMIT ((${MAX_TASK_ARTIFACT_EVENTS} + cardinality(ng.task_numbers) - 1) / cardinality(ng.task_numbers))
      ) e
      CROSS JOIN LATERAL unnest(ng.task_numbers) AS tn
    ),
    rest_matches AS (
      SELECT event_id, task_number, event_order_at FROM rest_by_linked
      UNION
      SELECT event_id, task_number, event_order_at FROM rest_by_url
      UNION
      SELECT event_id, task_number, event_order_at FROM rest_by_null_url
    ),
    top_matches AS MATERIALIZED (
      SELECT event_id, task_number, event_order_at
      FROM (
        SELECT event_id, task_number, event_order_at FROM seed_matches
        UNION ALL
        SELECT event_id, task_number, event_order_at FROM rest_matches
      ) combined
      ORDER BY event_order_at DESC, event_id ASC, task_number ASC
      LIMIT ${MAX_TASK_ARTIFACT_EVENTS}
    )
    SELECT
      ev.id,
      ev.event_type,
      ev.action,
      ev.state,
      ev.title,
      ev.github_object_url,
      ev.github_object_id,
      ev.actor_login,
      ev.metadata,
      'task_' || m.task_number AS task_id
    FROM top_matches m
    CROSS JOIN LATERAL (
      SELECT
        e.id,
        e.event_type,
        e.action,
        e.state,
        e.title,
        e.github_object_url,
        e.github_object_id,
        e.actor_login,
        e.metadata
      FROM github_room_events e
      WHERE e.id = m.event_id
      OFFSET 0
    ) ev
    ORDER BY m.event_order_at DESC, m.event_id ASC, m.task_number ASC
  `);

  const statusMap = new Map<string, TaskGitHubArtifactStatus>();
  for (const row of queryResult.rows) {
    applyGitHubRoomEvent(statusMap, row.task_id, row);
  }

  summarizeStatuses(statusMap);
  return statusMap;
}

function applyGitHubRoomEvent(
  statusMap: Map<string, TaskGitHubArtifactStatus>,
  taskId: string,
  event: ArtifactStatusEvent
): void {
  const status = getOrCreateStatus(statusMap, taskId);

  // Reviewer and assignee rows carry the PR state but not a PR action, so they never set the status.
  const isParticipantAction = (PARTICIPANT_PULL_REQUEST_ACTION_LIST as readonly string[]).includes(event.action);
  if (event.event_type === "pull_request" && !isParticipantAction && status.pr_state === null) {
    applyPullRequestEvent(status, event);
  }

  if (event.event_type === "check_run") {
    applyCheckRunEvent(status, event);
  }

  if (event.event_type === "pull_request_review") {
    applyReviewEvent(status, event);
  }
}

function getOrCreateStatus(
  statusMap: Map<string, TaskGitHubArtifactStatus>,
  taskId: string
): TaskGitHubArtifactStatus {
  const existing = statusMap.get(taskId);
  if (existing) {
    return existing;
  }

  const status: TaskGitHubArtifactStatus = {
    task_id: taskId,
    pr_state: null,
    pr_title: null,
    pr_url: null,
    pr_number: null,
    pr_author: null,
    pr_actor: null,
    pr_draft: null,
    pr_merged: null,
    checks: [],
    reviews: [],
    check_summary: { total: 0, success: 0, failure: 0, pending: 0 },
    review_summary: { total: 0, approved: 0, changes_requested: 0 },
  };

  statusMap.set(taskId, status);
  return status;
}

function applyPullRequestEvent(
  status: TaskGitHubArtifactStatus,
  event: ArtifactStatusEvent
): void {
  const metadata = metadataRecord(event.metadata);
  status.pr_state = event.state;
  status.pr_title = event.title;
  status.pr_url = event.github_object_url;
  status.pr_number = event.github_object_id;
  status.pr_author = metadataString(metadata, "author_login");
  status.pr_actor = event.actor_login;
  status.pr_draft = metadataBoolean(metadata, "draft");
  status.pr_merged = metadataBoolean(metadata, "merged");
}

function applyCheckRunEvent(
  status: TaskGitHubArtifactStatus,
  event: ArtifactStatusEvent
): void {
  const checkName = event.title ?? event.github_object_id ?? "unknown";
  if (status.checks.some((check) => check.name === checkName)) {
    return;
  }

  const metadata = metadataRecord(event.metadata);
  status.checks.push({
    name: checkName,
    conclusion: metadataString(metadata, "conclusion") ?? event.state,
    state: metadataString(metadata, "status") ?? event.action,
    actor: event.actor_login,
  });
}

function applyReviewEvent(
  status: TaskGitHubArtifactStatus,
  event: ArtifactStatusEvent
): void {
  const metadata = metadataRecord(event.metadata);
  status.pr_title ??= event.title;
  status.pr_number ??= event.github_object_id;
  status.pr_url ??= reviewUrlToPullRequestUrl(event.github_object_url);
  status.pr_author ??= metadataString(metadata, "pull_request_author_login");

  const actor = event.actor_login;
  const incomingState = event.state ?? event.action;
  const existingReview = status.reviews.find((review) => review.actor === actor);
  if (!existingReview) {
    status.reviews.push({
      actor,
      state: incomingState,
    });
    return;
  }

  if (
    !isDecisiveReviewState(existingReview.state)
    && isDecisiveReviewState(incomingState)
  ) {
    existingReview.state = incomingState;
  }
}

function summarizeStatuses(statusMap: Map<string, TaskGitHubArtifactStatus>): void {
  for (const status of statusMap.values()) {
    status.check_summary.total = status.checks.length;
    for (const check of status.checks) {
      const conclusion = check.conclusion?.toLowerCase();
      if (conclusion && SUCCESSFUL_CHECK_CONCLUSIONS.has(conclusion)) {
        status.check_summary.success++;
      } else if (conclusion && FAILED_CHECK_CONCLUSIONS.has(conclusion)) {
        status.check_summary.failure++;
      } else {
        status.check_summary.pending++;
      }
    }

    status.review_summary.total = status.reviews.length;
    for (const review of status.reviews) {
      const state = review.state?.toLowerCase();
      if (state === "approved") {
        status.review_summary.approved++;
      } else if (state === "changes_requested") {
        status.review_summary.changes_requested++;
      }
    }
  }
}

function metadataRecord(value: GitHubRoomEventMetadata | null): Record<string, unknown> {
  return value && typeof value === "object" ? value : {};
}

function metadataString(value: Record<string, unknown>, key: string): string | null {
  const raw = value[key];
  return typeof raw === "string" && raw.trim() ? raw : null;
}

function metadataBoolean(value: Record<string, unknown>, key: string): boolean | null {
  const raw = value[key];
  return typeof raw === "boolean" ? raw : null;
}

function normalizedReviewState(value: string | null): string | null {
  const normalized = value?.trim().toLowerCase();
  return normalized || null;
}

function isDecisiveReviewState(value: string | null): boolean {
  const state = normalizedReviewState(value);
  return state ? DECISIVE_REVIEW_STATES.has(state) : false;
}

function reviewUrlToPullRequestUrl(value: string | null): string | null {
  if (!value) {
    return null;
  }

  const marker = "#pullrequestreview-";
  return value.includes(marker) ? value.slice(0, value.indexOf(marker)) : value;
}
