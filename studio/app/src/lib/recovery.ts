/**
 * What to do with a journal entry found when a document is opened. Pure, so it is easy to test.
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
