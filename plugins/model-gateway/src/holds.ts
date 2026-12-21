import type { CapacityCircuits } from "./capacity.js";
import type { AccountQuota } from "./contracts.js";
import type { QuotaStore, ThreadRouteStore } from "./upstreams/store.js";

/**
 * Every Gateway hold in one place. All three are saved, so they survive a
 * plugin reload:
 * - operator hold: `bb gateway hold` (`account_hold` table);
 * - account hold: credit bench, retry-after, edge page (`account_quota.held_until`);
 * - model hold: provider+model capacity (`model_hold` table).
 * Each read returns a time in ms; 0 means no hold.
 */
export class Holds {
  constructor(
    private readonly routes: ThreadRouteStore,
    private readonly quotas: QuotaStore,
    readonly models: CapacityCircuits,
  ) {}

  operator(accountId: string): number {
    return this.routes.holdUntil(accountId) ?? 0;
  }

  account(quota: AccountQuota): number {
    return quota.heldUntil ?? 0;
  }

  /** The later of the operator hold and the account hold. */
  either(accountId: string, quota = this.quotas.get(accountId)): number {
    return Math.max(this.operator(accountId), this.account(quota));
  }

  model(provider: string, model: string | null): number {
    return this.models.get(provider, model)?.retryAt ?? 0;
  }

  holdAccount(quota: AccountQuota, until: number): void {
    this.quotas.put({ ...quota, heldUntil: until });
  }

  /** Sets the operator hold. Clearing it also clears the account hold. */
  holdOperator(accountId: string, until: number | null): void {
    this.routes.setHold(accountId, until);
    if (until !== null) return;
    const quota = this.quotas.get(accountId);
    if (quota.heldUntil !== null) this.quotas.put({ ...quota, heldUntil: null });
  }

  /** Account ids with an operator or account hold, and the later end. */
  accountHolds(accountIds: readonly string[], now: number): Map<string, number> {
    const operator = new Map(this.routes.holds().map((hold) => [hold.accountId, hold.until]));
    const result = new Map<string, number>();
    for (const id of accountIds) {
      const until = Math.max(operator.get(id) ?? 0, this.account(this.quotas.get(id)));
      if (until > now) result.set(id, until);
    }
    return result;
  }
}
