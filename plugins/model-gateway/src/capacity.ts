import type Database from "better-sqlite3";

type ModelHold = { provider: string; model: string; failures: number; retryAt: number };

/**
 * Provider+model capacity holds. No timers or health requests. With a
 * database, holds survive a plugin reload (`model_hold` table).
 */
export class CapacityCircuits {
  private readonly states = new Map<string, ModelHold>();

  constructor(private readonly db?: Database.Database, now = Date.now()) {
    if (db === undefined) return;
    // A day-old hold no longer says anything about the model.
    db.prepare("DELETE FROM model_hold WHERE retry_at < ?").run(now - 86_400_000);
    const rows = db
      .prepare("SELECT provider, model, failures, retry_at AS retryAt FROM model_hold")
      .all() as ModelHold[];
    for (const row of rows) this.states.set(JSON.stringify([row.provider, row.model]), row);
  }

  get(provider: string, model: string | null) {
    return model === null ? undefined : this.states.get(JSON.stringify([provider, model]));
  }

  fail(provider: string, model: string, now: number) {
    const key = JSON.stringify([provider, model]);
    const failures = Math.min(5, (this.states.get(key)?.failures ?? 0) + 1);
    // Add up to 10% jitter, while keeping the absolute five-minute cap.
    const delay = Math.min(300_000, 30_000 * 2 ** (failures - 1) * (1 + Math.random() * 0.1));
    const state = { provider, model, failures, retryAt: now + Math.round(delay) };
    if (!this.states.has(key) && this.states.size >= 1024) {
      const oldest = this.states.values().next().value!;
      this.states.delete(JSON.stringify([oldest.provider, oldest.model]));
      this.db?.prepare("DELETE FROM model_hold WHERE provider = ? AND model = ?").run(oldest.provider, oldest.model);
    }
    this.states.set(key, state);
    this.db
      ?.prepare(
        `INSERT INTO model_hold (provider, model, failures, retry_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(provider, model) DO UPDATE SET failures = excluded.failures, retry_at = excluded.retry_at`,
      )
      .run(provider, model, failures, state.retryAt);
    return state;
  }

  clear(provider: string, model: string | null) {
    if (model === null || !this.states.delete(JSON.stringify([provider, model]))) return;
    this.db?.prepare("DELETE FROM model_hold WHERE provider = ? AND model = ?").run(provider, model);
  }

  status() { return [...this.states.values()]; }
}
