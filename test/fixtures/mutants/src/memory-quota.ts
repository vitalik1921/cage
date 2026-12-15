/** @implements Quota */
export class MemoryQuota {
  private readonly remaining: Map<string, number>;

  constructor(initial: Record<string, number>) {
    this.remaining = new Map(Object.entries(initial));
  }

  take(accountId: string): boolean {
    const left = this.remaining.get(accountId) ?? 0;
    if (left <= 0) return false;
    this.remaining.set(accountId, left - 1);
    return true;
  }

  left(accountId: string): number {
    return this.remaining.get(accountId) ?? 0;
  }
}
