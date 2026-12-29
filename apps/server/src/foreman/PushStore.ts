import type { DatabaseSync } from "node:sqlite";

/** One browser the owner turned notifications on in. */
export interface PushSubscriber {
  readonly id: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

export interface PushSent {
  readonly itemId: string;
  readonly subscriptionId: string;
  /** 0 when it was already waiting as this browser signed up, so nothing was sent. */
  readonly sentAt: number;
  readonly closedAt: number | null;
}

type Row = Record<string, unknown>;

/** Who gets notifications, and which question each of them was told about. Shares the goals' file. */
export class PushStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  static create(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id TEXT PRIMARY KEY, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL,
        auth TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_sent (
        item_id TEXT NOT NULL,
        subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
        sent_at INTEGER NOT NULL, closed_at INTEGER, PRIMARY KEY (item_id, subscription_id)
      );
    `);
  }

  list(): readonly PushSubscriber[] {
    return (
      this.db.prepare("SELECT * FROM push_subscriptions ORDER BY created_at").all() as Row[]
    ).map((r) => ({
      id: String(r.id),
      endpoint: String(r.endpoint),
      p256dh: String(r.p256dh),
      auth: String(r.auth),
    }));
  }

  /** `known` already waits, and the owner sees it on the board they sign up from. */
  add(subscriber: PushSubscriber, known: readonly string[], now: number): void {
    this.db
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
      )
      .run(subscriber.id, subscriber.endpoint, subscriber.p256dh, subscriber.auth, now);
    const mark = this.db.prepare(
      "INSERT OR IGNORE INTO push_sent (item_id, subscription_id, sent_at) VALUES (?, ?, 0)",
    );
    for (const itemId of known) mark.run(itemId, subscriber.id);
  }

  remove(id: string): void {
    this.db.prepare("DELETE FROM push_subscriptions WHERE id = ?").run(id);
  }

  /** Drops what was settled before then, so the list stays short. */
  forget(before: number): void {
    this.db.prepare("DELETE FROM push_sent WHERE closed_at < ?").run(before);
  }

  sent(): readonly PushSent[] {
    return (this.db.prepare("SELECT * FROM push_sent").all() as Row[]).map((r) => ({
      itemId: String(r.item_id),
      subscriptionId: String(r.subscription_id),
      sentAt: Number(r.sent_at),
      closedAt: r.closed_at === null ? null : Number(r.closed_at),
    }));
  }

  markSent(itemId: string, subscriptionId: string, now: number): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO push_sent (item_id, subscription_id, sent_at)
         SELECT ?, id, ? FROM push_subscriptions WHERE id = ?`,
      )
      .run(itemId, now, subscriptionId);
  }

  markClosed(itemId: string, subscriptionId: string, now: number): void {
    this.db
      .prepare("UPDATE push_sent SET closed_at = ? WHERE item_id = ? AND subscription_id = ?")
      .run(now, itemId, subscriptionId);
  }
}
