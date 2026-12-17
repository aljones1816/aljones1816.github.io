/**
 * Nightly backup (cron in wrangler.jsonc): the full JSON export (every document, every revision,
 * redirects and the media records) written to the private R2 bucket as
 * backups/survey-studio-YYYY-MM-DD.json. Backups older than KEEP_DAYS are removed. Image bytes are
 * already in the same bucket. Restore and the other backups: studio/docs/BACKUP.md.
 */
import { exportAll } from "./store.ts";

export const BACKUP_PREFIX = "backups/";
export const KEEP_DAYS = 30;

export async function backup(db: D1Database, bucket: R2Bucket, now: number) {
  const data = await exportAll(db, true);
  const media = (await db.prepare("SELECT * FROM media ORDER BY id").all()).results;
  const day = new Date(now).toISOString().slice(0, 10);
  const key = `${BACKUP_PREFIX}survey-studio-${day}.json`;
  const body = JSON.stringify({ ...data, media, exportedAt: new Date(now).toISOString() });
  await bucket.put(key, body, { httpMetadata: { contentType: "application/json" }, customMetadata: { kind: "backup" } });
  // Prune: keep the last KEEP_DAYS days (by the date in the name, not the upload time).
  const cutoff = new Date(now - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  const removed: string[] = [];
  let cursor: string | undefined;
  do {
    const list = await bucket.list({ prefix: BACKUP_PREFIX, cursor });
    for (const o of list.objects) {
      const m = /survey-studio-(\d{4}-\d{2}-\d{2})\.json$/.exec(o.key);
      if (m && m[1] < cutoff) removed.push(o.key);
    }
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  if (removed.length) await bucket.delete(removed);
  return { key, bytes: body.length, documents: data.documents.length, removed };
}
