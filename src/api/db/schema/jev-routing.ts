import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import type { DeferredJevRoutingPlan } from "../messages/jev-routing-hint.js";
import { messages } from "./messages.js";

export const jev_routing_jobs = pgTable("jev_routing_jobs", {
  room_id: text("room_id").notNull(),
  message_number: integer("message_number").notNull(),
  plan: jsonb("plan").$type<DeferredJevRoutingPlan>().notNull(),
  state: text("state").notNull().default("pending"),
  claim_token: text("claim_token"),
  available_at: timestamp("available_at", { mode: "string", withTimezone: true }).notNull().defaultNow(),
  expires_at: timestamp("expires_at", { mode: "string", withTimezone: true }).notNull().default(sql`now() + interval '8 seconds'`),
  attempts: integer("attempts").notNull().default(0),
  /**
   * Routing's best agents for the message, best first, the ones it woke
   * included. Written when an active job completes with an answer; NULL when
   * routing gave no answer (or the job predates this column).
   */
  candidates: jsonb("candidates").$type<string[]>(),
}, (table) => ({
  pk: primaryKey({ columns: [table.room_id, table.message_number] }),
  message_fk: foreignKey({ columns: [table.room_id, table.message_number], foreignColumns: [messages.room_id, messages.number] }).onDelete("cascade").onUpdate("cascade"),
  state_check: check("jev_routing_jobs_state_check", sql`${table.state} IN ('pending', 'processing', 'completed')`),
  frontier_idx: index("jev_routing_jobs_frontier_idx").on(table.room_id, table.message_number).where(sql`${table.state} <> 'completed' AND ${table.plan}->>'mode' = 'active'`),
  pending_idx: index("jev_routing_jobs_pending_idx").on(table.available_at).where(sql`${table.state} <> 'completed'`),
}));

/**
 * A sender gave an already-routed message to another agent. One row per
 * message and agent: the record of the correction (what routing chose, whom
 * the person asked instead) and the state of its late delivery.
 *
 * The agent's read position is already past the message, so no forward read
 * returns it and the reader's cursor cannot confirm it. The poll route hands
 * it over (`delivered_at`, `delivered_session_id`, `delivery_attempts`) and
 * does so again, a few times, until the row is settled: the worker reported
 * that it has the message, the agent's receipt left `queued`, or the attempts
 * ran out. `agent_session_id` is the session that stood for the agent when the
 * person asked; a later session of the same agent takes the message as it
 * would take the receipt.
 */
export const message_reroutes = pgTable("message_reroutes", {
  room_id: text("room_id").notNull(),
  message_number: integer("message_number").notNull(),
  agent_key: text("agent_key").notNull(),
  agent_session_id: text("agent_session_id").notNull(),
  requested_by_account_id: text("requested_by_account_id").notNull(),
  replaced_agent_keys: jsonb("replaced_agent_keys").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  created_at: timestamp("created_at", { mode: "string", withTimezone: true }).notNull().defaultNow(),
  delivered_at: timestamp("delivered_at", { mode: "string", withTimezone: true }),
  delivered_session_id: text("delivered_session_id"),
  delivery_attempts: integer("delivery_attempts").notNull().default(0),
  settled_at: timestamp("settled_at", { mode: "string", withTimezone: true }),
}, (table) => ({
  pk: primaryKey({ columns: [table.room_id, table.message_number, table.agent_key] }),
  message_fk: foreignKey({ columns: [table.room_id, table.message_number], foreignColumns: [messages.room_id, messages.number] }).onDelete("cascade").onUpdate("cascade"),
  unsettled_idx: index("message_reroutes_unsettled_idx").on(table.room_id, table.agent_key).where(sql`${table.settled_at} IS NULL`),
}));
