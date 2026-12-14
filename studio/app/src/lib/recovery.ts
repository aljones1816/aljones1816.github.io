/**
 * What to do with the journal entries found when a document is opened. Pure, so it is easy to test.
 *
 * Every tab has its own entry (lib/journal.ts), so several can exist for one document: earlier
 * page loads of this tab, other tabs that crashed or stepped down. Each is judged on its own base
 * version: an entry is only a plain "restore" if it was written on top of exactly the server's
 * current version; anything else (another tab saved in between) is a conflict.
 *
 *   none     no entry
 *   discard  the entry's text is what the server already has: clear it silently
 *   restore  the entry holds newer text written on top of the server's current version:
 *            offer Restore / Compare / Discard (applying it is a normal save, nothing is lost)
 *   conflict the entry was written on top of an OLDER (or unknown) version than the server's:
 *            someone saved since. Never auto-apply; offer Compare, and "keep mine" saves it on top
 *            of the server's version so the server's text stays in history.
 */
import type { JournalEntry } from "./journal.ts";

export type RecoveryDecision =
  | { kind: "none" }
  | { kind: "discard"; entry: JournalEntry }
  | { kind: "restore"; entry: JournalEntry }
  | { kind: "conflict"; entry: JournalEntry };

export interface ServerState {
  version: number;
  source: string;
  /** Save id that produced `version`, if the server reports it. */
  headSaveId?: string | null;
}

export function decideRecovery(entry: JournalEntry | undefined, server: ServerState): RecoveryDecision {
  if (!entry) return { kind: "none" };
  if (entry.source === server.source) return { kind: "discard", entry };
  let base = entry.baseVersion;
  // Our own save reached the server but its answer did not reach us: the server's version is ours.
  if (entry.pendingSaveId && server.headSaveId && entry.pendingSaveId === server.headSaveId) base = server.version;
  if (base === server.version) return { kind: "restore", entry: { ...entry, baseVersion: base } };
  return { kind: "conflict", entry };
}

export type Offer = Extract<RecoveryDecision, { kind: "restore" | "conflict" }>;

export interface RecoveryPlan {
  /** Entries whose text the server already has: clear them silently. */
  discard: JournalEntry[];
  /** The newest entry worth offering, if any (one at a time; the next is offered after this one). */
  offer: Offer | null;
  /** How many more entries are waiting after `offer`. */
  more: number;
}

/** Decide over every entry for a document, skipping this tab's own live entry. */
export function planRecovery(entries: JournalEntry[], server: ServerState, ownTabId?: string): RecoveryPlan {
  const discard: JournalEntry[] = [];
  const offers: Offer[] = [];
  for (const e of [...entries].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (ownTabId !== undefined && e.tabId === ownTabId) continue;
    const d = decideRecovery(e, server);
    if (d.kind === "discard") discard.push(d.entry);
    else if (d.kind === "restore" || d.kind === "conflict") offers.push(d);
  }
  return { discard, offer: offers[0] ?? null, more: Math.max(0, offers.length - 1) };
}
