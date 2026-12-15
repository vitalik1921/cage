/** @implements Billing */
export class LedgerBilling {
  readonly #ledger = new Map<string, number>();
  async charge(accountId: string, sends: number): Promise<number> {
    const total = (this.#ledger.get(accountId) ?? 0) + sends;
    this.#ledger.set(accountId, total);
    return total;
  }
}
