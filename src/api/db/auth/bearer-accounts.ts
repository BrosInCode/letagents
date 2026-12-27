import { eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { db } from "../client.js";
import { accounts, auth_sessions, owner_tokens } from "../schema.js";
import type { OwnerTokenAccount, SessionAccount } from "../types.js";
import { hashToken } from "../utils.js";
import { deleteSessionByToken } from "./account-sessions.js";

export type BearerAccount =
  | { kind: "owner_token"; account: OwnerTokenAccount }
  | { kind: "session"; account: SessionAccount };

const ownerAccounts = alias(accounts, "owner_accounts");
const sessionAccounts = alias(accounts, "session_accounts");
// One row with the wanted hash, so each token table is joined by its unique
// token_hash only. A join by account_id would let PostgreSQL read every token
// of an account that has thousands.
const wanted = db
  .select({ wanted_hash: sql<string>`${sql.placeholder("tokenHash")}::text`.as("wanted_hash") })
  .from(sql`(SELECT 1) AS one`)
  .as("wanted");

// Every request with an owner token or app session bearer runs this, so
// Drizzle builds the SQL text once. The empty name keeps it an unnamed
// statement: PostgreSQL stores nothing.
const accountsByTokenHash = db
  .select({
    ownerToken: owner_tokens,
    ownerAccount: ownerAccounts,
    session: auth_sessions,
    sessionAccount: sessionAccounts,
  })
  .from(wanted)
  .leftJoin(owner_tokens, eq(owner_tokens.token_hash, wanted.wanted_hash))
  .leftJoin(ownerAccounts, eq(ownerAccounts.id, owner_tokens.account_id))
  .leftJoin(auth_sessions, eq(auth_sessions.token_hash, wanted.wanted_hash))
  .leftJoin(sessionAccounts, eq(sessionAccounts.id, auth_sessions.account_id))
  .prepare("");

const profile = ({ provider, provider_user_id, login, display_name, avatar_url }: typeof accounts.$inferSelect) =>
  ({ provider, provider_user_id, login, display_name, avatar_url });

/**
 * getOwnerTokenAccountByToken, then getSessionAccountByToken, in one
 * statement. An owner token wins; an expired session is deleted and refused.
 */
export async function getAccountByBearerToken(token: string): Promise<BearerAccount | null> {
  const [row] = await accountsByTokenHash.execute({ tokenHash: hashToken(token) });
  if (row?.ownerToken && row.ownerAccount) {
    return { kind: "owner_token", account: { ...row.ownerToken, ...profile(row.ownerAccount) } };
  }
  if (!row?.session || !row.sessionAccount) return null;
  if (new Date(row.session.expires_at).getTime() <= Date.now()) {
    await deleteSessionByToken(token);
    return null;
  }
  return { kind: "session", account: { ...row.session, ...profile(row.sessionAccount) } };
}
