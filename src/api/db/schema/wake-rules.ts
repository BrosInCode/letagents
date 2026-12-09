import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

import type { WakeRuleActor, WakeRuleArguments, WakeRuleDeliveryKind, WakeRuleEvent, WakeRuleStatus } from "../../../../shared/wake-rules.mjs";
import type { EncryptedCredentials } from "../../connectors/crypto.js";
import { rooms } from "./core.js";

/**
 * What an agent is waiting for. A rule is checked against durable room state
 * (task status, recorded GitHub events, the clock), so a missed live event
 * only delays a wake; it cannot lose one. `fire_count` fences each wake: the
 * wake message and the rule update commit together or not at all.
 */
export const agent_wake_rules = pgTable("agent_wake_rules", {
  id: text("id").primaryKey(),
  room_id: text("room_id")
    .notNull()
    .references(() => rooms.id, { onDelete: "cascade", onUpdate: "cascade" }),
  agent_key: text("agent_key").notNull(),
  agent_name: text("agent_name").notNull(),
  created_by_session_id: text("created_by_session_id"),
  event: text("event").$type<WakeRuleEvent>().notNull(),
  arguments: jsonb("arguments").$type<WakeRuleArguments>().notNull(),
  identity_key: text("identity_key").notNull(),
  note: text("note"),
  repeat: boolean("repeat").notNull().default(false),
  status: text("status").$type<WakeRuleStatus>().notNull().default("active"),
  /** Task rules: the task's board and the status seen when the rule was made or last fired. */
  baseline: jsonb("baseline").$type<{ room_id: string; status: string }>(),
  /** Only events after this moment can fire the rule. */
  cursor_at: timestamp("cursor_at", { mode: "string", withTimezone: true }).notNull(),
  /**
   * When the scheduler must look again: a timer, a settling CI run, or expiry.
   * Null only for a room.message rule without an expiry: messages, not the
   * scheduler, drive it.
   */
  next_check_at: timestamp("next_check_at", { mode: "string", withTimezone: true }),
  /** Null only for a room.message rule, which then lasts until it is cancelled. */
  expires_at: timestamp("expires_at", { mode: "string", withTimezone: true }),
  fire_count: integer("fire_count").notNull().default(0),
  last_fired_at: timestamp("last_fired_at", { mode: "string", withTimezone: true }),
  wake_message_number: integer("wake_message_number"),
  cancelled_by: jsonb("cancelled_by").$type<WakeRuleActor>(),
  /** Why a rule stopped before its expiry: its pull request closed or its task finished. */
  ended_reason: text("ended_reason"),
  ended_at: timestamp("ended_at", { mode: "string", withTimezone: true }),
  created_at: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
  updated_at: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  /** The account that owns the agent. Only it may see delivery details of, or cancel, a webhook rule. */
  owner_account_id: text("owner_account_id"),
  /** room.message only: how the rule reaches its agent. */
  delivery_kind: text("delivery_kind").$type<WakeRuleDeliveryKind>(),
  /**
   * room.message only: where it delivers (a webhook's URL and secret, or an
   * email address), sealed
   * with the connector key and bound to this rule and account. Never returned
   * by the API.
   */
  delivery_target: jsonb("delivery_target").$type<EncryptedCredentials>(),
  /** Webhook only: the receiver's sender key for `Authorization: Bearer`, sealed like the target. Never returned. */
  delivery_bearer: jsonb("delivery_bearer").$type<EncryptedCredentials>(),
  delivery_consecutive_failures: integer("delivery_consecutive_failures").notNull().default(0),
  /** Matches that arrived while an hourly budget was spent (they fold into the delivery that waits). */
  delivery_over_cap_count: integer("delivery_over_cap_count").notNull().default(0),
  delivery_delivered_count: integer("delivery_delivered_count").notNull().default(0),
  delivery_last_status: integer("delivery_last_status"),
  delivery_last_error: text("delivery_last_error"),
  delivery_last_attempt_at: timestamp("delivery_last_attempt_at", { mode: "string", withTimezone: true }),
  /** Whether the last attempt above was a person's test (set by the test route, cleared by every real delivery attempt). */
  delivery_last_attempt_was_test: boolean("delivery_last_attempt_was_test").notNull().default(false),
  paused_at: timestamp("paused_at", { mode: "string", withTimezone: true }),
  /**
   * Email rules: SHA-256 of the confirmation link's token while the address is
   * unconfirmed, and of the stop link's token. The tokens are HMACs under the
   * connector key, so the table alone cannot produce a working link.
   */
  confirm_token_hash: text("confirm_token_hash"),
  confirm_expires_at: timestamp("confirm_expires_at", { mode: "string", withTimezone: true }),
  confirmed_at: timestamp("confirmed_at", { mode: "string", withTimezone: true }),
  disable_token_hash: text("disable_token_hash"),
  /**
   * The credential that registered a delivery rule: `token` (SHA-256 of an
   * owner token or OAuth grant secret) or `agent_session` (a worker session
   * that authenticated with its bearer). Deliveries stop when it is revoked.
   */
  credential_kind: text("credential_kind").$type<"token" | "agent_session">(),
  credential_ref: text("credential_ref"),
  /** Keyed fingerprints of the target (URL without query, or address) and of its host, for budgets and stops. */
  delivery_target_fingerprint: text("delivery_target_fingerprint"),
  delivery_host_fingerprint: text("delivery_host_fingerprint"),
  /**
   * MCP Events subscriptions (`delivery_kind = 'mcp_event'`): the id the
   * client derives its renewals from (`sub_…`, from the credential, callback
   * URL, event name and canonical arguments), the event name, the canonical
   * subscription arguments as given, the cursor (room message number) the
   * subscription is delivered up to, and when it last replayed events for a
   * renewal (one replay an hour). `expires_at` is the `refreshBefore` returned.
   */
  mcp_subscription_id: text("mcp_subscription_id"),
  mcp_event_name: text("mcp_event_name"),
  mcp_arguments: jsonb("mcp_arguments").$type<Record<string, unknown>>(),
  mcp_cursor: text("mcp_cursor"),
  mcp_replayed_at: timestamp("mcp_replayed_at", { mode: "string", withTimezone: true }),
}, (table) => ({
  mcp_subscription_check: check("agent_wake_rules_mcp_subscription_check", sql`(${table.delivery_kind} = 'mcp_event') = (${table.mcp_subscription_id} IS NOT NULL AND ${table.mcp_event_name} IS NOT NULL AND ${table.mcp_arguments} IS NOT NULL)`),
  mcp_subscription_uq: uniqueIndex("agent_wake_rules_mcp_subscription_uq").on(table.credential_ref, table.mcp_subscription_id)
    .where(sql`${table.mcp_subscription_id} IS NOT NULL AND ${table.status} IN ('active', 'paused', 'pending_confirmation')`),
  event_check: check("agent_wake_rules_event_check", sql`${table.event} IN ('timer', 'task.status_changed', 'github.check_completed', 'github.review_submitted', 'github.pr_closed', 'room.message')`),
  status_check: check("agent_wake_rules_status_check", sql`${table.status} IN ('active', 'fired', 'expired', 'cancelled', 'retired', 'paused', 'pending_confirmation')`),
  confirm_token_uq: uniqueIndex("agent_wake_rules_confirm_token_uq").on(table.confirm_token_hash).where(sql`${table.confirm_token_hash} IS NOT NULL`),
  disable_token_uq: uniqueIndex("agent_wake_rules_disable_token_uq").on(table.disable_token_hash).where(sql`${table.disable_token_hash} IS NOT NULL`),
  pending_email_idx: index("agent_wake_rules_pending_email_idx").on(table.owner_account_id).where(sql`${table.status} = 'pending_confirmation'`),
  // A delivery rule keeps its sealed target while it can still deliver; once retired or expired it drops it. A local rule has none.
  delivery_check: check("agent_wake_rules_delivery_check", sql`((${table.event} = 'room.message') = (${table.delivery_kind} IS NOT NULL)) AND (${table.delivery_kind} IS NULL OR ${table.delivery_kind} = 'local' OR ${table.delivery_target} IS NOT NULL OR ${table.status} IN ('retired', 'expired'))`),
  delivery_bearer_check: check("agent_wake_rules_delivery_bearer_check", sql`${table.delivery_bearer} IS NULL OR ${table.delivery_kind} = 'webhook'`),
  delivery_kind_check: check("agent_wake_rules_delivery_kind_check", sql`${table.delivery_kind} IS NULL OR ${table.delivery_kind} IN ('webhook', 'email', 'mcp_event', 'local')`),
  expiry_check: check("agent_wake_rules_expiry_check", sql`${table.event} = 'room.message' OR (${table.expires_at} IS NOT NULL AND ${table.next_check_at} IS NOT NULL)`),
  held_identity_uq: uniqueIndex("agent_wake_rules_held_identity_uq")
    .on(table.room_id, table.agent_key, table.identity_key)
    .where(sql`${table.status} IN ('active', 'paused', 'pending_confirmation')`),
  held_next_check_idx: index("agent_wake_rules_held_next_check_idx").on(table.next_check_at)
    .where(sql`${table.status} IN ('active', 'paused', 'pending_confirmation')`),
  credential_idx: index("agent_wake_rules_credential_idx").on(table.credential_kind, table.credential_ref)
    .where(sql`${table.status} IN ('active', 'paused', 'pending_confirmation')`),
  owner_delivery_idx: index("agent_wake_rules_owner_delivery_idx").on(table.owner_account_id)
    .where(sql`${table.delivery_kind} IS NOT NULL AND ${table.status} IN ('active', 'paused', 'pending_confirmation')`),
  credential_kind_check: check("agent_wake_rules_credential_kind_check", sql`${table.credential_kind} IS NULL OR ${table.credential_kind} IN ('token', 'agent_session')`),
  active_room_idx: index("agent_wake_rules_active_room_idx").on(table.room_id, table.event).where(sql`${table.status} = 'active'`),
  next_check_idx: index("agent_wake_rules_next_check_idx").on(table.next_check_at).where(sql`${table.status} = 'active'`),
  recent_idx: index("agent_wake_rules_recent_idx").on(table.room_id, table.ended_at).where(sql`${table.status} <> 'active'`),
}));

/**
 * One outbound wake delivery (a webhook POST, an email or an MCP event), claimed and retried like a desktop push.
 * A webhook or email rule has at most one message delivery waiting to go out (`state =
 * 'queued'`), and an email rule at most one confirmation: matches that arrive
 * meanwhile fold into the message delivery and move it to the newest message.
 * An MCP event is never folded: each match is one row, inserted as `retry`
 * (waiting, `attempt_count = 0`) because `queued` is the one coalescing slot;
 * its message is read again when it is sent, so its row carries no text.
 * Terminal rows keep no message text.
 */
export const wake_webhook_deliveries = pgTable("wake_webhook_deliveries", {
  id: text("id").primaryKey(),
  rule_id: text("rule_id").notNull().references(() => agent_wake_rules.id, { onDelete: "cascade" }),
  room_id: text("room_id")
    .notNull()
    .references(() => rooms.id, { onDelete: "cascade", onUpdate: "cascade" }),
  /** How it goes out: the rule's delivery kind. */
  kind: text("kind").$type<WakeRuleDeliveryKind>().notNull().default("webhook"),
  /** `confirm`: an email rule's confirmation; `test`: a person's test of a webhook rule. Neither carries a message. */
  purpose: text("purpose").$type<"message" | "confirm" | "test">().notNull().default("message"),
  message_number: integer("message_number"),
  /** Local rows: the oldest match folded into this row (`message_number` is the newest). */
  first_message_number: integer("first_message_number"),
  sender: text("sender").notNull(),
  text_preview: text("text_preview").notNull(),
  /** Matches folded into this delivery. */
  match_count: integer("match_count").notNull().default(1),
  state: text("state").$type<"queued" | "retry" | "processing" | "delivered" | "dead">().notNull().default("queued"),
  attempt_count: integer("attempt_count").notNull().default(0),
  /** When the delivery was first due: the end of the rule's coalescing window. */
  scheduled_at: timestamp("scheduled_at", { mode: "string", withTimezone: true }).notNull(),
  next_attempt_at: timestamp("next_attempt_at", { mode: "string", withTimezone: true }).notNull(),
  claimed_at: timestamp("claimed_at", { mode: "string", withTimezone: true }),
  claimed_by: text("claimed_by"),
  last_status: integer("last_status"),
  last_error: text("last_error"),
  delivered_at: timestamp("delivered_at", { mode: "string", withTimezone: true }),
  created_at: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
  updated_at: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  /** The rule's account and target host, for the per-account host budget and fair claiming. */
  owner_account_id: text("owner_account_id"),
  host_fingerprint: text("host_fingerprint"),
  /** Waits for an hourly budget to have room again; matches meanwhile fold into it. */
  held_by_cap: boolean("held_by_cap").notNull().default(false),
}, (table) => ({
  state_check: check("wake_webhook_deliveries_state_check", sql`${table.state} IN ('queued', 'retry', 'processing', 'delivered', 'dead')`),
  kind_check: check("wake_webhook_deliveries_kind_check", sql`${table.kind} IN ('webhook', 'email', 'mcp_event', 'local')`),
  purpose_check: check("wake_webhook_deliveries_purpose_check", sql`(${table.purpose} = 'message' AND ${table.message_number} IS NOT NULL) OR (${table.purpose} = 'confirm' AND ${table.kind} = 'email') OR (${table.purpose} = 'test' AND ${table.kind} = 'webhook')`),
  pending_uq: uniqueIndex("wake_webhook_deliveries_pending_uq").on(table.rule_id, table.purpose).where(sql`${table.state} = 'queued'`),
  ready_idx: index("wake_webhook_deliveries_ready_idx").on(table.next_attempt_at).where(sql`${table.state} IN ('queued', 'retry')`),
  rule_idx: index("wake_webhook_deliveries_rule_idx").on(table.rule_id, table.scheduled_at),
  room_account_idx: index("wake_webhook_deliveries_room_account_idx").on(table.room_id, table.owner_account_id, table.scheduled_at)
    .where(sql`${table.purpose} = 'message'`),
  host_idx: index("wake_webhook_deliveries_host_idx").on(table.owner_account_id, table.host_fingerprint, table.scheduled_at)
    .where(sql`${table.purpose} = 'message'`),
  in_flight_idx: index("wake_webhook_deliveries_in_flight_idx").on(table.owner_account_id).where(sql`${table.state} = 'processing'`),
}));

/** Each confirmation email, by the keyed fingerprint of its address: bounded per address and per account per day. */
export const wake_email_confirmations = pgTable("wake_email_confirmations", {
  id: text("id").primaryKey(),
  address_fingerprint: text("address_fingerprint").notNull(),
  owner_account_id: text("owner_account_id").notNull(),
  rule_id: text("rule_id"),
  created_at: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
}, (table) => ({
  address_idx: index("wake_email_confirmations_address_idx").on(table.address_fingerprint, table.created_at),
  account_idx: index("wake_email_confirmations_account_idx").on(table.owner_account_id, table.created_at),
}));

/**
 * Addresses that pressed Stop: no confirmation goes to them until they ask for
 * one from a stop link. The row goes with the rule that set it (deleted only
 * with its room), or the address would stay stopped with no link to lift it.
 */
export const wake_email_suppressions = pgTable("wake_email_suppressions", {
  address_fingerprint: text("address_fingerprint").primaryKey(),
  rule_id: text("rule_id").references(() => agent_wake_rules.id, { onDelete: "cascade" }),
  created_at: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
});
