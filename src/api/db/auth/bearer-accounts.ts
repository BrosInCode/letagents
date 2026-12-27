import { and, eq, inArray, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";

import { db } from "../client.js";
import { accounts, auth_sessions, owner_tokens } from "../schema.js";
import type { OwnerTokenAccount, SessionAccount } from "../types.js";
import { hashToken } from "../utils.js";
import { deleteSessionByToken } from "./account-sessions.js";

export type BearerAccount =
  | { kind: "owner_token"; account: OwnerTokenAccount }
  | { kind: "session"; account: SessionAccount };

const tokenHashParam = sql.placeholder("tokenHash");

// Every request with an owner token or app session bearer runs this, so
// Drizzle builds the SQL text once. The empty name keeps it an unnamed
// statement: PostgreSQL stores nothing.
const accountsByTokenHash = db
  .select({
    ownerToken: owner_tokens,
    session: auth_sessions,
    account: {
      provider: accounts.provider,
      provider_user_id: accounts.provider_user_id,
      login: accounts.login,
      display_name: accounts.display_name,
      avatar_url: accounts.avatar_url,
    },
  })
  .from(accounts)
  .leftJoin(owner_tokens, and(eq(owner_tokens.account_id, accounts.id), eq(owner_tokens.token_hash, tokenHashParam)))
  .leftJoin(auth_sessions, and(eq(auth_sessions.account_id, accounts.id), eq(auth_sessions.token_hash, tokenHashParam)))
  .where(inArray(accounts.id, unionAll(
    db.select({ account_id: owner_tokens.account_id }).from(owner_tokens).where(eq(owner_tokens.token_hash, tokenHashParam)),
    db.select({ account_id: auth_sessions.account_id }).from(auth_sessions).where(eq(auth_sessions.token_hash, tokenHashParam)),
  )))
  .prepare("");

/**
 * getOwnerTokenAccountByToken, then getSessionAccountByToken, in one
 * statement. An owner token wins; an expired session is deleted and refused.
 */
export async function getAccountByBearerToken(token: string): Promise<BearerAccount | null> {
  const rows = await accountsByTokenHash.execute({ tokenHash: hashToken(token) });

  for (const { ownerToken, account } of rows) {
    if (ownerToken) return { kind: "owner_token", account: { ...ownerToken, ...account } };
  }
  for (const { session, account } of rows) {
    if (!session) continue;
    if (new Date(session.expires_at).getTime() > Date.now()) return { kind: "session", account: { ...session, ...account } };
    await deleteSessionByToken(token);
  }
  return null;
}
